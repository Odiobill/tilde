import crypto from 'node:crypto';
import {
  assertCronEntryMatches,
  assertValidBindingId,
  listKnownMounts,
  renderCronLine,
  UserCronError,
} from '@tilde/linux';
import type {
  Binding,
  Destination,
  Interpretation,
  KnownMountInfo,
  PinnedSkillPreview,
  Revision,
  Schedule,
  SchedulePauseReason,
  ScheduleStatus,
  SchedulesArmParams,
  SchedulesPauseParams,
  SchedulesPrepareParams,
  SchedulesPrepareResult,
  SchedulesProposeParams,
  SchedulesRemoveParams,
  SchedulesRemoveResult,
  SchedulesTriggerResult,
} from '@tilde/protocol';
import {
  formatLocalDateTime,
  nextExpected,
  resolveHostTimeZone,
  sameTimeZone,
  validateScheduleDefinition,
} from './occurrences.js';
import type { SkillRegistry } from './skill-registry.js';
import type { WorkspaceStore } from './workspace.js';

export type ScheduleErrorCode =
  | 'SCHEDULE_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'SCHEDULE_DISPATCH_UNAVAILABLE'
  | 'BINDING_NOT_FOUND'
  | 'BINDING_MISMATCH'
  | 'ZONE_MISMATCH'
  | 'MOUNT_UNAVAILABLE'
  | 'SKILL_REFERENCE_NOT_FOUND'
  | 'DESTINATION_UNAVAILABLE'
  | 'CRON_VERIFICATION_FAILED';

export class ScheduleError extends Error {
  readonly currentRevision?: Revision;

  constructor(
    readonly code: ScheduleErrorCode,
    message: string,
    extra?: { currentRevision?: Revision },
  ) {
    super(`${code}: ${message}`);
    this.name = 'ScheduleError';
    if (extra?.currentRevision !== undefined) {
      this.currentRevision = extra.currentRevision;
    }
  }
}

export interface CreateScheduleStoreOptions {
  workspace: WorkspaceStore;
  skillRegistry: SkillRegistry;
  installationId?: string;
  getHostZone?: () => string;
  listMounts?: () => Promise<KnownMountInfo[]>;
  verifyDestination?: (
    destination: Destination,
    options?: { allowResolve?: boolean },
  ) => Promise<Destination>;
  readCrontab?: () => Promise<string>;
  dispatchEnabled?: boolean;
  now?: () => Date;
}

export interface ScheduleStore {
  readonly installationId: string;
  readonly dispatchEnabled: boolean;
  propose(params: SchedulesProposeParams): Promise<Schedule>;
  prepare(params: SchedulesPrepareParams): Promise<SchedulesPrepareResult>;
  arm(params: SchedulesArmParams): Promise<Schedule>;
  pause(params: SchedulesPauseParams): Schedule;
  remove(params: SchedulesRemoveParams): SchedulesRemoveResult;
  trigger(bindingId: string): Promise<SchedulesTriggerResult>;
  get(id: string): Schedule | undefined;
  list(): Schedule[];
  getBinding(bindingId: string): Binding | undefined;
  getActiveBinding(scheduleId: string): Binding | undefined;
  listBindings(scheduleId?: string): Binding[];
  pauseDependentSchedulesForSkill(skillId: string): string[];
  pauseSchedulesForZoneChange(currentHostZone?: string): string[];
  dispose(): void;
}

interface RawScheduleRow {
  id: string;
  status: string;
  zone: string;
  hour: number;
  minute: number;
  weekdays_json: string;
  report_kind: string;
  mount_id: string;
  backup_bytes: string;
  interpretation_json: string | null;
  rev_seq: number;
  revision: string;
  pause_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface RawBindingRow {
  id: string;
  schedule_id: string;
  revision: string;
  installation_id: string;
  launcher_path: string | null;
  cron_line: string | null;
  state: string;
  created_at: string;
  armed_at: string | null;
  disarmed_at: string | null;
}

function nextScheduleRevision(id: string, seq: number): Revision {
  return `sched:${id}:${seq}:${crypto.randomBytes(4).toString('hex')}`;
}

function rowToSchedule(row: RawScheduleRow): Schedule {
  const weekdays = JSON.parse(row.weekdays_json) as number[];
  const interpretation = row.interpretation_json
    ? (JSON.parse(row.interpretation_json) as Interpretation)
    : undefined;
  return {
    id: row.id,
    revision: row.revision,
    zone: row.zone,
    hour: row.hour,
    minute: row.minute,
    weekdays,
    mountId: row.mount_id,
    backupBytes: row.backup_bytes,
    ...(interpretation ? { interpretation } : {}),
    status: row.status as ScheduleStatus,
    ...(row.pause_reason ? { pauseReason: row.pause_reason as SchedulePauseReason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToBinding(row: RawBindingRow): Binding {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    revision: row.revision,
    installationId: row.installation_id,
    ...(row.launcher_path ? { launcherPath: row.launcher_path } : {}),
    ...(row.cron_line ? { cronLine: row.cron_line } : {}),
    state: row.state as Binding['state'],
    createdAt: row.created_at,
    ...(row.armed_at ? { armedAt: row.armed_at } : {}),
    ...(row.disarmed_at ? { disarmedAt: row.disarmed_at } : {}),
  };
}

function getOrCreateInstallationId(workspace: WorkspaceStore, explicit?: string): string {
  // Existing bindings belong to this workspace. Keep a conflicting manifest
  // visible to doctor instead of silently adopting a different installation.
  const existing = workspace.getRevision('schedule.installation_id');
  if (existing && existing.length > 0) {
    return existing;
  }
  const initial = explicit?.trim() || `inst-${crypto.randomBytes(8).toString('hex')}`;
  workspace.setRevision('schedule.installation_id', initial);
  return initial;
}

export function createScheduleStore(options: CreateScheduleStoreOptions): ScheduleStore {
  const { workspace, skillRegistry } = options;
  const getHostZone = options.getHostZone ?? resolveHostTimeZone;
  const listMounts = options.listMounts ?? (() => listKnownMounts());
  const nowFn = options.now ?? (() => new Date());
  const dispatchEnabled = options.dispatchEnabled ?? false;
  const installationId = getOrCreateInstallationId(workspace, options.installationId);

  const readScheduleRow = (id: string): RawScheduleRow | undefined =>
    workspace.transaction(
      (db) =>
        db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as
          | RawScheduleRow
          | undefined,
    );

  const readBindingRow = (id: string): RawBindingRow | undefined =>
    workspace.transaction(
      (db) =>
        db.prepare(`SELECT * FROM schedule_bindings WHERE id = ?`).get(id) as
          | RawBindingRow
          | undefined,
    );

  const verifyInterpretationDependencies = async (
    interpretation: Interpretation | undefined,
    allowResolveEndpoint = false,
  ): Promise<PinnedSkillPreview | undefined> => {
    if (!interpretation) {
      return undefined;
    }
    if (options.verifyDestination) {
      try {
        const resolved = await options.verifyDestination(interpretation.destination, {
          allowResolve: allowResolveEndpoint,
        });
        interpretation.destination = resolved;
      } catch (err) {
        throw new ScheduleError(
          'DESTINATION_UNAVAILABLE',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    if (!interpretation.skill) {
      return undefined;
    }
    const bundle = await skillRegistry.requireApproved(interpretation.skill);
    const refByPath = new Map(bundle.references.map((r) => [r.path, r]));
    const selectedRefs: PinnedSkillPreview['references'] = [];
    for (const refId of interpretation.referenceIds) {
      const matched = refByPath.get(refId);
      if (!matched) {
        throw new ScheduleError(
          'SKILL_REFERENCE_NOT_FOUND',
          `Pinned skill "${bundle.name}" does not contain approved reference "${refId}"`,
        );
      }
      selectedRefs.push({
        path: matched.path,
        digest: matched.digest,
        bytes: matched.bytes,
      });
    }
    return {
      id: bundle.ref.id,
      name: bundle.name,
      digest: bundle.ref.digest,
      instructions: bundle.body,
      references: selectedRefs,
    };
  };

  const pauseDependentSchedulesForSkill = (skillId: string): string[] => {
    const nowIso = nowFn().toISOString();
    return workspace.transaction((db) => {
      const rows = db
        .prepare(`SELECT * FROM schedules WHERE status IN ('armed', 'disabled') AND interpretation_json IS NOT NULL`)
        .all() as unknown as RawScheduleRow[];
      const paused: string[] = [];
      for (const row of rows) {
        let interp: Interpretation | undefined;
        try {
          interp = row.interpretation_json
            ? (JSON.parse(row.interpretation_json) as Interpretation)
            : undefined;
        } catch {
          continue;
        }
        if (interp?.skill?.id !== skillId) {
          continue;
        }
        const nextSeq = row.rev_seq + 1;
        const nextRev = nextScheduleRevision(row.id, nextSeq);
        db.prepare(
          `UPDATE schedules
           SET status = 'paused', pause_reason = 'skill_changed', rev_seq = ?, revision = ?, updated_at = ?
           WHERE id = ?`,
        ).run(nextSeq, nextRev, nowIso, row.id);
        db.prepare(
          `UPDATE schedule_bindings
           SET state = 'disarmed', disarmed_at = ?
           WHERE schedule_id = ? AND state IN ('prepared', 'armed')`,
        ).run(nowIso, row.id);
        paused.push(row.id);
      }
      return paused;
    });
  };

  const pauseSchedulesForZoneChange = (currentHostZone: string = getHostZone()): string[] => {
    const nowIso = nowFn().toISOString();
    return workspace.transaction((db) => {
      const rows = db
        .prepare(`SELECT * FROM schedules WHERE status = 'armed'`)
        .all() as unknown as RawScheduleRow[];
      const paused: string[] = [];
      for (const row of rows) {
        if (sameTimeZone(row.zone, currentHostZone)) {
          continue;
        }
        const nextSeq = row.rev_seq + 1;
        const nextRev = nextScheduleRevision(row.id, nextSeq);
        db.prepare(
          `UPDATE schedules
           SET status = 'paused', pause_reason = 'zone_changed', rev_seq = ?, revision = ?, updated_at = ?
           WHERE id = ?`,
        ).run(nextSeq, nextRev, nowIso, row.id);
        db.prepare(
          `UPDATE schedule_bindings
           SET state = 'disarmed', disarmed_at = ?
           WHERE schedule_id = ? AND state IN ('prepared', 'armed')`,
        ).run(nowIso, row.id);
        paused.push(row.id);
      }
      return paused;
    });
  };

  const unsubSkillInvalidation = skillRegistry.onInvalidated((skillId) => {
    pauseDependentSchedulesForSkill(skillId);
  });

  return {
    installationId,
    dispatchEnabled,

    async propose(params: SchedulesProposeParams): Promise<Schedule> {
      const hostZone = getHostZone();
      const validated = validateScheduleDefinition(params.definition, { hostZone });

      const knownMounts = await listMounts();
      if (!knownMounts.some((m) => m.mountPoint === validated.mountId)) {
        throw new ScheduleError(
          'MOUNT_UNAVAILABLE',
          `Mount "${validated.mountId}" is not a recognized mounted filesystem on this host`,
        );
      }

      await verifyInterpretationDependencies(validated.interpretation, true);

      const nowIso = nowFn().toISOString();
      const interpretationJson = validated.interpretation
        ? JSON.stringify(validated.interpretation)
        : null;

      return workspace.transaction((db) => {
        if (params.id) {
          const existing = db
            .prepare(`SELECT * FROM schedules WHERE id = ?`)
            .get(params.id) as RawScheduleRow | undefined;
          if (!existing || existing.status === 'removed') {
            throw new ScheduleError('SCHEDULE_NOT_FOUND', `Schedule "${params.id}" does not exist`);
          }
          if (!params.expectedRevision || params.expectedRevision !== existing.revision) {
            throw new ScheduleError(
              'REVISION_CONFLICT',
              `Schedule "${params.id}" changed concurrently; refresh and review before updating`,
              { currentRevision: existing.revision },
            );
          }
          const nextSeq = existing.rev_seq + 1;
          const nextRev = nextScheduleRevision(existing.id, nextSeq);
          db.prepare(
            `UPDATE schedules
             SET status = 'disabled',
                 zone = ?,
                 hour = ?,
                 minute = ?,
                 weekdays_json = ?,
                 mount_id = ?,
                 backup_bytes = ?,
                 interpretation_json = ?,
                 rev_seq = ?,
                 revision = ?,
                 pause_reason = 'definition_updated',
                 updated_at = ?
             WHERE id = ?`,
          ).run(
            validated.zone,
            validated.hour,
            validated.minute,
            JSON.stringify(validated.weekdays),
            validated.mountId,
            validated.backupBytes,
            interpretationJson,
            nextSeq,
            nextRev,
            nowIso,
            existing.id,
          );
          // Timing or definition changes disable any previous binding pending fresh host review.
          db.prepare(
            `UPDATE schedule_bindings
             SET state = 'disarmed', disarmed_at = ?
             WHERE schedule_id = ? AND state IN ('prepared', 'armed')`,
          ).run(nowIso, existing.id);

          const updated = db
            .prepare(`SELECT * FROM schedules WHERE id = ?`)
            .get(existing.id) as unknown as RawScheduleRow;
          return rowToSchedule(updated);
        }

        const id = `sched-${crypto.randomBytes(8).toString('hex')}`;
        const rev = nextScheduleRevision(id, 1);
        db.prepare(
          `INSERT INTO schedules (
            id, status, zone, hour, minute, weekdays_json, report_kind,
            mount_id, backup_bytes, interpretation_json, rev_seq, revision,
            pause_reason, created_at, updated_at
          ) VALUES (?, 'disabled', ?, ?, ?, ?, 'disk_headroom', ?, ?, ?, 1, ?, NULL, ?, ?)`,
        ).run(
          id,
          validated.zone,
          validated.hour,
          validated.minute,
          JSON.stringify(validated.weekdays),
          validated.mountId,
          validated.backupBytes,
          interpretationJson,
          rev,
          nowIso,
          nowIso,
        );
        const created = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(id) as unknown as RawScheduleRow;
        return rowToSchedule(created);
      });
    },

    async prepare(params: SchedulesPrepareParams): Promise<SchedulesPrepareResult> {
      const row = readScheduleRow(params.id);
      if (!row || row.status === 'removed') {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', `Schedule "${params.id}" does not exist`);
      }
      const schedule = rowToSchedule(row);
      const hostZone = getHostZone();
      if (!sameTimeZone(schedule.zone, hostZone)) {
        throw new ScheduleError(
          'ZONE_MISMATCH',
          `Schedule zone "${schedule.zone}" does not match current host zone "${hostZone}"; re-propose schedule in current zone`,
        );
      }

      const pinnedSkill = await verifyInterpretationDependencies(schedule.interpretation);

      const bindingId = crypto.randomBytes(16).toString('hex');
      const effectiveInstallationId = params.installationId?.trim() || installationId;
      const now = nowFn();
      const nowIso = now.toISOString();
      const cronLine = params.launcherPath
        ? renderCronLine(schedule, { id: bindingId }, params.launcherPath)
        : null;

      workspace.transaction((db) => {
        const current = db
          .prepare(`SELECT revision, status FROM schedules WHERE id = ?`)
          .get(schedule.id) as { revision: string; status: string } | undefined;
        if (!current || current.status === 'removed') {
          throw new ScheduleError('SCHEDULE_NOT_FOUND', `Schedule "${schedule.id}" was removed`);
        }
        if (current.revision !== schedule.revision) {
          throw new ScheduleError(
            'REVISION_CONFLICT',
            `Schedule "${schedule.id}" changed during prepare`,
            { currentRevision: current.revision },
          );
        }
        db.prepare(
          `INSERT INTO schedule_bindings (
            id, schedule_id, revision, installation_id, launcher_path, cron_line,
            state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?)`,
        ).run(
          bindingId,
          schedule.id,
          schedule.revision,
          effectiveInstallationId,
          params.launcherPath ?? null,
          cronLine,
          nowIso,
        );
      });

      const bindingRow = readBindingRow(bindingId)!;
      const nextDate = nextExpected(schedule, now, { hostZone });
      return {
        binding: rowToBinding(bindingRow),
        schedule,
        ...(nextDate ? { nextExpected: formatLocalDateTime(nextDate, schedule.zone) } : {}),
        ...(pinnedSkill ? { pinnedSkill } : {}),
      };
    },

    async arm(params: SchedulesArmParams): Promise<Schedule> {
      if (!dispatchEnabled) {
        throw new ScheduleError(
          'SCHEDULE_DISPATCH_UNAVAILABLE',
          'Scheduled report dispatch capability is not yet active on this daemon',
        );
      }

      const { binding, revision } = params;
      try {
        assertValidBindingId(binding.id);
      } catch (err) {
        throw new ScheduleError(
          'BINDING_MISMATCH',
          err instanceof Error ? err.message : String(err),
        );
      }
      if (binding.revision !== revision) {
        throw new ScheduleError(
          'REVISION_CONFLICT',
          'Binding revision does not match requested revision',
        );
      }

      const scheduleRow = readScheduleRow(binding.scheduleId);
      if (!scheduleRow || scheduleRow.status === 'removed') {
        throw new ScheduleError(
          'SCHEDULE_NOT_FOUND',
          `Schedule "${binding.scheduleId}" does not exist`,
        );
      }
      if (scheduleRow.revision !== revision) {
        throw new ScheduleError(
          'REVISION_CONFLICT',
          `Schedule "${binding.scheduleId}" changed concurrently before arming`,
          { currentRevision: scheduleRow.revision },
        );
      }

      const bindingRow = readBindingRow(binding.id);
      if (!bindingRow || bindingRow.schedule_id !== scheduleRow.id) {
        throw new ScheduleError(
          'BINDING_NOT_FOUND',
          `Prepared binding "${binding.id}" not found for schedule "${scheduleRow.id}"`,
        );
      }
      if (bindingRow.revision !== revision) {
        throw new ScheduleError(
          'REVISION_CONFLICT',
          `Binding "${binding.id}" targets stale revision "${bindingRow.revision}"`,
          { currentRevision: scheduleRow.revision },
        );
      }
      if (bindingRow.installation_id !== binding.installationId) {
        throw new ScheduleError(
          'BINDING_MISMATCH',
          `Binding installation "${binding.installationId}" does not match recorded installation`,
        );
      }
      if (bindingRow.state !== 'prepared') {
        throw new ScheduleError(
          'BINDING_MISMATCH',
          `Binding "${binding.id}" is in state "${bindingRow.state}" and cannot be armed (expected "prepared")`,
        );
      }

      const schedule = rowToSchedule(scheduleRow);
      const hostZone = getHostZone();
      if (!sameTimeZone(schedule.zone, hostZone)) {
        throw new ScheduleError(
          'ZONE_MISMATCH',
          `Schedule zone "${schedule.zone}" does not match current host zone "${hostZone}"`,
        );
      }

      await verifyInterpretationDependencies(schedule.interpretation);

      const effectiveLauncher =
        params.launcherPath ?? binding.launcherPath ?? bindingRow.launcher_path ?? undefined;
      if (!effectiveLauncher) {
        throw new ScheduleError(
          'CRON_VERIFICATION_FAILED',
          'Launcher path is required when verifying and arming a cron binding',
        );
      }
      let cronText = params.cronTableText;
      if (cronText === undefined && options.readCrontab) {
        try {
          cronText = await options.readCrontab();
        } catch (err) {
          throw new ScheduleError(
            'CRON_VERIFICATION_FAILED',
            err instanceof Error ? err.message : 'Unable to read live user crontab before arming',
          );
        }
      }
      if (cronText === undefined) {
        throw new ScheduleError(
          'CRON_VERIFICATION_FAILED',
          'Verified user crontab contents are required before arming',
        );
      }
      let verifiedCronLine: string;
      try {
        assertCronEntryMatches(cronText, schedule, binding, effectiveLauncher);
        verifiedCronLine = renderCronLine(schedule, binding, effectiveLauncher);
      } catch (err) {
        if (err instanceof UserCronError) {
          throw new ScheduleError('CRON_VERIFICATION_FAILED', err.message);
        }
        throw err;
      }

      const nowIso = nowFn().toISOString();
      return workspace.transaction((db) => {
        const latest = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(schedule.id) as RawScheduleRow | undefined;
        if (!latest || latest.status === 'removed') {
          throw new ScheduleError('SCHEDULE_NOT_FOUND', `Schedule "${schedule.id}" was removed`);
        }
        if (latest.revision !== revision) {
          throw new ScheduleError(
            'REVISION_CONFLICT',
            `Schedule "${schedule.id}" changed concurrently before arming`,
            { currentRevision: latest.revision },
          );
        }
        db.prepare(
          `UPDATE schedule_bindings
           SET state = 'disarmed', disarmed_at = ?
           WHERE schedule_id = ? AND id != ? AND state = 'armed'`,
        ).run(nowIso, schedule.id, binding.id);
        db.prepare(
          `UPDATE schedule_bindings
           SET state = 'armed', armed_at = ?, disarmed_at = NULL,
               launcher_path = COALESCE(?, launcher_path),
               cron_line = COALESCE(?, cron_line)
           WHERE id = ?`,
        ).run(nowIso, effectiveLauncher ?? null, verifiedCronLine ?? null, binding.id);
        db.prepare(
          `UPDATE schedules
           SET status = 'armed', pause_reason = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, schedule.id);

        const armedRow = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(schedule.id) as unknown as RawScheduleRow;
        return rowToSchedule(armedRow);
      });
    },

    pause(params: SchedulesPauseParams): Schedule {
      const nowIso = nowFn().toISOString();
      return workspace.transaction((db) => {
        const existing = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(params.id) as RawScheduleRow | undefined;
        if (!existing || existing.status === 'removed') {
          throw new ScheduleError('SCHEDULE_NOT_FOUND', `Schedule "${params.id}" does not exist`);
        }
        if (existing.revision !== params.expectedRevision) {
          throw new ScheduleError(
            'REVISION_CONFLICT',
            `Schedule "${params.id}" changed concurrently before pause`,
            { currentRevision: existing.revision },
          );
        }
        const nextSeq = existing.rev_seq + 1;
        const nextRev = nextScheduleRevision(existing.id, nextSeq);
        db.prepare(
          `UPDATE schedules
           SET status = 'paused',
               pause_reason = 'user_paused',
               rev_seq = ?,
               revision = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(nextSeq, nextRev, nowIso, existing.id);
        db.prepare(
          `UPDATE schedule_bindings
           SET state = 'disarmed', disarmed_at = ?
           WHERE schedule_id = ? AND state IN ('prepared', 'armed')`,
        ).run(nowIso, existing.id);
        const updated = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(existing.id) as unknown as RawScheduleRow;
        return rowToSchedule(updated);
      });
    },

    remove(params: SchedulesRemoveParams): SchedulesRemoveResult {
      const nowIso = nowFn().toISOString();
      return workspace.transaction((db) => {
        const existing = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(params.id) as RawScheduleRow | undefined;
        if (!existing || existing.status === 'removed') {
          throw new ScheduleError('SCHEDULE_NOT_FOUND', `Schedule "${params.id}" does not exist`);
        }
        if (existing.revision !== params.expectedRevision) {
          throw new ScheduleError(
            'REVISION_CONFLICT',
            `Schedule "${params.id}" changed concurrently before removal`,
            { currentRevision: existing.revision },
          );
        }
        const activeBindingRow = db
          .prepare(
            `SELECT * FROM schedule_bindings
             WHERE schedule_id = ? AND state = 'armed'
             ORDER BY armed_at DESC LIMIT 1`,
          )
          .get(existing.id) as RawBindingRow | undefined;

        const nextSeq = existing.rev_seq + 1;
        const nextRev = nextScheduleRevision(existing.id, nextSeq);
        db.prepare(
          `UPDATE schedules
           SET status = 'removed',
               pause_reason = 'removed',
               rev_seq = ?,
               revision = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(nextSeq, nextRev, nowIso, existing.id);
        db.prepare(
          `UPDATE schedule_bindings
           SET state = 'removed', disarmed_at = COALESCE(disarmed_at, ?)
           WHERE schedule_id = ? AND state != 'removed'`,
        ).run(nowIso, existing.id);
        const updated = db
          .prepare(`SELECT * FROM schedules WHERE id = ?`)
          .get(existing.id) as unknown as RawScheduleRow;
        return {
          ok: true,
          schedule: rowToSchedule(updated),
          ...(activeBindingRow ? { disarmedBinding: rowToBinding(activeBindingRow) } : {}),
        };
      });
    },

    async trigger(_bindingId: string): Promise<SchedulesTriggerResult> {
      // Fail closed until M4B.5 wires serialized admission & isolated report execution.
      return {
        status: 'refused',
        code: 'SCHEDULE_DISPATCH_UNAVAILABLE',
        reason: 'Scheduled report dispatch is not enabled on this daemon yet',
      };
    },

    get(id: string): Schedule | undefined {
      const row = readScheduleRow(id);
      return row ? rowToSchedule(row) : undefined;
    },

    list(): Schedule[] {
      return workspace.transaction((db) => {
        const rows = db
          .prepare(`SELECT * FROM schedules WHERE status != 'removed' ORDER BY updated_at DESC, id ASC`)
          .all() as unknown as RawScheduleRow[];
        return rows.map(rowToSchedule);
      });
    },

    getBinding(bindingId: string): Binding | undefined {
      const row = readBindingRow(bindingId);
      return row ? rowToBinding(row) : undefined;
    },

    getActiveBinding(scheduleId: string): Binding | undefined {
      const row = workspace.transaction(
        (db) =>
          db
            .prepare(
              `SELECT * FROM schedule_bindings
               WHERE schedule_id = ? AND state = 'armed'
               ORDER BY armed_at DESC LIMIT 1`,
            )
            .get(scheduleId) as RawBindingRow | undefined,
      );
      return row ? rowToBinding(row) : undefined;
    },

    listBindings(scheduleId?: string): Binding[] {
      return workspace.transaction((db) => {
        const rows = scheduleId
          ? (db
              .prepare(
                `SELECT * FROM schedule_bindings WHERE schedule_id = ? ORDER BY created_at DESC`,
              )
              .all(scheduleId) as unknown as RawBindingRow[])
          : (db
              .prepare(`SELECT * FROM schedule_bindings ORDER BY created_at DESC`)
              .all() as unknown as RawBindingRow[]);
        return rows.map(rowToBinding);
      });
    },

    pauseDependentSchedulesForSkill,
    pauseSchedulesForZoneChange,

    dispose(): void {
      unsubSkillInvalidation();
    },
  };
}
