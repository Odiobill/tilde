import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { captureFixtureBaseline, seedRelease } from './upgrade-fixture.mjs';

const tempDirs = [];

async function makeTempRoot(prefix = 'tilde-upgrade-fixture-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('upgrade fixture seeding', () => {
  it('seeds a disposable v0.2.0 synthetic fixture with two chats, notes, and completed + interrupted plans', async () => {
    const root = await makeTempRoot('tilde-v020-');
    await seedRelease('v0.2.0', root);
    const baseline = await captureFixtureBaseline(root);

    assert.equal(baseline.version, 'v0.2.0');
    assert.equal(baseline.conversationCount, 2);
    assert.equal(baseline.completedPlanIds.length, 1);
    assert.equal(baseline.interruptedPlanIds.length, 1);
    assert.equal(baseline.webAccess.present, false);
    assert.ok(baseline.memoryHash.length === 64);
    assert.ok(baseline.configHash.length === 64);
    assert.ok(Object.keys(baseline.fileHashes).length >= 5);
  });

  it('seeds a disposable v0.2.1 synthetic fixture including web owner, active and revoked sessions', async () => {
    const root = await makeTempRoot('tilde-v021-');
    await seedRelease('v0.2.1', root);
    const baseline = await captureFixtureBaseline(root);

    assert.equal(baseline.version, 'v0.2.1');
    assert.equal(baseline.conversationCount, 2);
    assert.equal(baseline.completedPlanIds.length, 1);
    assert.equal(baseline.interruptedPlanIds.length, 1);
    assert.equal(baseline.webAccess.present, true);
    assert.equal(baseline.webAccess.claimed, true);
    assert.equal(baseline.webAccess.policy.mode, 'proxy');
    assert.equal(baseline.webAccess.policy.origin, 'https://tilde.example.test');
    assert.equal(baseline.webAccess.activeSessionCount, 1);
    assert.equal(baseline.webAccess.revokedSessionCount, 1);
  });

  it('rejects unsupported release tags without touching the network', async () => {
    const root = await makeTempRoot('tilde-bad-tag-');
    await assert.rejects(() => seedRelease('v0.1.0', root), /Unsupported release tag/);
  });

  it('refuses snapshotting a seeded fixture with an unresolved legacy interrupted plan until verified boot change for both v0.2.0 and v0.2.1', async () => {
    const { captureSnapshot, checkSnapshot, restoreSnapshot, SnapshotBusyError, PlanStore } = await import(
      '../packages/linux/dist/index.js'
    );
    const { resolveRuntimePaths } = await import('../packages/protocol/dist/index.js');
    const { buildFixtureEnv } = await import('./upgrade-fixture.mjs');
    const { createAuthManager, createConfigStore, createTildeEngine } = await import(
      '../packages/core/dist/index.js'
    );
    const { createMemoryStore } = await import('../packages/linux/dist/index.js');

    for (const tag of ['v0.2.0', 'v0.2.1']) {
      const root = await makeTempRoot(`tilde-${tag}-snap-`);
      await seedRelease(tag, root);

      const paths = resolveRuntimePaths(buildFixtureEnv(root));
      const target = path.join(root, 'backup-out');

      // Legacy interrupted plan lacks bootId -> blocks snapshot on current boot.
      await assert.rejects(
        () => captureSnapshot(paths, target, 'backup', { currentBootId: 'boot-1' }),
        SnapshotBusyError,
      );

      // Quiesce checkpoint on boot-1, then after verified boot change to boot-2, snapshot succeeds.
      const planStore = new PlanStore(paths.runsDir);
      const interrupted = (await planStore.list()).find((p) => p.status === 'interrupted');
      assert.ok(interrupted);
      await planStore.recordQuiescedBootCheckpoint(interrupted.planId, 'boot-1');

      const manifest = await captureSnapshot(paths, target, 'backup', {
        currentBootId: 'boot-2',
      });
      assert.equal(manifest.mode, 'backup');
      assert.equal(manifest.includesWebAccessState, false);

      // Restore the verified backup into a fresh isolated root and confirm both oldest & newest chats survive.
      const restoredRoot = await makeTempRoot(`tilde-${tag}-restored-`);
      const restoredPaths = resolveRuntimePaths(buildFixtureEnv(restoredRoot));
      await checkSnapshot(target, restoredPaths);
      await restoreSnapshot(target, restoredPaths, { currentBootId: 'boot-2' });

      const cfg = createConfigStore(restoredPaths);
      // Restoring a verified 0.2.x backup must allow normal daemon/engine startup WITHOUT manual legacyPreflightVerified override!
      const eng = await createTildeEngine({
        paths: restoredPaths,
        config: cfg,
        auth: createAuthManager({ paths: restoredPaths, config: cfg }),
        memory: createMemoryStore(restoredPaths.memoryPath),
      });
      try {
        await eng.start();
        const convs = await eng.listConversations();
        assert.equal(convs.length, 2, `${tag} should restore both oldest and newest chats`);
        const titles = convs.map((c) => c.title).sort();
        assert.deepEqual(titles, ['Newest synthetic chat', 'Oldest synthetic chat']);
      } finally {
        await eng.close();
      }
    }
  });

  it('extracted-release scripts/recover.mjs checks and explicitly restores a verified snapshot without installed launcher (M5.3)', async () => {
    const { spawnSync } = await import('node:child_process');
    const { captureSnapshot, PlanStore } = await import('../packages/linux/dist/index.js');
    const { resolveRuntimePaths } = await import('../packages/protocol/dist/index.js');
    const { buildFixtureEnv } = await import('./upgrade-fixture.mjs');

    const root = await makeTempRoot('tilde-recover-entry-');
    await seedRelease('v0.2.1', root);
    const fixtureEnv = buildFixtureEnv(root);
    const paths = resolveRuntimePaths(fixtureEnv);

    // Resolve legacy interrupted plan via boot checkpoint so snapshot succeeds
    const planStore = new PlanStore(paths.runsDir);
    const interrupted = (await planStore.list()).find((p) => p.status === 'interrupted');
    await planStore.recordQuiescedBootCheckpoint(interrupted.planId, 'boot-1');

    const backupDir = path.join(root, 'verified-backup');
    await captureSnapshot(paths, backupDir, 'backup', { currentBootId: 'boot-2' });

    const targetRoot = await makeTempRoot('tilde-recover-target-');
    const targetEnv = { ...process.env, ...buildFixtureEnv(targetRoot), TILDE_CURRENT_BOOT_ID: 'boot-2' };

    const checkRes = spawnSync(
      process.execPath,
      ['scripts/recover.mjs', '--check', backupDir, '--json'],
      { encoding: 'utf8', env: targetEnv },
    );
    assert.equal(checkRes.status, 0, `${checkRes.stdout}\n${checkRes.stderr}`);
    const checkJson = JSON.parse(checkRes.stdout);
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.mode, 'backup');

    const restoreRes = spawnSync(
      process.execPath,
      ['scripts/recover.mjs', '--restore', backupDir, '--json'],
      { encoding: 'utf8', env: targetEnv },
    );
    assert.equal(restoreRes.status, 0, `${restoreRes.stdout}\n${restoreRes.stderr}`);
    const restoreJson = JSON.parse(restoreRes.stdout);
    assert.equal(restoreJson.ok, true);
    assert.equal(restoreJson.restored, true);

    // M5 review C4: corrupt upgrade journal MUST fail recover.mjs --recover (never silently report ok:true!)
    const badPrefix = path.join(targetRoot, 'bad-prefix');
    const rtDir = path.join(badPrefix, 'lib', 'tilde-runtime');
    await fs.mkdir(rtDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(rtDir, 'upgrade-journal.json'), '{not-valid-json', { mode: 0o600 });
    const badRec = spawnSync(
      process.execPath,
      ['scripts/recover.mjs', '--recover', '--prefix', badPrefix, '--json'],
      { encoding: 'utf8', env: targetEnv },
    );
    assert.notEqual(badRec.status, 0, 'corrupt upgrade journal must not be silently swallowed as ok:true');
  });
});
