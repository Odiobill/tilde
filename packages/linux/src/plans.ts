import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PlanCheckPayload, PlanStatus, PlanStep } from '@tilde/protocol';
import { ensurePrivateDir } from '@tilde/protocol';
import { collectPlanEvidence, reconcileExecution } from './execution-evidence.js';

export const DEFAULT_MAX_OUTPUT_TAIL_BYTES = 32 * 1024;
const VALID_PLAN_ID_RE = /^[A-Za-z0-9._-]+$/;

export class PlanAlreadySettledError extends Error {
  readonly code = 'PLAN_ALREADY_SETTLED';

  constructor(
    planId: string,
    actualStatus: PlanStatus,
    expected: PlanStatus | readonly PlanStatus[],
  ) {
    const expectedList = Array.isArray(expected) ? expected.join(', ') : expected;
    super(
      `PLAN_ALREADY_SETTLED: plan "${planId}" is in status "${actualStatus}" (expected ${expectedList})`,
    );
    this.name = 'PlanAlreadySettledError';
  }
}

export class PlanNotFoundError extends Error {
  readonly code = 'PLAN_NOT_FOUND';

  constructor(planId: string) {
    super(`PLAN_NOT_FOUND: plan "${planId}" does not exist`);
    this.name = 'PlanNotFoundError';
  }
}

export interface CreatePlanInput {
  conversationId: string;
  summary: string;
  warning?: string;
  requiresRoot: boolean;
  steps: PlanStep[];
}

export interface PlanStoreOptions {
  maxOutputTailBytes?: number;
}

const TERMINAL_STATUSES = new Set<PlanStatus>([
  'completed',
  'failed',
  'skipped',
  'interrupted',
]);

function assertValidPlanId(planId: string): void {
  if (
    planId.length === 0 ||
    planId === '.' ||
    planId === '..' ||
    planId.includes('..') ||
    !VALID_PLAN_ID_RE.test(planId)
  ) {
    throw new RangeError(`Invalid planId: ${planId}`);
  }
}

export async function writeFileAtomically(
  filePath: string,
  content: string,
  mode: number = 0o600,
): Promise<void> {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    const handle = await fs.open(tmpPath, 'wx', mode);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Checks whether `pid` currently corresponds to a live non-zombie process.
 * Handles `EPERM` for root-owned processes and inspects `/proc/<pid>/stat` for `Z`/`X` states.
 */
export async function isPidAlive(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
  }

  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const closeParenIdx = stat.lastIndexOf(')');
    const state =
      closeParenIdx >= 0 ? stat.slice(closeParenIdx + 2, closeParenIdx + 3) : '';
    return state !== 'Z' && state !== 'X';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EACCES') {
      return true;
    }
    return false;
  }
}

export function appendTail(current: string, chunk: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  const combined = Buffer.from(current + chunk, 'utf8');
  if (combined.length <= maxBytes) {
    return combined.toString('utf8');
  }
  let start = combined.length - maxBytes;
  while (start < combined.length && (combined[start] & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return combined.subarray(start).toString('utf8');
}

async function readLogTail(logPath: string, maxBytes: number): Promise<string | undefined> {
  try {
    const stats = await fs.stat(logPath);
    if (stats.size === 0) {
      return '';
    }
    if (stats.size <= maxBytes) {
      return await fs.readFile(logPath, 'utf8');
    }

    const handle = await fs.open(logPath, 'r');
    try {
      const length = Math.min(stats.size, maxBytes);
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, stats.size - length);
      let start = 0;
      while (start < bytesRead && (buf[start] & 0b1100_0000) === 0b1000_0000) {
        start += 1;
      }
      return buf.subarray(start, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

export async function readExitReceipt(exitPath: string): Promise<number | undefined> {
  try {
    const raw = await fs.readFile(exitPath, 'utf8');
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return undefined;
    }
    const code = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(code) ? code : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function makeUniqueDelimiter(prefix: string, forbiddenContent: string): string {
  const initialHash = crypto
    .createHash('sha256')
    .update(prefix)
    .update('\0')
    .update(forbiddenContent)
    .digest('hex')
    .slice(0, 16);
  let delimiter = `__${prefix}_${initialHash}__`;
  let attempt = 1;
  while (forbiddenContent.includes(delimiter)) {
    const retryHash = crypto
      .createHash('sha256')
      .update(prefix)
      .update('\0')
      .update(String(attempt))
      .update('\0')
      .update(forbiddenContent)
      .digest('hex')
      .slice(0, 16);
    delimiter = `__${prefix}_${retryHash}__`;
    attempt += 1;
  }
  return delimiter;
}

const NODE_EDIT_SCRIPT = [
  'const fs = require("node:fs");',
  'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
  'if (typeof payload.oldText !== "string" || payload.oldText.length === 0) {',
  '  console.error("oldText must not be empty");',
  '  process.exit(1);',
  '}',
  'const content = fs.readFileSync(payload.path, "utf8");',
  'const firstIdx = content.indexOf(payload.oldText);',
  'if (firstIdx === -1) {',
  '  console.error("oldText not found in " + payload.path);',
  '  process.exit(1);',
  '}',
  'const secondIdx = content.indexOf(payload.oldText, firstIdx + payload.oldText.length);',
  'if (secondIdx !== -1) {',
  '  console.error("oldText is ambiguous in " + payload.path + ": found multiple occurrences");',
  '  process.exit(1);',
  '}',
  'const updated = content.slice(0, firstIdx) + payload.newText + content.slice(firstIdx + payload.oldText.length);',
  'fs.writeFileSync(payload.path, updated, "utf8");',
].join('\n');

/**
 * Compiles frozen `PlanStep[]` into a single `set -euo pipefail` shell script
 * using non-colliding quoted heredocs and exact literal patches.
 */
export function renderPlanShellScript(steps: readonly PlanStep[]): string {
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'if (set -o pipefail) 2>/dev/null; then',
    '  set -euo pipefail',
    'else',
    '  set -eu',
    'fi',
  ];

  const hasEditStep = steps.some((step) => step.kind === 'edit_file');
  if (hasEditStep) {
    lines.push(
      'TILDE_NODE_BIN="$(command -v node 2>/dev/null || true)"',
      `[ -n "$TILDE_NODE_BIN" ] || TILDE_NODE_BIN=${shellQuote(process.execPath)}`,
    );
  }

  for (const step of steps) {
    if (step.kind === 'write_file') {
      const parentDir = path.dirname(step.path);
      lines.push(`mkdir -p -- ${shellQuote(parentDir)}`);
      if (step.content.length === 0) {
        lines.push(`: > ${shellQuote(step.path)}`);
      } else if (
        !step.content.includes('\0') &&
        !step.content.includes('\r') &&
        step.content.endsWith('\n')
      ) {
        const delimiter = makeUniqueDelimiter('TILDE_EOF', step.content);
        lines.push(`cat <<'${delimiter}' > ${shellQuote(step.path)}`);
        lines.push(`${step.content}${delimiter}`);
      } else if (!step.content.includes('\0')) {
        lines.push(`printf '%s' ${shellQuote(step.content)} > ${shellQuote(step.path)}`);
      } else {
        const encoded = Buffer.from(step.content, 'utf8').toString('base64');
        lines.push(
          `printf '%s' ${shellQuote(encoded)} | base64 -d > ${shellQuote(step.path)}`,
        );
      }
      continue;
    }

    if (step.kind === 'edit_file') {
      const jsonPayload = JSON.stringify({
        path: step.path,
        oldText: step.oldText,
        newText: step.newText,
      });
      const delimiter = makeUniqueDelimiter('TILDE_JSON', jsonPayload);
      lines.push(`"$TILDE_NODE_BIN" -e ${shellQuote(NODE_EDIT_SCRIPT)} <<'${delimiter}'`);
      lines.push(jsonPayload);
      lines.push(delimiter);
      continue;
    }

    if (step.cwd) {
      const trimmedCommand = step.command.replace(/\n+$/, '');
      lines.push('(');
      lines.push(`  cd -- ${shellQuote(step.cwd)}`);
      lines.push(trimmedCommand);
      lines.push(')');
    } else {
      const trimmedCommand = step.command.replace(/\n+$/, '');
      lines.push(trimmedCommand);
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Durable, atomic file-backed store for frozen `PlanCheckPayload` records under `runsDir`.
 */
export class PlanStore {
  readonly runsDir: string;
  private readonly maxOutputTailBytes: number;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(runsDir: string, options?: PlanStoreOptions) {
    this.runsDir = path.resolve(runsDir);
    const maxBytes = options?.maxOutputTailBytes ?? DEFAULT_MAX_OUTPUT_TAIL_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new RangeError(`maxOutputTailBytes must be non-negative, got ${maxBytes}`);
    }
    this.maxOutputTailBytes = Math.trunc(maxBytes);
  }

  getPlanPath(planId: string): string {
    assertValidPlanId(planId);
    return path.join(this.runsDir, `${planId}.json`);
  }

  getScriptPath(planId: string): string {
    assertValidPlanId(planId);
    return path.join(this.runsDir, `${planId}.sh`);
  }

  getLogPath(planId: string): string {
    assertValidPlanId(planId);
    return path.join(this.runsDir, `${planId}.log`);
  }

  getExitPath(planId: string): string {
    assertValidPlanId(planId);
    return path.join(this.runsDir, `${planId}.exit`);
  }

  private enqueue<T>(planId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(planId) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.catch(() => undefined);
    this.queues.set(planId, tail);
    void tail.finally(() => {
      if (this.queues.get(planId) === tail) {
        this.queues.delete(planId);
      }
    });
    return run;
  }

  private async readPlanFile(planId: string): Promise<PlanCheckPayload | undefined> {
    const planPath = this.getPlanPath(planId);
    try {
      const raw = await fs.readFile(planPath, 'utf8');
      return JSON.parse(raw) as PlanCheckPayload;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }

  async create(input: CreatePlanInput): Promise<PlanCheckPayload> {
    const planId = `plan_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    const payload: PlanCheckPayload = {
      planId,
      conversationId: input.conversationId,
      summary: input.summary,
      ...(input.warning !== undefined ? { warning: input.warning } : {}),
      requiresRoot: input.requiresRoot,
      steps: structuredClone(input.steps),
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };

    await writeFileAtomically(this.getPlanPath(planId), `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    return structuredClone(payload);
  }

  async get(planId: string): Promise<PlanCheckPayload | undefined> {
    const payload = await this.readPlanFile(planId);
    return payload ? structuredClone(payload) : undefined;
  }

  // The index contains only routing metadata. Re-read applicable payloads from
  // disk so approval and recovery always see the current frozen steps.
  private readonly planIndex = new Map<string, {
    signature: string;
    conversationId: string;
    status: PlanStatus;
  }>();

  async list(conversationId?: string, statuses?: readonly PlanStatus[]): Promise<PlanCheckPayload[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.runsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const plans: PlanCheckPayload[] = [];
    const present = new Set(entries);
    for (const name of this.planIndex.keys()) {
      if (!present.has(name)) this.planIndex.delete(name);
    }
    for (const entry of entries) {
      if (entry.startsWith('.') || !entry.endsWith('.json')) {
        continue;
      }
      try {
        const file = path.join(this.runsDir, entry);
        const info = await fs.stat(file, { bigint: true });
        const signature = [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join(':');
        const known = this.planIndex.get(entry);
        if (known?.signature === signature &&
            ((conversationId !== undefined && known.conversationId !== conversationId) ||
             (statuses && !statuses.includes(known.status)))) continue;
        const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as PlanCheckPayload;
        this.planIndex.set(entry, { signature, conversationId: parsed.conversationId, status: parsed.status });
        if ((conversationId === undefined || parsed.conversationId === conversationId) &&
            (!statuses || statuses.includes(parsed.status))) {
          plans.push(parsed);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw err;
      }
    }

    plans.sort((a, b) => {
      if (a.createdAt < b.createdAt) return -1;
      if (a.createdAt > b.createdAt) return 1;
      return a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0;
    });

    return plans;
  }

  // A single rename consumes the permit. Skip, mode changes and all terminals
  // compete for the same file, including across restart or a long sudo prompt.
  private async updateHandoffPermit(
    current: PlanCheckPayload,
    updated: PlanCheckPayload,
    expectedStatus: PlanStatus | readonly PlanStatus[],
  ): Promise<void> {
    const wasWaiting = current.status === 'awaiting_elevation' && current.elevationMode === 'tty_sudo';
    const isWaiting = updated.status === 'awaiting_elevation' && updated.elevationMode === 'tty_sudo';
    if (wasWaiting === isWaiting) return;

    const exit = this.getExitPath(current.planId);
    const ready = `${exit}.ready`;
    const claimed = `${exit}.claimed`;
    if (isWaiting) {
      // Never issue a second launch permit once a claim marker already exists.
      const alreadyClaimed = await fs
        .lstat(claimed)
        .then(() => true)
        .catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return false;
          throw err;
        });
      if (alreadyClaimed) {
        throw new PlanAlreadySettledError(current.planId, 'running', expectedStatus);
      }
      const permitBody = updated.launch?.claimId
        ? `${JSON.stringify({
            launchId: updated.launch.launchId,
            claimId: updated.launch.claimId,
            ...(updated.launch.bootId ? { bootId: updated.launch.bootId } : {}),
          })}\n`
        : '';
      await fs.writeFile(ready, permitBody, { flag: 'wx', mode: 0o600 });
      return;
    }
    try {
      await fs.unlink(ready);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    // A terminal can win the claim before it has reported its PID. Allow
    // acknowledgement and completion, but never skip or start another launcher.
    if (updated.status !== 'skipped' && updated.elevationMode === 'tty_sudo') return;
    try {
      await fs.stat(`${exit}.claimed`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    throw new PlanAlreadySettledError(current.planId, 'running', expectedStatus);
  }

  async transition(
    planId: string,
    expectedStatus: PlanStatus | readonly PlanStatus[],
    next: Partial<PlanCheckPayload>,
  ): Promise<PlanCheckPayload> {
    assertValidPlanId(planId);
    return await this.enqueue(planId, async () => {
      const current = await this.readPlanFile(planId);
      if (!current) {
        throw new PlanNotFoundError(planId);
      }

      const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
      if (!allowed.includes(current.status)) {
        throw new PlanAlreadySettledError(planId, current.status, expectedStatus);
      }

      const now = new Date().toISOString();
      const targetStatus = next.status ?? current.status;

      // Frozen plan definition fields (planId, conversationId, summary, warning, requiresRoot, steps, createdAt)
      // are never mutable after PlanStore.create().
      const updated: PlanCheckPayload = {
        ...current,
        ...(next.decision !== undefined ? { decision: next.decision } : {}),
        ...(next.elevationMode !== undefined ? { elevationMode: next.elevationMode } : {}),
        ...(next.pid !== undefined ? { pid: next.pid } : {}),
        ...(next.exitCode !== undefined ? { exitCode: next.exitCode } : {}),
        ...(next.outputTail !== undefined ? { outputTail: next.outputTail } : {}),
        ...(next.error !== undefined ? { error: next.error } : {}),
        ...(next.scriptPath !== undefined ? { scriptPath: next.scriptPath } : {}),
        ...(next.logPath !== undefined ? { logPath: next.logPath } : {}),
        ...(next.exitPath !== undefined ? { exitPath: next.exitPath } : {}),
        ...(next.launch !== undefined
          ? {
              launch: current.launch
                ? { ...current.launch, ...next.launch }
                : structuredClone(next.launch),
            }
          : {}),
        ...(next.outcomeState !== undefined ? { outcomeState: next.outcomeState } : {}),
        ...(next.writerState !== undefined ? { writerState: next.writerState } : {}),
        ...(next.lateExitCode !== undefined ? { lateExitCode: next.lateExitCode } : {}),
        ...(next.lateResolvedAt !== undefined ? { lateResolvedAt: next.lateResolvedAt } : {}),
        status: targetStatus,
        updatedAt: next.updatedAt ?? now,
      };

      if (next.decidedAt !== undefined) {
        updated.decidedAt = next.decidedAt;
      } else if (next.decision !== undefined && updated.decidedAt === undefined) {
        updated.decidedAt = now;
      }

      if (next.completedAt !== undefined) {
        updated.completedAt = next.completedAt;
      } else if (TERMINAL_STATUSES.has(targetStatus) && updated.completedAt === undefined) {
        updated.completedAt = now;
      }

      await this.updateHandoffPermit(current, updated, expectedStatus);
      await writeFileAtomically(
        this.getPlanPath(planId),
        `${JSON.stringify(updated, null, 2)}\n`,
        0o600,
      );
      return structuredClone(updated);
    });
  }

  /**
   * Persists a quiesced boot checkpoint for legacy records that lack a launch boot ID.
   * Does not alter plan status, outcome certainty, or initiate a reboot.
   */
  async recordQuiescedBootCheckpoint(
    planId: string,
    bootId: string,
  ): Promise<PlanCheckPayload> {
    if (!bootId || bootId.trim().length === 0) {
      throw new RangeError('bootId must be a non-empty string');
    }
    const now = new Date().toISOString();
    return await this.enqueue(planId, async () => {
      const current = await this.readPlanFile(planId);
      if (!current) {
        throw new PlanNotFoundError(planId);
      }
      const existingLaunch = current.launch ?? {
        launchId: `legacy_${current.planId}`,
        launchedAt: current.decidedAt ?? current.createdAt,
        wholeLaunchTracked: false,
      };
      const updated: PlanCheckPayload = {
        ...current,
        launch: {
          ...existingLaunch,
          quiescedBootId: bootId,
          quiescedAt: now,
        },
        updatedAt: now,
      };
      await writeFileAtomically(
        this.getPlanPath(planId),
        `${JSON.stringify(updated, null, 2)}\n`,
        0o600,
      );
      return structuredClone(updated);
    });
  }

  async reconcileInterrupted(options?: { currentBootId?: string }): Promise<PlanCheckPayload[]> {
    const plans = await this.list();
    const reconciled: PlanCheckPayload[] = [];

    for (const plan of plans) {
      const canReceiveLateReceipt =
        plan.status === 'running' ||
        plan.status === 'awaiting_elevation' ||
        (plan.status === 'interrupted' &&
          (plan.exitCode === null || plan.exitCode === undefined));

      if (!canReceiveLateReceipt) {
        continue;
      }

      const logPath = plan.logPath ?? this.getLogPath(plan.planId);
      const exitPath = plan.exitPath ?? this.getExitPath(plan.planId);

      // Reconcile validated receipts first — even for previously interrupted/cancelled plans.
      const exitCode = await readExitReceipt(exitPath);
      if (exitCode !== undefined) {
        const outputTail = await readLogTail(logPath, this.maxOutputTailBytes);
        const now = new Date().toISOString();
        const isLate = plan.status === 'interrupted';
        const settled = await this.transition(plan.planId, plan.status, {
          status: exitCode === 0 ? 'completed' : 'failed',
          exitCode,
          outcomeState: 'known',
          writerState: 'gone',
          ...(isLate ? { lateExitCode: exitCode, lateResolvedAt: now } : {}),
          ...(outputTail !== undefined ? { outputTail } : {}),
          ...(exitCode !== 0
            ? { error: plan.error ?? `Plan exited with code ${exitCode}` }
            : {}),
        });
        reconciled.push(settled);
        continue;
      }

      if (plan.status !== 'running') {
        continue;
      }

      const evidence = await collectPlanEvidence(this, plan, options);
      if (evidence.pidAlive === true) {
        continue;
      }

      // Re-check exit receipt once in case the process wrote .exit right before terminating.
      const racedExitCode = await readExitReceipt(exitPath);
      const outputTail = await readLogTail(logPath, this.maxOutputTailBytes);

      if (racedExitCode !== undefined) {
        const settled = await this.transition(plan.planId, 'running', {
          status: racedExitCode === 0 ? 'completed' : 'failed',
          exitCode: racedExitCode,
          outcomeState: 'known',
          writerState: 'gone',
          ...(outputTail !== undefined ? { outputTail } : {}),
          ...(racedExitCode !== 0
            ? { error: plan.error ?? `Plan exited with code ${racedExitCode}` }
            : {}),
        });
        reconciled.push(settled);
        continue;
      }

      const rec = reconcileExecution(plan, evidence);
      const interrupted = await this.transition(plan.planId, 'running', {
        status: 'interrupted',
        exitCode: null,
        outcomeState: rec.outcome,
        writerState: rec.writer,
        ...(outputTail !== undefined ? { outputTail } : {}),
        error:
          plan.error ??
          'Plan execution was interrupted before an exit receipt was recorded',
      });
      reconciled.push(interrupted);
    }

    return reconciled;
  }
}
