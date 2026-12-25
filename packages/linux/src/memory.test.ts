import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createMemoryStore, hashMemoryContent, MemoryDiskChangedError } from './memory.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-linux-memory-'));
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

describe('createMemoryStore', () => {
  it('returns empty string when memory.md does not exist yet', async () => {
    const dir = await makeTempDir();
    const memoryPath = path.join(dir, 'nested', 'memory.md');
    const store = createMemoryStore(memoryPath);

    assert.equal(await store.read(), '');
    await assert.rejects(() => fs.stat(memoryPath), { code: 'ENOENT' });
  });

  it('writes atomically with 0600 mode and leaves no temp files behind', async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, 'data');
    const memoryPath = path.join(dataDir, 'memory.md');
    const store = createMemoryStore(memoryPath);

    await store.write('# Machine Notes\n- Prefers paru\n');

    const content = await store.read();
    assert.equal(content, '# Machine Notes\n- Prefers paru\n');

    const fileStats = await fs.stat(memoryPath);
    assert.equal(fileStats.mode & 0o777, 0o600);

    const dirStats = await fs.stat(dataDir);
    assert.equal(dirStats.mode & 0o777, 0o700);

    const entries = await fs.readdir(dataDir);
    assert.deepEqual(entries, ['memory.md']);
  });

  it('preserves manual user edits across append()', async () => {
    const dir = await makeTempDir();
    const memoryPath = path.join(dir, 'memory.md');
    const store = createMemoryStore(memoryPath);

    await store.write('# Notes\n- Initial fact\n');

    // Simulate user manually editing memory.md externally (even without trailing newline)
    await fs.writeFile(memoryPath, '# Notes\n- Initial fact\n- User custom mount: /mnt/fast', 'utf8');

    const updated = await store.append('- Audio uses PipeWire');
    assert.equal(
      updated,
      '# Notes\n- Initial fact\n- User custom mount: /mnt/fast\n- Audio uses PipeWire\n',
    );
    assert.equal(await store.read(), updated);
  });

  it('rejects writes exceeding maxBytes with MEMORY_TOO_LARGE without corrupting existing content', async () => {
    const dir = await makeTempDir();
    const memoryPath = path.join(dir, 'memory.md');
    const store = createMemoryStore(memoryPath, 32);

    await store.write('short note\n');

    await assert.rejects(
      () => store.write('a'.repeat(33)),
      (err: unknown) =>
        err instanceof Error &&
        (err as Error & { code?: string }).code === 'MEMORY_TOO_LARGE' &&
        err.message.includes('MEMORY_TOO_LARGE'),
    );

    await assert.rejects(
      () => store.append('this note pushes total bytes past 32'),
      (err: unknown) =>
        err instanceof Error &&
        (err as Error & { code?: string }).code === 'MEMORY_TOO_LARGE',
    );

    assert.equal(await store.read(), 'short note\n');
  });

  it('serializes concurrent append() calls without losing notes', async () => {
    const dir = await makeTempDir();
    const memoryPath = path.join(dir, 'memory.md');
    const store = createMemoryStore(memoryPath);

    await Promise.all([
      store.append('- Fact A'),
      store.append('- Fact B'),
      store.append('- Fact C'),
    ]);

    const finalContent = await store.read();
    assert.match(finalContent, /- Fact A/);
    assert.match(finalContent, /- Fact B/);
    assert.match(finalContent, /- Fact C/);
  });

  it('writeAtomicChecked detects competing disk change before rename and cleans up temp file', async () => {
    const dir = await makeTempDir();
    const memoryPath = path.join(dir, 'memory.md');
    const store = createMemoryStore(memoryPath);

    await store.write('original\n');
    const snap = await store.readSnapshot();
    assert.equal(snap.sha256, hashMemoryContent('original\n'));

    await assert.rejects(
      () =>
        store.writeAtomicChecked('proposed\n', {
          expectedSha256: snap.sha256,
          onBeforeHashRecheck: async () => {
            await fs.writeFile(memoryPath, 'external edit\n', 'utf8');
          },
        }),
      (err: unknown) =>
        err instanceof MemoryDiskChangedError &&
        err.code === 'MEMORY_DISK_CHANGED' &&
        err.actualContent === 'external edit\n',
    );

    assert.equal(await store.read(), 'external edit\n');
    const entries = await fs.readdir(dir);
    assert.deepEqual(entries, ['memory.md']);
  });
});
