import { spawn } from 'node:child_process';
import { constants as fsConstants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderPlanShellScript } from '@tilde/linux';
import type { PlanCheckPayload, PlanStep } from '@tilde/protocol';
import { findExecutable } from './system.js';

const VALID_PLAN_ID_RE = /^[A-Za-z0-9._-]+$/;
const DEFAULT_PID_WAIT_MS = 3000;
const PID_POLL_INTERVAL_MS = 50;
const HANDOFF_SIGNALS = ['SIGINT', 'SIGQUIT', 'SIGTSTP'] as const;

// Claim after authentication, before detaching. Only the winner may touch the PID.
const OUTER_SH = [
  'mv -T -- "$5.ready" "$5.claimed" 2>/dev/null || exit 73',
  'rm -f -- "$6" || exit 73',
  'exec "$1" -f /bin/sh -c "$2" tilde-plan "$3" "$4" "$5" "$6" </dev/null >/dev/null 2>&1',
].join('; ');
const INNER_SH = 'echo $$ >"$4"; "$1" </dev/null >>"$2" 2>&1; rc=$?; printf "%s\\n" "$rc" >"$3.tmp"; chown "${SUDO_UID:-0}:${SUDO_GID:-0}" "$3.tmp" "$4" 2>/dev/null; mv -f "$3.tmp" "$3"';

export interface HandoffRequest {
  planId: string;
  conversationId: string;
  summary: string;
  steps: PlanStep[];
  scriptPath: string;
  logPath: string;
  exitPath: string;
}

export type HandoffResult =
  | { status: 'started'; pid?: number }
  | { status: 'auth_failed'; exitCode: number | null }
  | { status: 'unavailable'; reason: string }
  | { status: 'rejected'; reason: string };

export interface HandoffOptions {
  runsDir: string;
  env: NodeJS.ProcessEnv;
  sudoBin?: string;
  setsidBin?: string;
  uid?: number;
  pidWaitMs?: number;
  hasTty?: boolean;
}

export class HandoffRejectedError extends Error {
  readonly code = 'HANDOFF_REJECTED';

  constructor(message: string) {
    super(`HANDOFF_REJECTED: ${message}`);
    this.name = 'HandoffRejectedError';
  }
}

function defaultUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isValidPlanId(planId: string): boolean {
  return (
    planId.length > 0 &&
    planId !== '.' &&
    planId !== '..' &&
    !planId.includes('..') &&
    VALID_PLAN_ID_RE.test(planId)
  );
}

function getPidPath(request: HandoffRequest): string {
  return path.join(path.dirname(request.exitPath), `${request.planId}.pid`);
}

function assertSafeScriptStats(
  scriptPath: string,
  stats: Stats,
  expectedUid: number,
): void {
  if (stats.isSymbolicLink()) {
    throw new HandoffRejectedError(`Refusing symlinked script path: ${scriptPath}`);
  }
  if (!stats.isFile()) {
    throw new HandoffRejectedError(`Script path is not a regular file: ${scriptPath}`);
  }
  if (stats.uid !== expectedUid) {
    throw new HandoffRejectedError(
      `Script owner UID ${stats.uid} does not match expected UID ${expectedUid}: ${scriptPath}`,
    );
  }
  if ((stats.mode & 0o022) !== 0) {
    const modeOctal = (stats.mode & 0o777).toString(8).padStart(4, '0');
    throw new HandoffRejectedError(
      `Script has unsafe writable permissions (${modeOctal}): ${scriptPath}`,
    );
  }
}

async function assertNotSymlinkIfPresent(filePath: string, label: string): Promise<void> {
  let stats: Stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw new HandoffRejectedError(`Failed to inspect ${label} (${filePath}): ${errorMessage(err)}`);
  }
  if (stats.isSymbolicLink()) {
    throw new HandoffRejectedError(`Refusing symlinked ${label}: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new HandoffRejectedError(`Refusing non-regular ${label}: ${filePath}`);
  }
}

/**
 * Extracts a client-hosted `tty_sudo` handoff request from a plan payload when eligible.
 */
export function handoffFromPlan(plan: PlanCheckPayload): HandoffRequest | undefined {
  if (plan.status !== 'awaiting_elevation' || plan.elevationMode !== 'tty_sudo') {
    return undefined;
  }
  if (!plan.scriptPath || !plan.logPath || !plan.exitPath) {
    return undefined;
  }
  return {
    planId: plan.planId,
    conversationId: plan.conversationId,
    summary: plan.summary,
    steps: plan.steps,
    scriptPath: plan.scriptPath,
    logPath: plan.logPath,
    exitPath: plan.exitPath,
  };
}

/**
 * Verifies artifact paths, script ownership/permissions, symlink safety, and exact script content
 * against `renderPlanShellScript(request.steps)`. Throws `HandoffRejectedError` on any mismatch.
 */
export async function verifyHandoffArtifacts(
  request: HandoffRequest,
  runsDir: string,
  uid: number,
): Promise<void> {
  if (!isValidPlanId(request.planId)) {
    throw new HandoffRejectedError(`Invalid planId: ${request.planId}`);
  }

  const resolvedRunsDir = path.resolve(runsDir);
  const expectedScriptPath = path.join(resolvedRunsDir, `${request.planId}.sh`);
  const expectedLogPath = path.join(resolvedRunsDir, `${request.planId}.log`);
  const expectedExitPath = path.join(resolvedRunsDir, `${request.planId}.exit`);

  if (request.scriptPath !== expectedScriptPath) {
    throw new HandoffRejectedError(
      `Script path ${request.scriptPath} does not match expected ${expectedScriptPath}`,
    );
  }
  if (request.logPath !== expectedLogPath) {
    throw new HandoffRejectedError(
      `Log path ${request.logPath} does not match expected ${expectedLogPath}`,
    );
  }
  if (request.exitPath !== expectedExitPath) {
    throw new HandoffRejectedError(
      `Exit path ${request.exitPath} does not match expected ${expectedExitPath}`,
    );
  }

  let lstats: Stats;
  try {
    lstats = await fs.lstat(request.scriptPath);
  } catch (err) {
    throw new HandoffRejectedError(
      `Failed to inspect script (${request.scriptPath}): ${errorMessage(err)}`,
    );
  }
  assertSafeScriptStats(request.scriptPath, lstats, uid);

  let scriptContent: string;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(request.scriptPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const fstats = await handle.stat();
    assertSafeScriptStats(request.scriptPath, fstats, uid);
    scriptContent = await handle.readFile('utf8');
  } catch (err) {
    if (err instanceof HandoffRejectedError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new HandoffRejectedError(`Refusing symlinked script path: ${request.scriptPath}`);
    }
    throw new HandoffRejectedError(
      `Failed to read script (${request.scriptPath}): ${errorMessage(err)}`,
    );
  } finally {
    await handle?.close();
  }

  const pidPath = getPidPath(request);
  await assertNotSymlinkIfPresent(request.logPath, 'log path');
  await assertNotSymlinkIfPresent(request.exitPath, 'exit path');
  await assertNotSymlinkIfPresent(`${request.exitPath}.tmp`, 'temporary exit receipt path');
  await assertNotSymlinkIfPresent(`${request.exitPath}.ready`, 'handoff permit path');
  await assertNotSymlinkIfPresent(`${request.exitPath}.claimed`, 'handoff claim marker path');
  await assertNotSymlinkIfPresent(pidPath, 'pid path');

  const expectedContent = renderPlanShellScript(request.steps);
  if (scriptContent !== expectedContent) {
    throw new HandoffRejectedError('Script content does not match the frozen plan steps');
  }
}

/**
 * Builds the `sudo` argv passing all paths strictly as positional parameters to `/bin/sh`.
 */
export function buildSudoArgv(
  request: HandoffRequest,
  bins: { sudo: string; setsid: string },
  pidPath: string,
): string[] {
  return [
    bins.sudo,
    '--',
    '/bin/sh',
    '-c',
    OUTER_SH,
    'tilde-handoff',
    bins.setsid,
    INNER_SH,
    request.scriptPath,
    request.logPath,
    request.exitPath,
    pidPath,
  ];
}

async function readPidFile(pidPath: string): Promise<number | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(pidPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return undefined;
    }
    const raw = await handle.readFile('utf8');
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      return undefined;
    }
    const pid = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function waitForPid(pidPath: string, timeoutMs: number): Promise<number | undefined> {
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  const deadline = Date.now() + budgetMs;

  while (true) {
    const pid = await readPidFile(pidPath);
    if (pid !== undefined) {
      return pid;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(PID_POLL_INTERVAL_MS, remaining)));
  }
}

async function runSudoProcess(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; exitCode: number | null } | { ok: false; error: Error }> {
  const noop = (): void => {
    // Let Ctrl+C / SIGQUIT / SIGTSTP reach sudo directly on the shared TTY.
  };

  for (const signal of HANDOFF_SIGNALS) {
    process.on(signal, noop);
  }

  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: { ok: true; exitCode: number | null } | { ok: false; error: Error }): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(outcome);
      };

      const child = spawn(argv[0], argv.slice(1), {
        stdio: 'inherit',
        env,
      });

      child.once('error', (err) => {
        finish({ ok: false, error: err });
      });

      child.once('close', (code) => {
        finish({ ok: true, exitCode: code });
      });
    });
  } finally {
    for (const signal of HANDOFF_SIGNALS) {
      process.off(signal, noop);
    }
  }
}

/**
 * Verifies the frozen plan script and launches it detached under `setsid` via client-hosted `sudo`.
 * Never reads, prompts for, or forwards passwords.
 */
export async function runSudoHandoff(
  request: HandoffRequest,
  options: HandoffOptions,
): Promise<HandoffResult> {
  const hasTty = options.hasTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!hasTty) {
    return {
      status: 'unavailable',
      reason: 'Interactive TTY is required for sudo handoff',
    };
  }

  const sudoBin = await findExecutable(options.sudoBin ?? 'sudo', options.env);
  if (!sudoBin) {
    return {
      status: 'unavailable',
      reason: options.sudoBin
        ? `Required binary "sudo" not found or not executable: ${options.sudoBin}`
        : 'Required binary "sudo" not found in PATH',
    };
  }

  const setsidBin = await findExecutable(options.setsidBin ?? 'setsid', options.env);
  if (!setsidBin) {
    return {
      status: 'unavailable',
      reason: options.setsidBin
        ? `Required binary "setsid" not found or not executable: ${options.setsidBin}`
        : 'Required binary "setsid" not found in PATH',
    };
  }

  const uid = options.uid ?? defaultUid();
  try {
    await verifyHandoffArtifacts(request, options.runsDir, uid);
  } catch (err) {
    if (err instanceof HandoffRejectedError) {
      return { status: 'rejected', reason: err.message };
    }
    throw err;
  }

  const pidPath = getPidPath(request);
  const alreadyClaimed = await fs.lstat(`${request.exitPath}.claimed`).catch(() => undefined);
  if (alreadyClaimed) {
    return { status: 'rejected', reason: 'Plan was already claimed or launched.' };
  }
  const permit = await fs.lstat(`${request.exitPath}.ready`).catch(() => undefined);
  if (!permit?.isFile() || permit.uid !== uid) {
    return { status: 'rejected', reason: 'Plan is no longer available for launch.' };
  }

  const argv = buildSudoArgv(request, { sudo: sudoBin, setsid: setsidBin }, pidPath);
  const runOutcome = await runSudoProcess(argv, options.env);
  if (!runOutcome.ok) {
    return {
      status: 'unavailable',
      reason: `Failed to invoke sudo (${sudoBin}): ${runOutcome.error.message}`,
    };
  }

  if (runOutcome.exitCode === 73) {
    return { status: 'rejected', reason: 'Plan was already claimed or withdrawn.' };
  }
  if (runOutcome.exitCode !== 0) {
    return {
      status: 'auth_failed',
      exitCode: runOutcome.exitCode,
    };
  }

  const pid = await waitForPid(pidPath, options.pidWaitMs ?? DEFAULT_PID_WAIT_MS);
  return pid !== undefined ? { status: 'started', pid } : { status: 'started' };
}
