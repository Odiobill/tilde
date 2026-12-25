import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  computeFileSha256,
  planRemoval,
  writeInstallationManifest,
  type CrontabRunner,
  type InstallationManifest,
} from '@tilde/linux';
import { createCliContext, ExitCode } from '../context.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runUninstallCommand } from './uninstall.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

describe('tilde uninstall (M5.4)', () => {
  it('dry run and uninstall preserve edits, data and unrelated schedules', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    const uid = process.getuid!();

    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde'), { recursive: true });
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.dirname(paths.defaultPiAuthPath), { recursive: true, mode: 0o700 });

    const historyContent = 'durable-user-conversations-and-notes';
    await fs.writeFile(paths.stateDbPath, historyContent, { mode: 0o600 });
    await fs.writeFile(paths.memoryPath, '# Living memory\n- keep forever\n', { mode: 0o600 });
    await fs.writeFile(paths.defaultPiAuthPath, '{"anthropic":{"key":"keep"}}', { mode: 0o600 });
    const beforeDigest = crypto.createHash('sha256').update(historyContent).digest('hex');

    const editedLauncher = path.join(prefix, 'bin', 'tilde');
    const intactAgentd = path.join(prefix, 'bin', 'tilde-agentd');
    const pkgMeta = path.join(prefix, 'lib', 'tilde', 'package.json');

    await fs.writeFile(editedLauncher, '#!/bin/sh\necho original\n', { mode: 0o755 });
    await fs.writeFile(intactAgentd, '#!/bin/sh\necho daemon\n', { mode: 0o755 });
    await fs.writeFile(pkgMeta, JSON.stringify({ name: 'tilde', version: '0.3.0' }));

    const origTildeHash = await computeFileSha256(editedLauncher);
    const origAgentdHash = await computeFileSha256(intactAgentd);
    const origPkgHash = await computeFileSha256(pkgMeta);

    const manifest: InstallationManifest = {
      manifestVersion: 1,
      installationId: 'inst-uninstall-1',
      prefix,
      uid,
      version: '0.3.0',
      installedAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      ownerKind: 'managed',
      runtimeOwned: false,
      nodePath: process.execPath,
      managedFiles: [
        { path: editedLauncher, kind: 'launcher', ...origTildeHash },
        { path: intactAgentd, kind: 'launcher', ...origAgentdHash },
        { path: pkgMeta, kind: 'app-meta', ...origPkgHash },
      ],
      ownedDirectories: [path.join(prefix, 'lib', 'tilde')],
      ownedUnits: [],
    };
    await writeInstallationManifest(manifest, uid);

    // User customizes bin/tilde after installation -> MUST be preserved!
    await fs.writeFile(editedLauncher, '#!/bin/sh\n# user custom wrapper\necho custom\n', {
      mode: 0o755,
    });

    // Crontab contains unrelated user jobs AND one Tilde schedule entry for this installation
    const bindingId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const tildeCronLine = `0 8 * * 1 '${editedLauncher}' schedule run ${bindingId}`;
    const unrelated = [
      'MAILTO=ops@example.test',
      '30 2 * * * /usr/local/bin/my-backup.sh',
    ];
    let currentCrontab = [
      ...unrelated,
      `# tilde schedule ${bindingId}`,
      tildeCronLine,
      '',
    ].join('\n');

    const cronRunner: CrontabRunner = {
      list: async () => ({ stdout: currentCrontab, stderr: '', exitCode: 0 }),
      edit: async () => {
        // User removes ONLY the two Tilde lines in crontab -e
        currentCrontab = `${unrelated.join('\n')}\n`;
        return { exitCode: 0, stderr: '' };
      },
    };

    const disarmedIds: string[] = [];
    const makeFakeDaemon = () => {
      const d = new FakeDaemonClient();
      d.respond('health', () => ({ ok: true as const, pid: 1234, version: '0.3.0', installationId: 'inst-uninstall-1' }));
      d.respond('tasks.list', () => []);
      d.respond('schedules.list', () => ({
        hostZone: 'Europe/Rome',
        items: [
          {
            schedule: {
              id: 'sched-1',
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
              id: bindingId,
              scheduleId: 'sched-1',
              revision: 'rev-1',
              installationId: 'inst-uninstall-1',
              launcherPath: editedLauncher,
              cronLine: tildeCronLine,
              state: 'armed',
            },
          },
        ],
      }));
      d.respond('schedules.remove', (params) => {
        const p = params as { id: string };
        disarmedIds.push(p.id);
        return {
          ok: true as const,
          schedule: {
            id: p.id,
            revision: 'rev-2',
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/',
            backupBytes: '1000',
            status: 'removed',
          },
          disarmedBinding: {
            id: bindingId,
            scheduleId: p.id,
            revision: 'rev-1',
            installationId: 'inst-uninstall-1',
            launcherPath: editedLauncher,
            cronLine: tildeCronLine,
            state: 'disarmed',
          },
        };
      });
      return d;
    };

    const dryPlan = await planRemoval(manifest, { expectedUid: uid, paths });
    assert.deepEqual(dryPlan.modifiedToPreserve, [editedLauncher]);
    assert.ok(dryPlan.ownedToRemove.includes(intactAgentd));
    assert.ok(dryPlan.sharedToPreserve.includes(process.execPath));

    try {
      // 1. Dry-run makes ZERO writes, zero stops, zero cron edits
      const dryStdout = new PassThrough();
      const getDryOut = captureStream(dryStdout);
      let dryWrites = 0;
      const dryCtx = createCliContext({
        env: { ...env, TILDE_INSTALL_PREFIX: prefix, NO_COLOR: '1' },
        paths,
        stdout: dryStdout,
        stderr: new PassThrough(),
        connect: async () => makeFakeDaemon(),
      });

      const beforeDryTilde = await fs.readFile(editedLauncher, 'utf8');
      const beforeDryAgentd = await fs.readFile(intactAgentd, 'utf8');
      const beforeDryCron = currentCrontab;

      const dryCode = await runUninstallCommand(
        dryCtx,
        { kind: 'uninstall', dryRun: true, yes: false, json: true },
        { cronRunner },
      );
      assert.equal(dryCode, ExitCode.Ok);
      if (
        (await fs.readFile(editedLauncher, 'utf8')) !== beforeDryTilde ||
        (await fs.readFile(intactAgentd, 'utf8')) !== beforeDryAgentd ||
        currentCrontab !== beforeDryCron ||
        disarmedIds.length > 0
      ) {
        dryWrites += 1;
      }
      assert.equal(dryWrites, 0);
      const dryJson = JSON.parse(getDryOut()) as { dryRun: boolean; plan: { modifiedToPreserve: string[] } };
      assert.equal(dryJson.dryRun, true);
      assert.deepEqual(dryJson.plan.modifiedToPreserve, [editedLauncher]);

      // 2. Real uninstall disarms schedules first, guides exact cron removal, removes intact owned files,
      //    and preserves edited launcher, unrelated cron jobs, user history, notes, and credentials.
      const out = new PassThrough();
      const errOut = new PassThrough();
      const getErr = captureStream(errOut);
      const ctx = createCliContext({
        env: { ...env, TILDE_INSTALL_PREFIX: prefix, PATH: '/nonexistent', NO_COLOR: '1' },
        paths,
        stdout: out,
        stderr: errOut,
        connect: async () => makeFakeDaemon(),
      });

      const code = await runUninstallCommand(
        ctx,
        { kind: 'uninstall', dryRun: false, yes: true, json: true },
        {
          cronRunner,
          stopServices: async () => {},
        },
      );
      assert.equal(code, ExitCode.Ok, getErr());
      assert.deepEqual(disarmedIds, ['sched-1']);

      const binEntries = await fs.readdir(path.join(prefix, 'bin'));
      const remaining = binEntries.map((name) => path.join(prefix, 'bin', name));
      const cronAfter = currentCrontab
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const historyAfter = await fs.readFile(paths.stateDbPath, 'utf8');
      const historyDigest = crypto.createHash('sha256').update(historyAfter).digest('hex');

      assert.equal(dryWrites, 0);
      assert.ok(remaining.includes(editedLauncher));
      assert.equal(remaining.includes(intactAgentd), false);
      assert.deepEqual(cronAfter, unrelated);
      assert.equal(historyDigest, beforeDigest);
      // Notes and auth preserved
      await fs.access(paths.memoryPath);
      await fs.access(paths.defaultPiAuthPath);
      // Owned lib/tilde removed
      await assert.rejects(fs.access(path.join(prefix, 'lib', 'tilde')), { code: 'ENOENT' });

      // 3. Repeated invocation handles already-uninstalled cleanly
      const repeatCode = await runUninstallCommand(
        ctx,
        { kind: 'uninstall', dryRun: false, yes: true, json: true },
        { cronRunner, stopServices: async () => {} },
      );
      assert.equal(repeatCode, ExitCode.Ok);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses ambiguous legacy ownership without verified adoption', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'legacy-prefix');
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde'), { recursive: true });
    await fs.writeFile(path.join(prefix, 'bin', 'tilde'), '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(
      path.join(prefix, 'lib', 'tilde', 'package.json'),
      JSON.stringify({ name: 'tilde', version: '0.2.1' }),
    );

    const stderr = new PassThrough();
    const getStderr = captureStream(stderr);
    const ctx = createCliContext({
      env: { ...env, TILDE_INSTALL_PREFIX: prefix, NO_COLOR: '1' },
      paths,
      stdout: new PassThrough(),
      stderr,
    });

    try {
      const code = await runUninstallCommand(ctx, {
        kind: 'uninstall',
        dryRun: false,
        yes: true,
        json: false,
      });
      assert.equal(code, ExitCode.Error);
      assert.match(getStderr(), /adopt|legacy|manifest/i);
      // Legacy files remain untouched
      await fs.access(path.join(prefix, 'bin', 'tilde'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('removes multiple armed schedules cleanly in one crontab edit while preserving unrelated jobs and refuses when active daemon submissions exist (M5 review C2 & I2)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    const uid = process.getuid!();
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde'), { recursive: true });
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });

    const tildeBin = path.join(prefix, 'bin', 'tilde');
    await fs.writeFile(tildeBin, '#!/bin/sh\necho orig\n', { mode: 0o755 });
    const tildeHash = await computeFileSha256(tildeBin);

    await writeInstallationManifest(
      {
        manifestVersion: 1,
        installationId: 'inst-multi-cron',
        prefix,
        uid,
        version: '0.3.0',
        installedAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        ownerKind: 'managed',
        runtimeOwned: false,
        nodePath: process.execPath,
        managedFiles: [{ path: tildeBin, kind: 'launcher', ...tildeHash }],
        ownedDirectories: [path.join(prefix, 'lib', 'tilde')],
        ownedUnits: [],
      },
      uid,
    );

    const b1 = '11111111111111111111111111111111';
    const b2 = '22222222222222222222222222222222';
    const line1 = `0 8 * * 1 '${tildeBin}' schedule run ${b1}`;
    const line2 = `0 9 * * 5 '${tildeBin}' schedule run ${b2}`;
    const unrelated = ['0 3 * * * /usr/local/bin/unrelated.sh'];
    let crontab = [
      ...unrelated,
      `# tilde schedule ${b1}`,
      line1,
      `# tilde schedule ${b2}`,
      line2,
      '',
    ].join('\n');

    const cronRunner: CrontabRunner = {
      list: async () => ({ stdout: crontab, stderr: '', exitCode: 0 }),
      edit: async () => {
        crontab = `${unrelated.join('\n')}\n`;
        return { exitCode: 0, stderr: '' };
      },
    };

    // Part A (I2): refuse uninstall while daemon reports an active running task
    const busyDaemon = new FakeDaemonClient();
    busyDaemon.respond('tasks.list', () => [
      {
        conversationId: '1',
        title: 'Busy task',
        status: 'running' as const,
        updatedAt: '2026-12-25T00:00:00.000Z',
      },
    ]);
    const busyCtx = createCliContext({
      env: { ...env, TILDE_INSTALL_PREFIX: prefix, NO_COLOR: '1' },
      paths,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      connect: async () => busyDaemon,
    });

    try {
      const busyCode = await runUninstallCommand(
        busyCtx,
        { kind: 'uninstall', dryRun: false, yes: true, json: true },
        { cronRunner, stopServices: async () => {} },
      );
      assert.equal(busyCode, ExitCode.Error, 'uninstall must refuse while active daemon submissions exist');
      await fs.access(tildeBin);

      // Part B (C2): with 0 active tasks and 2 armed schedules, single crontab -e removes both cleanly
      const makeIdleDaemon = () => {
        const d = new FakeDaemonClient();
        d.respond('tasks.list', () => []);
        d.respond('schedules.list', () => ({
          hostZone: 'UTC',
          items: [
            {
              schedule: { id: 's1', revision: 'r1', zone: 'UTC', hour: 8, minute: 0, weekdays: [1], mountId: '/', backupBytes: '100', status: 'armed' },
              status: { state: 'scheduled', label: 'Scheduled' },
              activeBinding: { id: b1, scheduleId: 's1', revision: 'r1', installationId: 'inst-multi-cron', launcherPath: tildeBin, cronLine: line1, state: 'armed' },
            },
            {
              schedule: { id: 's2', revision: 'r1', zone: 'UTC', hour: 9, minute: 0, weekdays: [5], mountId: '/', backupBytes: '200', status: 'armed' },
              status: { state: 'scheduled', label: 'Scheduled' },
              activeBinding: { id: b2, scheduleId: 's2', revision: 'r1', installationId: 'inst-multi-cron', launcherPath: tildeBin, cronLine: line2, state: 'armed' },
            },
          ],
        }));
        d.respond('schedules.remove', (p) => {
          const id = (p as { id: string }).id;
          const bId = id === 's1' ? b1 : b2;
          const cLine = id === 's1' ? line1 : line2;
          return {
            ok: true as const,
            schedule: { id, revision: 'r2', zone: 'UTC', hour: 8, minute: 0, weekdays: [1], mountId: '/', backupBytes: '100', status: 'removed' },
            disarmedBinding: { id: bId, scheduleId: id, revision: 'r1', installationId: 'inst-multi-cron', launcherPath: tildeBin, cronLine: cLine, state: 'disarmed' },
          };
        });
        return d;
      };

      const okCtx = createCliContext({
        env: { ...env, TILDE_INSTALL_PREFIX: prefix, PATH: '/nonexistent', NO_COLOR: '1' },
        paths,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        connect: async () => makeIdleDaemon(),
      });
      const okCode = await runUninstallCommand(
        okCtx,
        { kind: 'uninstall', dryRun: false, yes: true, json: true },
        { cronRunner, stopServices: async () => {} },
      );
      assert.equal(okCode, ExitCode.Ok);
      assert.equal(crontab.trim(), unrelated[0]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not treat a sibling launcher prefix (e.g. bin/tilde-dev) cron entry as owned during uninstall (M5 minor 1)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    const uid = process.getuid!();
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde'), { recursive: true });
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });

    const tildeBin = path.join(prefix, 'bin', 'tilde');
    await fs.writeFile(tildeBin, '#!/bin/sh\necho orig\n', { mode: 0o755 });
    const tildeHash = await computeFileSha256(tildeBin);

    await writeInstallationManifest(
      {
        manifestVersion: 1,
        installationId: 'inst-sibling-check',
        prefix,
        uid,
        version: '0.3.0',
        installedAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        ownerKind: 'managed',
        runtimeOwned: false,
        nodePath: process.execPath,
        managedFiles: [{ path: tildeBin, kind: 'launcher', ...tildeHash }],
        ownedDirectories: [path.join(prefix, 'lib', 'tilde')],
        ownedUnits: [],
      },
      uid,
    );

    const siblingBinding = '33333333333333333333333333333333';
    const siblingCrontab = [
      `# tilde schedule ${siblingBinding}`,
      `0 8 * * 1 '${tildeBin}-dev' schedule run ${siblingBinding}`,
      '',
    ].join('\n');

    let editCalled = false;
    const cronRunner: CrontabRunner = {
      list: async () => ({ stdout: siblingCrontab, stderr: '', exitCode: 0 }),
      edit: async () => {
        editCalled = true;
        return { exitCode: 0, stderr: '' };
      },
    };

    const ctx = createCliContext({
      env: { ...env, TILDE_INSTALL_PREFIX: prefix, PATH: '/nonexistent', NO_COLOR: '1' },
      paths,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      connect: async () => {
        throw new Error('daemon offline');
      },
    });

    try {
      const code = await runUninstallCommand(
        ctx,
        { kind: 'uninstall', dryRun: false, yes: true, json: true },
        { cronRunner, stopServices: async () => {} },
      );
      assert.equal(code, ExitCode.Ok);
      assert.equal(editCalled, false, 'must not open crontab -e for a sibling prefix launcher like bin/tilde-dev');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
