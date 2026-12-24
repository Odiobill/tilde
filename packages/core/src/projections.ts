import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CONVERSATIONS_PAGE_LIMIT,
  MAX_PAGE_ENVELOPE_BYTES,
  MAX_PAGE_LIMIT,
  type ConversationPageFilter,
  type ConversationsPageParams,
  type ConversationSummary,
  type PlanCheckPayload,
  type Stamp,
  type TaskAttentionState,
  type TaskPageFilter,
  type TaskRow,
  type TasksPageParams,
  type Window,
} from '@tilde/protocol';
import { StaleCursorError, type OpaqueTokenCodec } from './content.js';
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
  pageConversations(
    params: ConversationsPageParams,
    stamp: Stamp,
    options?: { envelopeBudgetBytes?: number },
  ): Window<ConversationSummary>;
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
      (p.status === 'interrupted' && (p.exitCode === null || p.exitCode === undefined)),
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
): TaskRow[] {
  if (plans.length === 0) {
    return [];
  }

  const allPlanIds = plans.map((p) => p.planId);
  return plans.map((plan) => {
    let state: TaskAttentionState;
    let needsAttention = false;

    if (plan.status === 'pending') {
      state = 'approval_needed';
      needsAttention = true;
    } else if (plan.status === 'awaiting_elevation') {
      state = 'auth_needed';
      needsAttention = true;
    } else if (
      plan.status === 'interrupted' &&
      (plan.exitCode === null || plan.exitCode === undefined)
    ) {
      state = 'outcome_unknown';
      needsAttention = true;
    } else if (plan.status === 'running') {
      state = 'running';
    } else if (plan.status === 'failed') {
      state = 'failed';
    } else if (plan.status === 'skipped') {
      state = 'completed_with_warnings';
    } else {
      state = 'completed';
    }

    return {
      taskKey: `${summary.id}:plan:${plan.planId}`,
      conversationId: summary.id,
      title: summary.title,
      state,
      needsAttention,
      activePlanId: plan.planId,
      planIds: allPlanIds,
      ...(plan.outcomeState ? { outcomeState: plan.outcomeState } : {}),
      ...(plan.writerState ? { writerState: plan.writerState } : {}),
      startedAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      ...(plan.completedAt ? { completedAt: plan.completedAt } : {}),
      latestEvent: plan.summary,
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
  const existing = db
    .prepare('SELECT pinned_at, archived_at FROM conversation_projections WHERE conversation_id = ?')
    .get(summary.id) as { pinned_at?: string | null; archived_at?: string | null } | undefined;

  const rev = `conv:${summary.id}:${crypto
    .createHash('sha256')
    .update(JSON.stringify(summary))
    .digest('hex')
    .slice(0, 12)}`;

  db.prepare(
    `INSERT OR REPLACE INTO conversation_projections (
      conversation_id, numeric_id, title, status, provider_id, model_id,
      created_at, updated_at, last_message_preview, pinned_at, archived_at,
      needs_attention, is_active, revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    summary.id,
    numericConvId(summary.id),
    summary.title,
    summary.status,
    summary.providerId ?? null,
    summary.modelId ?? null,
    summary.createdAt,
    summary.updatedAt,
    summary.lastMessagePreview ?? null,
    existing?.pinned_at ?? null,
    existing?.archived_at ?? null,
    needsAttention ? 1 : 0,
    isActive ? 1 : 0,
    rev,
  );

  // Reconcile every plan row for this conversation so settled plans clear attention immediately
  // and orphaned plan rows are removed.
  const planTasks = deriveTasksFromPlans(summary, plans);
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
  db.prepare(
    `INSERT OR REPLACE INTO task_projections (
      task_key, conversation_id, submission_id, title, state,
      needs_attention, is_active, active_plan_id, plan_ids_json,
      outcome_state, writer_state, started_at, updated_at, completed_at, latest_event
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

    pageConversations(
      params: ConversationsPageParams,
      stamp: Stamp,
      options?: { envelopeBudgetBytes?: number },
    ): Window<ConversationSummary> {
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
        afterUpdatedAt = decoded.lastUpdatedAt;
        afterNumericId = decoded.lastNumericId;
      }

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
            `(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(last_message_preview, '')) LIKE ? ESCAPE '\\')`,
          );
          const escaped = `%${queryText.replace(/[\\%_]/g, '\\$&')}%`;
          bindings.push(escaped, escaped);
        }

        if (afterUpdatedAt !== undefined && afterNumericId !== undefined) {
          clauses.push('(updated_at < ? OR (updated_at = ? AND numeric_id < ?))');
          bindings.push(afterUpdatedAt, afterUpdatedAt, afterNumericId);
        }

        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const sql = `
          SELECT conversation_id, numeric_id, title, status, provider_id, model_id,
                 created_at, updated_at, last_message_preview
          FROM conversation_projections
          ${whereSql}
          ORDER BY updated_at DESC, numeric_id DESC
          LIMIT ?
        `;
        return db.prepare(sql).all(...bindings, limit + 1) as Array<{
          conversation_id: string;
          numeric_id: number;
          title: string;
          status: ConversationSummary['status'];
          provider_id: string | null;
          model_id: string | null;
          created_at: string;
          updated_at: string;
          last_message_preview: string | null;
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
      const items: ConversationSummary[] = [];
      let truncatedByBytes = false;

      for (const r of candidateRows) {
        const item: ConversationSummary = {
          id: r.conversation_id,
          title: r.title,
          status: r.status,
          ...(r.provider_id !== null ? { providerId: r.provider_id } : {}),
          ...(r.model_id !== null ? { modelId: r.model_id } : {}),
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
        usedBytes += itemBytes;
      }

      const lastItem = items[items.length - 1];
      const later =
        lastItem && (hasMoreRaw || truncatedByBytes)
          ? codec.sign<ConversationsCursorPayload>({
              kind: 'conversations_cursor',
              filter,
              query: queryText,
              generation: gen,
              lastUpdatedAt: lastItem.updatedAt,
              lastNumericId: numericConvId(lastItem.id),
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
                 outcome_state, writer_state, started_at, updated_at, completed_at, latest_event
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
          db.exec('DELETE FROM conversation_projections; DELETE FROM task_projections;');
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
