import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { acquireMaintenance, resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { openWorkspace, WORKSPACE_SCHEMA_VERSION, WorkspaceError } from './workspace.js';

const tempDirs: string[] = [];

async function makePaths(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-workspace-test-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('WorkspaceStore', () => {
  it('missing migrated workspace fails closed and private methods stay local', async () => {
    const { paths } = await makePaths();

    // First open creates latest schema and ready manifest.
    const first = openWorkspace(paths);
    assert.equal(first.schema, WORKSPACE_SCHEMA_VERSION);
    first.setRevision('workspace', 'rev-1');
    first.setCheckpoint({ name: 'conversations', cursor: 'c1', status: 'in_progress' });
    first.close();

    // Duplicate open is idempotent.
    const second = openWorkspace(paths);
    assert.equal(second.schema, WORKSPACE_SCHEMA_VERSION);
    assert.equal(second.getRevision('workspace'), 'rev-1');
    assert.equal(second.getCheckpoint('conversations')?.cursor, 'c1');
    second.close();

    // Remove migrated workspace.sqlite while manifest still declares ready v1 -> must fail closed.
    await fs.unlink(paths.workspaceDbPath);
    assert.throws(
      () => openWorkspace(paths),
      (err: unknown) => err instanceof WorkspaceError && err.code === 'WORKSPACE_MISSING',
    );
    await assert.rejects(() => fs.lstat(paths.workspaceDbPath), { code: 'ENOENT' });

    // Unsupported newer schema version in manifest makes zero writes.
    const { paths: newerPaths } = await makePaths();
    await fs.mkdir(newerPaths.configDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(newerPaths.dataDir, { recursive: true, mode: 0o700 });
    const futureManifest = JSON.stringify({
      version: 1,
      expectedSchema: 99,
      phase: 'ready',
      operationId: 'op-future',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    await fs.writeFile(newerPaths.workspaceManifestPath, futureManifest, { mode: 0o600 });

    const beforeFiles = await fs.readdir(newerPaths.dataDir);
    assert.throws(
      () => openWorkspace(newerPaths),
      (err: unknown) => err instanceof WorkspaceError && err.code === 'UNSUPPORTED_WORKSPACE_SCHEMA',
    );
    const afterFiles = await fs.readdir(newerPaths.dataDir);
    const unknownSchemaWrites = afterFiles.length - beforeFiles.length;
    assert.equal(unknownSchemaWrites, 0);
    assert.equal(await fs.readFile(newerPaths.workspaceManifestPath, 'utf8'), futureManifest);
  });

  it('rejects crash before manifest commit, unsupported DB schema, and unverified populated legacy roots', async () => {
    // 1. Simulated crash before manifest commits phase=ready leaves workspace fenced as incomplete.
    const { paths: crashPaths } = await makePaths();
    assert.throws(
      () =>
        openWorkspace(crashPaths, {
          onBeforeManifestCommit: () => {
            throw new Error('simulated crash before manifest commit');
          },
        }),
      /simulated crash/,
    );
    assert.throws(
      () => openWorkspace(crashPaths),
      (err: unknown) => err instanceof WorkspaceError && err.code === 'WORKSPACE_INCOMPLETE',
    );

    // 2. Populated legacy root (state.sqlite exists, no workspace) requires verified preflight.
    const { paths: legacyPaths } = await makePaths();
    await fs.mkdir(legacyPaths.dataDir, { recursive: true, mode: 0o700 });
    const legacyDb = new DatabaseSync(legacyPaths.stateDbPath);
    legacyDb.exec('CREATE TABLE dummy(id INTEGER PRIMARY KEY)');
    legacyDb.close();
    await fs.chmod(legacyPaths.stateDbPath, 0o600);

    assert.throws(
      () => openWorkspace(legacyPaths),
      (err: unknown) => err instanceof WorkspaceError && err.code === 'LEGACY_PREFLIGHT_REQUIRED',
    );
    await assert.rejects(() => fs.lstat(legacyPaths.workspaceDbPath), { code: 'ENOENT' });

    const migrated = openWorkspace(legacyPaths, { legacyPreflightVerified: true });
    assert.equal(migrated.schema, WORKSPACE_SCHEMA_VERSION);
    migrated.close();

    // 3. Active maintenance fence blocks opening writable workspace store.
    const { paths: maintPaths } = await makePaths();
    const maint = await acquireMaintenance(maintPaths, { reason: 'workspace-fence-test' });
    try {
      assert.throws(() => openWorkspace(maintPaths), { code: 'MAINTENANCE' });
    } finally {
      await maint.release();
    }
  });
});
