import { randomBytes } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDir, UnsafePrivateDirError, type RuntimePaths } from '@tilde/protocol';

const MAX_STATE_FILE_BYTES = 64 * 1024;

export interface WebRuntimeState {
  pid: number;
  port: number;
  controlPort?: number;
  mode?: 'local' | 'proxy' | 'direct';
  url?: string;
  adminSecret: string;
  startedAt: string;
  version: string;
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function assertSafeStateFileStats(filePath: string, stats: Stats, expectedUid: number): void {
  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked web state file: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new UnsafePrivateDirError(`Web state path is not a regular file: ${filePath}`);
  }
  if (stats.uid !== expectedUid) {
    throw new UnsafePrivateDirError(
      `Web state file owner UID ${stats.uid} does not match expected UID ${expectedUid}: ${filePath}`,
    );
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(
      `Web state file has unsafe permissions (${(stats.mode & 0o777).toString(8).padStart(4, '0')}): ${filePath}`,
    );
  }
}

async function assertExistingStatePathSafe(filePath: string, expectedUid: number): Promise<void> {
  let stats: Stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }
  assertSafeStateFileStats(filePath, stats, expectedUid);
}

function parseWebRuntimeState(raw: string): WebRuntimeState | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.pid !== 'number' ||
    !Number.isInteger(obj.pid) ||
    obj.pid <= 0 ||
    typeof obj.port !== 'number' ||
    !Number.isInteger(obj.port) ||
    obj.port <= 0 ||
    obj.port > 65535 ||
    typeof obj.adminSecret !== 'string' ||
    obj.adminSecret.length === 0 ||
    typeof obj.startedAt !== 'string' ||
    obj.startedAt.length === 0 ||
    typeof obj.version !== 'string' ||
    obj.version.length === 0
  ) {
    return undefined;
  }
  const { controlPort, mode, url } = obj;
  if (controlPort !== undefined && (typeof controlPort !== 'number' ||
      !Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535)) return undefined;
  if (mode !== undefined && mode !== 'local' && mode !== 'proxy' && mode !== 'direct') return undefined;
  if ((mode === 'proxy' || mode === 'direct') && (!controlPort || !url)) return undefined;
  if (url !== undefined) {
    if (typeof url !== 'string') return undefined;
    try {
      const parsed = new URL(url);
      if (parsed.origin !== url || parsed.protocol !== (mode === 'proxy' ? 'https:' : 'http:')) return undefined;
      if (mode !== 'proxy' && (Number(parsed.port || 80) !== obj.port ||
          (mode !== 'direct' && parsed.hostname !== '127.0.0.1'))) return undefined;
    } catch { return undefined; }
  }
  return {
    ...(controlPort !== undefined && { controlPort }),
    ...(mode && { mode }),
    ...(url && { url }),
    pid: obj.pid,
    port: obj.port,
    adminSecret: obj.adminSecret,
    startedAt: obj.startedAt,
    version: obj.version,
  };
}

/**
 * Atomically writes `web.json` with mode `0600` inside the verified `0700` `paths.socketDir`.
 * Refuses symlinked or group/other-accessible pre-existing state files.
 */
export async function writeWebState(paths: RuntimePaths, state: WebRuntimeState): Promise<void> {
  const uid = currentUid();
  await ensurePrivateDir(paths.socketDir, uid);
  await assertExistingStatePathSafe(paths.webStatePath, uid);

  const tmpPath = path.join(
    paths.socketDir,
    `.web.json.tmp.${process.pid}.${randomBytes(8).toString('hex')}`,
  );
  const payload = `${JSON.stringify(state)}\n`;

  let handle: fs.FileHandle | undefined;
  let moved = false;
  try {
    handle = await fs.open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;

    await assertExistingStatePathSafe(paths.webStatePath, uid);
    await fs.rename(tmpPath, paths.webStatePath);
    moved = true;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (!moved) {
      await fs.unlink(tmpPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') {
          throw err;
        }
      });
    }
  }
}

/**
 * Reads and validates `web.json`, refusing symlinks, non-files, wrong owners,
 * or group/other-accessible permissions (`mode & 0o077 !== 0`).
 */
export async function readWebState(paths: RuntimePaths): Promise<WebRuntimeState | undefined> {
  const uid = currentUid();
  let stats: Stats;
  try {
    stats = await fs.lstat(paths.webStatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw err;
  }
  assertSafeStateFileStats(paths.webStatePath, stats, uid);

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(paths.webStatePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    if (code === 'ELOOP') {
      throw new UnsafePrivateDirError(`Refusing symlinked web state file: ${paths.webStatePath}`);
    }
    throw err;
  }

  try {
    const fdStats = await handle.stat();
    assertSafeStateFileStats(paths.webStatePath, fdStats, uid);
    if (fdStats.size > MAX_STATE_FILE_BYTES) {
      return undefined;
    }
    const content = await handle.readFile('utf8');
    return parseWebRuntimeState(content);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Unlinks `web.json`, optionally only when the recorded `pid` matches `expectedPid`.
 */
export async function removeWebState(paths: RuntimePaths, expectedPid?: number): Promise<void> {
  if (expectedPid !== undefined) {
    const current = await readWebState(paths);
    if (!current || current.pid !== expectedPid) {
      return;
    }
  }
  await fs.unlink(paths.webStatePath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  });
}
