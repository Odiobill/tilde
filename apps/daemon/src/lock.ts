import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isPidAlive } from '@tilde/linux';
import {
  assertAvailable,
  ensurePrivateDir,
  UnsafePrivateDirError,
  type RuntimePaths,
} from '@tilde/protocol';
import { DaemonAlreadyRunningError } from './server.js';

export interface DaemonLock {
  lockPath: string;
  release(): Promise<void>;
}

export interface AcquireDaemonLockOptions {
  pid?: number;
  maintenanceOperationId?: string;
}

export type DaemonLockInspection =
  | { status: 'missing' }
  | { status: 'live'; pid: number; starttime: string }
  | { status: 'stale' };

interface LockFilePayload {
  pid: number;
  starttime: string;
}

const LOCK_FILENAME = 'agentd.lock';
const REAP_WAIT_MS = 25;
const REAP_TIMEOUT_MS = 1000;

/**
 * Extracts Linux `/proc/<pid>/stat` field 22 (`starttime`).
 * Field 2 (`comm`) is wrapped in parentheses and may contain spaces or `)`,
 * so fields 3..N are parsed starting after `statText.lastIndexOf(')')`.
 */
export function parseProcStatStarttime(statText: string): string | undefined {
  const closeParenIdx = statText.lastIndexOf(')');
  if (closeParenIdx < 0) {
    return undefined;
  }
  const remainder = statText.slice(closeParenIdx + 1).trim();
  if (remainder.length === 0) {
    return undefined;
  }
  const fields = remainder.split(/\s+/);
  // Field 3 (state) is index 0, so field 22 (starttime) is index 19.
  const starttime = fields[19];
  return starttime && starttime.length > 0 ? starttime : undefined;
}

async function readProcStarttime(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    const statText = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return parseProcStatStarttime(statText);
  } catch {
    return undefined;
  }
}

function parseLockPayload(raw: string): LockFilePayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.pid !== 'number' ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0 ||
    typeof record.starttime !== 'string'
  ) {
    return undefined;
  }
  return {
    pid: record.pid,
    starttime: record.starttime,
  };
}

async function unlinkIfExists(filePath: string): Promise<void> {
  await fs.unlink(filePath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryCreateLockDirect(targetPath: string, content: string): Promise<boolean> {
  let handle;
  try {
    handle = await fs.open(targetPath, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
  }

  try {
    await handle.writeFile(content, 'utf8');
    await handle.chmod(0o600);
    return true;
  } catch (err) {
    await unlinkIfExists(targetPath).catch(() => undefined);
    throw err;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function tryCreateLock(targetPath: string, content: string): Promise<boolean> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }

    try {
      await fs.link(tmpPath, targetPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      if (code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
        return await tryCreateLockDirect(targetPath, content);
      }
      throw err;
    }
  } finally {
    await unlinkIfExists(tmpPath).catch(() => undefined);
  }
}

async function inspectLockFile(
  filePath: string,
): Promise<DaemonLockInspection> {
  let stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing' };
    }
    throw err;
  }

  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked lock path: ${filePath}`);
  }
  if (stats.isDirectory()) {
    throw new UnsafePrivateDirError(`Lock path exists and is a directory: ${filePath}`);
  }

  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing' };
    }
    throw err;
  }

  const payload = parseLockPayload(raw);
  if (!payload || payload.starttime.length === 0) {
    return { status: 'stale' };
  }

  const alive = await isPidAlive(payload.pid);
  if (!alive) {
    return { status: 'stale' };
  }

  const currentStarttime = await readProcStarttime(payload.pid);
  if (currentStarttime !== undefined && payload.starttime === currentStarttime) {
    return { status: 'live', pid: payload.pid, starttime: payload.starttime };
  }

  return { status: 'stale' };
}

/**
 * Inspects the persistent data-root daemon lock without modifying it.
 */
export async function inspectDaemonLock(paths: RuntimePaths): Promise<DaemonLockInspection> {
  return await inspectLockFile(path.join(paths.dataDir, LOCK_FILENAME));
}

function buildLockHandle(
  lockPath: string,
  pid: number,
  starttime: string,
): DaemonLock {
  let released = false;
  let releasePromise: Promise<void> | undefined;

  return {
    lockPath,
    release(): Promise<void> {
      if (released) {
        return Promise.resolve();
      }
      if (releasePromise) {
        return releasePromise;
      }

      releasePromise = (async () => {
        try {
          const raw = await fs.readFile(lockPath, 'utf8');
          const parsed = parseLockPayload(raw);
          if (
            parsed &&
            parsed.pid === pid &&
            (starttime === '' || parsed.starttime === starttime)
          ) {
            await unlinkIfExists(lockPath);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
        } finally {
          released = true;
          releasePromise = undefined;
        }
      })();

      return releasePromise;
    },
  };
}

/**
 * Acquires the persistent single-instance `0600` daemon lock in `paths.dataDir`.
 * Replaces stale locks from exited or PID-reused processes; throws `DaemonAlreadyRunningError`
 * when an active instance with matching PID and `/proc/<pid>/stat` starttime holds the lock.
 */
export async function acquireDaemonLock(
  paths: RuntimePaths,
  options?: AcquireDaemonLockOptions,
): Promise<DaemonLock> {
  const pid = options?.pid ?? process.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`Invalid daemon lock pid: ${pid}`);
  }

  const maintenanceCheck = options?.maintenanceOperationId
    ? { expectedOperationId: options.maintenanceOperationId }
    : undefined;
  await assertAvailable(paths, maintenanceCheck);

  await ensurePrivateDir(paths.dataDir);
  const lockPath = path.join(paths.dataDir, LOCK_FILENAME);
  const starttime = (await readProcStarttime(pid)) ?? '';
  const payloadText = JSON.stringify({ pid, starttime });

  const finalizeLock = async (): Promise<DaemonLock> => {
    const handle = buildLockHandle(lockPath, pid, starttime);
    try {
      await assertAvailable(paths, maintenanceCheck);
      return handle;
    } catch (err) {
      await handle.release().catch(() => undefined);
      throw err;
    }
  };

  if (await tryCreateLock(lockPath, payloadText)) {
    return await finalizeLock();
  }

  const initialStatus = await inspectLockFile(lockPath);
  if (initialStatus.status === 'live') {
    throw new DaemonAlreadyRunningError(paths.socketPath, initialStatus.pid);
  }

  // If the previous lock vanished between open/link and inspection, retry directly once.
  if (initialStatus.status === 'missing') {
    if (await tryCreateLock(lockPath, payloadText)) {
      return await finalizeLock();
    }
    const rechecked = await inspectLockFile(lockPath);
    if (rechecked.status === 'live') {
      throw new DaemonAlreadyRunningError(paths.socketPath, rechecked.pid);
    }
  }

  // Serialize stale lock cleanup using a transient `.reap` lock owned by this OS process
  // so two concurrent startups seeing a stale lock cannot unlink the winner's new lock.
  const reapPath = `${lockPath}.reap`;
  const selfStarttime =
    pid === process.pid ? starttime : (await readProcStarttime(process.pid)) ?? '';
  const reapPayloadText = JSON.stringify({ pid: process.pid, starttime: selfStarttime });
  const deadline = Date.now() + REAP_TIMEOUT_MS;

  while (true) {
    const acquiredReap = await tryCreateLock(reapPath, reapPayloadText);
    if (acquiredReap) {
      try {
        const current = await inspectLockFile(lockPath);
        if (current.status === 'live') {
          throw new DaemonAlreadyRunningError(paths.socketPath, current.pid);
        }
        if (current.status === 'stale') {
          await unlinkIfExists(lockPath);
        }
        if (await tryCreateLock(lockPath, payloadText)) {
          return await finalizeLock();
        }
        const after = await inspectLockFile(lockPath);
        if (after.status === 'live') {
          throw new DaemonAlreadyRunningError(paths.socketPath, after.pid);
        }
        throw new Error(`Failed to acquire daemon lock at ${lockPath} after stale cleanup`);
      } finally {
        await unlinkIfExists(reapPath).catch(() => undefined);
      }
    }

    const reapStatus = await inspectLockFile(reapPath);
    if (reapStatus.status === 'stale') {
      await unlinkIfExists(reapPath);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring daemon lock at ${lockPath}`);
      }
      continue;
    }

    if (reapStatus.status === 'missing') {
      if (await tryCreateLock(lockPath, payloadText)) {
        return await finalizeLock();
      }
      const after = await inspectLockFile(lockPath);
      if (after.status === 'live') {
        throw new DaemonAlreadyRunningError(paths.socketPath, after.pid);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring daemon lock at ${lockPath}`);
      }
      continue;
    }

    if (Date.now() >= deadline) {
      const finalCheck = await inspectLockFile(lockPath);
      if (finalCheck.status === 'live') {
        throw new DaemonAlreadyRunningError(paths.socketPath, finalCheck.pid);
      }
      throw new Error(`Timed out waiting for active daemon lock cleanup at ${lockPath}`);
    }

    await sleep(REAP_WAIT_MS);
    const lockCheck = await inspectLockFile(lockPath);
    if (lockCheck.status === 'live') {
      throw new DaemonAlreadyRunningError(paths.socketPath, lockCheck.pid);
    }
  }
}
