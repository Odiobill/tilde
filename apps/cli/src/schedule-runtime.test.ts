import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readScheduleDiagnostics } from '@tilde/linux';
import {
  resolveRuntimePaths,
  resolveScheduleInstallPaths,
  type DaemonClient,
  type TildeRpcMethod,
  type TildeRpcMethods,
} from '@tilde/protocol';
import { ExitCode } from './context.js';
import { runBinding, writeScheduleRuntimeMetadata } from './schedule-runtime.js';

describe('schedule-runtime (M4B.4)', () => {
  it('cron without runtime variables reaches exactly the expected daemon', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b4-prefix with space-'));
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const prefixDir = path.join(tmpRoot, 'custom prefix');
      const homeDir = path.join(tmpRoot, 'home');
      const xdgDataHome = path.join(tmpRoot, 'xdg-data');
      const xdgConfigHome = path.join(tmpRoot, 'xdg-config');
      const xdgRuntimeDir = path.join(tmpRoot, 'xdg-run');
      const expectedPaths = resolveRuntimePaths(
        {
          HOME: homeDir,
          XDG_DATA_HOME: xdgDataHome,
          XDG_CONFIG_HOME: xdgConfigHome,
          XDG_RUNTIME_DIR: xdgRuntimeDir,
        },
        uid,
      );
      await fs.mkdir(expectedPaths.socketDir, { recursive: true, mode: 0o700 });
      const expectedSocket = expectedPaths.socketPath;
      const launcherPath = path.join(prefixDir, 'bin', 'tilde');
      const bindingId = '7b62e901d4ab42669dd6d6212e3b92ce';

      await writeScheduleRuntimeMetadata({
        prefixDir,
        uid,
        installationId: 'inst-expected-1',
        launcherPath,
        env: {
          HOME: homeDir,
          XDG_DATA_HOME: xdgDataHome,
          XDG_CONFIG_HOME: xdgConfigHome,
          XDG_RUNTIME_DIR: xdgRuntimeDir,
        },
      });

      let socket = '';
      let spawns = 0;
      let stdout = '';
      let stderr = '';
      const triggeredBindings: string[] = [];

      // 1. Minimal cron environment (no XDG_*, no HOME, stripped PATH) reaches exact expected socket.
      const admittedCode = await runBinding(bindingId, {
        prefixDir,
        uid,
        env: { PATH: '/usr/bin:/bin' },
        writeStdout: (s) => {
          stdout += s;
        },
        writeStderr: (s) => {
          stderr += s;
        },
        spawnDaemon: async () => {
          spawns += 1;
        },
        connectSocket: async (socketPath): Promise<DaemonClient> => {
          socket = socketPath;
          return {
            async call<M extends TildeRpcMethod>(
              method: M,
              params: TildeRpcMethods[M]['params'],
            ): Promise<TildeRpcMethods[M]['result']> {
              if (method === 'health') {
                return {
                  ok: true,
                  pid: 4242,
                  version: '0.3.0',
                  installationId: 'inst-expected-1',
                } as TildeRpcMethods[M]['result'];
              }
              if (method === 'schedules.trigger') {
                triggeredBindings.push((params as { bindingId: string }).bindingId);
                return { status: 'admitted', runId: 'run-1' } as TildeRpcMethods[M]['result'];
              }
              throw new Error(`Unexpected RPC: ${method}`);
            },
            onEvent: () => () => undefined,
            onClose: () => () => undefined,
            close: () => undefined,
          };
        },
      });
      assert.equal(admittedCode, ExitCode.Ok);
      assert.deepEqual(triggeredBindings, [bindingId]);

      // 2. Offline daemon records exactly 1 private diagnostic, stays silent, never spawns.
      const offlineCode = await runBinding(bindingId, {
        prefixDir,
        uid,
        env: { PATH: '/usr/bin:/bin' },
        writeStdout: (s) => {
          stdout += s;
        },
        writeStderr: (s) => {
          stderr += s;
        },
        spawnDaemon: async () => {
          spawns += 1;
        },
        connectSocket: async () => {
          throw new Error('ENOENT: daemon socket missing');
        },
      });
      assert.equal(offlineCode, ExitCode.DaemonUnavailable);

      const installPaths = resolveScheduleInstallPaths(prefixDir);
      const diagnostics = await readScheduleDiagnostics(installPaths.diagnosticsPath, uid);
      const offlineDiagnostics = diagnostics.filter((d) => d.code === 'DAEMON_OFFLINE').length;
      const diagStats = await fs.lstat(installPaths.diagnosticsPath);
      assert.equal(diagStats.mode & 0o777, 0o600);

      assert.equal(socket, expectedSocket);
      assert.equal(spawns, 0);
      assert.equal(stdout + stderr, '');
      assert.equal(offlineDiagnostics, 1);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('refuses wrong UID and wrong installation ID silently without spawning a daemon', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b4-mismatch-'));
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const prefixDir = path.join(tmpRoot, 'prefix');
      const homeDir = path.join(tmpRoot, 'home');
      const runtimeDir = path.join(tmpRoot, 'run');
      await fs.mkdir(path.join(runtimeDir, 'tilde'), { recursive: true, mode: 0o700 });

      await writeScheduleRuntimeMetadata({
        prefixDir,
        uid,
        installationId: 'inst-alpha',
        launcherPath: path.join(prefixDir, 'bin', 'tilde'),
        env: { HOME: homeDir, XDG_RUNTIME_DIR: runtimeDir },
      });

      const bindingId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      let output = '';
      let spawns = 0;

      // Wrong UID
      const wrongUidCode = await runBinding(bindingId, {
        prefixDir,
        uid: uid + 1,
        env: {},
        writeStdout: (s) => {
          output += s;
        },
        writeStderr: (s) => {
          output += s;
        },
        spawnDaemon: async () => {
          spawns += 1;
        },
      });
      assert.notEqual(wrongUidCode, ExitCode.Ok);

      // Wrong installationId reported by daemon health
      let triggerCalled = false;
      const wrongInstCode = await runBinding(bindingId, {
        prefixDir,
        uid,
        env: {},
        writeStdout: (s) => {
          output += s;
        },
        writeStderr: (s) => {
          output += s;
        },
        spawnDaemon: async () => {
          spawns += 1;
        },
        connectSocket: async (): Promise<DaemonClient> => ({
          async call<M extends TildeRpcMethod>(
            method: M,
          ): Promise<TildeRpcMethods[M]['result']> {
            if (method === 'health') {
              return {
                ok: true,
                pid: 999,
                version: '0.3.0',
                installationId: 'inst-beta-other',
              } as TildeRpcMethods[M]['result'];
            }
            triggerCalled = true;
            return { status: 'admitted' } as TildeRpcMethods[M]['result'];
          },
          onEvent: () => () => undefined,
          onClose: () => () => undefined,
          close: () => undefined,
        }),
      });
      assert.notEqual(wrongInstCode, ExitCode.Ok);
      assert.equal(triggerCalled, false);
      assert.equal(spawns, 0);
      assert.equal(output, '');

      const installPaths = resolveScheduleInstallPaths(prefixDir);
      const diagnostics = await readScheduleDiagnostics(installPaths.diagnosticsPath, uid);
      assert.ok(diagnostics.some((d) => d.code === 'INSTALLATION_MISMATCH'));

      // Review #8: missing installationId in health must fail closed too!
      let triggerCalledWhenMissing = false;
      const missingInstCode = await runBinding(bindingId, {
        prefixDir,
        uid,
        env: {},
        connectSocket: async (): Promise<DaemonClient> => ({
          async call<M extends TildeRpcMethod>(
            method: M,
          ): Promise<TildeRpcMethods[M]['result']> {
            if (method === 'health') {
              return { ok: true, pid: 999, version: '0.2.1' } as TildeRpcMethods[M]['result'];
            }
            triggerCalledWhenMissing = true;
            return { status: 'admitted' } as TildeRpcMethods[M]['result'];
          },
          onEvent: () => () => undefined,
          onClose: () => () => undefined,
          close: () => undefined,
        }),
      });
      assert.notEqual(missingInstCode, ExitCode.Ok);
      assert.equal(triggerCalledWhenMissing, false);

      // Minor #5: Concurrent appendScheduleDiagnostic calls must not lose records under lock!
      const { appendScheduleDiagnostic } = await import('@tilde/linux');
      const concurrentDiagPath = path.join(tmpRoot, 'concurrent-diag', 'diagnostics.ndjson');
      await Promise.all(
        Array.from({ length: 16 }, (_, idx) =>
          appendScheduleDiagnostic(
            concurrentDiagPath,
            {
              bindingId: `${idx.toString(16).padStart(32, '0')}`,
              code: 'DAEMON_OFFLINE',
              category: `cat_${idx}`,
            },
            uid,
          ),
        ),
      );
      const allConcurrent = await readScheduleDiagnostics(concurrentDiagPath, uid);
      assert.equal(allConcurrent.length, 16, 'All 16 concurrent diagnostic records must be preserved');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
