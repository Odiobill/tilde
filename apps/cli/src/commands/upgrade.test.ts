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
import { openAccessStore, resolveWebPolicy } from '@tilde/web';
import { createCliContext, ExitCode } from '../context.js';
import { runCli } from '../main.js';
import { makeTempPaths } from '../test-helpers.js';
import {
  applyUpgrade,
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
    stateDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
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
      probeStates: async () => ({ ...states }),
      stopWeb: async () => { states.webRunning = false; },
      stopDaemon: async () => { states.daemonRunning = false; },
      startDaemon: async () => { states.daemonRunning = true; },
      startWeb: async () => { webStartCalls += 1; states.webRunning = true; },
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
      assert.equal(res.admitted, true);
      assert.equal(res.activeVersion, '0.3.0');
      assert.equal(webStartCalls, 0, 'stopped-but-enabled web gateway must stay stopped');
      assert.equal(states.webRunning, false);
      assert.equal(states.daemonRunning, true);

      // Verify real compiled daemon and web --verify-maintenance flags without opening listeners
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
      const daemonCheck = spawnSync(
        process.execPath,
        [path.join(repoRoot, 'apps/daemon/dist/main.js'), '--verify-maintenance'],
        { encoding: 'utf8', env: { ...process.env, ...env } },
      );
      assert.equal(daemonCheck.status, 0, `${daemonCheck.stdout}\n${daemonCheck.stderr}`);
      const daemonJson = JSON.parse(daemonCheck.stdout.trim()) as { ok: boolean; maintenanceOnly: boolean };
      assert.equal(daemonJson.ok, true);
      assert.equal(daemonJson.maintenanceOnly, true);

      const webCheck = spawnSync(
        process.execPath,
        [path.join(repoRoot, 'apps/web/dist/server/main.js'), '--verify-maintenance'],
        { encoding: 'utf8', env: { ...process.env, ...env } },
      );
      assert.equal(webCheck.status, 0, `${webCheck.stdout}\n${webCheck.stderr}`);
      const webJson = JSON.parse(webCheck.stdout.trim()) as { ok: boolean; maintenanceOnly: boolean };
      assert.equal(webJson.ok, true);
      assert.equal(webJson.maintenanceOnly, true);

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
