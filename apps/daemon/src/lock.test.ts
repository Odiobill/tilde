import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  acquireMaintenance,
  assertAvailable,
  recoverStaleMaintenance,
  resolveRuntimePaths,
  type RuntimePaths,
} from '@tilde/protocol';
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

  it('rejects daemon lock acquisition with MAINTENANCE across different runtime directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-maint-lock-'));
    tempDirs.push(root);
    const sharedData = path.join(root, 'data');
    const sharedConfig = path.join(root, 'config');
    const pathsA = resolveRuntimePaths({
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: sharedData,
      XDG_CONFIG_HOME: sharedConfig,
      XDG_RUNTIME_DIR: path.join(root, 'runtime-a'),
    });
    const pathsB = resolveRuntimePaths({
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: sharedData,
      XDG_CONFIG_HOME: sharedConfig,
      XDG_RUNTIME_DIR: path.join(root, 'runtime-b'),
    });

    const maint = await acquireMaintenance(pathsA, { reason: 'test-backup' });
    try {
      await assert.rejects(() => assertAvailable(pathsB), { code: 'MAINTENANCE' });
      await assert.rejects(() => acquireDaemonLock(pathsB), { code: 'MAINTENANCE' });

      const stat = await fs.lstat(pathsA.maintenancePath);
      assert.equal(stat.mode & 0o777, 0o600);

      // Maintenance owner itself can acquire the daemon writer lock using its operationId.
      const heldForMaintenance = await acquireDaemonLock(pathsB, {
        maintenanceOperationId: maint.operationId,
      });
      await heldForMaintenance.release();
    } finally {
      await maint.release();
    }

    const normalLock = await acquireDaemonLock(pathsB);
    await normalLock.release();
  });

  it('never breaks a live maintenance lock by age alone and requires explicit recovery for stale phases', async () => {
    const paths = await makePaths();
    const maint = await acquireMaintenance(paths, { reason: 'long-op' });
    try {
      // Backdate createdAt/updatedAt and file mtime by 30 days to simulate an old live lock.
      const raw = JSON.parse(await fs.readFile(paths.maintenancePath, 'utf8')) as Record<string, unknown>;
      raw.createdAt = '2020-01-01T00:00:00.000Z';
      raw.updatedAt = '2020-01-01T00:00:00.000Z';
      await fs.writeFile(paths.maintenancePath, JSON.stringify(raw), { mode: 0o600 });
      const oldDate = new Date('2020-01-01T00:00:00.000Z');
      await fs.utimes(paths.maintenancePath, oldDate, oldDate);

      await assert.rejects(() => acquireMaintenance(paths, { reason: 'contender' }), {
        code: 'MAINTENANCE',
      });
      await assert.rejects(() => recoverStaleMaintenance(paths), {
        code: 'MAINTENANCE',
      });
    } finally {
      await maint.release();
    }

    // Simulate a crashed maintenance marker in a mutating phase from an exited PID.
    const deadPid = await spawnExitedChildPid();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      paths.maintenancePath,
      JSON.stringify({
        version: 1,
        operationId: 'op-crashed-active',
        reason: 'restore',
        phase: 'active',
        pid: deadPid,
        starttime: '1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      { mode: 0o600 },
    );

    // Ordinary startup and non-forced recovery stay fenced.
    await assert.rejects(() => assertAvailable(paths), { code: 'MAINTENANCE' });
    await assert.rejects(() => acquireDaemonLock(paths), { code: 'MAINTENANCE' });
    await assert.rejects(() => recoverStaleMaintenance(paths), { code: 'MAINTENANCE' });

    // Explicit dirty-phase recovery clears the stale fence.
    const recovered = await recoverStaleMaintenance(paths, { allowDirtyPhase: true });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.previous?.operationId, 'op-crashed-active');
    await assertAvailable(paths);
  });

  it('simultaneous daemon lock and maintenance acquisitions never allow both to run unguarded', async () => {
    const paths = await makePaths();
    for (let i = 0; i < 6; i += 1) {
      const [daemonResult, maintResult] = await Promise.allSettled([
        acquireDaemonLock(paths),
        acquireMaintenance(paths, { reason: `race-${i}` }),
      ]);

      if (daemonResult.status === 'fulfilled' && maintResult.status === 'fulfilled') {
        // If daemon won the lock before maintenance was written, maintenance has not yet acquired
        // the daemon lock — acquiring daemon lock for maintenance MUST fail with DAEMON_ALREADY_RUNNING
        // until daemon releases.
        await assert.rejects(
          () => acquireDaemonLock(paths, { maintenanceOperationId: maintResult.value.operationId }),
          { code: 'DAEMON_ALREADY_RUNNING' },
        );
        await daemonResult.value.release();
        const drainedLock = await acquireDaemonLock(paths, {
          maintenanceOperationId: maintResult.value.operationId,
        });
        await drainedLock.release();
        await maintResult.value.release();
      } else if (daemonResult.status === 'rejected' && maintResult.status === 'fulfilled') {
        assert.equal((daemonResult.reason as { code?: string }).code, 'MAINTENANCE');
        await maintResult.value.release();
      } else {
        assert.fail(
          `Unexpected race outcome: daemon=${daemonResult.status} maint=${maintResult.status}`,
        );
      }
    }
  });

  it('treats a live maintenance owner with unreadable /proc/<pid>/stat as live (fail closed), never stale', async () => {
    const paths = await makePaths();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      paths.maintenancePath,
      JSON.stringify({
        version: 1,
        operationId: 'op-unreadable-proc',
        reason: 'backup',
        phase: 'active',
        pid: process.pid,
        starttime: '999999999',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      }),
      { mode: 0o600 },
    );

    const { readMaintenanceMarker } = await import('@tilde/protocol');
    const inspected = await readMaintenanceMarker(paths, {
      isProcessAlive: () => true,
      readProcessStarttime: async () => undefined,
    });
    assert.equal(inspected.status, 'live');
  });
});
