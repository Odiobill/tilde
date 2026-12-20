import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { readWebState, removeWebState, writeWebState, type WebRuntimeState } from './state-file.js';

const tempDirs: string[] = [];

async function makeTempPaths(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-web-state-test-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

function sampleState(overrides: Partial<WebRuntimeState> = {}): WebRuntimeState {
  return {
    pid: process.pid,
    port: 43210,
    adminSecret: 'secret-token-value',
    startedAt: '2026-12-19T00:00:00.000Z',
    version: '0.2.0',
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('state-file', () => {
  it('writeWebState creates 0600 web.json inside 0700 socketDir and refuses symlink or group-readable pre-existing files', async () => {
    const { root, paths } = await makeTempPaths();
    const state = sampleState();

    await writeWebState(paths, state);

    const dirStat = await fs.lstat(paths.socketDir);
    assert.equal(dirStat.mode & 0o777, 0o700);

    const fileStat = await fs.lstat(paths.webStatePath);
    assert.equal(fileStat.isFile(), true);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const readBack = await readWebState(paths);
    assert.deepEqual(readBack, state);

    // Group-readable pre-existing file must be refused by both readWebState and writeWebState.
    await fs.chmod(paths.webStatePath, 0o640);
    await assert.rejects(() => readWebState(paths), /UNSAFE_PRIVATE_DIR|permission/i);
    await assert.rejects(() => writeWebState(paths, state), /UNSAFE_PRIVATE_DIR|permission/i);

    // Symlinked web.json must be refused by both readWebState and writeWebState.
    const symlinkTarget = path.join(root, 'target.json');
    await fs.writeFile(symlinkTarget, JSON.stringify(state), { mode: 0o600 });
    await fs.unlink(paths.webStatePath);
    await fs.symlink(symlinkTarget, paths.webStatePath);

    await assert.rejects(() => readWebState(paths), /UNSAFE_PRIVATE_DIR|symlink/i);
    await assert.rejects(() => writeWebState(paths, state), /UNSAFE_PRIVATE_DIR|symlink/i);
  });

  it('readWebState returns undefined for missing or malformed files', async () => {
    const { paths } = await makeTempPaths();
    assert.equal(await readWebState(paths), undefined);

    await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(paths.webStatePath, '{not json', { mode: 0o600 });
    assert.equal(await readWebState(paths), undefined);

    await fs.writeFile(paths.webStatePath, JSON.stringify({ pid: 'bad' }), { mode: 0o600 });
    assert.equal(await readWebState(paths), undefined);
  });

  it('removeWebState only unlinks when pid matches', async () => {
    const { paths } = await makeTempPaths();
    await writeWebState(paths, sampleState({ pid: 12345 }));

    await removeWebState(paths, 99999);
    assert.ok(await readWebState(paths));

    await removeWebState(paths, 12345);
    assert.equal(await readWebState(paths), undefined);

    // Calling again on missing file is a no-op.
    await removeWebState(paths, 12345);
  });
});

it('validates private control ports and public origins', async () => {
  const { paths } = await makeTempPaths();
  const state = sampleState({ mode: 'proxy', controlPort: 31234, url: 'https://owner.example' });
  await writeWebState(paths, state);
  assert.deepEqual(await readWebState(paths), state);
  for (const invalid of [{ controlPort: 0 }, { controlPort: undefined }, { url: 'https://secret@owner.example' }]) {
    await writeWebState(paths, { ...state, ...invalid });
    assert.equal(await readWebState(paths), undefined);
  }
});
