import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CONVERSATIONS_PAGE_LIMIT,
  MAX_PAGE_ENVELOPE_BYTES,
  MAX_PAGE_LIMIT,
  type ConversationPageFilter,
  type ConversationRow,
  type ConversationsPageParams,
  type ConversationSummary,
  type PlanCheckPayload,
  type PlanOutcomeCertainty,
  type PlanWriterState,
  type Stamp,
  type TaskAttentionState,
  type TaskPageFilter,
  type TaskRow,
  type TasksPageParams,
  type Window,
} from '@tilde/protocol';
import { StaleCursorError, type OpaqueTokenCodec } from './content.js';
import { initialPreferenceRevision } from './preferences.js';
import { deriveTask } from './task-evidence.js';
import type { WorkspaceStore } from './workspace.js';

const PROJECTION_CHECKPOINT_NAME = 'workspace_projections';
const PROJECTION_GEN_REVISION_KEY = 'projections.generation';
const ENVELOPE_OVERHEAD_RESERVE_BYTES = 1024;

interface ConversationsCursorPayload {
  kind: 'conversations_cursor';
  epoch: string;
  filter: ConversationPageFilter;
  query: string;
  generation: string;
  lastBucket: number;
  lastSortTs: string;
  lastUpdatedAt: string;
  lastNumericId: number;
  exp: number;
}

interface TasksCursorPayload {
  kind: 'tasks_cursor';
  epoch: string;
  filter: TaskPageFilter;
  generation: string;
  lastUpdatedAt: string;
  lastTaskKey: string;
  exp: number;
}

export interface BackfillBatchItem {
  summary: ConversationSummary;
  plans: readonly PlanCheckPayload[];
}

export interface BackfillOptions {
  batchSize?: number;
  abortAfterBatches?: number;
  maxBatches?: number;
}

export interface WorkspaceProjector {
  readonly indexing: boolean;
  generation(): string;
  upsertConversation(summary: ConversationSummary, plans: readonly PlanCheckPayload[]): void;
  upsertTask(task: TaskRow): void;
  getTaskByKey(taskKey: string): TaskRow | undefined;
  pageConversations(
    params: ConversationsPageParams,
    stamp: Stamp,
    options?: { envelopeBudgetBytes?: number },
  ): Window<ConversationRow>;
  pageTasks(
    params: TasksPageParams,
    stamp: Stamp,
    options?: { envelopeBudgetBytes?: number },
  ): Window<TaskRow>;
  backfill(
    fetchBatch: (
      cursor: string | undefined,
      limit: number,
    ) => Promise<{ items: BackfillBatchItem[]; nextCursor?: string }>,
    options?: BackfillOptions & { reset?: boolean },
  ): Promise<{ processed: number }>;
}

function numericConvId(conversationId: string): number {
  const n = Number(conversationId);
  return Number.isSafeInteger(n) ? n : 0;
}

function deriveConversationFlags(
  summary: ConversationSummary,
  plans: readonly PlanCheckPayload[],
): { needsAttention: boolean; isActive: boolean } {
  const hasAttentionPlan = plans.some(
    (p) =>
      p.status === 'pending' ||
      p.status === 'awaiting_elevation' ||
      (p.status === 'interrupted' &&
        p.outcomeState !== 'known' &&
        p.lateExitCode === undefined &&
        (p.exitCode === null || p.exitCode === undefined)),
  );
  const needsAttention =
    summary.status === 'awaiting_plan' ||
    summary.status === 'awaiting_elevation' ||
    hasAttentionPlan;
  const isActive =
    needsAttention ||
    summary.status === 'running' ||
    plans.some((p) => p.status === 'running');
  return { needsAttention, isActive };
}

export function deriveTasksFromPlans(
  summary: ConversationSummary,
  plans: readonly PlanCheckPayload[],
  acknowledgedByKey?: ReadonlyMap<string, string>,
): TaskRow[] {
  if (plans.length === 0) {
    return [];
  }

  return plans.map((plan) => {
    const submissionId = `plan:${plan.planId}`;
    const taskKey = `${summary.id}:${submissionId}`;
    const acknowledgedAt = acknowledgedByKey?.get(taskKey);
    const row = deriveTask({
      conversationId: summary.id,
      submissionId,
      title: summary.title,
      submissionState:
        plan.status === 'running'
          ? 'running'
          : plan.status === 'failed'
            ? 'failed'
            : plan.status === 'interrupted'
              ? 'interrupted'
              : 'completed',
      plans: [plan],
      acknowledgedAt,
      startedAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      completedAt: plan.completedAt,
      latestEvent: plan.summary,
      error: plan.error,
    });
    return {
      ...row,
      planIds: plans.map((p) => p.planId),
    };
  });
}

export function deriveTaskFromPlans(
  summary: ConversationSummary,
  plans: readonly PlanCheckPayload[],
): TaskRow | undefined {
  const all = deriveTasksFromPlans(summary, plans);
  if (all.length === 0) return undefined;
  return (
    all.findLast((t) => t.state === 'approval_needed') ??
    all.findLast((t) => t.state === 'auth_needed') ??
    all.findLast((t) => t.state === 'outcome_unknown') ??
    all.findLast((t) => t.state === 'running') ??
    all[all.length - 1]
  );
}

function isTaskActiveState(state: TaskAttentionState): boolean {
  return (
    state === 'queued' ||
    state === 'running' ||
    state === 'approval_needed' ||
    state === 'auth_needed' ||
    state === 'cancelling'
  );
}

function bumpGenerationTx(db: DatabaseSync): string {
  const next = `gen:${crypto.randomUUID().slice(0, 12)}`;
  db.prepare('INSERT OR REPLACE INTO revisions (key, revision, updated_at) VALUES (?, ?, ?)').run(
    PROJECTION_GEN_REVISION_KEY,
    next,
    new Date().toISOString(),
  );
  return next;
}

function upsertConversationRowTx(
  db: DatabaseSync,
  summary: ConversationSummary,
  plans: readonly PlanCheckPayload[],
): void {
  const { needsAttention, isActive } = deriveConversationFlags(summary, plans);
  const pref = db
    .prepare(
      `SELECT explicit_title, pending_title, pinned_at, archived_at, revision
       FROM conversation_preferences
       WHERE conversation_id = ?`,
    )
    .get(summary.id) as
    | {
        explicit_title: string | null;
        pending_title: string | null;
        pinned_at: string | null;
        archived_at: string | null;
        revision: string;
      }
    | undefined;

  const effectiveTitle = pref?.pending_title ?? pref?.explicit_title ?? summary.title;
  const pinnedAt = pref?.pinned_at ?? summary.pinnedAt ?? null;
  const archivedAt = pref?.archived_at ?? summary.archivedAt ?? null;
  const rev = pref?.revision ?? summary.revision ?? initialPreferenceRevision(summary.id);
  const searchText = `${effectiveTitle}\n${summary.lastMessagePreview ?? ''}`.toLowerCase();

  db.prepare(
    `INSERT OR REPLACE INTO conversation_projections (
      conversation_id, numeric_id, title, status, provider_id, model_id,
      created_at, updated_at, last_message_preview, pinned_at, archived_at,
      needs_attention, is_active, revision, search_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    summary.id,
    numericConvId(summary.id),
    effectiveTitle,
    summary.status,
    summary.providerId ?? null,
    summary.modelId ?? null,
    summary.createdAt,
    summary.updatedAt,
    summary.lastMessagePreview ?? null,
    pinnedAt,
    archivedAt,
    needsAttention ? 1 : 0,
    isActive ? 1 : 0,
    rev,
    searchText,
  );

  // Reconcile every plan row for this conversation so settled plans clear attention immediately
  // and orphaned plan rows are removed while preserving durable acknowledgements across reindex.
  const ackRows = db
    .prepare('SELECT task_key, acknowledged_at FROM task_acknowledgements WHERE conversation_id = ?')
    .all(summary.id) as Array<{ task_key: string; acknowledged_at: string }>;
  const ackMap = new Map(ackRows.map((r) => [r.task_key, r.acknowledged_at]));

  const planTasks = deriveTasksFromPlans(summary, plans, ackMap);
  const activeKeys = new Set(planTasks.map((t) => t.taskKey));
  const existingPlanRows = db
    .prepare('SELECT task_key FROM task_projections WHERE conversation_id = ? AND task_key LIKE ?')
    .all(summary.id, `${summary.id}:plan:%`) as Array<{ task_key: string }>;
  for (const row of existingPlanRows) {
    if (!activeKeys.has(row.task_key)) {
      db.prepare('DELETE FROM task_projections WHERE task_key = ?').run(row.task_key);
    }
  }
  for (const planTask of planTasks) {
    upsertTaskRowTx(db, planTask);
  }
}

function upsertTaskRowTx(db: DatabaseSync, task: TaskRow): void {
  const detail = {
    ...(task.outcome !== undefined ? { outcome: task.outcome } : {}),
    ...(task.commandExit !== undefined ? { commandExit: task.commandExit } : {}),
    ...(task.queuedCount !== undefined ? { queuedCount: task.queuedCount } : {}),
    ...(task.acknowledgedAt !== undefined ? { acknowledgedAt: task.acknowledgedAt } : {}),
    ...(task.revision !== undefined ? { revision: task.revision } : {}),
    ...(task.reason !== undefined ? { reason: task.reason } : {}),
    ...(task.actions !== undefined ? { actions: task.actions } : {}),
  };
  db.prepare(
    `INSERT OR REPLACE INTO task_projections (
      task_key, conversation_id, submission_id, title, state,
      needs_attention, is_active, active_plan_id, plan_ids_json,
      outcome_state, writer_state, started_at, updated_at, completed_at, latest_event, detail_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    task.taskKey,
    task.conversationId,
    task.submissionId ?? null,
    task.title,
    task.state,
    task.needsAttention ? 1 : 0,
    isTaskActiveState(task.state) ? 1 : 0,
    task.activePlanId ?? null,
    JSON.stringify(task.planIds),
    task.outcomeState ?? null,
    task.writerState ?? null,
    task.startedAt ?? null,
    task.updatedAt,
    task.completedAt ?? null,
    task.latestEvent ?? null,
    Object.keys(detail).length > 0 ? JSON.stringify(detail) : null,
  );
}

/**
 * Creates a derived workspace projector backed by `WorkspaceStore`.
 * Projections can be discarded and rebuilt from Pi Durable + PlanStore without executing work.
 */
export function createWorkspaceProjector(
  workspace: WorkspaceStore,
  codec: OpaqueTokenCodec,
): WorkspaceProjector {
  const ensureGeneration = (): string => {
    const existing = workspace.getRevision(PROJECTION_GEN_REVISION_KEY);
    if (existing) {
      return existing;
    }
    return workspace.transaction((db) => bumpGenerationTx(db));
  };

  ensureGeneration();

  const isIndexing = (): boolean => {
    const cp = workspace.getCheckpoint(PROJECTION_CHECKPOINT_NAME);
    return cp?.status === 'in_progress';
  };

  return {
    get indexing(): boolean {
      return isIndexing();
    },

    generation(): string {
      return ensureGeneration();
    },

    upsertConversation(summary: ConversationSummary, plans: readonly PlanCheckPayload[]): void {
      workspace.transaction((db) => {
        upsertConversationRowTx(db, summary, plans);
      });
    },

    upsertTask(task: TaskRow): void {
      workspace.transaction((db) => {
        upsertTaskRowTx(db, task);
      });
    },

    getTaskByKey(taskKey: string): TaskRow | undefined {
      const r = workspace.transaction((db) => {
        return db
          .prepare(
            `SELECT task_key, conversation_id, submission_id, title, state, needs_attention,
                    active_plan_id, plan_ids_json, outcome_state, writer_state,
                    started_at, updated_at, completed_at, latest_event, detail_json
             FROM task_projections
             WHERE task_key = ?`,
          )
          .get(taskKey) as
          | {
              task_key: string;
              conversation_id: string;
              submission_id: string | null;
              title: string;
              state: TaskAttentionState;
              needs_attention: number;
              active_plan_id: string | null;
              plan_ids_json: string;
              outcome_state: PlanOutcomeCertainty | null;
              writer_state: PlanWriterState | null;
              started_at: string | null;
              updated_at: string;
              completed_at: string | null;
              latest_event: string | null;
              detail_json: string | null;
            }
          | undefined;
      });
      if (!r) return undefined;
      let planIds: string[] = [];
      try {
        const parsed = JSON.parse(r.plan_ids_json);
        if (Array.isArray(parsed)) {
          planIds = parsed.filter((x): x is string => typeof x === 'string');
        }
      } catch {
        planIds = [];
      }
      let detail: Partial<TaskRow> = {};
      if (r.detail_json) {
        try {
          const parsed = JSON.parse(r.detail_json);
          if (typeof parsed === 'object' && parsed !== null) {
            detail = parsed as Partial<TaskRow>;
          }
        } catch {
          detail = {};
        }
      }
      return {
        taskKey: r.task_key,
        conversationId: r.conversation_id,
        ...(r.submission_id !== null ? { submissionId: r.submission_id } : {}),
        title: r.title,
        state: r.state,
        needsAttention: r.needs_attention === 1,
        ...(r.active_plan_id !== null ? { activePlanId: r.active_plan_id } : {}),
        planIds,
        ...(r.outcome_state !== null ? { outcomeState: r.outcome_state } : {}),
        ...(r.writer_state !== null ? { writerState: r.writer_state } : {}),
        ...(detail.outcome !== undefined ? { outcome: detail.outcome } : {}),
        ...(detail.commandExit !== undefined ? { commandExit: detail.commandExit } : {}),
        ...(detail.queuedCount !== undefined ? { queuedCount: detail.queuedCount } : {}),
        ...(detail.acknowledgedAt !== undefined ? { acknowledgedAt: detail.acknowledgedAt } : {}),
        ...(detail.revision !== undefined ? { revision: detail.revision } : {}),
        ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
        ...(detail.actions !== undefined ? { actions: detail.actions } : {}),
        ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
        updatedAt: r.updated_at,
        ...(r.completed_at !== null ? { completedAt: r.completed_at } : {}),
        ...(r.latest_event !== null ? { latestEvent: r.latest_event } : {}),
      };
    },

    pageConversations(
      params: ConversationsPageParams,
      stamp: Stamp,
      options?: { envelopeBudgetBytes?: number },
    ): Window<ConversationRow> {
      const filter: ConversationPageFilter = params.filter ?? 'all';
      const queryText = (params.query ?? '').trim().toLowerCase();
      const requestedLimit = params.limit ?? DEFAULT_CONVERSATIONS_PAGE_LIMIT;
      if (!Number.isInteger(requestedLimit) || requestedLimit <= 0) {
        throw new RangeError(`limit must be a positive integer, got ${requestedLimit}`);
      }
      const limit = Math.min(requestedLimit, MAX_PAGE_LIMIT);
      const budgetBytes = Math.min(
        options?.envelopeBudgetBytes ?? MAX_PAGE_ENVELOPE_BYTES - ENVELOPE_OVERHEAD_RESERVE_BYTES,
        MAX_PAGE_ENVELOPE_BYTES - 256,
      );

      const gen = ensureGeneration();
      let afterBucket: number | undefined;
      let afterSortTs: string | undefined;
      let afterUpdatedAt: string | undefined;
      let afterNumericId: number | undefined;

      if (params.cursor !== undefined) {
        const decoded = codec.verify<ConversationsCursorPayload>(
          params.cursor,
          'conversations_cursor',
          (msg) => new StaleCursorError(msg),
        );
        if (
          decoded.filter !== filter ||
          decoded.query !== queryText ||
          decoded.generation !== gen
        ) {
          throw new StaleCursorError('Conversation page cursor is stale or mismatched');
        }
        afterBucket = decoded.lastBucket;
        afterSortTs = decoded.lastSortTs;
        afterUpdatedAt = decoded.lastUpdatedAt;
        afterNumericId = decoded.lastNumericId;
      }

      const bucketExpr =
        filter === 'all'
          ? `CASE
               WHEN needs_attention = 1 THEN 0
               WHEN is_active = 1 THEN 1
               WHEN pinned_at IS NOT NULL THEN 2
               ELSE 3
             END`
          : filter === 'active'
            ? `CASE WHEN needs_attention = 1 THEN 0 ELSE 1 END`
            : '0';

      const sortTsExpr =
        filter === 'all'
          ? `CASE
               WHEN needs_attention = 0 AND is_active = 0 AND pinned_at IS NOT NULL THEN pinned_at
               ELSE updated_at
             END`
          : filter === 'pinned'
            ? 'pinned_at'
            : 'updated_at';

      const rows = workspace.transaction((db) => {
        const clauses: string[] = [];
        const bindings: Array<string | number> = [];

        if (filter === 'archived') {
          clauses.push('archived_at IS NOT NULL');
        } else {
          clauses.push('archived_at IS NULL');
          if (filter === 'active') {
            clauses.push('is_active = 1');
          } else if (filter === 'attention') {
            clauses.push('needs_attention = 1');
          } else if (filter === 'pinned') {
            clauses.push('pinned_at IS NOT NULL');
          }
        }

        if (queryText.length > 0) {
          clauses.push(
            `COALESCE(search_text, LOWER(title) || char(10) || LOWER(COALESCE(last_message_preview, ''))) LIKE ? ESCAPE '\\'`,
          );
          const escaped = `%${queryText.replace(/[\\%_]/g, '\\$&')}%`;
          bindings.push(escaped);
        }

        const keysetClauses: string[] = [];
        const keysetBindings: Array<string | number> = [];
        if (
          afterBucket !== undefined &&
          afterSortTs !== undefined &&
          afterUpdatedAt !== undefined &&
          afterNumericId !== undefined
        ) {
          keysetClauses.push(
            `(sort_bucket > ?
              OR (sort_bucket = ? AND sort_ts < ?)
              OR (sort_bucket = ? AND sort_ts = ? AND updated_at < ?)
              OR (sort_bucket = ? AND sort_ts = ? AND updated_at = ? AND numeric_id < ?))`,
          );
          keysetBindings.push(
            afterBucket,
            afterBucket,
            afterSortTs,
            afterBucket,
            afterSortTs,
            afterUpdatedAt,
            afterBucket,
            afterSortTs,
            afterUpdatedAt,
            afterNumericId,
          );
        }

        const baseWhereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const keysetWhereSql =
          keysetClauses.length > 0 ? `WHERE ${keysetClauses.join(' AND ')}` : '';
        const sql = `
          WITH ranked AS (
            SELECT conversation_id, numeric_id, title, status, provider_id, model_id,
                   created_at, updated_at, last_message_preview, pinned_at, archived_at,
                   revision,
                   ${bucketExpr} AS sort_bucket,
                   ${sortTsExpr} AS sort_ts
            FROM conversation_projections
            ${baseWhereSql}
          )
          SELECT conversation_id, numeric_id, title, status, provider_id, model_id,
                 created_at, updated_at, last_message_preview, pinned_at, archived_at,
                 revision, sort_bucket, sort_ts
          FROM ranked
          ${keysetWhereSql}
          ORDER BY sort_bucket ASC, sort_ts DESC, updated_at DESC, numeric_id DESC
          LIMIT ?
        `;
        return db.prepare(sql).all(...bindings, ...keysetBindings, limit + 1) as Array<{
          conversation_id: string;
          numeric_id: number;
          title: string;
          status: ConversationSummary['status'];
          provider_id: string | null;
          model_id: string | null;
          created_at: string;
          updated_at: string;
          last_message_preview: string | null;
          pinned_at: string | null;
          archived_at: string | null;
          revision: string;
          sort_bucket: number;
          sort_ts: string;
        }>;
      });

      const hasMoreRaw = rows.length > limit;
      const candidateRows = hasMoreRaw ? rows.slice(0, limit) : rows;
      const indexing = isIndexing();
      const baseBytes = Buffer.byteLength(
        JSON.stringify({
          items: [],
          later: 'x'.repeat(280),
          revision: gen,
          stamp,
          indexing,
        }),
        'utf8',
      );
      let usedBytes = baseBytes;
      const items: ConversationRow[] = [];
      let lastMeta: { bucket: number; sortTs: string; updatedAt: string; numericId: number } | undefined;
      let truncatedByBytes = false;

      for (const r of candidateRows) {
        const item: ConversationRow = {
          id: r.conversation_id,
          title: r.title,
          status: r.status,
          revision: r.revision,
          ...(r.provider_id !== null ? { providerId: r.provider_id } : {}),
          ...(r.model_id !== null ? { modelId: r.model_id } : {}),
          ...(r.pinned_at !== null ? { pinnedAt: r.pinned_at } : {}),
          ...(r.archived_at !== null ? { archivedAt: r.archived_at } : {}),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          ...(r.last_message_preview !== null
            ? { lastMessagePreview: r.last_message_preview }
            : {}),
        };
        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
        if (items.length > 0 && usedBytes + itemBytes > budgetBytes) {
          truncatedByBytes = true;
          break;
        }
        items.push(item);
        lastMeta = {
          bucket: r.sort_bucket,
          sortTs: r.sort_ts,
          updatedAt: r.updated_at,
          numericId: r.numeric_id,
        };
        usedBytes += itemBytes;
      }

      const later =
        lastMeta && (hasMoreRaw || truncatedByBytes)
          ? codec.sign<ConversationsCursorPayload>({
              kind: 'conversations_cursor',
              filter,
              query: queryText,
              generation: gen,
              lastBucket: lastMeta.bucket,
              lastSortTs: lastMeta.sortTs,
              lastUpdatedAt: lastMeta.updatedAt,
              lastNumericId: lastMeta.numericId,
            })
          : undefined;

      return {
        items,
        ...(later !== undefined ? { later } : {}),
        revision: gen,
        stamp,
        ...(indexing ? { indexing: true } : {}),
      };
    },

    pageTasks(
      params: TasksPageParams,
      stamp: Stamp,
      options?: { envelopeBudgetBytes?: number },
    ): Window<TaskRow> {
      const filter: TaskPageFilter = params.filter ?? 'all';
      const requestedLimit = params.limit ?? DEFAULT_CONVERSATIONS_PAGE_LIMIT;
      if (!Number.isInteger(requestedLimit) || requestedLimit <= 0) {
        throw new RangeError(`limit must be a positive integer, got ${requestedLimit}`);
      }
      const limit = Math.min(requestedLimit, MAX_PAGE_LIMIT);
      const budgetBytes = Math.min(
        options?.envelopeBudgetBytes ?? MAX_PAGE_ENVELOPE_BYTES - ENVELOPE_OVERHEAD_RESERVE_BYTES,
        MAX_PAGE_ENVELOPE_BYTES - 256,
      );

      const gen = ensureGeneration();
      let afterUpdatedAt: string | undefined;
      let afterTaskKey: string | undefined;

      if (params.cursor !== undefined) {
        const decoded = codec.verify<TasksCursorPayload>(
          params.cursor,
          'tasks_cursor',
          (msg) => new StaleCursorError(msg),
        );
        if (decoded.filter !== filter || decoded.generation !== gen) {
          throw new StaleCursorError('Task page cursor is stale or mismatched');
        }
        afterUpdatedAt = decoded.lastUpdatedAt;
        afterTaskKey = decoded.lastTaskKey;
      }

      const rows = workspace.transaction((db) => {
        const clauses: string[] = [];
        const bindings: Array<string | number> = [];

        if (filter === 'active') {
          clauses.push('is_active = 1');
        } else if (filter === 'attention') {
          clauses.push('needs_attention = 1');
        } else if (filter === 'recent') {
          clauses.push('is_active = 0');
        }

        if (afterUpdatedAt !== undefined && afterTaskKey !== undefined) {
          clauses.push('(updated_at < ? OR (updated_at = ? AND task_key < ?))');
          bindings.push(afterUpdatedAt, afterUpdatedAt, afterTaskKey);
        }

        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const sql = `
          SELECT task_key, conversation_id, submission_id, title, state,
                 needs_attention, active_plan_id, plan_ids_json,
                 outcome_state, writer_state, started_at, updated_at, completed_at, latest_event, detail_json
          FROM task_projections
          ${whereSql}
          ORDER BY updated_at DESC, task_key DESC
          LIMIT ?
        `;
        return db.prepare(sql).all(...bindings, limit + 1) as Array<{
          task_key: string;
          conversation_id: string;
          submission_id: string | null;
          title: string;
          state: TaskAttentionState;
          needs_attention: number;
          active_plan_id: string | null;
          plan_ids_json: string;
          outcome_state: TaskRow['outcomeState'] | null;
          writer_state: TaskRow['writerState'] | null;
          started_at: string | null;
          updated_at: string;
          completed_at: string | null;
          latest_event: string | null;
          detail_json: string | null;
        }>;
      });

      const hasMoreRaw = rows.length > limit;
      const candidateRows = hasMoreRaw ? rows.slice(0, limit) : rows;
      const indexing = isIndexing();
      const baseBytes = Buffer.byteLength(
        JSON.stringify({
          items: [],
          later: 'x'.repeat(240),
          revision: gen,
          stamp,
          indexing,
        }),
        'utf8',
      );
      let usedBytes = baseBytes;
      const items: TaskRow[] = [];
      let truncatedByBytes = false;

      for (const r of candidateRows) {
        let planIds: string[] = [];
        try {
          const parsed = JSON.parse(r.plan_ids_json);
          if (Array.isArray(parsed)) {
            planIds = parsed.filter((x): x is string => typeof x === 'string');
          }
        } catch {
          planIds = [];
        }
        let detail: Partial<TaskRow> = {};
        if (r.detail_json) {
          try {
            const parsed = JSON.parse(r.detail_json);
            if (typeof parsed === 'object' && parsed !== null) {
              detail = parsed as Partial<TaskRow>;
            }
          } catch {
            detail = {};
          }
        }
        const item: TaskRow = {
          taskKey: r.task_key,
          conversationId: r.conversation_id,
          ...(r.submission_id !== null ? { submissionId: r.submission_id } : {}),
          title: r.title,
          state: r.state,
          needsAttention: r.needs_attention === 1,
          ...(r.active_plan_id !== null ? { activePlanId: r.active_plan_id } : {}),
          planIds,
          ...(r.outcome_state !== null ? { outcomeState: r.outcome_state } : {}),
          ...(r.writer_state !== null ? { writerState: r.writer_state } : {}),
          ...(detail.outcome !== undefined ? { outcome: detail.outcome } : {}),
          ...(detail.commandExit !== undefined ? { commandExit: detail.commandExit } : {}),
          ...(detail.queuedCount !== undefined ? { queuedCount: detail.queuedCount } : {}),
          ...(detail.acknowledgedAt !== undefined ? { acknowledgedAt: detail.acknowledgedAt } : {}),
          ...(detail.revision !== undefined ? { revision: detail.revision } : {}),
          ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
          ...(detail.actions !== undefined ? { actions: detail.actions } : {}),
          ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
          updatedAt: r.updated_at,
          ...(r.completed_at !== null ? { completedAt: r.completed_at } : {}),
          ...(r.latest_event !== null ? { latestEvent: r.latest_event } : {}),
        };
        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
        if (items.length > 0 && usedBytes + itemBytes > budgetBytes) {
          truncatedByBytes = true;
          break;
        }
        items.push(item);
        usedBytes += itemBytes;
      }

      const lastItem = items[items.length - 1];
      const later =
        lastItem && (hasMoreRaw || truncatedByBytes)
          ? codec.sign<TasksCursorPayload>({
              kind: 'tasks_cursor',
              filter,
              generation: gen,
              lastUpdatedAt: lastItem.updatedAt,
              lastTaskKey: lastItem.taskKey,
            })
          : undefined;

      return {
        items,
        ...(later !== undefined ? { later } : {}),
        revision: gen,
        stamp,
        ...(indexing ? { indexing: true } : {}),
      };
    },

    async backfill(
      fetchBatch: (
        cursor: string | undefined,
        limit: number,
      ) => Promise<{ items: BackfillBatchItem[]; nextCursor?: string }>,
      options?: BackfillOptions & { reset?: boolean },
    ): Promise<{ processed: number }> {
      const batchSize = Math.min(Math.max(1, options?.batchSize ?? 25), 100);
      const maxBatches = options?.maxBatches;

      if (options?.reset) {
        workspace.transaction((db) => {
          db.exec(
            `DELETE FROM conversation_projections; DELETE FROM task_projections WHERE conversation_id NOT LIKE 'schedule:%';`,
          );
          db.prepare(
            'INSERT OR REPLACE INTO backfill_checkpoints (name, cursor, status, updated_at) VALUES (?, ?, ?, ?)',
          ).run(PROJECTION_CHECKPOINT_NAME, null, 'in_progress', new Date().toISOString());
          bumpGenerationTx(db);
        });
      }

      const startCp = workspace.getCheckpoint(PROJECTION_CHECKPOINT_NAME);
      let cursor = startCp?.status === 'in_progress' ? startCp.cursor : undefined;
      let processed = 0;
      let batches = 0;

      while (true) {
        const batch = await fetchBatch(cursor, batchSize);
        const now = new Date().toISOString();
        workspace.transaction((db) => {
          for (const entry of batch.items) {
            upsertConversationRowTx(db, entry.summary, entry.plans);
          }
          db.prepare(
            'INSERT OR REPLACE INTO backfill_checkpoints (name, cursor, status, updated_at) VALUES (?, ?, ?, ?)',
          ).run(
            PROJECTION_CHECKPOINT_NAME,
            batch.nextCursor ?? null,
            batch.nextCursor ? 'in_progress' : 'complete',
            now,
          );
        });

        processed += batch.items.length;
        batches += 1;
        cursor = batch.nextCursor;

        if (!cursor) {
          break;
        }
        if (options?.abortAfterBatches !== undefined && batches >= options.abortAfterBatches) {
          throw new Error('BACKFILL_INTERRUPTED: simulated backfill interruption');
        }
        if (maxBatches !== undefined && batches >= maxBatches) {
          break;
        }
      }

      return { processed };
    },
  };
}
