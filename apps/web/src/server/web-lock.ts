import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { assertAvailable, ensurePrivateDir, type RuntimePaths } from '@tilde/protocol';
import { readWebState, removeWebState } from './state-file.js';
import type { AccessStore, OpenAccessStoreOptions } from './access-store.js';

export class WebBusyError extends Error {
  constructor() { super('Web gateway already running or being configured. Stop it first.'); }
}

async function starttime(pid: number): Promise<string | undefined> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    // Field 22, counting after the parenthesized comm (which can contain ')').
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (fields[0] === 'Z') return undefined;
    if (!fields[19]) throw new Error('Cannot determine web lock ownership');
    return fields[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function inspect(file: string): Promise<string | undefined> {
  try {
    const stats = await fs.lstat(file);
    if (!stats.isFile() || stats.uid !== process.getuid!() || stats.nlink !== 1 ||
        (stats.mode & 0o7777) !== 0o600 || stats.size > 4096) throw new Error('Unsafe web lock');
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Pre-lock gateways publish state only after listening. A live PID can be
// reused, so recover a stale record on connection refusal. Otherwise leave
// the listener and its control secret intact, even if HTTP is unresponsive.
async function clearStaleState(paths: RuntimePaths): Promise<void> {
  const state = await readWebState(paths);
  if (!state) return;
  if (!state.mode && await starttime(state.pid)) {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(state.port, '127.0.0.1');
      const busy = () => {
        socket.destroy();
        reject(new WebBusyError());
      };
      socket.once('connect', busy);
      socket.setTimeout(500, busy);
      socket.once('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve();
        else busy();
      });
    });
  }
  await removeWebState(paths, state.pid);
}

export interface AcquireWebLockOptions {
  maintenanceOperationId?: string;
}

export async function acquireWebLock(
  paths: RuntimePaths,
  options?: AcquireWebLockOptions,
): Promise<() => Promise<void>> {
  const maintenanceCheck = options?.maintenanceOperationId
    ? { expectedOperationId: options.maintenanceOperationId }
    : undefined;
  await assertAvailable(paths, maintenanceCheck);
  await ensurePrivateDir(paths.socketDir);
  await ensurePrivateDir(paths.dataDir);
  // A Linux abstract socket serializes stale-file replacement and also covers
  // launches sharing durable storage but using different XDG_RUNTIME_DIRs.
  // It carries no protocol and the kernel releases it on process death.
  const guards: ReturnType<typeof createServer>[] = [];
  const closeGuards = () => { for (const guard of guards) guard.close(); };
  const file = paths.webLockPath;
  let wrotePayload: string | undefined;
  try {
    const names = new Set<string>();
    for (const dir of [paths.dataDir, paths.socketDir]) {
      const { dev, ino } = await fs.stat(dir, { bigint: true });
      const name = `\0tilde-web-${dev}-${ino}`;
      if (names.has(name)) continue;
      names.add(name);
      const guard = createServer(socket => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        guard.once('error', (err: NodeJS.ErrnoException) =>
          reject(err.code === 'EADDRINUSE' ? new WebBusyError() : err));
        guard.listen(name, resolve);
      });
      guards.push(guard);
    }
    const previous = await inspect(file);
    if (previous) {
      let owner;
      try { owner = JSON.parse(previous); } catch { /* incomplete stale lock */ }
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && owner.starttime &&
          await starttime(owner.pid) === owner.starttime) throw new WebBusyError();
    }
    await clearStaleState(paths);
    const pid = process.pid;
    const time = await starttime(pid);
    if (!time) throw new Error('Cannot determine web lock ownership');
    const payload = JSON.stringify({ pid, starttime: time, nonce: randomUUID() });
    const temp = file + '.' + randomUUID();
    try {
      await fs.writeFile(temp, payload, { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, file);
      wrotePayload = payload;
    } finally { await fs.unlink(temp).catch(() => undefined); }
    await assertAvailable(paths, maintenanceCheck);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        if (await inspect(file) === payload) await fs.unlink(file);
      } finally { closeGuards(); }
    };
  } catch (error) {
    if (wrotePayload !== undefined) {
      try {
        if (await inspect(file) === wrotePayload) await fs.unlink(file);
      } catch { /* preserve original error */ }
    }
    closeGuards();
    throw error;
  }
}

export async function withStoppedWebStore<T>(
  paths: RuntimePaths,
  action: (store: AccessStore) => T | Promise<T>,
  options?: OpenAccessStoreOptions,
): Promise<T> {
  const release = await acquireWebLock(paths);
  try {
    const { openAccessStore } = await import('./access-store.js');
    const store = await openAccessStore(paths, undefined, options);
    try { return await action(store); } finally { store.close(); }
  } finally { await release(); }
}
