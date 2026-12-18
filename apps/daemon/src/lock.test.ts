import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { acquireDaemonLock, parseProcStatStarttime } from './lock.js';
import { DaemonAlreadyRunningError } from './index.js';

const tempDirs: string[] = [];

async function makePaths(): Promise<RuntimePaths> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-daemon-lock-'));
  tempDirs.push(root);
  return resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
}

async function spawnExitedChildPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  });
  const pid = child.pid;
  assert.ok(typeof pid === 'number' && pid > 0, 'Expected child pid');
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  return pid;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('parseProcStatStarttime', () => {
  it('extracts field 22 even when comm contains spaces and parentheses', () => {
    const stat =
      '1234 (tilde (agentd) helper) S 1 1234 1234 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 987654321 1000 10';
    assert.equal(parseProcStatStarttime(stat), '987654321');
  });
});

describe('acquireDaemonLock', () => {
  it('acquires a 0600 lock in dataDir and releases it', async () => {
    const paths = await makePaths();
    const lock = await acquireDaemonLock(paths);

    try {
      assert.equal(lock.lockPath, path.join(paths.dataDir, 'agentd.lock'));

      const dirStat = await fs.stat(paths.dataDir);
      assert.equal(dirStat.mode & 0o777, 0o700);

      const lockStat = await fs.stat(lock.lockPath);
      assert.equal(lockStat.mode & 0o777, 0o600);

      const payload = JSON.parse(await fs.readFile(lock.lockPath, 'utf8')) as {
        pid: number;
        starttime: string;
      };
      assert.equal(payload.pid, process.pid);
      assert.ok(typeof payload.starttime === 'string' && payload.starttime.length > 0);
    } finally {
      await lock.release();
    }

    await assert.rejects(() => fs.lstat(lock.lockPath), { code: 'ENOENT' });
    // Releasing a second time is a safe no-op
    await lock.release();
  });

  it('second acquisition while the first is held throws DAEMON_ALREADY_RUNNING', async () => {
    const paths = await makePaths();
    const first = await acquireDaemonLock(paths);

    try {
      await assert.rejects(
        () => acquireDaemonLock(paths),
        (err: unknown) =>
          err instanceof DaemonAlreadyRunningError &&
          err.code === 'DAEMON_ALREADY_RUNNING' &&
          err.pid === process.pid,
      );
    } finally {
      await first.release();
    }

    const reacquired = await acquireDaemonLock(paths);
    await reacquired.release();
  });

  it('stale lock from a dead pid is replaced', async () => {
    const paths = await makePaths();
    const deadPid = await spawnExitedChildPid();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(paths.dataDir, 'agentd.lock');
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: deadPid, starttime: '1' }),
      { mode: 0o600 },
    );

    const lock = await acquireDaemonLock(paths);
    try {
      const payload = JSON.parse(await fs.readFile(lock.lockPath, 'utf8')) as {
        pid: number;
      };
      assert.equal(payload.pid, process.pid);
    } finally {
      await lock.release();
    }
  });

  it('pid reuse is detected via starttime', async () => {
    const paths = await makePaths();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(paths.dataDir, 'agentd.lock');
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, starttime: '0' }),
      { mode: 0o600 },
    );

    const otherPid = process.pid + 1;
    const lock = await acquireDaemonLock(paths, { pid: otherPid });
    try {
      const payload = JSON.parse(await fs.readFile(lock.lockPath, 'utf8')) as {
        pid: number;
      };
      assert.equal(payload.pid, otherPid);
    } finally {
      await lock.release();
    }

    await assert.rejects(() => fs.lstat(lockPath), { code: 'ENOENT' });
  });

  it('treats unparseable lock file as stale and replaces it', async () => {
    const paths = await makePaths();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(paths.dataDir, 'agentd.lock');
    await fs.writeFile(lockPath, '{not-valid-json', { mode: 0o600 });

    const lock = await acquireDaemonLock(paths);
    try {
      const payload = JSON.parse(await fs.readFile(lock.lockPath, 'utf8')) as {
        pid: number;
      };
      assert.equal(payload.pid, process.pid);
    } finally {
      await lock.release();
    }
  });

  it('concurrent acquisitions: exactly one wins', async () => {
    const paths = await makePaths();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => acquireDaemonLock(paths, { pid: process.pid })),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 4);

    for (const r of rejected) {
      assert.ok(r.reason instanceof DaemonAlreadyRunningError);
      assert.equal(r.reason.code, 'DAEMON_ALREADY_RUNNING');
    }

    await fulfilled[0].value.release();
  });

  it('concurrent acquisitions against a stale lock: exactly one wins', async () => {
    const paths = await makePaths();
    const deadPid = await spawnExitedChildPid();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(paths.dataDir, 'agentd.lock'),
      JSON.stringify({ pid: deadPid, starttime: '1' }),
      { mode: 0o600 },
    );

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => acquireDaemonLock(paths, { pid: process.pid })),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 4);

    for (const r of rejected) {
      assert.ok(r.reason instanceof DaemonAlreadyRunningError);
      assert.equal(r.reason.code, 'DAEMON_ALREADY_RUNNING');
    }

    await fulfilled[0].value.release();
  });

  it('release does not unlink a lock owned by another pid', async () => {
    const paths = await makePaths();
    const lock = await acquireDaemonLock(paths);

    await fs.writeFile(
      lock.lockPath,
      JSON.stringify({ pid: process.pid + 1, starttime: '999' }),
      { mode: 0o600 },
    );

    await lock.release();
    const stillThere = JSON.parse(await fs.readFile(lock.lockPath, 'utf8')) as {
      pid: number;
    };
    assert.equal(stillThere.pid, process.pid + 1);
  });

  it('times out instead of looping forever when .reap stays stale past deadline', async () => {
    const paths = await makePaths();
    const deadPid = await spawnExitedChildPid();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(paths.dataDir, 'agentd.lock');
    const reapPath = `${lockPath}.reap`;
    const stalePayload = JSON.stringify({ pid: deadPid, starttime: '1' });
    await fs.writeFile(lockPath, stalePayload, { mode: 0o600 });
    await fs.writeFile(reapPath, stalePayload, { mode: 0o600 });

    const origLink = fs.link;
    const origNow = Date.now;
    const baseNow = origNow();
    let nowCalls = 0;
    let reapLinkCalls = 0;

    fs.link = async (existingPath, newPath) => {
      if (String(newPath) === reapPath) {
        reapLinkCalls += 1;
        if (reapLinkCalls > 5) {
          throw new Error('Exceeded max reap retries without checking deadline');
        }
        const err = new Error('EEXIST') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }
      return origLink(existingPath, newPath);
    };
    Date.now = () => {
      nowCalls += 1;
      return nowCalls === 1 ? baseNow : baseNow + 2000;
    };

    try {
      await assert.rejects(
        () => acquireDaemonLock(paths),
        new RegExp(`Timed out acquiring daemon lock at ${lockPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      );
      assert.equal(reapLinkCalls, 1);
    } finally {
      fs.link = origLink;
      Date.now = origNow;
    }
  });
});
