import crypto from 'node:crypto';
import type {
  PlanCheckPayload,
  PlanOutcomeCertainty,
  PlanWriterState,
  Revision,
  TaskActionDescriptor,
  TaskAttentionState,
  TaskRow,
} from '@tilde/protocol';
import { RevisionConflictError } from './preferences.js';
import type { WorkspaceStore } from './workspace.js';

export type TaskSubmissionState =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface TaskEvidence {
  conversationId: string;
  submissionId: string;
  title: string;
  submissionState?: TaskSubmissionState;
  plans: readonly PlanCheckPayload[];
  queuedCount?: number;
  acknowledgedAt?: string;
  startedAt?: string;
  updatedAt: string;
  completedAt?: string;
  latestEvent?: string;
  error?: string;
}

export class TaskNotFoundError extends Error {
  readonly code = 'TASK_NOT_FOUND';

  constructor(conversationId: string, submissionId: string) {
    super(`TASK_NOT_FOUND: task "${conversationId}:${submissionId}" does not exist`);
    this.name = 'TaskNotFoundError';
  }
}

export interface TaskAcknowledgementRecord {
  taskKey: string;
  conversationId: string;
  submissionId: string;
  acknowledgedAt: string;
  revision: Revision;
}

export interface TaskAcknowledgementStore {
  get(conversationId: string, submissionId: string): TaskAcknowledgementRecord | undefined;
  getByTaskKey(taskKey: string): TaskAcknowledgementRecord | undefined;
  acknowledge(
    taskKey: string,
    conversationId: string,
    submissionId: string,
    currentTaskRevision: Revision,
    expectedRevision: Revision,
  ): TaskAcknowledgementRecord;
}

function computeTaskRevision(parts: Record<string, unknown>): Revision {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 14);
  return `task:${hash}`;
}

function extractCommandExit(plans: readonly PlanCheckPayload[]): number | null | undefined {
  for (let i = plans.length - 1; i >= 0; i--) {
    const p = plans[i]!;
    if (p.lateExitCode !== undefined) {
      return p.lateExitCode;
    }
    if (p.exitCode !== undefined && p.exitCode !== null) {
      return p.exitCode;
    }
  }
  return undefined;
}

function isUnresolvedUnknownPlan(plan: PlanCheckPayload): boolean {
  if (plan.status !== 'interrupted') {
    return false;
  }
  if (plan.outcomeState === 'known' || plan.lateExitCode !== undefined) {
    return false;
  }
  return (
    plan.outcomeState === 'unknown' ||
    plan.exitCode === null ||
    plan.exitCode === undefined
  );
}

export function isEligibleForSkillOffer(
  task: TaskRow,
  options?: {
    verifiedEvidenceIds?: readonly string[];
    confirmed?: boolean;
    scheduled?: boolean;
  },
): boolean {
  if (options?.scheduled) {
    return false;
  }
  if (task.state !== 'completed') {
    return false;
  }
  if (task.outcomeState !== 'known') {
    return false;
  }
  const hasVerifiedEvidence =
    Array.isArray(options?.verifiedEvidenceIds) && options.verifiedEvidenceIds.length > 0;
  return Boolean(options?.confirmed || hasVerifiedEvidence);
}

/**
 * Shared authoritative reducer implementing Design §5.2's task state table.
 * Recovery and unresolved external effects strictly outrank assistant replies or cancellations.
 */
export function deriveTask(evidence: TaskEvidence): TaskRow {
  const taskKey = `${evidence.conversationId}:${evidence.submissionId}`;
  const plans = evidence.plans;
  const planIds = plans.map((p) => p.planId);
  const commandExit = extractCommandExit(plans);
  const queuedCount = evidence.queuedCount ?? 0;

  const pendingPlan = plans.findLast((p) => p.status === 'pending');
  const authPlan = plans.findLast((p) => p.status === 'awaiting_elevation');
  const runningPlan = plans.findLast((p) => p.status === 'running');
  const unknownPlan = plans.findLast(isUnresolvedUnknownPlan);
  const failedPlan = plans.findLast((p) => p.status === 'failed');
  const skippedPlan = plans.findLast((p) => p.status === 'skipped');

  let state: TaskAttentionState;
  let needsAttention = false;
  let activePlanId: string | undefined;
  let outcomeState: PlanOutcomeCertainty | undefined;
  let writerState: PlanWriterState | undefined;
  let reason: string | undefined;
  let actions: TaskActionDescriptor[] = [];

  if (pendingPlan) {
    state = 'approval_needed';
    needsAttention = true;
    activePlanId = pendingPlan.planId;
    outcomeState = 'pending';
    reason = 'Frozen plan awaiting explicit approval';
    actions = [
      { action: 'inspect_plan', label: 'Inspect plan', enabled: true },
      { action: 'open', label: 'Open', enabled: true },
      {
        action: 'stop_conversation',
        label: queuedCount > 0 ? `Stop conversation (${queuedCount} queued)` : 'Stop conversation',
        enabled: true,
      },
    ];
  } else if (authPlan) {
    state = 'auth_needed';
    needsAttention = true;
    activePlanId = authPlan.planId;
    outcomeState = 'pending';
    reason =
      authPlan.elevationMode === 'tty_sudo'
        ? 'Approved plan awaiting terminal sudo handoff'
        : authPlan.elevationMode === 'pkexec'
          ? 'Approved plan awaiting desktop authorization'
          : 'Approved plan paused — terminal elevation required';
    actions = [
      { action: 'authenticate', label: 'Authenticate', enabled: true },
      { action: 'inspect_plan', label: 'Inspect plan', enabled: true },
      { action: 'stop_conversation', label: 'Stop conversation', enabled: true },
    ];
  } else if (runningPlan) {
    activePlanId = runningPlan.planId;
    outcomeState = 'pending';
    writerState = runningPlan.writerState ?? 'live';
    if (evidence.submissionState === 'cancelling' || runningPlan.launch?.cancelledAt) {
      state = 'cancelling';
      reason = runningPlan.requiresRoot
        ? 'Cancellation requested — detached root command may continue running'
        : 'Cancellation requested — waiting for execution evidence';
      actions = [
        { action: 'open', label: 'Open', enabled: true },
        {
          action: 'stop_conversation',
          label: 'Stop conversation',
          enabled: false,
          disabledReason: 'Cancellation already requested',
        },
      ];
    } else {
      state = 'running';
      reason = `Running plan ${runningPlan.planId}`;
      actions = [
        { action: 'open', label: 'Open', enabled: true },
        {
          action: 'stop_conversation',
          label: queuedCount > 0 ? `Stop conversation (${queuedCount} queued)` : 'Stop conversation',
          enabled: true,
        },
      ];
    }
  } else if (unknownPlan) {
    state = 'outcome_unknown';
    needsAttention = !evidence.acknowledgedAt;
    activePlanId = unknownPlan.planId;
    outcomeState = 'unknown';
    writerState = unknownPlan.writerState ?? 'unproven';
    reason =
      'A potentially side-effecting command may have started and no trustworthy exit receipt exists';
    actions = [
      { action: 'review_evidence', label: 'Review evidence', enabled: true },
      {
        action: 'acknowledge',
        label: 'Close alert',
        enabled: !evidence.acknowledgedAt,
        ...(evidence.acknowledgedAt ? { disabledReason: 'Alert already acknowledged' } : {}),
      },
      { action: 'open', label: 'Open', enabled: true },
    ];
  } else if (evidence.submissionState === 'cancelling') {
    state = 'cancelling';
    outcomeState = 'pending';
    reason = 'Cancellation requested — waiting for execution evidence';
    actions = [
      { action: 'open', label: 'Open', enabled: true },
      {
        action: 'stop_conversation',
        label: 'Stop conversation',
        enabled: false,
        disabledReason: 'Cancellation already requested',
      },
    ];
  } else if (evidence.submissionState === 'queued') {
    state = 'queued';
    outcomeState = 'pending';
    reason = 'Queued behind active work in this conversation';
    actions = [
      { action: 'open', label: 'Open', enabled: true },
      {
        action: 'stop_conversation',
        label: queuedCount > 0 ? `Stop conversation (${queuedCount} queued)` : 'Stop conversation',
        enabled: true,
      },
    ];
  } else if (evidence.submissionState === 'running') {
    state = 'running';
    outcomeState = 'pending';
    actions = [
      { action: 'open', label: 'Open', enabled: true },
      {
        action: 'stop_conversation',
        label: queuedCount > 0 ? `Stop conversation (${queuedCount} queued)` : 'Stop conversation',
        enabled: true,
      },
    ];
  } else if (evidence.submissionState === 'interrupted') {
    state = 'interrupted';
    needsAttention = !evidence.acknowledgedAt;
    outcomeState = 'known';
    reason = 'Execution stopped at a known boundary';
    actions = [
      { action: 'review_evidence', label: 'Review evidence', enabled: true },
      {
        action: 'acknowledge',
        label: 'Close alert',
        enabled: !evidence.acknowledgedAt,
        ...(evidence.acknowledgedAt ? { disabledReason: 'Alert already acknowledged' } : {}),
      },
      { action: 'open', label: 'Open', enabled: true },
    ];
  } else if (evidence.submissionState === 'cancelled') {
    state = 'cancelled';
    outcomeState = 'known';
    reason =
      commandExit !== undefined
        ? `Conversation cancelled (detached command exited ${commandExit ?? 'unknown'})`
        : 'Conversation cancelled';
    actions = [
      { action: 'view_activity', label: 'View activity', enabled: true },
      { action: 'open', label: 'Open', enabled: true },
    ];
  } else if (evidence.submissionState === 'failed' || failedPlan) {
    state = 'failed';
    outcomeState = 'known';
    reason = evidence.error ?? failedPlan?.error ?? 'Task failed';
    actions = [
      { action: 'view_report', label: 'View report', enabled: true },
      { action: 'open', label: 'Open', enabled: true },
    ];
  } else if (skippedPlan) {
    state = 'completed_with_warnings';
    outcomeState = 'known';
    reason = 'Completed with skipped or partial plan steps';
    actions = [
      { action: 'view_report', label: 'View report', enabled: true },
      { action: 'open', label: 'Open', enabled: true },
    ];
  } else {
    state = 'completed';
    outcomeState = 'known';
    actions = [
      { action: 'view_report', label: 'View report', enabled: true },
      { action: 'open', label: 'Open', enabled: true },
    ];
  }

  const latestEvent =
    evidence.latestEvent ??
    pendingPlan?.summary ??
    authPlan?.summary ??
    runningPlan?.summary ??
    unknownPlan?.outputTail ??
    unknownPlan?.summary ??
    reason;

  const revision = computeTaskRevision({
    taskKey,
    state,
    needsAttention,
    activePlanId: activePlanId ?? null,
    outcomeState: outcomeState ?? null,
    commandExit: commandExit ?? null,
    acknowledgedAt: evidence.acknowledgedAt ?? null,
    updatedAt: evidence.updatedAt,
  });

  return {
    taskKey,
    conversationId: evidence.conversationId,
    submissionId: evidence.submissionId,
    title: evidence.title,
    state,
    needsAttention,
    ...(activePlanId !== undefined ? { activePlanId } : {}),
    planIds,
    ...(outcomeState !== undefined ? { outcomeState, outcome: outcomeState } : {}),
    ...(writerState !== undefined ? { writerState } : {}),
    ...(commandExit !== undefined ? { commandExit } : {}),
    ...(queuedCount > 0 ? { queuedCount } : {}),
    ...(evidence.acknowledgedAt !== undefined ? { acknowledgedAt: evidence.acknowledgedAt } : {}),
    revision,
    ...(reason !== undefined ? { reason } : {}),
    actions,
    ...(evidence.startedAt !== undefined ? { startedAt: evidence.startedAt } : {}),
    updatedAt: evidence.updatedAt,
    ...(evidence.completedAt !== undefined ? { completedAt: evidence.completedAt } : {}),
    ...(latestEvent !== undefined ? { latestEvent } : {}),
  };
}

/**
 * Durable acknowledgement store for uncertain/interrupted task alerts.
 * Acknowledging clears the attention badge while preserving the historical uncertainty.
 */
export function createTaskAcknowledgementStore(
  workspace: WorkspaceStore,
): TaskAcknowledgementStore {
  const selectByKey = (
    db: Parameters<WorkspaceStore['transaction']>[0] extends (d: infer D) => unknown ? D : never,
    taskKey: string,
  ): TaskAcknowledgementRecord | undefined => {
    const row = db
      .prepare(
        `SELECT task_key, conversation_id, submission_id, acknowledged_at, revision
         FROM task_acknowledgements
         WHERE task_key = ?`,
      )
      .get(taskKey) as
      | {
          task_key: string;
          conversation_id: string;
          submission_id: string;
          acknowledged_at: string;
          revision: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      taskKey: row.task_key,
      conversationId: row.conversation_id,
      submissionId: row.submission_id,
      acknowledgedAt: row.acknowledged_at,
      revision: row.revision,
    };
  };

  return {
    get(conversationId: string, submissionId: string): TaskAcknowledgementRecord | undefined {
      const directKey = submissionId.startsWith(`${conversationId}:`)
        ? submissionId
        : `${conversationId}:${submissionId}`;
      return workspace.transaction((db) => selectByKey(db, directKey));
    },

    getByTaskKey(taskKey: string): TaskAcknowledgementRecord | undefined {
      return workspace.transaction((db) => selectByKey(db, taskKey));
    },

    acknowledge(
      taskKey: string,
      conversationId: string,
      submissionId: string,
      currentTaskRevision: Revision,
      expectedRevision: Revision,
    ): TaskAcknowledgementRecord {
      const now = new Date().toISOString();
      return workspace.transaction((db) => {
        if (currentTaskRevision !== expectedRevision) {
          throw new RevisionConflictError(
            `Expected task revision "${expectedRevision}" does not match current "${currentTaskRevision}"`,
            currentTaskRevision,
          );
        }
        const existing = selectByKey(db, taskKey);
        if (existing) {
          return existing;
        }
        const ackRev = `ack:${taskKey}:1`;
        db.prepare(
          `INSERT INTO task_acknowledgements (
            task_key, conversation_id, submission_id, acknowledged_at, rev_seq, revision
          ) VALUES (?, ?, ?, ?, 1, ?)`,
        ).run(taskKey, conversationId, submissionId, now, ackRev);
        return {
          taskKey,
          conversationId,
          submissionId,
          acknowledgedAt: now,
          revision: ackRev,
        };
      });
    },
  };
}
