import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { MachineProfile } from '@tilde/protocol';
import { createCliContext, ExitCode } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runDoctor, type DoctorReport } from './doctor.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'thinkpad',
  distro: {
    id: 'arch',
    name: 'Arch Linux',
    version: 'rolling',
    prettyName: 'Arch Linux',
  },
  kernel: '6.12.0-arch1-1',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: false,
  packageManagers: ['pacman'],
  session: {
    sessionType: 'wayland',
    desktop: 'sway',
  },
  shell: '/bin/bash',
  cpuModel: 'AMD Ryzen 7',
  memoryGb: 32,
  collectedAt: '2026-12-18T12:00:00.000Z',
};

describe('tilde doctor', () => {
  it('reports unreachable daemon with daemon.running === false, parses --json, and exits 1 when TILDE_NO_AUTOSTART=1', async () => {
    const { root, paths, env } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);
    const ctx = createCliContext({
      env: {
        ...env,
        PATH: binDir,
        TILDE_NO_AUTOSTART: '1',
        NO_COLOR: '1',
      },
      paths,
      stdout,
      stderr,
    });

    try {
      const code = await runDoctor(ctx, { kind: 'doctor', json: true });
      assert.equal(code, ExitCode.Error);
      const report = JSON.parse(getStdout()) as DoctorReport;
      assert.equal(report.web.running, false);
      assert.equal(report.web.bootReady, false);
      assert.equal(report.web.available, false);
      assert.equal(report.daemon.running, false);
      assert.ok(report.daemon.error && report.daemon.error.length > 0);
      assert.equal(report.daemon.socketPath, paths.socketPath);
      assert.equal(report.node.version, process.versions.node);
      assert.equal(typeof report.node.ok, 'boolean');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('exits 0 and shows checkmarks and all sections when daemon, anthropic, and default model are configured', async () => {
    const { root, paths, env } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await fs.writeFile(path.join(binDir, 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const fake = new FakeDaemonClient();
    fake.respond('health', () => ({ ok: true as const, pid: 4321, version: '0.2.0' }));
    fake.respond('auth.detectPi', () => ({
      found: true,
      path: paths.defaultPiAuthPath,
      providers: ['anthropic'],
    }));
    fake.respond('auth.listProviders', () => [
      {
        providerId: 'anthropic',
        name: 'Anthropic',
        kind: 'builtin' as const,
        configured: true,
        authType: 'api_key' as const,
      },
    ]);
    fake.respond('config.get', () => ({
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5',
    }));
    fake.respond('profile.refresh', () => SAMPLE_PROFILE);

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);
    const ctx = createCliContext({
      env: { ...env, PATH: binDir, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
      connect: async () => fake,
    });

    try {
      const code = await runCli(['doctor'], ctx);
      assert.equal(code, ExitCode.Ok);
      const out = getStdout();
      assert.ok(out.includes('✓'));
      assert.ok(out.includes('Daemon'));
      assert.ok(out.includes('Model access'));
      assert.ok(out.includes('Privileges'));
      assert.ok(out.includes('Machine'));
      assert.ok(out.includes('anthropic'));
      assert.ok(out.includes('Arch Linux'));
      assert.ok(
        fake.calls.some((c) => c.method === 'profile.refresh'),
        'doctor should refresh machine profile via profile.refresh',
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('adds loginctl enable-linger hint when systemd user is available and linger is disabled', async () => {
    const { root, paths, env } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      path.join(binDir, 'systemctl'),
      '#!/bin/sh\ncase "$2" in show-environment|cat) exit 0;; is-enabled) echo enabled; exit 0;; esac\nexit 1\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(binDir, 'loginctl'),
      '#!/bin/sh\nprintf "no\\n"\nexit 0\n',
      { mode: 0o755 },
    );

    const fake = new FakeDaemonClient();
    fake.respond('health', () => ({ ok: true as const, pid: 100, version: '0.2.0' }));
    fake.respond('auth.detectPi', () => ({
      found: false,
      path: paths.defaultPiAuthPath,
      providers: [],
    }));
    fake.respond('auth.listProviders', () => []);
    fake.respond('config.get', () => ({}));
    fake.respond('profile.refresh', () => SAMPLE_PROFILE);

    const stdout = new PassThrough();
    const getStdout = captureStream(stdout);
    const ctx = createCliContext({
      env: { ...env, USER: 'davide', PATH: binDir, NO_COLOR: '1' },
      paths,
      stdout,
      stderr: new PassThrough(),
      connect: async () => fake,
    });

    try {
      const code = await runDoctor(ctx, { kind: 'doctor', json: false });
      assert.match(getStdout(), /Web gateway/);
      assert.match(getStdout(), /Startup before login: not verified/);
      assert.match(getStdout(), /tilde-web.service enabled, inactive/);
      assert.equal(code, ExitCode.Error);
      assert.ok(
        getStdout().includes(
          'Background tasks stop at logout unless you run: loginctl enable-linger',
        ),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('flags orphaned, edited, duplicate, and missing cron entries separately from core readiness (M4B.6)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const fake = new FakeDaemonClient();
    fake.respond('health', () => ({ ok: true as const, pid: 100, version: '0.3.0' }));
    fake.respond('auth.detectPi', () => ({
      found: false,
      path: paths.defaultPiAuthPath,
      providers: [],
    }));
    fake.respond('auth.listProviders', () => []);
    fake.respond('config.get', () => ({}));
    fake.respond('profile.refresh', () => SAMPLE_PROFILE);
    fake.respond('schedules.list', () => ({
      hostZone: 'Europe/Rome',
      items: [
        {
          schedule: {
            id: 'sched-armed',
            revision: 'rev-1',
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/',
            backupBytes: '1000',
            status: 'armed',
          },
          status: { state: 'scheduled', label: 'Scheduled' },
          activeBinding: {
            id: '11111111111111111111111111111111',
            scheduleId: 'sched-armed',
            revision: 'rev-1',
            installationId: 'inst-1',
            launcherPath: '/home/example/.local/bin/tilde',
            cronLine:
              "0 8 * * 1 '/home/example/.local/bin/tilde' schedule run 11111111111111111111111111111111",
            state: 'armed',
          },
        },
      ],
    }));

    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    // Fake crontab with an orphaned marker + edited entry for the armed binding.
    await fs.writeFile(
      path.join(binDir, 'crontab'),
      [
        '#!/bin/sh',
        'printf "%s\\n" \\',
        '  "# tilde schedule 11111111111111111111111111111111" \\',
        '  "0 8 * * 1 \'/home/example/.local/bin/tilde\' schedule run 11111111111111111111111111111111 --edited" \\',
        '  "# tilde schedule 22222222222222222222222222222222" \\',
        '  "0 9 * * * \'/home/example/.local/bin/tilde\' schedule run 22222222222222222222222222222222"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const stdout = new PassThrough();
    const getStdout = captureStream(stdout);
    const ctx = createCliContext({
      env: { ...env, PATH: binDir, NO_COLOR: '1' },
      paths,
      stdout,
      stderr: new PassThrough(),
      connect: async () => fake,
    });
    try {
      await runDoctor(ctx, { kind: 'doctor', json: true });
      const parsed = JSON.parse(getStdout()) as {
        schedules?: {
          cronAvailable: boolean;
          issues: Array<{ kind: string; bindingId?: string }>;
        };
      };
      assert.ok(parsed.schedules);
      assert.equal(parsed.schedules.cronAvailable, true);
      assert.ok(parsed.schedules.issues.some((i) => i.kind === 'edited'));
      assert.ok(parsed.schedules.issues.some((i) => i.kind === 'orphaned'));

      // Review #14: when schedules.list is unavailable (e.g., older daemon), markers must be 'unverified', not 'orphaned'!
      const olderFake = new FakeDaemonClient();
      olderFake.respond('health', () => ({ ok: true as const, pid: 100, version: '0.2.1' }));
      olderFake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      olderFake.respond('auth.listProviders', () => []);
      olderFake.respond('config.get', () => ({}));
      olderFake.respond('profile.refresh', () => SAMPLE_PROFILE);
      olderFake.respond('schedules.list', () => {
        throw new Error('Method not found: schedules.list');
      });
      const stdout2 = new PassThrough();
      const getStdout2 = captureStream(stdout2);
      const ctx2 = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdout: stdout2,
        stderr: new PassThrough(),
        connect: async () => olderFake,
      });
      await runDoctor(ctx2, { kind: 'doctor', json: true });
      const parsed2 = JSON.parse(getStdout2()) as {
        schedules?: { issues: Array<{ kind: string }> };
      };
      assert.ok(parsed2.schedules);
      assert.equal(parsed2.schedules.issues.some((i) => i.kind === 'orphaned'), false);
      assert.ok(parsed2.schedules.issues.some((i) => i.kind === 'unverified'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports versions, schemas, installation ownership, access compatibility, desktop diagnostics without starting services or exposing secrets (M5.1)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const customPrefix = path.join(root, 'custom prefix');
    const binDir = path.join(root, 'fake-bin');
    const secret = 'sk-secret-doctor-test-987654';
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(path.join(customPrefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(customPrefix, 'lib', 'tilde'), { recursive: true });
    await fs.writeFile(
      path.join(customPrefix, 'lib', 'tilde', 'package.json'),
      JSON.stringify({ name: 'tilde', version: '0.2.1' }),
    );
    await fs.writeFile(path.join(customPrefix, 'bin', 'tilde'), '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await fs.writeFile(path.join(binDir, 'xdg-open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // Place a secret in web.json and pi auth to ensure doctor never leaks them
    await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      paths.webStatePath,
      JSON.stringify({ pid: 999999, port: 41234, adminSecret: secret }),
      { mode: 0o600 },
    );
    await fs.mkdir(path.dirname(paths.defaultPiAuthPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      paths.defaultPiAuthPath,
      JSON.stringify({ openai: { type: 'api_key', key: secret } }),
      { mode: 0o600 },
    );

    let autostartFlag: boolean | undefined;
    const stdout = new PassThrough();
    const getStdout = captureStream(stdout);
    const ctx = createCliContext({
      env: {
        ...env,
        PATH: binDir,
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
        TILDE_INSTALL_PREFIX: customPrefix,
        OPENAI_API_KEY: secret,
        NO_COLOR: '1',
      },
      paths,
      stdout,
      stderr: new PassThrough(),
      connect: async (opts) => {
        autostartFlag = opts?.autostart;
        throw new Error('daemon offline');
      },
    });

    try {
      const code = await runDoctor(ctx, { kind: 'doctor', json: true });
      assert.equal(code, ExitCode.Error);
      assert.equal(autostartFlag, false, 'doctor must never autostart a stopped daemon');
      const rawJson = getStdout();
      assert.equal(rawJson.includes(secret), false, 'doctor JSON must never expose credentials or secrets');

      const report = JSON.parse(rawJson) as DoctorReport;
      assert.ok(report.versions, 'report should include versions section');
      assert.ok(report.versions.cli.length > 0);
      assert.ok(report.schemas, 'report should include schemas section');
      assert.equal(typeof report.schemas.expectedWorkspaceSchema, 'number');
      assert.ok(report.installation, 'report should include installation inventory');
      assert.equal(report.installation.prefix, customPrefix);
      assert.equal(report.installation.status, 'legacy');
      assert.equal(report.installation.managedRemoval, false);
      assert.ok(report.desktop, 'report should include desktop diagnostics');
      assert.equal(report.desktop.graphicalSession, true);
      assert.equal(report.desktop.opener, path.join(binDir, 'xdg-open'));
      assert.equal(report.web.accessMode, 'local');
      assert.equal(report.web.accessCompatible, true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
