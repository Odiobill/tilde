import fs from 'node:fs/promises';
import type { PlanCheckPayload, PlanOutcomeCertainty, PlanWriterState } from '@tilde/protocol';
import { isPidAlive, readExitReceipt, type PlanStore } from './plans.js';

export interface ExecutionEvidence {
  /** Current host boot ID from `/proc/sys/kernel/random/boot_id` when available. */
  currentBootId?: string;
  /** Validated integer exit code read from the `.exit` receipt file, if present. */
  exitCode?: number;
  /** Whether a usable `.exit.ready` permit file exists on disk. */
  hasReadyPermit: boolean;
  /** Whether a `.exit.claimed` handoff claim marker exists on disk. */
  hasClaimedMarker: boolean;
  /** Whether the recorded PID is currently alive with matching starttime. */
  pidAlive?: boolean;
  /**
   * Positive whole-launch termination evidence on the same boot.
   * PID loss, elapsed time, or user acknowledgement alone never prove termination.
   */
  wholeLaunchExited?: boolean;
  /** Explicit override indicating a verified boot change since launch/quiesce. */
  bootChanged?: boolean;
  /** Whether the user acknowledged an uncertainty alert (never proves writer termination). */
  acknowledged?: boolean;
}

export interface ExecutionReconciliation {
  outcome: PlanOutcomeCertainty;
  writer: PlanWriterState;
}

export type MaintenanceBlockerReason =
  | 'pending_approval'
  | 'live_writer'
  | 'unproven_writer'
  | 'late_receipt_pending'
  | 'usable_permit_on_settled';

export interface MaintenanceBlocker {
  planId: string;
  conversationId: string;
  reason: MaintenanceBlockerReason;
  outcome: PlanOutcomeCertainty;
  writer: PlanWriterState;
  needsBootCheckpoint?: boolean;
}

export interface MaintenanceReadiness {
  ready: boolean;
  blockers: MaintenanceBlocker[];
}

export async function readHostBootId(): Promise<string | undefined> {
  try {
    const raw = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

export async function readPidStarttime(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const closeParenIdx = stat.lastIndexOf(')');
    if (closeParenIdx < 0) {
      return undefined;
    }
    const fields = stat.slice(closeParenIdx + 1).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') {
      return undefined;
    }
    const starttime = fields[19];
    return starttime && starttime.length > 0 ? starttime : undefined;
  } catch {
    return undefined;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function hasVerifiedBootChange(plan: PlanCheckPayload, evidence: ExecutionEvidence): boolean {
  if (evidence.bootChanged === true) {
    return true;
  }
  const current = evidence.currentBootId;
  if (!current) {
    return false;
  }
  if (plan.launch?.bootId && plan.launch.bootId !== current) {
    return true;
  }
  if (plan.launch?.quiescedBootId && plan.launch.quiescedBootId !== current) {
    return true;
  }
  return false;
}

/**
 * Pure execution reconciliation decision separating outcome certainty (`known` | `unknown` | `pending`)
 * from whether an external writer could still mutate state (`live` | `gone` | `unproven`).
 *
 * Rules:
 * - A validated exit receipt always resolves outcome to `known`.
 * - A verified host boot change proves any previous-boot local writer is `gone`, while preserving
 *   an `unknown` outcome (never converts unknown into success).
 * - PID absence, elapsed time, or user acknowledgement alone never prove writer termination.
 */
export function reconcileExecution(
  plan: PlanCheckPayload,
  evidence: ExecutionEvidence,
): ExecutionReconciliation {
  // 1. Validated exit receipt always takes precedence.
  if (evidence.exitCode !== undefined) {
    return {
      outcome: 'known',
      writer: evidence.pidAlive === true ? 'live' : 'gone',
    };
  }

  // 2. Settled plans that never launched or already recorded a definitive exit code.
  if (plan.status === 'skipped' && !evidence.hasClaimedMarker) {
    return {
      outcome: 'known',
      writer: evidence.hasReadyPermit ? 'unproven' : 'gone',
    };
  }

  if (plan.status === 'completed' || plan.status === 'failed') {
    const hasDefinitiveExit = plan.exitCode !== undefined && plan.exitCode !== null;
    const neverLaunched =
      !evidence.hasClaimedMarker &&
      !evidence.hasReadyPermit &&
      plan.pid === undefined &&
      !plan.launch;
    if (hasDefinitiveExit || neverLaunched) {
      return {
        outcome: 'known',
        writer: evidence.pidAlive === true ? 'live' : 'gone',
      };
    }
  }

  // 3. Pending plans not yet claimed.
  if (plan.status === 'pending' && !evidence.hasClaimedMarker) {
    return {
      outcome: 'pending',
      writer: 'gone',
    };
  }

  // 4. Awaiting elevation with an unclaimed permit (or manual none mode).
  if (
    plan.status === 'awaiting_elevation' &&
    !evidence.hasClaimedMarker &&
    plan.pid === undefined
  ) {
    return {
      outcome: 'pending',
      writer: 'gone',
    };
  }

  // 5. Claimed, running, or interrupted without a validated receipt -> outcome is unknown.
  if (hasVerifiedBootChange(plan, evidence)) {
    return {
      outcome: 'unknown',
      writer: 'gone',
    };
  }

  if (evidence.pidAlive === true) {
    return {
      outcome: 'unknown',
      writer: 'live',
    };
  }

  if (evidence.wholeLaunchExited === true) {
    return {
      outcome: 'unknown',
      writer: 'gone',
    };
  }

  // PID missing/unverified, timeout, or acknowledgement never prove writer termination.
  return {
    outcome: 'unknown',
    writer: 'unproven',
  };
}

/**
 * Collects filesystem and process evidence for a plan without mutating any state.
 */
export async function collectPlanEvidence(
  planStore: PlanStore,
  plan: PlanCheckPayload,
  options?: { currentBootId?: string },
): Promise<ExecutionEvidence> {
  const exitPath = plan.exitPath ?? planStore.getExitPath(plan.planId);
  const [currentBootId, exitCode, hasReadyPermit, hasClaimedMarker] = await Promise.all([
    options?.currentBootId !== undefined
      ? Promise.resolve(options.currentBootId)
      : readHostBootId(),
    readExitReceipt(exitPath),
    pathExists(`${exitPath}.ready`),
    pathExists(`${exitPath}.claimed`),
  ]);

  let pidAlive: boolean | undefined;
  if (plan.pid !== undefined) {
    const alive = await isPidAlive(plan.pid);
    if (!alive) {
      pidAlive = false;
    } else if (plan.launch?.pidStarttime) {
      const currentStarttime = await readPidStarttime(plan.pid);
      pidAlive =
        currentStarttime === undefined ? true : currentStarttime === plan.launch.pidStarttime;
    } else {
      pidAlive = true;
    }
  }

  // Only non-root plans explicitly tracked in-process as whole-launch can treat !pidAlive as wholeLaunchExited.
  const wholeLaunchExited =
    plan.launch?.wholeLaunchTracked === true && !plan.requiresRoot && pidAlive === false
      ? true
      : undefined;

  return {
    ...(currentBootId !== undefined ? { currentBootId } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    hasReadyPermit,
    hasClaimedMarker,
    ...(pidAlive !== undefined ? { pidAlive } : {}),
    ...(wholeLaunchExited !== undefined ? { wholeLaunchExited } : {}),
  };
}

/**
 * Non-mutating maintenance readiness check across all stored plans.
 * Blocks on pending approvals, unclaimed permits, late receipts awaiting reconciliation,
 * live writers, and unproven writers (including legacy records without boot IDs).
 */
export async function checkMaintenanceReadiness(
  planStore: PlanStore,
  options?: { currentBootId?: string },
): Promise<MaintenanceReadiness> {
  const currentBootId =
    options?.currentBootId !== undefined ? options.currentBootId : await readHostBootId();
  const plans = await planStore.list();
  const blockers: MaintenanceBlocker[] = [];

  for (const plan of plans) {
    const evidence = await collectPlanEvidence(planStore, plan, { currentBootId });
    const rec = reconcileExecution(plan, evidence);

    const isSettled =
      plan.status === 'completed' ||
      plan.status === 'failed' ||
      plan.status === 'skipped';

    if (isSettled && evidence.hasReadyPermit) {
      blockers.push({
        planId: plan.planId,
        conversationId: plan.conversationId,
        reason: 'usable_permit_on_settled',
        outcome: rec.outcome,
        writer: rec.writer,
      });
      continue;
    }

    if (
      evidence.exitCode !== undefined &&
      (plan.status === 'running' ||
        plan.status === 'awaiting_elevation' ||
        plan.status === 'interrupted')
    ) {
      blockers.push({
        planId: plan.planId,
        conversationId: plan.conversationId,
        reason: 'late_receipt_pending',
        outcome: rec.outcome,
        writer: rec.writer,
      });
      continue;
    }

    if (rec.outcome === 'pending' || evidence.hasReadyPermit) {
      blockers.push({
        planId: plan.planId,
        conversationId: plan.conversationId,
        reason: 'pending_approval',
        outcome: rec.outcome,
        writer: rec.writer,
      });
      continue;
    }

    if (rec.writer === 'live') {
      blockers.push({
        planId: plan.planId,
        conversationId: plan.conversationId,
        reason: 'live_writer',
        outcome: rec.outcome,
        writer: rec.writer,
      });
      continue;
    }

    if (rec.writer === 'unproven') {
      const needsBootCheckpoint =
        !plan.launch?.bootId && !plan.launch?.quiescedBootId;
      blockers.push({
        planId: plan.planId,
        conversationId: plan.conversationId,
        reason: 'unproven_writer',
        outcome: rec.outcome,
        writer: rec.writer,
        ...(needsBootCheckpoint ? { needsBootCheckpoint: true } : {}),
      });
    }
  }

  return {
    ready: blockers.length === 0,
    blockers,
  };
}
