import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeFileSha256,
  packUstarTarGz,
  planRemoval,
  readInstallation,
  stageRelease,
  writeInstallationManifest,
  type TarEntryInput,
} from '@tilde/linux';
import { assertAvailable, recoverStaleMaintenance, resolveInstallationPaths } from '@tilde/protocol';
import { openAccessStore, resolveWebPolicy } from '@tilde/web';
import { createCliContext, ExitCode } from '../context.js';
import { runCli } from '../main.js';
import { writeScheduleRuntimeMetadata } from '../schedule-runtime.js';
import { makeTempPaths } from '../test-helpers.js';
import {
  applyUpgrade,
  createDefaultServiceController,
  recoverUpgradeJournal,
  type UpgradeServiceController,
  type UpgradeServiceStates,
} from '../upgrade-transaction.js';
import { runUpgradeCommand } from './upgrade.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

function makeFixtureBundle(version: string): Buffer {
  const root = `tilde-${version}`;
  const wsPkg = (name: string) => JSON.stringify({ name, version }, null, 2);
  const cliEntry = `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\n`;
  const entries: TarEntryInput[] = [
    { path: `${root}/`, type: 'directory' },
    { path: `${root}/package.json`, content: JSON.stringify({ name: 'tilde', version, private: true }) },
    { path: `${root}/package-lock.json`, content: JSON.stringify({ name: 'tilde', version, lockfileVersion: 3, packages: {} }) },
    { path: `${root}/packages/protocol/package.json`, content: wsPkg('@tilde/protocol') },
    { path: `${root}/packages/linux/package.json`, content: wsPkg('@tilde/linux') },
    { path: `${root}/packages/core/package.json`, content: wsPkg('@tilde/core') },
    { path: `${root}/apps/daemon/package.json`, content: wsPkg('@tilde/daemon') },
    { path: `${root}/apps/cli/package.json`, content: wsPkg('@tilde/cli') },
    { path: `${root}/apps/web/package.json`, content: wsPkg('@tilde/web') },
    { path: `${root}/apps/cli/dist/main.js`, content: cliEntry, mode: 0o755 },
    { path: `${root}/apps/daemon/dist/main.js`, content: '// daemon\n', mode: 0o755 },
    { path: `${root}/apps/web/dist/server/main.js`, content: '// web\n', mode: 0o755 },
    { path: `${root}/apps/web/public/index.html`, content: '<!doctype html>\n' },
  ];
  return packUstarTarGz(entries);
}

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

async function switchFixture() {
  const { root, paths, env } = await makeTempPaths();
  const prefix = path.join(root, 'prefix with spaces');
  const install = resolveInstallationPaths(prefix);
  await fs.mkdir(install.binDir, { recursive: true });
  await fs.mkdir(install.libDir, { recursive: true });
  await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(install.tildeBin, 'old cli', { mode: 0o755 });
  await fs.writeFile(install.agentdBin, 'old daemon', { mode: 0o755 });
  await fs.writeFile(path.join(install.libDir, 'package.json'), '{"name":"tilde","version":"0.2.1"}');
  await fs.writeFile(paths.memoryPath, 'old note', { mode: 0o600 });
  const db = new DatabaseSync(paths.stateDbPath);
  db.exec('CREATE TABLE legacy(id INTEGER); INSERT INTO legacy VALUES (42)');
  db.close();
  await fs.chmod(paths.stateDbPath, 0o600);
  const bytes = makeFixtureBundle('0.3.0');
  const archive = path.join(root, 'release.tar.gz');
  await fs.writeFile(archive, bytes);
  const staged = await stageRelease(archive, crypto.createHash('sha256').update(bytes).digest('hex'), prefix, {
    env, runNpmCi: async () => {}, runBuildStep: async () => {},
  });
  return { root, paths, env, prefix, install, staged };
}

describe('upgrade generation boundaries', () => {
  for (const boundary of ['before-save', 'after-save', 'before-place', 'after-place']) {
    for (const failure of ['error', 'exit']) {
      it(`restores the original installation after ${failure} at ${boundary}`, async (t) => {
        const { root, paths, env, prefix, install, staged } = await switchFixture();
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const previous = await fs.stat(install.libDir);
        // Terminate inside rename, before any subsequent journal write can run.
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import fs from 'node:fs/promises';
          import { applyUpgrade, createDefaultServiceController } from './apps/cli/dist/upgrade-transaction.js';
          const { staged, paths, libDir, boundary, failure } = JSON.parse(process.argv[1]);
          const services = createDefaultServiceController(paths, process.env);
          services.probeStates = async () => ({
            daemonRunning: false, daemonManager: 'spawned', daemonEnabled: false,
            webRunning: false, webManager: 'spawned', webEnabled: false,
          });
          delete services.checkActiveSubmissions;
          const rename = fs.rename;
          function fault() {
            fs.rename = rename;
            if (failure === 'exit') process.exit(77);
            throw Object.assign(new Error('rename failed'), { code: 'EPERM' });
          }
          fs.rename = async (src, dest) => {
            const move = src === libDir ? 'save' : src === staged.appDir ? 'place' : '';
            if (boundary === 'before-' + move) fault();
            await rename(src, dest);
            if (boundary === 'after-' + move) fault();
          };
          const result = await applyUpgrade(staged, paths, { services });
          console.log(JSON.stringify(result));
        `, JSON.stringify({ staged, paths, libDir: install.libDir, boundary, failure })], {
          cwd: repoRoot, env, encoding: 'utf8',
        });
        if (failure === 'exit') {
          assert.equal(child.status, 77, child.stderr);
          if (boundary === 'after-place') {
            // The same prefix can be supplied from a different XDG home. It must
            // never receive another workspace's data or consume its journal.
            const other = await makeTempPaths();
            t.after(() => fs.rm(other.root, { recursive: true, force: true }));
            await assert.rejects(recoverUpgradeJournal(prefix, other.paths));
            await assert.rejects(fs.access(other.paths.stateDbPath), { code: 'ENOENT' });
          }
          if (boundary === 'after-save') {
            await assert.rejects(recoverStaleMaintenance(paths, { allowDirtyPhase: true }), { code: 'MAINTENANCE' });
            const journal = JSON.parse(await fs.readFile(install.upgradeJournalPath, 'utf8'));
            const hidden = path.join(root, 'hidden');
            await fs.rename(journal.prevLibDir, hidden);
            const incomplete = spawnSync(process.execPath, ['scripts/recover.mjs', '--recover', '--prefix', prefix], {
              cwd: repoRoot, env, encoding: 'utf8',
            });
            assert.notEqual(incomplete.status, 0);
            await assert.rejects(assertAvailable(paths), { code: 'MAINTENANCE' });
            await fs.access(install.upgradeJournalPath);
            await fs.rename(hidden, journal.prevLibDir);
          }
          const recovery = spawnSync(process.execPath, ['scripts/recover.mjs', '--recover', '--prefix', prefix, '--json'], {
            cwd: repoRoot, env, encoding: 'utf8',
          });
          assert.equal(recovery.status, 0, recovery.stderr);
          assert.equal(JSON.parse(recovery.stdout).upgradeRecovery.action, 'rolled_back');
        } else {
          assert.equal(child.status, 0, child.stderr);
          assert.equal(JSON.parse(child.stdout).outcome, 'rolled_back', child.stdout);
        }
        assert.equal((await fs.stat(install.libDir)).ino, previous.ino);
        assert.equal(JSON.parse(await fs.readFile(path.join(install.libDir, 'package.json'), 'utf8')).version, '0.2.1');
        assert.equal(await fs.readFile(install.tildeBin, 'utf8'), 'old cli');
        assert.equal(await fs.readFile(install.agentdBin, 'utf8'), 'old daemon');
        assert.equal(await fs.readFile(paths.memoryPath, 'utf8'), 'old note');
        await assert.rejects(fs.access(install.manifestPath), { code: 'ENOENT' });
        await assert.rejects(fs.access(install.upgradeJournalPath), { code: 'ENOENT' });
        await assert.rejects(fs.access(paths.maintenancePath), { code: 'ENOENT' });
      });
    }
  }

  it('adopts an existing verified cron identity when creating the first installation manifest', async (t) => {
    const { root, paths, env, prefix, install, staged } = await switchFixture();
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await writeScheduleRuntimeMetadata({
      prefixDir: prefix, launcherPath: install.tildeBin, installationId: 'existing-cron-id', env,
    });
    const services = createDefaultServiceController(paths, env);
    services.probeStates = async () => ({
      daemonRunning: false, daemonManager: 'spawned', daemonEnabled: false,
      webRunning: false, webManager: 'spawned', webEnabled: false,
    });
    delete services.checkActiveSubmissions;
    delete services.verifyCliVersion;
    services.verifyDaemonMaintenance = async () => {};
    services.verifyWebMaintenance = async () => {};
    const result = await applyUpgrade(staged, paths, { services, env });
    assert.equal(result.outcome, 'upgraded', result.error);
    assert.equal((await readInstallation(prefix)).installationId, 'existing-cron-id');
  });

  it('rejects a cron identity for another workspace before switching the installation', async (t) => {
    const { root, paths, env, prefix, install, staged } = await switchFixture();
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await writeScheduleRuntimeMetadata({
      prefixDir: prefix, launcherPath: install.tildeBin, installationId: 'other-cron-id',
      env: { ...env, XDG_DATA_HOME: path.join(root, 'other') },
    });
    const services = createDefaultServiceController(paths, env);
    delete services.checkActiveSubmissions;
    services.probeStates = async () => { throw new Error('Already preparing to stop services'); };
    await assert.rejects(applyUpgrade(staged, paths, { services, env }), /different launcher or workspace/);
    await assertAvailable(paths);
    await assert.rejects(fs.access(install.manifestPath), { code: 'ENOENT' });
  });

  it('refuses to migrate a legacy workspace if the upgrader lost its lease', async (t) => {
    const { root, paths, env, staged } = await switchFixture();
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const services = createDefaultServiceController(paths, env);
    await assert.rejects(services.verifyDaemonMaintenance(repoRoot, process.execPath, 'absent', staged.version));
    await assert.rejects(fs.access(paths.workspaceManifestPath), { code: 'ENOENT' });
    await assert.rejects(fs.access(paths.workspaceDbPath), { code: 'ENOENT' });
  });

  for (const missing of ['library', 'launcher', 'snapshot']) {
    it(`keeps services fenced and the journal intact for missing prior ${missing}`, async (t) => {
      const { root, paths, env, install, staged } = await switchFixture();
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const services = createDefaultServiceController(paths, env);
      services.probeStates = async () => ({
        daemonRunning: false, daemonManager: 'spawned', daemonEnabled: false,
        webRunning: false, webManager: 'spawned', webEnabled: false,
      });
      delete services.checkActiveSubmissions;
      const result = await applyUpgrade(staged, paths, {
        env, services,
        onAfterSwitch: async () => {
          const journal = JSON.parse(await fs.readFile(install.upgradeJournalPath, 'utf8'));
          await fs.rm({
            library: journal.prevLibDir,
            launcher: path.join(journal.prevLaunchersDir, 'tilde'),
            snapshot: journal.rollbackStateDir,
          }[missing]!, { recursive: true });
          throw new Error('injected failure');
        },
      });
      assert.equal(result.outcome, 'stopped_manual_recovery', result.error);
      assert.equal(result.activeVersion, null);
      await fs.access(install.upgradeJournalPath);
      await assert.rejects(assertAvailable(paths), { code: 'MAINTENANCE' });
    });
  }
});

describe('tilde upgrade (M5.2)', () => {
  it('stages a verified local archive via --from and --sha256 without network fetches or stopping services', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    await fs.mkdir(prefix, { recursive: true });

    const bundleBytes = makeFixtureBundle('0.3.0');
    const archivePath = path.join(root, 'tilde-0.3.0.tar.gz');
    await fs.writeFile(archivePath, bundleBytes);
    const sha = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);
    const getStderr = captureStream(stderr);

    let connectCalls = 0;
    const ctx = createCliContext({
      env: { ...env, TILDE_INSTALL_PREFIX: prefix, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
      connect: async () => {
        connectCalls += 1;
        throw new Error('must not connect during stage-only');
      },
    });

    try {
      const code = await runUpgradeCommand(
        ctx,
        {
          kind: 'upgrade',
          from: archivePath,
          sha256: sha,
          stageOnly: true,
          systemNode: true,
          offline: true,
          json: true,
        },
        {
          stageOptions: {
            runNpmCi: async () => {},
            runBuildStep: async () => {},
          },
        },
      );
      assert.equal(code, ExitCode.Ok, getStderr());
      assert.equal(connectCalls, 0);
      const parsed = JSON.parse(getStdout()) as { staged: { version: string; sha256: string } };
      assert.equal(parsed.staged.version, '0.3.0');
      assert.equal(parsed.staged.sha256, sha);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects remote --check or missing --sha256 without performing any network release check', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStderr = captureStream(stderr);
    const ctx = createCliContext({
      env: { ...env, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
    });

    try {
      const codeCheck = await runCli(['upgrade', '--check'], ctx);
      assert.equal(codeCheck, ExitCode.Usage);
      assert.match(getStderr(), /--from.*--sha256|local/i);

      const codeNoSha = await runCli(['upgrade', '--from', '/tmp/foo.tar.gz'], ctx);
      assert.equal(codeNoSha, ExitCode.Usage);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('interrupted switch reopens only a matched generation', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde', 'apps', 'cli', 'dist'), { recursive: true });
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });

    // Seed a real SQLite history database and a real paired web-access store with active + revoked sessions.
    const stateDb = new DatabaseSync(paths.stateDbPath);
    stateDb.exec('CREATE TABLE synthetic_history (id INTEGER PRIMARY KEY, body TEXT NOT NULL);');
    stateDb.prepare('INSERT INTO synthetic_history (body) VALUES (?)').run('v0.2.1 durable entry');
    stateDb.close();
    await fs.chmod(paths.stateDbPath, 0o600);

    const accessStore = await openAccessStore(paths);
    const activeTokenDigest = crypto.createHash('sha256').update('active-session-token').digest('hex');
    const revokedTokenDigest = crypto.createHash('sha256').update('revoked-session-token').digest('hex');
    try {
      accessStore.setPolicy(
        resolveWebPolicy({ bind: '127.0.0.1', port: 8787, publicUrl: 'https://tilde.example.test' }),
      );
      const claimCode = accessStore.issueCode('claim');
      const grant = accessStore.exchangeCode(claimCode);
      const rev = await accessStore.createOwner(grant, 'StrongOwnerPass123!');
      const now = Date.now();
      accessStore.withSessions((db, revision) => {
        // Active device at current revision
        db.prepare(
          'INSERT INTO sessions (id, digest, revision, created, expires, label, lastUsed) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run('sess-active', activeTokenDigest, revision, now, now + 86_400_000, 'Primary Laptop', now);
        // Revoked device (stale revision < current revision)
        db.prepare(
          'INSERT INTO sessions (id, digest, revision, created, expires, label, lastUsed) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run('sess-revoked', revokedTokenDigest, Math.max(0, rev - 1), now, now + 86_400_000, 'Revoked Phone', now);
      });
    } finally {
      accessStore.close();
    }

    await fs.writeFile(paths.memoryPath, '# Notes\n- keep-me\n', { mode: 0o600 });
    await fs.writeFile(
      path.join(prefix, 'lib', 'tilde', 'package.json'),
      JSON.stringify({ name: 'tilde', version: '0.2.1' }),
    );
    await fs.writeFile(
      path.join(prefix, 'lib', 'tilde', 'apps', 'cli', 'dist', 'main.js'),
      'console.log("0.2.1");\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(prefix, 'bin', 'tilde'),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(prefix, 'lib', 'tilde', 'apps', 'cli', 'dist', 'main.js')}" "$@"\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(prefix, 'bin', 'tilde-agentd'),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(prefix, 'lib', 'tilde', 'apps', 'daemon', 'dist', 'main.js')}" "$@"\n`,
      { mode: 0o755 },
    );

    const readHistoryDigest = (): string => {
      const db = new DatabaseSync(paths.stateDbPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT id, body FROM synthetic_history ORDER BY id').all();
        return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
      } finally {
        db.close();
      }
    };

    const before = {
      historyDigest: readHistoryDigest(),
      serviceStates: {
        daemonRunning: true,
        daemonManager: 'systemd' as const,
        daemonEnabled: true,
        // Stopped but enabled gateway MUST stay stopped after upgrade/rollback!
        webRunning: false,
        webManager: 'systemd' as const,
        webEnabled: true,
      },
    };

    const currentServices: UpgradeServiceStates = { ...before.serviceStates };
    let workAcceptedBeforeHealth = 0;
    let healthVerified = false;

    const controller: UpgradeServiceController = {
      probeStates: async () => ({ ...currentServices }),
      stopWeb: async () => {
        currentServices.webRunning = false;
      },
      stopDaemon: async () => {
        currentServices.daemonRunning = false;
      },
      startDaemon: async () => {
        if (!healthVerified) {
          workAcceptedBeforeHealth += 1;
        }
        currentServices.daemonRunning = true;
      },
      startWeb: async () => {
        if (!healthVerified) {
          workAcceptedBeforeHealth += 1;
        }
        currentServices.webRunning = true;
      },
      verifyDaemonMaintenance: async () => {
        // Inject failure right at the maintenance-only health check boundary BEFORE admission!
        throw new Error('INJECTED_HEALTH_CHECK_FAILURE');
      },
      verifyWebMaintenance: async () => {},
    };

    const bundleBytes = makeFixtureBundle('0.3.0');
    const archivePath = path.join(root, 'tilde-0.3.0.tar.gz');
    await fs.writeFile(archivePath, bundleBytes);
    const sha = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    try {
      const staged = await stageRelease(archivePath, sha, prefix, {
        env,
        runNpmCi: async () => {},
        runBuildStep: async () => {},
      });

      const result = await applyUpgrade(staged, paths, {
        env,
        services: controller,
        onBeforeRollbackReopen: () => {
          healthVerified = true;
        },
      });

      assert.equal(result.outcome, 'rolled_back');
      assert.equal(result.admitted, false);
      assert.equal(result.activeVersion, '0.2.1');
      assert.ok(result.rollbackDir, 'rollback snapshot directory must be retained for recovery');

      const after = { serviceStates: { ...currentServices } };
      const recoveredHistoryDigest = readHistoryDigest();

      // Reopen real web access store and verify the revoked phone session is STILL rejected
      // while the active session and proxy policy remain intact.
      const reopenedStore = await openAccessStore(paths);
      let revokedDeviceAccepted = false;
      let activeDeviceAccepted = false;
      try {
        reopenedStore.withSessions((db, revision) => {
          const revRow = db
            .prepare('SELECT id FROM sessions WHERE digest = ? AND revision = ? AND expires > ?')
            .get(revokedTokenDigest, revision, Date.now());
          const actRow = db
            .prepare('SELECT id FROM sessions WHERE digest = ? AND revision = ? AND expires > ?')
            .get(activeTokenDigest, revision, Date.now());
          revokedDeviceAccepted = Boolean(revRow);
          activeDeviceAccepted = Boolean(actRow);
        });
        assert.equal(reopenedStore.policy.mode, 'proxy');
        assert.equal(reopenedStore.policy.origin, 'https://tilde.example.test');
      } finally {
        reopenedStore.close();
      }

      assert.deepEqual(after.serviceStates, before.serviceStates);
      assert.equal(revokedDeviceAccepted, false);
      assert.equal(activeDeviceAccepted, true);
      assert.equal(workAcceptedBeforeHealth, 0);
      assert.equal(recoveredHistoryDigest, before.historyDigest);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('upgrades cleanly while keeping a stopped-but-enabled gateway stopped, verifies maintenance-only daemon/web modes, and refuses silent rollback after admission (M5.3)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde'), { recursive: true });
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });

    const stateDb = new DatabaseSync(paths.stateDbPath);
    stateDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (42);');
    stateDb.close();
    await fs.chmod(paths.stateDbPath, 0o600);
    await fs.writeFile(
      path.join(prefix, 'lib', 'tilde', 'package.json'),
      JSON.stringify({ name: 'tilde', version: '0.2.1' }),
    );

    const states: UpgradeServiceStates = {
      daemonRunning: true,
      daemonManager: 'spawned',
      daemonEnabled: false,
      webRunning: false,
      webManager: 'systemd',
      webEnabled: true,
    };
    let webStartCalls = 0;
    const controller: UpgradeServiceController = {
      ...createDefaultServiceController(paths, env),
      checkActiveSubmissions: async () => 0,
      probeStates: async () => ({ ...states }),
      stopWeb: async () => { states.webRunning = false; },
      stopDaemon: async () => { states.daemonRunning = false; },
      startDaemon: async () => { states.daemonRunning = true; },
      startWeb: async () => { webStartCalls += 1; states.webRunning = true; },
    };

    const bundleBytes = makeFixtureBundle('0.3.0');
    const archivePath = path.join(root, 'tilde-0.3.0.tar.gz');
    await fs.writeFile(archivePath, bundleBytes);
    const sha = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    try {
      const staged = await stageRelease(archivePath, sha, prefix, {
        env,
        runNpmCi: async () => {},
        runBuildStep: async () => {},
      });
      // Exercise the real child processes inside the maintenance fence.
      for (const ws of ['apps/daemon', 'apps/web', 'apps/cli', 'packages/core']) {
        for (const item of ['dist', 'package.json']) {
          await fs.cp(path.join(repoRoot, ws, item), path.join(staged.appDir, ws, item), { recursive: true });
        }
      }
      await fs.symlink(path.join(repoRoot, 'node_modules'), path.join(staged.appDir, 'node_modules'));
      const res = await applyUpgrade(staged, paths, {
        env, services: controller,
        onBeforeHealth: async () => {
          await assert.rejects(assertAvailable(paths), { code: 'MAINTENANCE' });
          await assert.rejects(fs.access(paths.socketPath), { code: 'ENOENT' });
        },
      });
      assert.equal(res.outcome, 'upgraded', res.error);
      const manifest = JSON.parse(await fs.readFile(paths.workspaceManifestPath, 'utf8'));
      assert.equal(manifest.phase, 'ready');
      assert.equal(manifest.legacyPreflightVerified, true);
      assert.equal(manifest.expectedSchema, 12);
      const db = new DatabaseSync(paths.stateDbPath, { readOnly: true });
      assert.equal(db.prepare('SELECT id FROM t').get()?.id, 42);
      db.close();
      assert.equal(res.admitted, true);
      assert.equal(res.activeVersion, '0.3.0');
      assert.equal(webStartCalls, 0, 'stopped-but-enabled web gateway must stay stopped');
      assert.equal(states.webRunning, false);
      assert.equal(states.daemonRunning, true);

      // Post-admission journal must refuse automatic silent rollback
      const journalPath = path.join(prefix, 'lib', 'tilde-runtime', 'upgrade-journal.json');
      await fs.writeFile(
        journalPath,
        JSON.stringify({
          version: 1,
          operationId: 'op-admitted',
          prefix,
          uid: process.getuid!(),
          fromVersion: '0.2.1',
          toVersion: '0.3.0',
          stageId: 's1',
          rollbackDir: res.rollbackDir,
          rollbackStateDir: res.rollbackDir,
          prevLibDir: path.join(root, 'missing'),
          prevLaunchersDir: path.join(root, 'missing'),
          hadPriorLib: true,
          hadPriorManifest: false,
          serviceStates: states,
          phase: 'committed',
          admitted: true,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      const recovery = await recoverUpgradeJournal(prefix, paths);
      assert.equal(recovery.action, 'requires_explicit_restore');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('preserves prior manifest digest for user-edited launcher across upgrade so later uninstall keeps it, and handles partial rename rollback cleanly (M5 review C3 & I1)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    const uid = process.getuid!();
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
    await fs.mkdir(path.join(prefix, 'lib', 'tilde'), { recursive: true });
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });

    const stateDb = new DatabaseSync(paths.stateDbPath);
    stateDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    stateDb.close();
    await fs.chmod(paths.stateDbPath, 0o600);

    const tildeBin = path.join(prefix, 'bin', 'tilde');
    const agentdBin = path.join(prefix, 'bin', 'tilde-agentd');
    const pkgPath = path.join(prefix, 'lib', 'tilde', 'package.json');
    await fs.writeFile(tildeBin, '#!/bin/sh\necho orig-tilde\n', { mode: 0o755 });
    await fs.writeFile(agentdBin, '#!/bin/sh\necho orig-agentd\n', { mode: 0o755 });
    await fs.writeFile(pkgPath, JSON.stringify({ name: 'tilde', version: '0.2.1' }));

    const origTildeHash = await computeFileSha256(tildeBin);
    const origAgentdHash = await computeFileSha256(agentdBin);
    const origPkgHash = await computeFileSha256(pkgPath);

    await writeInstallationManifest(
      {
        manifestVersion: 1,
        installationId: 'inst-c3-test',
        prefix,
        uid,
        version: '0.2.1',
        installedAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        ownerKind: 'managed',
        runtimeOwned: false,
        nodePath: process.execPath,
        managedFiles: [
          { path: tildeBin, kind: 'launcher', ...origTildeHash },
          { path: agentdBin, kind: 'launcher', ...origAgentdHash },
          { path: pkgPath, kind: 'app-meta', ...origPkgHash },
        ],
        ownedDirectories: [path.join(prefix, 'lib', 'tilde')],
        ownedUnits: [],
      },
      uid,
    );

    // User edits bin/tilde BEFORE upgrade
    const customLauncherContent = '#!/bin/sh\n# custom user launcher\necho custom\n';
    await fs.writeFile(tildeBin, customLauncherContent, { mode: 0o755 });

    const controller: UpgradeServiceController = {
      probeStates: async () => ({
        daemonRunning: false,
        daemonManager: 'spawned',
        daemonEnabled: false,
        webRunning: false,
        webManager: 'spawned',
        webEnabled: false,
      }),
      stopWeb: async () => {},
      stopDaemon: async () => {},
      startDaemon: async () => {},
      startWeb: async () => {},
      verifyDaemonMaintenance: async () => {},
      verifyWebMaintenance: async () => {},
    };

    const bundleBytes = makeFixtureBundle('0.3.0');
    const archivePath = path.join(root, 'tilde-0.3.0.tar.gz');
    await fs.writeFile(archivePath, bundleBytes);
    const sha = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    try {
      const staged = await stageRelease(archivePath, sha, prefix, {
        env,
        runNpmCi: async () => {},
        runBuildStep: async () => {},
      });
      const res = await applyUpgrade(staged, paths, { env, services: controller });
      assert.equal(res.outcome, 'upgraded');
      assert.equal(await fs.readFile(tildeBin, 'utf8'), customLauncherContent);

      // After upgrade, planRemoval MUST still classify the edited launcher as modifiedToPreserve!
      const afterManifest = await readInstallation(prefix, { expectedUid: uid });
      assert.equal(afterManifest.installationId, 'inst-c3-test');
      const removalPlan = await planRemoval(afterManifest, { expectedUid: uid, paths, env });
      assert.ok(
        removalPlan.modifiedToPreserve.includes(tildeBin),
        'edited launcher must remain modifiedToPreserve after upgrade',
      );
      assert.equal(removalPlan.ownedToRemove.includes(tildeBin), false);

      // I1: Partial rename failure (staged.appDir missing after libDir moved) must restore prior libDir!
      const stagedBroken = await stageRelease(archivePath, sha, prefix, {
        env,
        runNpmCi: async () => {},
        runBuildStep: async () => {},
      });
      // Remove stagedBroken.appDir right before switch so second rename fails AFTER first rename!
      const partialRes = await applyUpgrade(stagedBroken, paths, {
        env,
        services: controller,
        onBeforeSwitch: async () => {
          await fs.rm(stagedBroken.appDir, { recursive: true, force: true });
        },
      });
      assert.equal(partialRes.outcome, 'rolled_back');
      // Prior lib/tilde MUST still exist on disk after rollback!
      await fs.access(path.join(prefix, 'lib', 'tilde', 'package.json'));

      // M5 minor 3: staging directory is pruned after commit AND after preflight cancellation
      await assert.rejects(fs.access(staged.stageDir), { code: 'ENOENT' });

      const cancelCtx = createCliContext({
        env: { ...env, TILDE_INSTALL_PREFIX: prefix, NO_COLOR: '1' },
        paths,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const cancelCode = await runUpgradeCommand(
        cancelCtx,
        {
          kind: 'upgrade',
          from: archivePath,
          sha256: sha,
          stageOnly: false,
          systemNode: true,
          offline: true,
          yes: false,
          json: true,
        },
        {
          stageOptions: { runNpmCi: async () => {}, runBuildStep: async () => {} },
          applyOptions: { services: controller },
          confirm: async () => false,
        },
      );
      assert.equal(cancelCode, ExitCode.AwaitingUser);
      const stagingEntries = await fs
        .readdir(path.join(prefix, 'lib', 'tilde-runtime', 'staging'))
        .catch(() => []);
      assert.deepEqual(
        stagingEntries,
        [],
        'non-stage-only staging directories must be cleaned up after commit or cancellation',
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
