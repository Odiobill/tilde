import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { inspectDaemonLock } from '@tilde/daemon';
import { isPidAlive } from '@tilde/linux';
import { assertAvailable, ensurePrivateDir, type RuntimePaths } from '@tilde/protocol';
import { connectDaemon, DaemonUnavailableError } from './client.js';
import { findExecutable, probeSystemdUser, runCommand, SYSTEMD_UNIT } from './system.js';

export type DaemonManager = 'systemd' | 'spawned';

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  version?: string;
  manager?: DaemonManager;
  socketPath: string;
}

const HEALTH_PROBE_TIMEOUT_MS = 300;
const DEFAULT_START_TIMEOUT_MS = 8000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const MAX_SYSTEMD_PROBE_TIMEOUT_MS = 2000;
const MAX_SYSTEMD_START_TIMEOUT_MS = 3000;
const POLL_INTERVAL_MS = 100;
const LOG_TAIL_LINES = 20;
const MAX_LOG_TAIL_READ_BYTES = 64 * 1024;

const inFlightStarts = new Map<string, Promise<DaemonStatus>>();

class DaemonStartTimeoutError extends DaemonUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonStartTimeoutError';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves the `tilde-agentd` entrypoint path from `TILDE_AGENTD_ENTRY` or `@tilde/daemon`.
 */
export function resolveDaemonEntry(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.TILDE_AGENTD_ENTRY;
  if (override && override.trim().length > 0) {
    return override;
  }
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('@tilde/daemon/package.json');
  return path.join(path.dirname(pkgPath), 'dist', 'main.js');
}

export async function probeHealth(
  socketPath: string,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
): Promise<{ pid: number; version: string } | undefined> {
  let client;
  try {
    client = await connectDaemon(socketPath, { timeoutMs });
    const health = await client.call('health', undefined, { timeoutMs });
    if (health.ok) {
      return { pid: health.pid, version: health.version };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    client?.close();
  }
}

async function readLogTail(logPath: string, maxLines: number = LOG_TAIL_LINES): Promise<string> {
  let handle;
  try {
    handle = await fs.open(logPath, 'r');
    const stat = await handle.stat();
    if (stat.size <= 0) {
      return '';
    }
    const readSize = Math.min(stat.size, MAX_LOG_TAIL_READ_BYTES);
    const startOffset = stat.size - readSize;
    const buffer = Buffer.alloc(readSize);
    let offset = 0;
    while (offset < readSize) {
      const { bytesRead } = await handle.read(buffer, offset, readSize - offset, startOffset + offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const raw = buffer.subarray(0, offset).toString('utf8').replace(/(?:\r?\n)+$/, '');
    if (raw.length === 0) {
      return '';
    }
    const lines = raw.split(/\r?\n/);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function buildFailureError(
  logPath: string,
  headline: string,
  isTimeout: boolean = false,
): Promise<DaemonUnavailableError> {
  const tail = await readLogTail(logPath, LOG_TAIL_LINES);
  const message = tail.length > 0 ? `${headline}\n${tail}` : headline;
  return isTimeout ? new DaemonStartTimeoutError(message) : new DaemonUnavailableError(message);
}

async function buildRunningStatus(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv,
  health: { pid: number; version: string },
): Promise<DaemonStatus> {
  const systemd = await probeSystemdUser(env);
  return {
    running: true,
    pid: health.pid,
    version: health.version,
    manager: systemd.unitActive ? 'systemd' : 'spawned',
    socketPath: paths.socketPath,
  };
}

/**
 * Returns the live status of `tilde-agentd` on `paths.socketPath`.
 */
export async function getDaemonStatus(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DaemonStatus> {
  const health = await probeHealth(paths.socketPath, HEALTH_PROBE_TIMEOUT_MS);
  if (!health) {
    return {
      running: false,
      socketPath: paths.socketPath,
    };
  }
  return await buildRunningStatus(paths, env, health);
}

async function spawnDetachedDaemon(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv,
): Promise<{
  child: ChildProcess;
  getFailure: () => { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;
  cleanup: () => void;
}> {
  await ensurePrivateDir(paths.dataDir);
  const entry = resolveDaemonEntry(env);
  const logPath = path.join(paths.dataDir, 'agentd.log');
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);

  const logHandle = await fs.open(logPath, openFlags, 0o600);
  let child: ChildProcess;
  try {
    await logHandle.chmod(0o600);
    child = spawn(process.execPath, [entry, '--foreground'], {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      env,
    });
  } finally {
    await logHandle.close().catch(() => undefined);
  }

  let failure: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (code !== 0 || signal !== null) {
      failure = { code, signal };
    }
  };
  const onError = (error: Error): void => {
    failure = { code: null, signal: null, error };
  };

  child.once('exit', onExit);
  child.once('error', onError);
  child.unref();

  return {
    child,
    getFailure: () => failure,
    cleanup: () => {
      child.off('exit', onExit);
      child.off('error', onError);
    },
  };
}

async function startDaemonOnce(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<DaemonStatus> {
  const deadline = Date.now() + timeoutMs;
  const logPath = path.join(paths.dataDir, 'agentd.log');

  if (Date.now() >= deadline) {
    throw await buildFailureError(
      logPath,
      `Timed out waiting for tilde-agentd to start (${timeoutMs} ms)`,
      true,
    );
  }

  const probeTimeoutMs = Math.min(
    MAX_SYSTEMD_PROBE_TIMEOUT_MS,
    Math.max(100, Math.floor((deadline - Date.now()) * 0.25)),
  );
  const systemd = await probeSystemdUser(env, { timeoutMs: probeTimeoutMs });
  let launchedViaSystemd = false;

  if (systemd.unitInstalled) {
    const remainingBeforeStart = deadline - Date.now();
    if (remainingBeforeStart > 0) {
      const systemctl = await findExecutable('systemctl', env);
      if (systemctl) {
        // Cap systemctl start budget so a hung user bus leaves time for detached fallback.
        const startTimeout = Math.min(
          MAX_SYSTEMD_START_TIMEOUT_MS,
          Math.max(100, Math.floor(remainingBeforeStart * 0.4)),
        );
        try {
          const res = await runCommand(systemctl, ['--user', 'start', SYSTEMD_UNIT], {
            env,
            timeoutMs: startTimeout,
          });
          if (res.code === 0) {
            launchedViaSystemd = true;
          }
        } catch {
          launchedViaSystemd = false;
        }
      }
    }
  }

  let spawned:
    | Awaited<ReturnType<typeof spawnDetachedDaemon>>
    | undefined;
  if (!launchedViaSystemd) {
    if (Date.now() >= deadline) {
      throw await buildFailureError(
        logPath,
        `Timed out waiting for tilde-agentd to start (${timeoutMs} ms)`,
        true,
      );
    }
    spawned = await spawnDetachedDaemon(paths, env);
  }

  try {
    while (true) {
      const remaining = deadline - Date.now();
      const probeTimeout = Math.min(HEALTH_PROBE_TIMEOUT_MS, Math.max(50, remaining));
      const health = await probeHealth(paths.socketPath, probeTimeout);
      if (health) {
        return await buildRunningStatus(paths, env, health);
      }

      const failure = spawned?.getFailure();
      if (failure !== undefined) {
        const headline = failure.error
          ? `Failed to spawn tilde-agentd: ${failure.error.message}`
          : `tilde-agentd exited before becoming ready (code ${failure.code ?? 'null'}, signal ${failure.signal ?? 'none'})`;
        throw await buildFailureError(logPath, headline, false);
      }

      if (Date.now() >= deadline) {
        throw await buildFailureError(
          logPath,
          `Timed out waiting for tilde-agentd to start (${timeoutMs} ms)`,
          true,
        );
      }

      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
  } finally {
    spawned?.cleanup();
  }
}

async function waitForInFlightWithDeadline(
  inFlight: Promise<DaemonStatus>,
  deadline: number,
  logPath: string,
  timeoutMs: number,
): Promise<{ status?: DaemonStatus; retry: boolean }> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw await buildFailureError(
      logPath,
      `Timed out waiting for tilde-agentd to start (${timeoutMs} ms)`,
      true,
    );
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      inFlight.then(
        (status) => ({ status, retry: false }),
        (err: unknown) => {
          // Only retry when the leader failed due to its own shorter timeout;
          // propagate definitive crashes or spawn errors directly to waiters.
          if (err instanceof DaemonStartTimeoutError) {
            return { retry: true };
          }
          throw err;
        },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void buildFailureError(
            logPath,
            `Timed out waiting for tilde-agentd to start (${timeoutMs} ms)`,
            true,
          ).then(reject, reject);
        }, remaining);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Ensures `tilde-agentd` is running, starting it via `systemd --user` or detached spawn if needed.
 * Concurrent calls for the same socket coalesce onto a single startup attempt.
 */
export async function ensureDaemon(options: {
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<DaemonStatus & { started: boolean }> {
  const { paths, env } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;

  await assertAvailable(paths);

  const existing = await probeHealth(paths.socketPath, HEALTH_PROBE_TIMEOUT_MS);
  if (existing) {
    return { ...(await buildRunningStatus(paths, env, existing)), started: false };
  }

  if (env.TILDE_NO_AUTOSTART === '1') {
    throw new DaemonUnavailableError('tilde-agentd is not running (auto-start disabled)');
  }

  const socketKey = path.resolve(paths.socketPath);
  const deadline = Date.now() + timeoutMs;
  const logPath = path.join(paths.dataDir, 'agentd.log');

  while (true) {
    const existingInFlight = inFlightStarts.get(socketKey);
    if (existingInFlight) {
      const outcome = await waitForInFlightWithDeadline(
        existingInFlight,
        deadline,
        logPath,
        timeoutMs,
      );
      if (outcome.status) {
        return { ...outcome.status, started: false };
      }
      // Leader timed out; check whether daemon finished booting before re-entering the leader check.
      const afterTimeoutHealth = await probeHealth(paths.socketPath, HEALTH_PROBE_TIMEOUT_MS);
      if (afterTimeoutHealth) {
        return { ...(await buildRunningStatus(paths, env, afterTimeoutHealth)), started: false };
      }
      continue;
    }

    if (Date.now() >= deadline) {
      throw await buildFailureError(
        logPath,
        `Timed out waiting for tilde-agentd to start (${timeoutMs} ms)`,
        true,
      );
    }

    const remainingTimeout = deadline - Date.now();
    const startPromise = startDaemonOnce(paths, env, remainingTimeout);
    inFlightStarts.set(socketKey, startPromise);

    try {
      const status = await startPromise;
      return { ...status, started: true };
    } finally {
      if (inFlightStarts.get(socketKey) === startPromise) {
        inFlightStarts.delete(socketKey);
      }
    }
  }
}

/**
 * Stops `tilde-agentd` cleanly via `systemctl --user stop` (when unit is active) or `SIGTERM`.
 */
export async function stopDaemon(options: {
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<{ wasRunning: boolean }> {
  const { paths, env } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  const health = await probeHealth(paths.socketPath, HEALTH_PROBE_TIMEOUT_MS);
  const lockInfo = health ? undefined : await inspectDaemonLock(paths);
  const targetPid =
    health?.pid ?? (lockInfo && lockInfo.status === 'live' ? lockInfo.pid : undefined);
  const targetStarttime =
    lockInfo && lockInfo.status === 'live' ? lockInfo.starttime : undefined;

  if (targetPid === undefined) {
    return { wasRunning: false };
  }

  const systemd = await probeSystemdUser(env);
  let stoppedViaSystemd = false;
  if (systemd.unitActive) {
    const systemctl = await findExecutable('systemctl', env);
    if (systemctl) {
      stoppedViaSystemd = true;
      const res = await runCommand(systemctl, ['--user', 'stop', SYSTEMD_UNIT], {
        env,
        timeoutMs,
      });
      if (res.code !== 0) {
        const stillUp = await probeHealth(paths.socketPath, 200);
        if (stillUp) {
          const detail = res.stderr.trim() || `exit code ${res.code ?? 'null'}`;
          throw new Error(`Failed to stop ${SYSTEMD_UNIT}: ${detail}`);
        }
      }
    }
  }

  if (!stoppedViaSystemd) {
    // Re-verify lock starttime before signaling a PID discovered via the data-root lock.
    let safeToSignal = true;
    if (targetStarttime !== undefined) {
      const recheck = await inspectDaemonLock(paths);
      safeToSignal =
        recheck.status === 'live' &&
        recheck.pid === targetPid &&
        recheck.starttime === targetStarttime;
    }
    if (safeToSignal) {
      try {
        process.kill(targetPid, 'SIGTERM');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
          throw err;
        }
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (true) {
    const stillHealthy = await probeHealth(paths.socketPath, 200);
    const lockNow = await inspectDaemonLock(paths);
    const lockStillLive =
      lockNow.status === 'live' &&
      lockNow.pid === targetPid &&
      (targetStarttime === undefined || lockNow.starttime === targetStarttime);
    const stillAlive =
      stillHealthy !== undefined ||
      lockStillLive ||
      (targetPid !== process.pid && (await isPidAlive(targetPid)));
    if (!stillAlive) {
      return { wasRunning: true };
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for tilde-agentd (pid ${targetPid}) to stop after ${timeoutMs} ms`,
      );
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Inspects daemon running state and manager without starting anything.
 */
export async function probeDaemonStatus(options: {
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
}): Promise<DaemonStatus & { unitInstalled: boolean; unitEnabled: boolean; unitActive: boolean }> {
  const [health, systemd] = await Promise.all([
    probeHealth(options.paths.socketPath, HEALTH_PROBE_TIMEOUT_MS),
    probeSystemdUser(options.env),
  ]);
  if (!health) {
    return {
      running: false,
      socketPath: options.paths.socketPath,
      unitInstalled: systemd.unitInstalled,
      unitEnabled: systemd.unitEnabled,
      unitActive: systemd.unitActive,
    };
  }
  return {
    running: true,
    pid: health.pid,
    version: health.version,
    manager: systemd.unitActive ? 'systemd' : 'spawned',
    socketPath: options.paths.socketPath,
    unitInstalled: systemd.unitInstalled,
    unitEnabled: systemd.unitEnabled,
    unitActive: systemd.unitActive,
  };
}
