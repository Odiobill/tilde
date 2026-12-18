import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { editFilePatch, listDirectory, readFileSlice, writeFileFull } from './files.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-linux-files-'));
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

describe('files', () => {
  it('writes files creating parent directories and reports bytesWritten', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'nested', 'deep', 'config.txt');
    const content = 'alpha\nbeta\ngamma\ndelta\n';

    const result = await writeFileFull(target, content);
    assert.equal(result.bytesWritten, Buffer.byteLength(content, 'utf8'));
    assert.equal(await fs.readFile(target, 'utf8'), content);
  });

  it('reads line ranges and enforces maxBytes truncation cleanly', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'lines.txt');
    await writeFileFull(target, 'line1\nline2\nline3\nline4\nline5\n');

    const slice = await readFileSlice(target, { startLine: 2, endLine: 4 });
    assert.equal(slice.content, 'line2\nline3\nline4');
    assert.equal(slice.totalLines, 5);
    assert.equal(slice.truncated, false);

    const capped = await readFileSlice(target, { maxBytes: 11 });
    assert.equal(capped.content, 'line1\nline2');
    assert.equal(capped.totalLines, 5);
    assert.equal(capped.truncated, true);

    const pastEnd = await readFileSlice(target, { startLine: 20, endLine: 30 });
    assert.equal(pastEnd.content, '');
    assert.equal(pastEnd.totalLines, 5);
    assert.equal(pastEnd.truncated, false);
  });

  it('edits exact single match and rejects missing or ambiguous oldText', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'sample.conf');
    await writeFileFull(target, 'port=8080\nhost=localhost\nport=8080\n');

    // Ambiguous match must reject without modifying file
    await assert.rejects(
      () => editFilePatch(target, 'port=8080', 'port=9090'),
      /ambiguous|multiple/i,
    );

    // Missing match must reject without modifying file
    await assert.rejects(
      () => editFilePatch(target, 'nonexistent=1', 'nonexistent=2'),
      /not found|missing/i,
    );

    // Unique match succeeds (including special $-patterns in newText)
    const edited = await editFilePatch(target, 'host=localhost', 'host=$1$&.local');
    assert.equal(edited.replacements, 1);
    assert.equal(
      await fs.readFile(target, 'utf8'),
      'port=8080\nhost=$1$&.local\nport=8080\n',
    );
  });

  it('lists directory entries with kind and size and supports maxEntries without folder-jail restrictions', async () => {
    const dir = await makeTempDir();
    await writeFileFull(path.join(dir, 'b.txt'), 'hello');
    await writeFileFull(path.join(dir, 'a.txt'), 'hi');
    await fs.mkdir(path.join(dir, 'subdir'));
    await fs.symlink(path.join(dir, 'a.txt'), path.join(dir, 'link.txt'));

    const all = await listDirectory(dir);
    assert.deepEqual(
      all.map((entry) => ({ name: entry.name, kind: entry.kind })),
      [
        { name: 'a.txt', kind: 'file' },
        { name: 'b.txt', kind: 'file' },
        { name: 'link.txt', kind: 'symlink' },
        { name: 'subdir', kind: 'dir' },
      ],
    );
    const bEntry = all.find((entry) => entry.name === 'b.txt');
    assert.equal(bEntry?.size, 5);

    const limited = await listDirectory(dir, { maxEntries: 2 });
    assert.equal(limited.length, 2);
    assert.deepEqual(limited.map((e) => e.name), ['a.txt', 'b.txt']);

    // Outside any workspace dir (e.g. /etc or os.tmpdir()) works without folder-jail restrictions
    const tmpList = await listDirectory(os.tmpdir(), { maxEntries: 5 });
    assert.ok(Array.isArray(tmpList));
  });
});
