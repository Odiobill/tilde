import crypto from 'node:crypto';
import type { Models } from '@earendil-works/pi-ai';
import {
  assertCronEntryMatches,
  assertValidBindingId,
  collectDisk,
  createSystemCrontabRunner,
  DiskReportError,
  readUserCrontab,
} from '@tilde/linux';
import {
  assertAvailable,
  isMaintenanceError,
  SCHEDULE_LATE_ALLOWANCE_MINUTES,
  type Destination,
  type DiskObservation,
  type ReportResult,
  type RuntimePaths,
  type Schedule,
  type ScheduleAttemptRecord,
  type ScheduleObservedStatus,
  type ScheduleOccurrence,
  type ScheduleOccurrenceStatus,
  type SchedulesTriggerResult,
} from '@tilde/protocol';
import {
  formatLocalDate,
  intendedDate,
  occurrenceKey,
  resolveHostTimeZone,
  sameTimeZone,
} from './occurrences.js';
import { interpretReport, ReportModelError } from './report-model.js';
import { renderReport } from './reports.js';
import type { ScheduleStore } from './schedules.js';
import type { SkillRegistry } from './skill-registry.js';
import { deriveScheduledReportTask } from './task-evidence.js';
import type { WorkspaceStore } from './workspace.js';

export interface CreateReportRunnerOptions {
  workspace: WorkspaceStore;
  paths: RuntimePaths;
  scheduleStore: ScheduleStore;
  skillRegistry: SkillRegistry;
  getHostZone?: () => string;
  readCrontab?: () => Promise<string>;
  collectDisk?: (mountId: string, backupBytes: string) => Promise<DiskObservation>;
  verifyDestination?: (destination: Destination) => Promise<Destination>;
  modelsFactory?: (providerId: string) => Promise<Models>;
  supportsNoRetry?: boolean;
  knownSecrets?: () => Promise<string[]> | string[];
  uid?: number;
  now?: () => Date;
  onOccurrenceUpdated?: (occurrence: ScheduleOccurrence, schedule: Schedule) => void;
  /** Test-only injection hook invoked immediately after recording dispatch_intent_at and before provider contact. */
  onAfterDispatchIntentBeforeContact?: (runId: string) => void | Promise<void>;
}

export interface ReportRunner {
  admitReport(bindingId: string, now?: Date): Promise<SchedulesTriggerResult>;
  reconcileOnStartup(): number;
  cancelRun(runId: string): boolean;
  whenIdle(): Promise<void>;
  getOccurrence(runId: string): ScheduleOccurrence | undefined;
  listOccurrences(scheduleId?: string, limit?: number): ScheduleOccurrence[];
  listAttempts(scheduleId?: string, limit?: number): ScheduleAttemptRecord[];
  deriveObservedStatus(scheduleId: string, now?: Date): ScheduleObservedStatus;
}

interface RawOccurrenceRow {
  schedule_id: string;
  intended_date: string;
  occurrence_key: string;
  run_id: string;
  request_id: string;
  binding_id: string | null;
  schedule_revision: string;
  zone: string;
  status: string;
  refusal_code: string | null;
  refusal_reason: string | null;
  dispatch_intent_at: string | null;
  model_dispatched: number;
  report_json: string | null;
  started_at: string | null;
  updated_at: string;
  completed_at: string | null;
}

interface RawAttemptRow {
  id: string;
  schedule_id: string | null;
  binding_id: string | null;
  intended_date: string | null;
  observed_at: string;
  outcome: string;
  code: string | null;
  summary: string;
  linked_run_id: string | null;
}

const MAX_ATTEMPTS_PER_SCHEDULE = 64;

function rowToOccurrence(row: RawOccurrenceRow): ScheduleOccurrence {
  let report: ReportResult | undefined;
  if (row.report_json) {
    try {
      report = JSON.parse(row.report_json) as ReportResult;
    } catch {
      report = undefined;
    }
  }
  return {
    scheduleId: row.schedule_id,
    intendedDate: row.intended_date,
    occurrenceKey: row.occurrence_key,
    runId: row.run_id,
    requestId: row.request_id,
    ...(row.binding_id ? { bindingId: row.binding_id } : {}),
    scheduleRevision: row.schedule_revision,
    zone: row.zone,
    status: row.status as ScheduleOccurrenceStatus,
    ...(row.refusal_code ? { refusalCode: row.refusal_code } : {}),
    ...(row.refusal_reason ? { refusalReason: row.refusal_reason } : {}),
    ...(row.dispatch_intent_at ? { dispatchIntentAt: row.dispatch_intent_at } : {}),
    modelDispatched: row.model_dispatched === 1,
    ...(report ? { report } : {}),
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function rowToAttempt(row: RawAttemptRow): ScheduleAttemptRecord {
  return {
    id: row.id,
    ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}),
    ...(row.binding_id ? { bindingId: row.binding_id } : {}),
    ...(row.intended_date ? { intendedDate: row.intended_date } : {}),
    observedAt: row.observed_at,
    outcome: row.outcome as 'admitted' | 'refused',
    ...(row.code ? { code: row.code } : {}),
    summary: row.summary,
    ...(row.linked_run_id ? { linkedRunId: row.linked_run_id } : {}),
  };
}

function defaultUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1;
}

function findMostRecentElapsedScheduledDate(schedule: Schedule, now: Date): string | undefined {
  // Walk backwards minute-by-minute across the previous 8 days in coarse/exact steps
  // to detect if a scheduled occurrence window completely elapsed before `now`.
  const nowMs = now.getTime();
  const baseMs = Math.floor(nowMs / 60_000) * 60_000;
  // Start right past the late allowance window so an in-window occurrence is not labeled missed yet.
  const cutoffMs = baseMs - (SCHEDULE_LATE_ALLOWANCE_MINUTES + 1) * 60_000;
  const createdMs = schedule.createdAt ? Date.parse(schedule.createdAt) : 0;

  // Check up to 7 days back, probing daily by computing intendedDate at the scheduled hour/minute.
  // Since `intendedDate` validates real instants in `schedule.zone`, walk back in 1-hour increments
  // around candidate dates (fast and DST-exact).
  const oneDayMs = 86_400_000;
  for (let dayBack = 0; dayBack <= 7; dayBack += 1) {
    const probeBase = cutoffMs - dayBack * oneDayMs;
    if (probeBase + oneDayMs < createdMs) {
      break;
    }
    // Check 24 candidate hours on this day at `:schedule.minute`
    for (let h = 23; h >= 0; h -= 1) {
      const candidate = new Date(
        Math.floor(probeBase / oneDayMs) * oneDayMs + h * 3_600_000 + schedule.minute * 60_000,
      );
      if (candidate.getTime() > cutoffMs) {
        continue;
      }
      if (createdMs > 0 && candidate.getTime() < createdMs) {
        continue;
      }
      const matched = intendedDate(schedule, candidate, { hostZone: schedule.zone });
      if (matched) {
        return matched;
      }
    }
  }
  return undefined;
}

export function createReportRunner(options: CreateReportRunnerOptions): ReportRunner {
  const { workspace, paths, scheduleStore, skillRegistry } = options;
  const getHostZone = options.getHostZone ?? resolveHostTimeZone;
  const readCrontabFn =
    options.readCrontab ?? (() => readUserCrontab(createSystemCrontabRunner()));
  const collectDiskFn = options.collectDisk ?? ((mountId, bytes) => collectDisk(mountId, bytes));
  const nowFn = options.now ?? (() => new Date());
  const uid = options.uid ?? defaultUid();

  let admissionQueue: Promise<unknown> = Promise.resolve();
  const activeRuns = new Map<
    string,
    { controller: AbortController; promise: Promise<void>; scheduleId: string }
  >();

  const projectOccurrenceToTaskTable = (occ: ScheduleOccurrence, schedule: Schedule): void => {
    const taskRow = deriveScheduledReportTask(occ, schedule);
    workspace.transaction((db) => {
      db.prepare(
        `INSERT INTO task_projections (
          task_key, conversation_id, submission_id, title, state, needs_attention, is_active,
          active_plan_id, plan_ids_json, outcome_state, writer_state, started_at, updated_at,
          completed_at, latest_event, detail_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, NULL, ?, ?, ?, ?, ?)
        ON CONFLICT(task_key) DO UPDATE SET
          title = excluded.title,
          state = excluded.state,
          needs_attention = excluded.needs_attention,
          is_active = excluded.is_active,
          outcome_state = excluded.outcome_state,
          started_at = excluded.started_at,
          updated_at = excluded.updated_at,
          completed_at = excluded.completed_at,
          latest_event = excluded.latest_event,
          detail_json = excluded.detail_json`,
      ).run(
        `${taskRow.conversationId}:${taskRow.submissionId ?? occ.runId}`,
        taskRow.conversationId,
        taskRow.submissionId ?? occ.runId,
        taskRow.title,
        taskRow.state,
        taskRow.needsAttention ? 1 : 0,
        taskRow.state === 'running' ? 1 : 0,
        taskRow.outcomeState ?? null,
        taskRow.startedAt ?? null,
        taskRow.updatedAt,
        taskRow.completedAt ?? null,
        taskRow.latestEvent ?? null,
        JSON.stringify(taskRow),
      );
    });
    options.onOccurrenceUpdated?.(occ, schedule);
  };

  const readOccurrence = (runId: string): ScheduleOccurrence | undefined => {
    const row = workspace.transaction(
      (db) =>
        db.prepare(`SELECT * FROM schedule_occurrences WHERE run_id = ?`).get(runId) as
          | RawOccurrenceRow
          | undefined,
    );
    return row ? rowToOccurrence(row) : undefined;
  };

  const recordAttempt = (attempt: Omit<ScheduleAttemptRecord, 'id'>): void => {
    const id = `att-${crypto.randomBytes(8).toString('hex')}`;
    workspace.transaction((db) => {
      db.prepare(
        `INSERT INTO schedule_attempts (
          id, schedule_id, binding_id, intended_date, observed_at, outcome, code, summary, linked_run_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        attempt.scheduleId ?? null,
        attempt.bindingId ?? null,
        attempt.intendedDate ?? null,
        attempt.observedAt,
        attempt.outcome,
        attempt.code ?? null,
        attempt.summary,
        attempt.linkedRunId ?? null,
      );
      if (attempt.scheduleId) {
        // Keep attempts bounded per schedule.
        db.prepare(
          `DELETE FROM schedule_attempts
           WHERE schedule_id = ? AND id NOT IN (
             SELECT id FROM schedule_attempts
             WHERE schedule_id = ?
             ORDER BY observed_at DESC
             LIMIT ?
           )`,
        ).run(attempt.scheduleId, attempt.scheduleId, MAX_ATTEMPTS_PER_SCHEDULE);
      }
    });
  };

  const updateOccurrence = (
    runId: string,
    patch: {
      status: ScheduleOccurrenceStatus;
      refusalCode?: string | null;
      refusalReason?: string | null;
      dispatchIntentAt?: string;
      modelDispatched?: boolean;
      report?: ReportResult;
      completedAt?: string;
    },
    schedule: Schedule,
  ): ScheduleOccurrence | undefined => {
    const nowIso = nowFn().toISOString();
    const updatedRow = workspace.transaction((db) => {
      const existing = db
        .prepare(`SELECT * FROM schedule_occurrences WHERE run_id = ?`)
        .get(runId) as RawOccurrenceRow | undefined;
      if (!existing) {
        return undefined;
      }
      db.prepare(
        `UPDATE schedule_occurrences
         SET status = ?,
             refusal_code = COALESCE(?, refusal_code),
             refusal_reason = COALESCE(?, refusal_reason),
             dispatch_intent_at = COALESCE(?, dispatch_intent_at),
             model_dispatched = CASE WHEN ? = 1 THEN 1 ELSE model_dispatched END,
             report_json = COALESCE(?, report_json),
             updated_at = ?,
             completed_at = COALESCE(?, completed_at)
         WHERE run_id = ?`,
      ).run(
        patch.status,
        patch.refusalCode ?? null,
        patch.refusalReason ?? null,
        patch.dispatchIntentAt ?? null,
        patch.modelDispatched ? 1 : 0,
        patch.report ? JSON.stringify(patch.report) : null,
        nowIso,
        patch.completedAt ?? null,
        runId,
      );
      return db
        .prepare(`SELECT * FROM schedule_occurrences WHERE run_id = ?`)
        .get(runId) as unknown as RawOccurrenceRow;
    });
    if (!updatedRow) {
      return undefined;
    }
    const occ = rowToOccurrence(updatedRow);
    projectOccurrenceToTaskTable(occ, schedule);
    return occ;
  };

  const executeOccurrence = async (
    runId: string,
    schedule: Schedule,
    controller: AbortController,
  ): Promise<void> => {
    const nowIso = () => nowFn().toISOString();
    try {
      if (controller.signal.aborted) {
        updateOccurrence(
          runId,
          { status: 'cancelled', completedAt: nowIso() },
          schedule,
        );
        return;
      }

      updateOccurrence(runId, { status: 'running' }, schedule);

      // Step 1: Deterministic local observation (zero tools, zero model calls).
      let observation: DiskObservation;
      try {
        observation = await collectDiskFn(schedule.mountId, schedule.backupBytes);
      } catch (err) {
        if (controller.signal.aborted) {
          updateOccurrence(
            runId,
            { status: 'cancelled', completedAt: nowIso() },
            schedule,
          );
          return;
        }
        const code = err instanceof DiskReportError ? err.code : 'COLLECTION_FAILED';
        const message = err instanceof Error ? err.message : String(err);
        updateOccurrence(
          runId,
          {
            status: 'failed',
            refusalCode: code,
            refusalReason: message,
            completedAt: nowIso(),
          },
          schedule,
        );
        return;
      }

      if (controller.signal.aborted) {
        updateOccurrence(
          runId,
          { status: 'cancelled', completedAt: nowIso() },
          schedule,
        );
        return;
      }

      // Step 2: Deterministic-only report by default (0 model calls).
      if (!schedule.interpretation) {
        const report = renderReport(observation);
        updateOccurrence(
          runId,
          {
            status: 'completed',
            report,
            completedAt: nowIso(),
          },
          schedule,
        );
        return;
      }

      // Step 3: Explicit opt-in isolated tool-free interpretation (at most 1 non-retrying call).
      if (!options.modelsFactory || !options.verifyDestination) {
        updateOccurrence(
          runId,
          {
            status: 'blocked',
            refusalCode: 'MODEL_UNAVAILABLE',
            refusalReason: 'Model interpretation runtime is not configured',
            report: renderReport(observation),
            completedAt: nowIso(),
          },
          schedule,
        );
        return;
      }

      let dispatchedIntent = false;
      try {
        const interpretationText = await interpretReport(
          observation,
          schedule.interpretation,
          controller.signal,
          {
            skillRegistry,
            verifyDestination: options.verifyDestination,
            modelsFactory: options.modelsFactory,
            supportsNoRetry: options.supportsNoRetry ?? true,
            knownSecrets: options.knownSecrets,
            onBeforeDispatch: async () => {
              dispatchedIntent = true;
              updateOccurrence(
                runId,
                {
                  status: 'running',
                  dispatchIntentAt: nowIso(),
                  modelDispatched: true,
                },
                schedule,
              );
              if (options.onAfterDispatchIntentBeforeContact) {
                await options.onAfterDispatchIntentBeforeContact(runId);
              }
            },
          },
        );
        const report = renderReport(observation, interpretationText);
        updateOccurrence(
          runId,
          {
            status: 'completed',
            report,
            completedAt: nowIso(),
          },
          schedule,
        );
      } catch (err) {
        const baseReport = renderReport(observation);
        if (controller.signal.aborted) {
          updateOccurrence(
            runId,
            {
              status: 'cancelled',
              report: baseReport,
              completedAt: nowIso(),
            },
            schedule,
          );
          return;
        }
        if (dispatchedIntent) {
          // Uncertain delivery after dispatch intent: leave as running if simulated crash,
          // or settle to outcome_unknown so restart/retry NEVER replays paid work.
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('SIMULATED_CRASH')) {
            // Preserve in-flight dispatched row so reconcileOnStartup() proves restart recovery!
            return;
          }
          updateOccurrence(
            runId,
            {
              status: 'outcome_unknown',
              refusalCode: 'MODEL_OUTCOME_UNKNOWN',
              refusalReason: msg,
              report: baseReport,
              completedAt: nowIso(),
            },
            schedule,
          );
          return;
        }
        // Blocked strictly BEFORE provider contact (0 network requests made).
        const code = err instanceof ReportModelError ? err.code : 'INTERPRETATION_BLOCKED';
        const reason = err instanceof Error ? err.message : String(err);
        updateOccurrence(
          runId,
          {
            status: 'blocked',
            refusalCode: code,
            refusalReason: reason,
            report: baseReport,
            completedAt: nowIso(),
          },
          schedule,
        );
      }
    } finally {
      activeRuns.delete(runId);
    }
  };

  const admitReportSerialized = async (
    bindingId: string,
    now: Date,
  ): Promise<SchedulesTriggerResult> => {
    const nowIso = now.toISOString();

    const refuse = (
      code: string,
      reason: string,
      meta?: { scheduleId?: string; intended?: string; linkedRunId?: string },
    ): SchedulesTriggerResult => {
      recordAttempt({
        ...(meta?.scheduleId ? { scheduleId: meta.scheduleId } : {}),
        bindingId,
        ...(meta?.intended ? { intendedDate: meta.intended } : {}),
        observedAt: nowIso,
        outcome: 'refused',
        code,
        summary: reason,
        ...(meta?.linkedRunId ? { linkedRunId: meta.linkedRunId } : {}),
      });
      return {
        status: 'refused',
        code,
        reason,
        ...(meta?.linkedRunId ? { runId: meta.linkedRunId } : {}),
      };
    };

    if (uid <= 0) {
      return refuse('ROOT_FORBIDDEN', 'Scheduled reports refuse to run as root');
    }

    try {
      assertValidBindingId(bindingId);
    } catch {
      return refuse('INVALID_BINDING', 'Invalid binding identifier');
    }

    try {
      await assertAvailable(paths);
    } catch (err) {
      if (isMaintenanceError(err)) {
        return refuse('MAINTENANCE_ACTIVE', 'Daemon is under maintenance lock');
      }
      return refuse('MAINTENANCE_CHECK_FAILED', 'Could not verify maintenance state');
    }

    const binding = scheduleStore.getBinding(bindingId);
    if (!binding || binding.state !== 'armed') {
      return refuse('BINDING_INACTIVE', 'Binding is missing or not armed', {
        ...(binding ? { scheduleId: binding.scheduleId } : {}),
      });
    }

    const schedule = scheduleStore.get(binding.scheduleId);
    if (!schedule || schedule.status === 'removed') {
      return refuse('SCHEDULE_NOT_FOUND', 'Schedule does not exist', {
        scheduleId: binding.scheduleId,
      });
    }
    if (schedule.status !== 'armed') {
      return refuse(
        schedule.status === 'paused' ? 'SCHEDULE_PAUSED' : 'SCHEDULE_DISABLED',
        `Schedule is ${schedule.status}`,
        { scheduleId: schedule.id },
      );
    }
    if (schedule.revision !== binding.revision) {
      return refuse('REVISION_MISMATCH', 'Binding revision does not match current schedule revision', {
        scheduleId: schedule.id,
      });
    }

    const hostZone = getHostZone();
    if (!sameTimeZone(schedule.zone, hostZone)) {
      scheduleStore.pauseSchedulesForZoneChange(hostZone);
      return refuse(
        'ZONE_MISMATCH',
        `Host time zone changed from ${schedule.zone} to ${hostZone}; schedule paused pending host review`,
        { scheduleId: schedule.id },
      );
    }

    // Re-verify live user crontab entry before admission.
    if (binding.launcherPath) {
      try {
        const crontabText = await readCrontabFn();
        assertCronEntryMatches(crontabText, schedule, binding, binding.launcherPath);
      } catch (err) {
        return refuse(
          'CRON_MISMATCH',
          err instanceof Error ? err.message : 'Live user crontab entry does not match armed binding',
          { scheduleId: schedule.id },
        );
      }
    }

    const intended = intendedDate(schedule, now, { hostZone });
    if (!intended) {
      return refuse(
        'OUT_OF_WINDOW',
        'Trigger arrived outside the scheduled host-local minute and 5-minute allowance window',
        { scheduleId: schedule.id },
      );
    }

    // Re-check optional interpretation dependencies before claiming/running.
    if (schedule.interpretation) {
      if (schedule.interpretation.skill) {
        try {
          const bundle = await skillRegistry.requireApproved(schedule.interpretation.skill);
          const refPaths = new Set(bundle.references.map((r) => r.path));
          for (const refId of schedule.interpretation.referenceIds) {
            if (!refPaths.has(refId)) {
              throw new Error(`Missing approved reference "${refId}"`);
            }
          }
        } catch (err) {
          scheduleStore.pauseDependentSchedulesForSkill(schedule.interpretation.skill.id);
          return refuse(
            'SKILL_NOT_APPROVED',
            err instanceof Error ? err.message : 'Pinned skill approval is no longer valid',
            { scheduleId: schedule.id, intended },
          );
        }
      }
      if (options.verifyDestination) {
        try {
          const resolved = await options.verifyDestination(schedule.interpretation.destination);
          if (
            resolved.providerId !== schedule.interpretation.destination.providerId ||
            resolved.modelId !== schedule.interpretation.destination.modelId ||
            resolved.endpointId !== schedule.interpretation.destination.endpointId
          ) {
            throw new Error('Pinned destination endpoint changed');
          }
        } catch (err) {
          return refuse(
            'DESTINATION_UNAVAILABLE',
            err instanceof Error ? err.message : 'Pinned model destination is unavailable',
            { scheduleId: schedule.id, intended },
          );
        }
      }
    }

    // Atomically commit unique (schedule_id, intended_date) claim and single active run check.
    const occKey = occurrenceKey(schedule.id, intended);
    const runId = `rep-${crypto.randomBytes(8).toString('hex')}`;
    const requestId = `schedreq:${schedule.id}:${intended}`;

    const claimResult = workspace.transaction((db) => {
      // Re-verify schedule is still armed at commit instant.
      const currentSched = db
        .prepare(`SELECT status, revision FROM schedules WHERE id = ?`)
        .get(schedule.id) as { status: string; revision: string } | undefined;
      if (!currentSched || currentSched.status !== 'armed' || currentSched.revision !== binding.revision) {
        return {
          ok: false as const,
          code: 'SCHEDULE_CHANGED',
          reason: 'Schedule state or revision changed during admission',
        };
      }

      // Reject any overlapping active run for this schedule (including across midnight).
      const active = db
        .prepare(
          `SELECT run_id FROM schedule_occurrences
           WHERE schedule_id = ? AND status IN ('admitted', 'running')
           LIMIT 1`,
        )
        .get(schedule.id) as { run_id: string } | undefined;
      if (active) {
        return {
          ok: false as const,
          code: 'OVERLAPPING_RUN',
          reason: `Schedule ${schedule.id} already has active run ${active.run_id}`,
          linkedRunId: active.run_id,
        };
      }

      // Unique daily claim per (schedule_id, intended_date).
      const existing = db
        .prepare(
          `SELECT run_id, status FROM schedule_occurrences
           WHERE schedule_id = ? AND intended_date = ?`,
        )
        .get(schedule.id, intended) as { run_id: string; status: string } | undefined;
      if (existing) {
        return {
          ok: false as const,
          code: 'ALREADY_CLAIMED',
          reason: `Occurrence ${intended} was already claimed by run ${existing.run_id} (${existing.status})`,
          linkedRunId: existing.run_id,
        };
      }

      db.prepare(
        `INSERT INTO schedule_occurrences (
          schedule_id, intended_date, occurrence_key, run_id, request_id, binding_id,
          schedule_revision, zone, status, model_dispatched, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'admitted', 0, ?, ?)`,
      ).run(
        schedule.id,
        intended,
        occKey,
        runId,
        requestId,
        binding.id,
        schedule.revision,
        schedule.zone,
        nowIso,
        nowIso,
      );

      const inserted = db
        .prepare(`SELECT * FROM schedule_occurrences WHERE run_id = ?`)
        .get(runId) as unknown as RawOccurrenceRow;
      return { ok: true as const, occurrence: rowToOccurrence(inserted) };
    });

    if (!claimResult.ok) {
      return refuse(claimResult.code, claimResult.reason, {
        scheduleId: schedule.id,
        intended,
        ...(claimResult.linkedRunId ? { linkedRunId: claimResult.linkedRunId } : {}),
      });
    }

    recordAttempt({
      scheduleId: schedule.id,
      bindingId,
      intendedDate: intended,
      observedAt: nowIso,
      outcome: 'admitted',
      summary: `Admitted occurrence ${intended}`,
      linkedRunId: runId,
    });
    projectOccurrenceToTaskTable(claimResult.occurrence, schedule);

    // Start isolated execution asynchronously AFTER durable admission commits.
    const controller = new AbortController();
    const runPromise = executeOccurrence(runId, schedule, controller);
    activeRuns.set(runId, { controller, promise: runPromise, scheduleId: schedule.id });

    return { status: 'admitted', runId };
  };

  return {
    admitReport(bindingId: string, now?: Date): Promise<SchedulesTriggerResult> {
      const effectiveNow = now ?? nowFn();
      const next = admissionQueue.then(
        () => admitReportSerialized(bindingId, effectiveNow),
        () => admitReportSerialized(bindingId, effectiveNow),
      );
      admissionQueue = next.catch(() => undefined);
      return next;
    },

    reconcileOnStartup(): number {
      const nowIso = nowFn().toISOString();
      const interrupted = workspace.transaction((db) => {
        const rows = db
          .prepare(
            `SELECT * FROM schedule_occurrences WHERE status IN ('admitted', 'running')`,
          )
          .all() as unknown as RawOccurrenceRow[];
        for (const row of rows) {
          const reason =
            row.model_dispatched === 1 || row.dispatch_intent_at !== null
              ? 'Daemon restarted after model dispatch intent; outcome unknown and not replayed'
              : 'Daemon restarted before scheduled report completed; outcome unknown and not replayed';
          const code =
            row.model_dispatched === 1 || row.dispatch_intent_at !== null
              ? 'RESTART_AFTER_DISPATCH'
              : 'RESTART_DURING_RUN';
          db.prepare(
            `UPDATE schedule_occurrences
             SET status = 'outcome_unknown',
                 refusal_code = ?,
                 refusal_reason = ?,
                 updated_at = ?,
                 completed_at = ?
             WHERE run_id = ?`,
          ).run(code, reason, nowIso, nowIso, row.run_id);
        }
        return rows.map((r) => r.run_id);
      });

      for (const runId of interrupted) {
        const occ = readOccurrence(runId);
        if (occ) {
          const sched = scheduleStore.get(occ.scheduleId);
          if (sched) {
            projectOccurrenceToTaskTable(occ, sched);
          }
        }
      }
      return interrupted.length;
    },

    cancelRun(runId: string): boolean {
      const active = activeRuns.get(runId);
      const occ = readOccurrence(runId);
      if (!occ) {
        return false;
      }
      if (active) {
        active.controller.abort(new Error('Cancelled by user'));
      }
      if (occ.status === 'admitted' || occ.status === 'running') {
        const sched = scheduleStore.get(occ.scheduleId);
        if (sched) {
          updateOccurrence(
            runId,
            { status: 'cancelled', completedAt: nowFn().toISOString() },
            sched,
          );
        }
        return true;
      }
      return Boolean(active);
    },

    async whenIdle(): Promise<void> {
      await admissionQueue.catch(() => undefined);
      while (activeRuns.size > 0) {
        await Promise.allSettled(Array.from(activeRuns.values(), (entry) => entry.promise));
      }
    },

    getOccurrence: readOccurrence,

    listOccurrences(scheduleId?: string, limit = 50): ScheduleOccurrence[] {
      const bounded = Math.max(1, Math.min(limit, 200));
      return workspace.transaction((db) => {
        const rows = scheduleId
          ? (db
              .prepare(
                `SELECT * FROM schedule_occurrences
                 WHERE schedule_id = ?
                 ORDER BY intended_date DESC, updated_at DESC
                 LIMIT ?`,
              )
              .all(scheduleId, bounded) as unknown as RawOccurrenceRow[])
          : (db
              .prepare(
                `SELECT * FROM schedule_occurrences
                 ORDER BY updated_at DESC
                 LIMIT ?`,
              )
              .all(bounded) as unknown as RawOccurrenceRow[]);
        return rows.map(rowToOccurrence);
      });
    },

    listAttempts(scheduleId?: string, limit = 50): ScheduleAttemptRecord[] {
      const bounded = Math.max(1, Math.min(limit, 200));
      return workspace.transaction((db) => {
        const rows = scheduleId
          ? (db
              .prepare(
                `SELECT * FROM schedule_attempts
                 WHERE schedule_id = ?
                 ORDER BY observed_at DESC
                 LIMIT ?`,
              )
              .all(scheduleId, bounded) as unknown as RawAttemptRow[])
          : (db
              .prepare(
                `SELECT * FROM schedule_attempts
                 ORDER BY observed_at DESC
                 LIMIT ?`,
              )
              .all(bounded) as unknown as RawAttemptRow[]);
        return rows.map(rowToAttempt);
      });
    },

    deriveObservedStatus(scheduleId: string, now: Date = nowFn()): ScheduleObservedStatus {
      const schedule = scheduleStore.get(scheduleId);
      if (!schedule) {
        return { state: 'disabled', label: 'Not found' };
      }
      if (schedule.status === 'paused') {
        return {
          state: 'paused',
          label: 'Paused',
          ...(schedule.pauseReason ? { detail: schedule.pauseReason } : {}),
        };
      }
      if (schedule.status === 'disabled') {
        return { state: 'disabled', label: 'Disabled (awaiting host review)' };
      }

      const occurrences = this.listOccurrences(scheduleId, 5);
      const latest = occurrences[0];
      if (latest && (latest.status === 'admitted' || latest.status === 'running')) {
        return {
          state: 'running',
          label: 'Running',
          intendedDate: latest.intendedDate,
          runId: latest.runId,
        };
      }

      // Check whether the most recently elapsed scheduled occurrence has any evidence.
      const elapsedDate = findMostRecentElapsedScheduledDate(schedule, now);
      if (elapsedDate) {
        const matchingOcc = occurrences.find((o) => o.intendedDate === elapsedDate);
        if (matchingOcc) {
          const labels: Record<ScheduleOccurrenceStatus, string> = {
            admitted: 'Running',
            running: 'Running',
            completed: 'Completed',
            failed: 'Failed',
            refused: 'Blocked',
            cancelled: 'Cancelled',
            outcome_unknown: 'Outcome unknown',
            skipped: 'Skipped',
            blocked: 'Blocked',
          };
          const mappedState =
            matchingOcc.status === 'refused'
              ? 'blocked'
              : matchingOcc.status === 'admitted'
                ? 'running'
                : matchingOcc.status;
          return {
            state: mappedState,
            label: labels[matchingOcc.status],
            intendedDate: elapsedDate,
            runId: matchingOcc.runId,
            ...(matchingOcc.refusalReason ? { detail: matchingOcc.refusalReason } : {}),
          };
        }

        const attempts = this.listAttempts(scheduleId, 10);
        const matchingAttempt = attempts.find((a) => a.intendedDate === elapsedDate);
        if (matchingAttempt) {
          return {
            state: 'blocked',
            label: 'Blocked',
            intendedDate: elapsedDate,
            detail: matchingAttempt.summary,
          };
        }

        // Elapsed occurrence with no occurrence or attempt evidence -> "No run observed".
        return {
          state: 'no_run_observed',
          label: 'No run observed',
          intendedDate: elapsedDate,
          detail: `No trigger observed for ${elapsedDate} (${schedule.zone})`,
        };
      }

      if (latest) {
        return {
          state:
            latest.status === 'refused'
              ? 'blocked'
              : latest.status === 'admitted'
                ? 'running'
                : latest.status,
          label: latest.status === 'outcome_unknown' ? 'Outcome unknown' : latest.status,
          intendedDate: latest.intendedDate,
          runId: latest.runId,
        };
      }

      const today = formatLocalDate(now, schedule.zone);
      return {
        state: 'scheduled',
        label: 'Scheduled',
        intendedDate: today,
      };
    },
  };
}
