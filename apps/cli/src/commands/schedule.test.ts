import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { Binding, DaemonClient, Schedule, TildeRpcMethod, TildeRpcMethods } from '@tilde/protocol';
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
    const launcherPath = '/home/example/.local/bin/tilde';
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
      uid: 1000,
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
  });
});
