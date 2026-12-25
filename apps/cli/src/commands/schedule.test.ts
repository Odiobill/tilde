import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  resolveScheduleInstallPaths,
  type Binding,
  type DaemonClient,
  type Schedule,
  type TildeRpcMethod,
  type TildeRpcMethods,
} from '@tilde/protocol';
import { parseCli } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';
import { createStyle } from '../format.js';
import { runScheduleCommand } from './schedule.js';

function makeTestContext(options: {
  isTTY: boolean;
  stdinLines?: string[];
  handler: (method: TildeRpcMethod, params: unknown) => Promise<unknown>;
}): {
  ctx: CliContext;
  getStdout: () => string;
  getStderr: () => string;
  calls: Array<{ method: string; params: unknown }>;
} {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = options.isTTY;
  if (options.stdinLines) {
    stdin.end(`${options.stdinLines.join('\n')}\n`);
  }
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdout.isTTY = options.isTTY;
  stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString('utf8')));
  const stderr = new PassThrough();
  stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));

  const calls: Array<{ method: string; params: unknown }> = [];
  const fakeClient: DaemonClient = {
    async call<M extends TildeRpcMethod>(
      method: M,
      params: TildeRpcMethods[M]['params'],
    ): Promise<TildeRpcMethods[M]['result']> {
      calls.push({ method, params });
      return (await options.handler(method, params)) as TildeRpcMethods[M]['result'];
    },
    onEvent() {
      return () => undefined;
    },
    onClose() {
      return () => undefined;
    },
    close() {
      // no-op
    },
  };

  const ctx: CliContext = {
    env: { ...process.env, TZ: 'Europe/Rome' },
    paths: {
      dataDir: '/tmp/tilde-cli-sched/data',
      stateDbPath: '/tmp/tilde-cli-sched/data/state.sqlite',
      workspaceDbPath: '/tmp/tilde-cli-sched/data/workspace.sqlite',
      memoryPath: '/tmp/tilde-cli-sched/data/memory.md',
      runsDir: '/tmp/tilde-cli-sched/data/runs',
      configDir: '/tmp/tilde-cli-sched/config',
      configPath: '/tmp/tilde-cli-sched/config/config.json',
      skillsDir: '/tmp/tilde-cli-sched/config/skills',
      workspaceManifestPath: '/tmp/tilde-cli-sched/config/workspace-manifest.json',
      defaultPiAuthPath: '/tmp/tilde-cli-sched/pi/auth.json',
      socketDir: '/tmp/tilde-cli-sched/run',
      socketPath: '/tmp/tilde-cli-sched/run/agentd.sock',
      webStatePath: '/tmp/tilde-cli-sched/run/web.json',
      webAccessPath: '/tmp/tilde-cli-sched/data/web-access.sqlite',
      webAccessMarkerPath: '/tmp/tilde-cli-sched/config/web-access.json',
      webLockPath: '/tmp/tilde-cli-sched/run/web.lock',
      maintenancePath: '/tmp/tilde-cli-sched/data/maintenance.lock',
    },
    stdin,
    stdout,
    stderr,
    style: createStyle({ enabled: false, theme: 'dark' }),
    errStyle: createStyle({ enabled: false, theme: 'dark' }),
    connect: async () => fakeClient,
  };

  return {
    ctx,
    getStdout: () => stdoutChunks.join(''),
    getStderr: () => stderrChunks.join(''),
    calls,
  };
}

describe('CLI schedule command (M4B.3)', () => {
  it('parses schedule create and install subcommands and refuses install without interactive TTY', async () => {
    const createCmd = parseCli([
      'schedule',
      'create',
      '--mount',
      '/mnt/backup',
      '--backup-bytes',
      '10000000000',
      '--time',
      '08:00',
      '--weekdays',
      '1',
    ]);
    assert.equal(createCmd.kind, 'schedule');
    assert.equal(createCmd.action, 'create');

    const installCmd = parseCli(['schedule', 'install', 'sched-1']);
    assert.equal(installCmd.kind, 'schedule');
    assert.equal(installCmd.action, 'install');

    // Non-TTY install must fail closed before preparing or calling crontab.
    const { ctx, getStderr, calls } = makeTestContext({
      isTTY: false,
      handler: async () => ({ ok: true }),
    });
    const code = await runScheduleCommand(ctx, installCmd);
    assert.notEqual(code, ExitCode.Ok);
    assert.match(getStderr(), /interactive.*terminal|TTY/i);
    assert.equal(calls.length, 0);
  });

  it('previews schedule details in host TTY and refuses arming on concurrent revision conflict', async () => {
    const schedule: Schedule = {
      id: 'sched-1',
      revision: 'sched:sched-1:1:aaaa',
      zone: 'Europe/Rome',
      hour: 8,
      minute: 0,
      weekdays: [1],
      mountId: '/mnt/backup',
      backupBytes: '10000000000',
      status: 'disabled',
    };
    const binding: Binding = {
      id: '7b62e901d4ab42669dd6d6212e3b92ce',
      scheduleId: 'sched-1',
      revision: schedule.revision,
      installationId: 'inst-1',
    };
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-cli-sched-inst-'));
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const prefixDir = path.join(tmpRoot, 'prefix');
      const launcherPath = path.join(prefixDir, 'bin', 'tilde');
      let crontabTable = '# existing user job\n0 3 * * * /bin/true\n';

      const { ctx, getStdout, getStderr, calls } = makeTestContext({
        isTTY: true,
        stdinLines: ['y'],
        handler: async (method) => {
          if (method === 'schedules.prepare') {
            return { binding, schedule, nextExpected: '2026-12-28 08:00 (Europe/Rome)' };
          }
          if (method === 'schedules.arm') {
            throw new Error('REVISION_CONFLICT: Schedule definition changed concurrently');
          }
          return { ok: true };
        },
      });

      const installCmd = parseCli(['schedule', 'install', 'sched-1']);
      assert.equal(installCmd.kind, 'schedule');
      const code = await runScheduleCommand(ctx, installCmd, {
        launcherPath,
        prefixDir,
        uid,
        cronRunner: {
          async list() {
            return { exitCode: 0, stdout: crontabTable, stderr: '' };
          },
          async edit() {
            crontabTable += `# tilde schedule ${binding.id}\n0 8 * * 1 '${launcherPath}' schedule run ${binding.id}\n`;
            return { exitCode: 0 };
          },
        },
      });

      assert.notEqual(code, ExitCode.Ok);
      const out = getStdout();
      assert.match(out, /Europe\/Rome/);
      assert.match(out, /\/mnt\/backup/);
      assert.match(out, /0 8 \* \* 1/);
      assert.match(out, /0 model calls|deterministic local report/i);
      assert.match(getStderr(), /REVISION_CONFLICT/);
      assert.ok(calls.some((c) => c.method === 'schedules.prepare'));
      assert.ok(calls.some((c) => c.method === 'schedules.arm'));

      // Minor #2: Failed arm must NOT write/overwrite runtime.json!
      const installPaths = resolveScheduleInstallPaths(prefixDir);
      await assert.rejects(() => fs.lstat(installPaths.runtimeMetaPath), { code: 'ENOENT' });

      // When arm succeeds, runtime.json IS persisted with 0600 permissions.
      let table2 = '# existing user job\n0 3 * * * /bin/true\n';
      const { ctx: okCtx } = makeTestContext({
        isTTY: true,
        stdinLines: ['y'],
        handler: async (method) => {
          if (method === 'schedules.prepare') {
            return { binding, schedule, nextExpected: '2026-12-28 08:00 (Europe/Rome)' };
          }
          if (method === 'schedules.arm') {
            return { ...schedule, status: 'armed' };
          }
          return { ok: true };
        },
      });
      const okCode = await runScheduleCommand(okCtx, installCmd, {
        launcherPath,
        prefixDir,
        uid,
        cronRunner: {
          async list() {
            return { exitCode: 0, stdout: table2, stderr: '' };
          },
          async edit() {
            table2 += `# tilde schedule ${binding.id}\n0 8 * * 1 '${launcherPath}' schedule run ${binding.id}\n`;
            return { exitCode: 0 };
          },
        },
      });
      assert.equal(okCode, ExitCode.Ok);
      const metaStats = await fs.lstat(installPaths.runtimeMetaPath);
      assert.equal(metaStats.mode & 0o777, 0o600);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps schedule run completely silent even when daemon is missing or refused (M4B.4)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-cli-sched-run-'));
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const runCmd = parseCli(['schedule', 'run', '7b62e901d4ab42669dd6d6212e3b92ce']);
      assert.equal(runCmd.kind, 'schedule');
      const { ctx, getStdout, getStderr } = makeTestContext({
        isTTY: false,
        handler: async () => ({ status: 'refused', code: 'SCHEDULE_DISPATCH_UNAVAILABLE' }),
      });
      const code = await runScheduleCommand(ctx, runCmd, {
        prefixDir: tmpRoot,
        uid,
      });
      assert.notEqual(code, ExitCode.Ok);
      assert.equal(getStdout(), '');
      assert.equal(getStderr(), '');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('lists, shows, pauses, and guides safe removal of only the reviewed cron entry (M4B.6)', async () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const schedule: Schedule = {
      id: 'sched-rm',
      revision: 'sched:sched-rm:2:abcd',
      zone: 'Europe/Rome',
      hour: 8,
      minute: 0,
      weekdays: [1],
      mountId: '/mnt/backup',
      backupBytes: '10000000000',
      status: 'armed',
    };
    const binding: Binding = {
      id: '7b62e901d4ab42669dd6d6212e3b92ce',
      scheduleId: 'sched-rm',
      revision: schedule.revision,
      installationId: 'inst-1',
      launcherPath: '/home/example/.local/bin/tilde',
      cronLine: "0 8 * * 1 '/home/example/.local/bin/tilde' schedule run 7b62e901d4ab42669dd6d6212e3b92ce",
      state: 'armed',
    };
    const unrelated = '# keep me\n15 3 * * * /bin/true\n';
    const block = `# tilde schedule ${binding.id}\n${binding.cronLine}`;
    let table = `${unrelated}${block}\n`;

    const { ctx, getStdout, calls } = makeTestContext({
      isTTY: true,
      stdinLines: ['y'],
      handler: async (method) => {
        if (method === 'schedules.show') {
          return {
            view: {
              schedule,
              status: { state: 'scheduled', label: 'Scheduled' },
              nextExpected: '2026-12-28 08:00 (Europe/Rome)',
              activeBinding: binding,
            },
            occurrences: [],
            attempts: [],
            bindings: [binding],
          };
        }
        if (method === 'schedules.remove') {
          return { ok: true, schedule: { ...schedule, status: 'removed' }, disarmedBinding: binding };
        }
        return { ok: true };
      },
    });

    const rmCmd = parseCli(['schedule', 'remove', 'sched-rm']);
    assert.equal(rmCmd.kind, 'schedule');
    const code = await runScheduleCommand(ctx, rmCmd, {
      uid,
      cronRunner: {
        async list() {
          return { exitCode: 0, stdout: table, stderr: '' };
        },
        async edit() {
          table = unrelated;
          return { exitCode: 0 };
        },
      },
    });
    assert.equal(code, ExitCode.Ok);
    assert.equal(table, unrelated);
    assert.ok(calls.some((c) => c.method === 'schedules.remove'));
    assert.match(getStdout(), /removed/i);
  });

  it('resolves installed <prefix>/bin/tilde wrapper instead of dist/main.js and enforces full cron cleanup on remove (Review #1 & #11)', async () => {
    const { resolveDefaultLauncher } = await import('./schedule.js');
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-rev1-launcher-'));
    try {
      const prefix = path.join(tmpRoot, 'prefix');
      const binWrapper = path.join(prefix, 'bin', 'tilde');
      const distMain = path.join(prefix, 'lib', 'tilde', 'apps', 'cli', 'dist', 'main.js');
      await fs.mkdir(path.dirname(binWrapper), { recursive: true });
      await fs.mkdir(path.dirname(distMain), { recursive: true });
      await fs.writeFile(binWrapper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await fs.writeFile(distMain, '#!/usr/bin/env node\n', { mode: 0o755 });

      const { ctx } = makeTestContext({ isTTY: true, handler: async () => ({ ok: true }) });
      const resolved = resolveDefaultLauncher(ctx, distMain);
      assert.equal(resolved, binWrapper);

      // Review #11: remove must still open crontab -e when an edited command line exists for the binding,
      // and must fail if a leftover marker line remains after editing.
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const binding: Binding = {
        id: '7b62e901d4ab42669dd6d6212e3b92ce',
        scheduleId: 'sched-rm2',
        revision: 'sched:sched-rm2:2:abcd',
        installationId: 'inst-1',
        launcherPath: binWrapper,
        cronLine: `0 8 * * 1 '${binWrapper}' schedule run 7b62e901d4ab42669dd6d6212e3b92ce`,
        state: 'armed',
      };
      const schedule: Schedule = {
        id: 'sched-rm2',
        revision: 'sched:sched-rm2:2:abcd',
        zone: 'Europe/Rome',
        hour: 8,
        minute: 0,
        weekdays: [1],
        mountId: '/mnt/backup',
        backupBytes: '1000',
        status: 'armed',
      };
      // Edited command line in crontab (does not match exact two-line block!)
      let table = `# keep\n# tilde schedule ${binding.id}\n0 9 * * 1 '${binWrapper}' schedule run ${binding.id} --edited\n`;
      let editOpened = 0;

      const { ctx: rmCtx } = makeTestContext({
        isTTY: true,
        stdinLines: ['y'],
        handler: async (method) => {
          if (method === 'schedules.show') {
            return {
              view: { schedule, status: { state: 'scheduled', label: 'Scheduled' }, activeBinding: binding },
              occurrences: [],
              attempts: [],
              bindings: [binding],
            };
          }
          if (method === 'schedules.remove') {
            return { ok: true, schedule: { ...schedule, status: 'removed' }, disarmedBinding: binding };
          }
          return { ok: true };
        },
      });
      const rmCmd = parseCli(['schedule', 'remove', 'sched-rm2']);
      assert.equal(rmCmd.kind, 'schedule');
      const code = await runScheduleCommand(rmCtx, rmCmd, {
        uid,
        cronRunner: {
          async list() {
            return { exitCode: 0, stdout: table, stderr: '' };
          },
          async edit() {
            editOpened += 1;
            // User deletes command line but accidentally leaves marker behind!
            table = `# keep\n# tilde schedule ${binding.id}\n`;
            return { exitCode: 0 };
          },
        },
      });
      assert.equal(editOpened, 1, 'remove must open crontab -e for edited/partial entries');
      assert.notEqual(code, ExitCode.Ok, 'remove must fail if marker line remains');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
