import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { PlanStore } from './plans.js';
import {
  assertRestoreNotPending,
  checkSnapshot,
  readWebRestorePending,
  recoverInterruptedRestore,
  RestoreInterruptedError,
  restoreJournalPath,
  restoreSnapshot,
  SnapshotValidationError,
} from './restore.js';
import { captureSnapshot } from './snapshot.js';

const tempDirs: string[] = [];

async function makeEnv(prefix = 'tilde-restore-test-'): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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

async function seedGeneration(
  paths: RuntimePaths,
  label: string,
  options?: { withWebProxy?: boolean },
): Promise<void> {
  await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });

  await fs.rm(paths.stateDbPath, { force: true });
  const db = new DatabaseSync(paths.stateDbPath);
  db.exec('CREATE TABLE gen (id INTEGER PRIMARY KEY, label TEXT NOT NULL);');
  db.prepare('INSERT INTO gen (id, label) VALUES (1, ?)').run(label);
  db.close();
  await fs.chmod(paths.stateDbPath, 0o600);

  await fs.writeFile(paths.memoryPath, `# Memory ${label}\n`, { mode: 0o600 });
  await fs.writeFile(
    paths.configPath,
    JSON.stringify({ defaultProvider: `provider-${label}`, defaultModel: `model-${label}` }),
    { mode: 0o600 },
  );

  if (options?.withWebProxy) {
    await fs.rm(paths.webAccessPath, { force: true });
    const webDb = new DatabaseSync(paths.webAccessPath);
    webDb.exec(
      'CREATE TABLE access(id INTEGER PRIMARY KEY, json TEXT NOT NULL, checksum TEXT NOT NULL); CREATE TABLE sessions(id TEXT PRIMARY KEY, digest TEXT NOT NULL);',
    );
    webDb
      .prepare('INSERT INTO access VALUES (1, ?, ?)')
      .run(
        JSON.stringify({
          policy: { mode: 'proxy', bind: '127.0.0.1', port: 8787, origin: 'https://tilde.example' },
          owner: { salt: 's', hash: 'h' },
        }),
        'chk',
      );
    webDb.prepare('INSERT INTO sessions VALUES (?, ?)').run('sess-old', 'digest-old');
    webDb.close();
    await fs.chmod(paths.webAccessPath, 0o600);
    await fs.writeFile(paths.webAccessMarkerPath, `"${'a'.repeat(64)}"`, { mode: 0o600 });
  }
}

function readGenLabel(paths: RuntimePaths): { dataGen: string; configGen: string } {
  const db = new DatabaseSync(paths.stateDbPath, { readOnly: true });
  const row = db.prepare('SELECT label FROM gen WHERE id = 1').get() as { label: string };
  db.close();
  const cfg = JSON.parse(
    // readFileSync via fs/promises isn't sync, use small helper below
    '{}',
  ) as { defaultProvider?: string };
  return { dataGen: row.label, configGen: cfg.defaultProvider ?? '' };
}

async function readGenerationPair(paths: RuntimePaths): Promise<{ dataGen: string; configGen: string }> {
  const { dataGen } = readGenLabel(paths);
  const cfg = JSON.parse(await fs.readFile(paths.configPath, 'utf8')) as {
    defaultProvider: string;
  };
  return { dataGen, configGen: cfg.defaultProvider.replace(/^provider-/, '') };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('checkSnapshot and restoreSnapshot', () => {
  it('interrupted restore never serves anonymous traffic or replays work', async () => {
    const { root: srcRoot, paths: srcPaths } = await makeEnv('tilde-restore-src-');
    await seedGeneration(srcPaths, 'new', { withWebProxy: true });

    // Add a completed plan to source so we verify no launch permits are ever restored.
    const srcPlans = new PlanStore(srcPaths.runsDir);
    const completed = await srcPlans.create({
      conversationId: '1',
      summary: 'Completed check',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo ok' }],
    });
    await srcPlans.transition(completed.planId, 'pending', {
      status: 'completed',
      decision: 'proceed',
      exitCode: 0,
    });

    const snapshotDir = path.join(srcRoot, 'snap-new');
    await captureSnapshot(srcPaths, snapshotDir, 'backup');

    // Target installation starts at generation 'old' with existing proxy sessions.
    const { paths: dstPaths } = await makeEnv('tilde-restore-dst-');
    await seedGeneration(dstPaths, 'old', { withWebProxy: true });

    // 1. checkSnapshot makes zero writes to target installation.
    const beforeDataFiles = (await fs.readdir(dstPaths.dataDir)).sort();
    const beforeCfgFiles = (await fs.readdir(dstPaths.configDir)).sort();
    const checked = await checkSnapshot(snapshotDir, dstPaths);
    assert.equal(checked.mode, 'backup');
    const afterDataFiles = (await fs.readdir(dstPaths.dataDir)).sort();
    const afterCfgFiles = (await fs.readdir(dstPaths.configDir)).sort();
    const checkWrites =
      (JSON.stringify(beforeDataFiles) === JSON.stringify(afterDataFiles) ? 0 : 1) +
      (JSON.stringify(beforeCfgFiles) === JSON.stringify(afterCfgFiles) ? 0 : 1);
    assert.equal(checkWrites, 0);

    // 2. Crash BETWEEN switching dataDir and configDir -> must never leave mixed state;
    //    recovery restores coherent 'old' generation!
    await assert.rejects(
      () =>
        restoreSnapshot(snapshotDir, dstPaths, {
          onCrashBetweenDataAndConfig: () => {
            throw new Error('CRASH_BETWEEN_ROOTS');
          },
        }),
      /CRASH_BETWEEN_ROOTS/,
    );

    await recoverInterruptedRestore(dstPaths);
    const afterRollback = await readGenerationPair(dstPaths);
    assert.equal(afterRollback.dataGen, 'old');
    assert.equal(afterRollback.configGen, 'old');

    // 3. Clean restore switches BOTH roots coherently to 'new', invalidates web sessions,
    //    sets web-restore-pending marker, and creates zero launch permits.
    await restoreSnapshot(snapshotDir, dstPaths);
    const afterRestore = await readGenerationPair(dstPaths);
    assert.equal(afterRestore.dataGen, 'new');
    assert.equal(afterRestore.configGen, 'new');

    const visibleGenerations = [afterRollback.dataGen, afterRestore.dataGen];
    assert.deepEqual(visibleGenerations, ['old', 'new']);

    // Verify zero launch permits (.ready/.claimed/.sh) were restored.
    const runFiles = await fs.readdir(dstPaths.runsDir).catch(() => [] as string[]);
    const automaticLaunches = runFiles.filter(
      (f) => f.endsWith('.ready') || f.endsWith('.claimed') || f.endsWith('.sh'),
    ).length;
    assert.equal(automaticLaunches, 0);

    // Verify old web-access sessions are cleared and restore-pending requires host claim.
    const webDbExists = await fs
      .lstat(dstPaths.webAccessPath)
      .then(() => true)
      .catch(() => false);
    const restoredWebSessions = webDbExists ? 1 : 0;
    assert.equal(restoredWebSessions, 0);

    const pendingClaim = await readWebRestorePending(dstPaths);
    assert.ok(pendingClaim, 'Expected web-restore-pending marker after restoring proxy backup');
    assert.equal(pendingClaim.requiresHostClaim, true);
    assert.equal(pendingClaim.expectedPolicy?.mode, 'proxy');
  });

  it('rejects tampered digests, unrecognized files, symlinks, and path traversal in checkSnapshot', async () => {
    const { root, paths } = await makeEnv('tilde-tamper-');
    await seedGeneration(paths, 'clean');
    const snap = path.join(root, 'snap');
    await captureSnapshot(paths, snap, 'backup');

    // 1. Extra unrecognized file inside snapshot -> rejected.
    const extraPath = path.join(snap, 'data', 'rogue.txt');
    await fs.writeFile(extraPath, 'rogue', { mode: 0o600 });
    await assert.rejects(() => checkSnapshot(snap, paths), SnapshotValidationError);
    await fs.unlink(extraPath);

    // 2. Tampered file contents (digest mismatch) -> rejected.
    const memPath = path.join(snap, 'data', 'memory.md');
    const origMem = await fs.readFile(memPath, 'utf8');
    await fs.writeFile(memPath, `${origMem}tampered`, { mode: 0o600 });
    await assert.rejects(() => checkSnapshot(snap, paths), SnapshotValidationError);
    await fs.writeFile(memPath, origMem, { mode: 0o600 });

    // 3. Path traversal in manifest -> rejected.
    const manifestPath = path.join(snap, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      files: Array<{ root: string; relativePath: string }>;
    };
    const origRel = manifest.files[0]!.relativePath;
    manifest.files[0]!.relativePath = '../escape.txt';
    await fs.writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    await assert.rejects(() => checkSnapshot(snap, paths), SnapshotValidationError);
    manifest.files[0]!.relativePath = origRel;
    await fs.writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

    // 4. Symlink inside snapshot -> rejected.
    const linkPath = path.join(snap, 'data', 'evil-link');
    await fs.symlink('/etc/hosts', linkPath);
    await assert.rejects(() => checkSnapshot(snap, paths), SnapshotValidationError);
    await fs.unlink(linkPath);
  });

  it('recovers crash after preserve, crash before commit, and stays fenced on failed rollback', async () => {
    const { root: srcRoot, paths: srcPaths } = await makeEnv('tilde-crash-src-');
    await seedGeneration(srcPaths, 'new');
    const snap = path.join(srcRoot, 'snap');
    await captureSnapshot(srcPaths, snap, 'backup');

    const { paths: dstPaths } = await makeEnv('tilde-crash-dst-');
    await seedGeneration(dstPaths, 'old');

    // Crash right after preserve -> journal fences startup; recovery restores coherent 'old'.
    await assert.rejects(
      () =>
        restoreSnapshot(snap, dstPaths, {
          onCrashAfterPreserve: () => {
            throw new Error('CRASH_AFTER_PRESERVE');
          },
        }),
      /CRASH_AFTER_PRESERVE/,
    );
    await assert.rejects(() => assertRestoreNotPending(dstPaths), RestoreInterruptedError);
    const r1 = await recoverInterruptedRestore(dstPaths);
    assert.equal(r1.recovered, true);
    assert.equal(r1.action, 'rolled_back');
    assert.deepEqual(await readGenerationPair(dstPaths), { dataGen: 'old', configGen: 'old' });
    await assertRestoreNotPending(dstPaths);

    // Crash right before commit -> recovery rolls back cleanly to coherent 'old'.
    await assert.rejects(
      () =>
        restoreSnapshot(snap, dstPaths, {
          onCrashBeforeCommit: () => {
            throw new Error('CRASH_BEFORE_COMMIT');
          },
        }),
      /CRASH_BEFORE_COMMIT/,
    );
    const r2 = await recoverInterruptedRestore(dstPaths);
    assert.equal(r2.recovered, true);
    assert.deepEqual(await readGenerationPair(dstPaths), { dataGen: 'old', configGen: 'old' });

    // Failed rollback: crash between roots, then corrupt/delete dataPrevDir -> must fail closed and stay fenced.
    await assert.rejects(
      () =>
        restoreSnapshot(snap, dstPaths, {
          onCrashBetweenDataAndConfig: () => {
            throw new Error('CRASH_FOR_FAILED_ROLLBACK');
          },
        }),
      /CRASH_FOR_FAILED_ROLLBACK/,
    );
    const journal = JSON.parse(await fs.readFile(restoreJournalPath(dstPaths), 'utf8')) as {
      dataPrevDir: string;
    };
    await fs.rm(journal.dataPrevDir, { recursive: true, force: true });

    await assert.rejects(() => recoverInterruptedRestore(dstPaths), RestoreInterruptedError);
    // Journal must remain in place so startup stays fenced.
    await assert.rejects(() => assertRestoreNotPending(dstPaths), RestoreInterruptedError);

    // Tampered journal dataManaged containing traversal path must be rejected before deleting outside root.
    const outsideSentinel = path.join(path.dirname(dstPaths.dataDir), 'outside-sentinel.txt');
    await fs.writeFile(outsideSentinel, 'do-not-delete', { mode: 0o600 });
    const tamperedJournal = JSON.parse(await fs.readFile(restoreJournalPath(dstPaths), 'utf8')) as {
      dataManaged: string[];
      dataPrevDir: string;
    };
    await fs.mkdir(tamperedJournal.dataPrevDir, { recursive: true, mode: 0o700 });
    tamperedJournal.dataManaged = ['../outside-sentinel.txt'];
    await fs.writeFile(restoreJournalPath(dstPaths), JSON.stringify(tamperedJournal), { mode: 0o600 });

    await assert.rejects(() => recoverInterruptedRestore(dstPaths), RestoreInterruptedError);
    assert.equal(await fs.readFile(outsideSentinel, 'utf8'), 'do-not-delete');
  });

  it('backs up Tilde-owned skills, excludes external roots, and disables restored skill approvals (M4A.2)', async () => {
    const { root: srcRoot, paths: srcPaths } = await makeEnv('tilde-skill-bak-src-');
    await seedGeneration(srcPaths, 'skills-src');

    // Create a workspace.sqlite with schema v9 skill_approvals (enabled=1) and skill_roots.
    const wsDb = new DatabaseSync(srcPaths.workspaceDbPath);
    wsDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO schema_meta VALUES ('schema_version', '9');
      CREATE TABLE skill_roots (id TEXT PRIMARY KEY, root_path TEXT NOT NULL UNIQUE, added_at TEXT NOT NULL) STRICT;
      INSERT INTO skill_roots VALUES ('root_1', '/tmp/external-pi-skills', '2026-12-25T08:00:00.000Z');
      CREATE TABLE skill_approvals (
        skill_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        approved_digest TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        review_required INTEGER NOT NULL DEFAULT 0,
        rev_seq INTEGER NOT NULL DEFAULT 1,
        revision TEXT NOT NULL,
        provenance_json TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO skill_approvals VALUES (
        'skill_1', 'disk-headroom', 'tilde/disk-headroom', 'tilde',
        'sha256:aaaa', 1, 0, 2, 'skill:skill_1:2', '{"sourceSubmissionId":"sub-1"}', '2026-12-25T08:00:00.000Z'
      );
    `);
    wsDb.close();
    await fs.chmod(srcPaths.workspaceDbPath, 0o600);
    await fs.writeFile(
      srcPaths.workspaceManifestPath,
      JSON.stringify({
        version: 1,
        expectedSchema: 9,
        phase: 'ready',
        operationId: 'op-1',
        createdAt: '2026-12-25T08:00:00.000Z',
        updatedAt: '2026-12-25T08:00:00.000Z',
      }),
      { mode: 0o600 },
    );

    const skillDir = path.join(srcPaths.skillsDir, 'disk-headroom');
    await fs.mkdir(skillDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: disk-headroom\ndescription: Check room.\n---\nBody.\n',
      { mode: 0o600 },
    );

    const snap = path.join(srcRoot, 'skills-backup');
    const manifest = await captureSnapshot(srcPaths, snap, 'backup');
    assert.ok(manifest.files.some((f) => f.root === 'config' && f.relativePath === 'skills/disk-headroom/SKILL.md'));

    const { paths: dstPaths } = await makeEnv('tilde-skill-bak-dst-');
    await restoreSnapshot(snap, dstPaths);

    const restoredSkillFile = await fs.readFile(path.join(dstPaths.skillsDir, 'disk-headroom', 'SKILL.md'), 'utf8');
    assert.match(restoredSkillFile, /disk-headroom/);

    const restoredDb = new DatabaseSync(dstPaths.workspaceDbPath, { readOnly: true });
    const approval = restoredDb
      .prepare('SELECT enabled, review_required, approved_digest, provenance_json FROM skill_approvals WHERE skill_id = ?')
      .get('skill_1') as {
      enabled: number;
      review_required: number;
      approved_digest: string | null;
      provenance_json: string | null;
    };
    const rootsCount = (
      restoredDb.prepare('SELECT COUNT(*) AS c FROM skill_roots').get() as { c: number }
    ).c;
    restoredDb.close();

    assert.equal(approval.enabled, 0);
    assert.equal(approval.review_required, 1);
    assert.equal(approval.approved_digest, null);
    assert.equal(approval.provenance_json, '{"sourceSubmissionId":"sub-1"}');
    assert.equal(rootsCount, 0);
  });

  it('bumps conversation_context.context_revision for skills-enabled chats on backup restore (M4a minor #5)', async () => {
    const { root: srcRoot, paths: srcPaths } = await makeEnv('tilde-ctx-bak-src-');
    await seedGeneration(srcPaths, 'ctx-src');

    const wsDb = new DatabaseSync(srcPaths.workspaceDbPath);
    wsDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO schema_meta VALUES ('schema_version', '11');
      CREATE TABLE conversation_context (
        conversation_id TEXT PRIMARY KEY,
        provider_id TEXT,
        model_id TEXT,
        endpoint_id TEXT,
        memory_enabled INTEGER NOT NULL DEFAULT 1,
        skills_enabled INTEGER NOT NULL DEFAULT 1,
        rev_seq INTEGER NOT NULL DEFAULT 1,
        destination_verified INTEGER NOT NULL DEFAULT 1,
        context_revision TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO conversation_context VALUES (
        '1', 'local', 'qwen3:8b', 'ep1', 1, 1, 2, 1, 'ctx:1:2:aaaa', '2026-12-25T08:00:00.000Z'
      );
      INSERT INTO conversation_context VALUES (
        '2', 'local', 'qwen3:8b', 'ep1', 1, 0, 3, 1, 'ctx:2:3:bbbb', '2026-12-25T08:00:00.000Z'
      );
      CREATE TABLE skill_approvals (
        skill_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        approved_digest TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        review_required INTEGER NOT NULL DEFAULT 0,
        rev_seq INTEGER NOT NULL DEFAULT 1,
        revision TEXT NOT NULL,
        provenance_json TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO skill_approvals VALUES (
        'skill_1', 'disk-headroom', 'tilde/disk-headroom', 'tilde',
        'sha256:aaaa', 1, 0, 2, 'skill:skill_1:2', NULL, '2026-12-25T08:00:00.000Z'
      );
    `);
    wsDb.close();
    await fs.chmod(srcPaths.workspaceDbPath, 0o600);
    await fs.writeFile(
      srcPaths.workspaceManifestPath,
      JSON.stringify({
        version: 1,
        expectedSchema: 11,
        phase: 'ready',
        operationId: 'op-ctx-1',
        createdAt: '2026-12-25T08:00:00.000Z',
        updatedAt: '2026-12-25T08:00:00.000Z',
      }),
      { mode: 0o600 },
    );

    const snap = path.join(srcRoot, 'ctx-backup');
    await captureSnapshot(srcPaths, snap, 'backup');

    const { paths: dstPaths } = await makeEnv('tilde-ctx-bak-dst-');
    await restoreSnapshot(snap, dstPaths);

    const restoredDb = new DatabaseSync(dstPaths.workspaceDbPath, { readOnly: true });
    const c1 = restoredDb
      .prepare('SELECT rev_seq, context_revision FROM conversation_context WHERE conversation_id = ?')
      .get('1') as { rev_seq: number; context_revision: string };
    const c2 = restoredDb
      .prepare('SELECT rev_seq, context_revision FROM conversation_context WHERE conversation_id = ?')
      .get('2') as { rev_seq: number; context_revision: string };
    restoredDb.close();

    assert.equal(c1.rev_seq, 3);
    assert.notEqual(c1.context_revision, 'ctx:1:2:aaaa');
    assert.match(c1.context_revision, /^ctx:1:3:[0-9a-f]{8}$/);
    assert.equal(c2.rev_seq, 3);
    assert.equal(c2.context_revision, 'ctx:2:3:bbbb');
  });

  it('backs up schedule definitions and history without cron bindings and restores schedules paused (M4B.6)', async () => {
    const { root: srcRoot, paths: srcPaths } = await makeEnv('tilde-sched-bak-src-');
    await fs.mkdir(srcPaths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(srcPaths.configDir, { recursive: true, mode: 0o700 });

    const wsDb = new DatabaseSync(srcPaths.workspaceDbPath);
    wsDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO schema_meta VALUES ('schema_version', '12');
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, zone TEXT NOT NULL,
        hour INTEGER NOT NULL, minute INTEGER NOT NULL, weekdays_json TEXT NOT NULL,
        report_kind TEXT NOT NULL, mount_id TEXT NOT NULL, backup_bytes TEXT NOT NULL,
        interpretation_json TEXT, rev_seq INTEGER NOT NULL, revision TEXT NOT NULL,
        pause_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO schedules VALUES (
        'sched-1', 'armed', 'Europe/Rome', 8, 0, '[1]', 'disk_headroom', '/mnt/backup',
        '1000000', NULL, 2, 'sched:sched-1:2:aaaa', NULL,
        '2026-12-20T08:00:00.000Z', '2026-12-21T08:00:00.000Z'
      );
      CREATE TABLE schedule_bindings (
        id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, revision TEXT NOT NULL,
        installation_id TEXT NOT NULL, launcher_path TEXT, cron_line TEXT,
        state TEXT NOT NULL, created_at TEXT NOT NULL, armed_at TEXT, disarmed_at TEXT
      ) STRICT;
      INSERT INTO schedule_bindings VALUES (
        '7b62e901d4ab42669dd6d6212e3b92ce', 'sched-1', 'sched:sched-1:2:aaaa', 'inst-1',
        '/home/example/.local/bin/tilde', '0 8 * * 1 ...', 'armed',
        '2026-12-20T08:00:00.000Z', '2026-12-20T08:05:00.000Z', NULL
      );
      CREATE TABLE schedule_occurrences (
        schedule_id TEXT NOT NULL, intended_date TEXT NOT NULL, occurrence_key TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL UNIQUE, binding_id TEXT,
        schedule_revision TEXT NOT NULL, zone TEXT NOT NULL, status TEXT NOT NULL,
        refusal_code TEXT, refusal_reason TEXT, dispatch_intent_at TEXT,
        model_dispatched INTEGER NOT NULL DEFAULT 0, report_json TEXT,
        started_at TEXT, updated_at TEXT NOT NULL, completed_at TEXT,
        PRIMARY KEY (schedule_id, intended_date)
      ) STRICT;
      INSERT INTO schedule_occurrences VALUES (
        'sched-1', '2026-12-21', 'sched-1:2026-12-21', 'rep-1', 'schedreq:sched-1:2026-12-21',
        '7b62e901d4ab42669dd6d6212e3b92ce', 'sched:sched-1:2:aaaa', 'Europe/Rome', 'completed',
        NULL, NULL, NULL, 0, '{"status":"ok"}',
        '2026-12-21T07:00:00.000Z', '2026-12-21T07:00:01.000Z', '2026-12-21T07:00:01.000Z'
      );
    `);
    wsDb.close();
    await fs.chmod(srcPaths.workspaceDbPath, 0o600);
    await fs.writeFile(
      srcPaths.workspaceManifestPath,
      JSON.stringify({
        version: 1,
        expectedSchema: 12,
        phase: 'ready',
        operationId: 'op-sched-1',
        createdAt: '2026-12-21T08:00:00.000Z',
        updatedAt: '2026-12-21T08:00:00.000Z',
      }),
      { mode: 0o600 },
    );

    const snap = path.join(srcRoot, 'sched-backup');
    await captureSnapshot(srcPaths, snap, 'backup');

    // Verify backup archive itself has zero schedule_bindings while preserving schedule & history
    const snapDb = new DatabaseSync(path.join(snap, 'data', 'workspace.sqlite'), { readOnly: true });
    const snapBindings = snapDb.prepare('SELECT COUNT(*) as c FROM schedule_bindings').get() as { c: number };
    const snapOccs = snapDb.prepare('SELECT COUNT(*) as c FROM schedule_occurrences').get() as { c: number };
    snapDb.close();
    assert.equal(snapBindings.c, 0);
    assert.equal(snapOccs.c, 1);

    // Restore and confirm schedule is paused and disarmed with history retained
    const { paths: dstPaths } = await makeEnv('tilde-sched-bak-dst-');
    await restoreSnapshot(snap, dstPaths);

    const restoredDb = new DatabaseSync(dstPaths.workspaceDbPath, { readOnly: true });
    const sRow = restoredDb
      .prepare('SELECT status, pause_reason, revision FROM schedules WHERE id = ?')
      .get('sched-1') as { status: string; pause_reason: string; revision: string };
    const bCount = restoredDb.prepare('SELECT COUNT(*) as c FROM schedule_bindings').get() as { c: number };
    const oCount = restoredDb.prepare('SELECT COUNT(*) as c FROM schedule_occurrences').get() as { c: number };
    restoredDb.close();

    assert.equal(sRow.status, 'paused');
    assert.equal(sRow.pause_reason, 'restored');
    assert.notEqual(sRow.revision, 'sched:sched-1:2:aaaa');
    assert.equal(bCount.c, 0);
    assert.equal(oCount.c, 1);

    // Review #4: rollback mode must preserve armed schedule_bindings intact!
    const rollbackSnap = path.join(srcRoot, 'sched-rollback');
    await captureSnapshot(srcPaths, rollbackSnap, 'rollback');
    const rollbackSnapDb = new DatabaseSync(path.join(rollbackSnap, 'data', 'workspace.sqlite'), {
      readOnly: true,
    });
    const rollbackBindings = rollbackSnapDb
      .prepare('SELECT COUNT(*) as c FROM schedule_bindings')
      .get() as { c: number };
    rollbackSnapDb.close();
    assert.equal(rollbackBindings.c, 1, 'rollback snapshot must preserve schedule_bindings');
  });
});
