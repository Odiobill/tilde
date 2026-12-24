import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { PlanStore } from './plans.js';
import {
  captureSnapshot,
  SnapshotBusyError,
  SnapshotTargetError,
} from './snapshot.js';

const tempDirs: string[] = [];

async function makeEnv(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-snapshot-test-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });
  return { root, paths };
}

async function seedMinimalState(paths: RuntimePaths): Promise<void> {
  const stateDb = new DatabaseSync(paths.stateDbPath);
  stateDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE conversations (id INTEGER PRIMARY KEY, title TEXT);');
  stateDb.prepare('INSERT INTO conversations (id, title) VALUES (1, ?), (2, ?)').run('Chat 1', 'Chat 2');
  stateDb.close();
  await fs.chmod(paths.stateDbPath, 0o600);

  await fs.writeFile(paths.memoryPath, '# Notes\n- Keep clean\n', { mode: 0o600 });
  await fs.writeFile(
    paths.configPath,
    JSON.stringify({ defaultProvider: 'synthetic', defaultModel: 'synthetic-1' }),
    { mode: 0o600 },
  );

  // Create synthetic web-access database & marker to prove user backups omit login state.
  const webDb = new DatabaseSync(paths.webAccessPath);
  webDb.exec(
    'CREATE TABLE access(id INTEGER PRIMARY KEY, json TEXT NOT NULL, checksum TEXT NOT NULL); CREATE TABLE sessions(id TEXT PRIMARY KEY, digest TEXT NOT NULL);',
  );
  webDb
    .prepare('INSERT INTO access VALUES (1, ?, ?)')
    .run(
      JSON.stringify({
        policy: { mode: 'proxy', bind: '127.0.0.1', port: 8787, origin: 'https://tilde.example' },
        owner: { salt: 'SECRET_OWNER_SALT', hash: 'SECRET_OWNER_HASH' },
      }),
      'checksum',
    );
  webDb.prepare('INSERT INTO sessions VALUES (?, ?)').run('sess-1', 'SECRET_SESSION_DIGEST');
  webDb.close();
  await fs.chmod(paths.webAccessPath, 0o600);
  await fs.writeFile(paths.webAccessMarkerPath, '"SECRET_WEB_ACCESS_MARKER_HEX"', { mode: 0o600 });

  // External Pi auth file must never be included.
  await fs.mkdir(path.dirname(paths.defaultPiAuthPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    paths.defaultPiAuthPath,
    JSON.stringify({ anthropic: { apiKey: 'sk-ant-SECRET_PI_CREDENTIAL' } }),
    { mode: 0o600 },
  );
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('captureSnapshot', () => {
  it('busy backup refuses before stopping work and user backups omit login state', async () => {
    const { root, paths } = await makeEnv();
    await seedMinimalState(paths);

    // 1. Pending plan blocks snapshot and publishes nothing on failure.
    const planStore = new PlanStore(paths.runsDir);
    const pending = await planStore.create({
      conversationId: '1',
      summary: 'Pending privileged update',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo blocked' }],
    });
    const planId = pending.planId;
    const failedTarget = path.join(root, 'backup-should-not-exist');

    let busy: SnapshotBusyError | undefined;
    try {
      await captureSnapshot(paths, failedTarget, 'backup');
    } catch (err) {
      if (err instanceof SnapshotBusyError) {
        busy = err;
      } else {
        throw err;
      }
    }
    assert.ok(busy, 'Expected SnapshotBusyError when a pending plan exists');
    assert.equal(busy.blockingPlanId, planId);
    const publishedOnFailure = await fs
      .lstat(failedTarget)
      .then(() => true)
      .catch(() => false);
    assert.equal(publishedOnFailure, false);

    // Settle the pending plan as skipped so snapshot can proceed.
    await planStore.transition(planId, 'pending', { status: 'skipped', decision: 'skip' });

    // 2. User backup omits web-access DB, marker, sessions, locks, permits, and Pi credentials.
    const backupDir = path.join(root, 'user-backup');
    const manifest = await captureSnapshot(paths, backupDir, 'backup');
    assert.equal(manifest.mode, 'backup');
    assert.equal(manifest.includesWebAccessState, false);
    assert.equal(manifest.webPolicySummary?.mode, 'proxy');
    assert.equal(manifest.webPolicySummary?.claimed, true);

    const backupFiles = await walkFiles(backupDir);
    const secretNeedles = [
      'SECRET_OWNER_SALT',
      'SECRET_OWNER_HASH',
      'SECRET_SESSION_DIGEST',
      'SECRET_WEB_ACCESS_MARKER_HEX',
      'SECRET_PI_CREDENTIAL',
    ];
    const secretHits: string[] = [];
    for (const file of backupFiles) {
      const content = await fs.readFile(file, 'utf8');
      for (const needle of secretNeedles) {
        if (content.includes(needle)) {
          secretHits.push(`${path.relative(backupDir, file)}:${needle}`);
        }
      }
    }
    assert.deepEqual(secretHits, []);

    // Verify captured SQLite state DB contains the 2 conversations.
    const copiedStateDb = new DatabaseSync(path.join(backupDir, 'data', 'state.sqlite'));
    const countRow = copiedStateDb.prepare('SELECT COUNT(*) as c FROM conversations').get() as {
      c: number;
    };
    copiedStateDb.close();
    const verifiedConversationCount = countRow.c;
    assert.equal(verifiedConversationCount, 2);

    // 3. Refuses overwriting an existing destination.
    await assert.rejects(() => captureSnapshot(paths, backupDir, 'backup'), SnapshotTargetError);

    // 4. Separate private rollback snapshot preserves paired web-access.sqlite and marker.
    const rollbackDir = path.join(root, 'private-rollback');
    const rollbackManifest = await captureSnapshot(paths, rollbackDir, 'rollback');
    assert.equal(rollbackManifest.mode, 'rollback');
    assert.equal(rollbackManifest.includesWebAccessState, true);
    assert.ok(
      rollbackManifest.files.some((f) => f.root === 'data' && f.relativePath === 'web-access.sqlite'),
    );
    assert.ok(
      rollbackManifest.files.some(
        (f) => f.root === 'config' && f.relativePath === 'web-access.json',
      ),
    );

    // 5. Corrupt web-access.sqlite fails closed in backup mode instead of silently dropping webPolicySummary.
    await fs.writeFile(paths.webAccessPath, 'not-a-valid-sqlite-file', { mode: 0o600 });
    await assert.rejects(
      () => captureSnapshot(paths, path.join(root, 'corrupt-web-backup'), 'backup'),
      /SNAPSHOT_INTEGRITY_FAILED/,
    );
  });
});
