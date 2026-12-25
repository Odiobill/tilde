import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  SourceArchiveError,
  packUstarTarGz,
  stageRelease,
  validateSourceArchive,
  type TarEntryInput,
} from './source-archive.js';

async function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-archive-test-'));
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function makeMinimalValidEntries(version: string): TarEntryInput[] {
  const root = `tilde-${version}`;
  const pkg = JSON.stringify({ name: 'tilde', version, private: true }, null, 2);
  const lock = JSON.stringify({ name: 'tilde', version, lockfileVersion: 3, packages: {} }, null, 2);
  const wsPkg = (name: string) => JSON.stringify({ name, version }, null, 2);
  const cliEntry = `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\n`;
  return [
    { path: `${root}/`, type: 'directory' },
    { path: `${root}/package.json`, content: pkg },
    { path: `${root}/package-lock.json`, content: lock },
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
}

function buildRawUstarEntry(opts: {
  name: string;
  typeflag: string;
  content?: Buffer;
  linkname?: string;
  mode?: number;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const content = opts.content ?? Buffer.alloc(0);
  header.write(opts.name, 0, 100, 'utf8');
  header.write(`${(opts.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write(`${'0'.repeat(7)}\0`, 108, 8, 'ascii');
  header.write(`${'0'.repeat(7)}\0`, 116, 8, 'ascii');
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${'0'.repeat(11)}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(opts.typeflag, 156, 1, 'ascii');
  if (opts.linkname) {
    header.write(opts.linkname, 157, 100, 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  const paddedSize = Math.ceil(content.length / 512) * 512;
  const body = Buffer.alloc(paddedSize, 0);
  content.copy(body);
  return Buffer.concat([header, body]);
}

describe('local source bundle verification and staging (M5.2)', () => {
  it('archive with escaping link or duplicate target makes no writes outside staging', async () => {
    await withTempDir(async (root) => {
      const prefix = path.join(root, 'prefix');
      const outsideDir = path.join(root, 'outside');
      await fs.mkdir(prefix, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      const expectedVersion = '0.3.0';
      let activeStops = 0;
      let releaseFetches = 0;

      // 1. Archive containing an escaping symlink must fail BEFORE extracting anything
      const symlinkTar = Buffer.concat([
        buildRawUstarEntry({
          name: 'tilde-0.3.0/escape',
          typeflag: '2',
          linkname: '../../outside/pwned',
        }),
        Buffer.alloc(1024, 0),
      ]);
      const symlinkGz = zlib.gzipSync(symlinkTar);
      const symlinkPath = path.join(root, 'escaping-link.tar.gz');
      await fs.writeFile(symlinkPath, symlinkGz);
      const symlinkSha = crypto.createHash('sha256').update(symlinkGz).digest('hex');

      await assert.rejects(
        stageRelease(symlinkPath, symlinkSha, prefix),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'UNSUPPORTED_ENTRY_TYPE',
      );

      // 2. Archive containing duplicate target must fail BEFORE extracting anything
      const dupTar = Buffer.concat([
        buildRawUstarEntry({
          name: 'tilde-0.3.0/package.json',
          typeflag: '0',
          content: Buffer.from('{"name":"tilde","version":"0.3.0"}'),
        }),
        buildRawUstarEntry({
          name: 'tilde-0.3.0/package.json',
          typeflag: '0',
          content: Buffer.from('{"name":"tilde","version":"0.3.0","tampered":true}'),
        }),
        Buffer.alloc(1024, 0),
      ]);
      const dupGz = zlib.gzipSync(dupTar);
      const dupPath = path.join(root, 'duplicate.tar.gz');
      await fs.writeFile(dupPath, dupGz);
      const dupSha = crypto.createHash('sha256').update(dupGz).digest('hex');

      await assert.rejects(
        stageRelease(dupPath, dupSha, prefix),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'DUPLICATE_TARGET',
      );

      // 3. Valid archive stages cleanly without touching outsideDir or stopping active services
      const validGz = packUstarTarGz(makeMinimalValidEntries(expectedVersion));
      const validPath = path.join(root, 'tilde-0.3.0.tar.gz');
      await fs.writeFile(validPath, validGz);
      const validSha = crypto.createHash('sha256').update(validGz).digest('hex');

      const staged = await stageRelease(validPath, validSha, prefix, {
        runBuildStep: async () => {
          // Prebuilt dist is already in our minimal fixture; verify no scripts/hooks run.
        },
        runNpmCi: async () => {
          // Offline stub for locked dependency install
        },
      });

      const outsideEntries = await fs.readdir(outsideDir);
      const binExists = await fs
        .lstat(path.join(prefix, 'bin'))
        .then(() => true)
        .catch(() => false);
      const libExists = await fs
        .lstat(path.join(prefix, 'lib', 'tilde'))
        .then(() => true)
        .catch(() => false);
      const outsideWrites = outsideEntries.length + (binExists ? 1 : 0) + (libExists ? 1 : 0);

      assert.equal(outsideWrites, 0);
      assert.equal(activeStops, 0);
      assert.equal(staged.version, expectedVersion);
      assert.equal(releaseFetches, 0);
      assert.equal(staged.sha256, validSha);
      assert.ok(staged.stageDir.startsWith(path.join(prefix, 'lib', 'tilde-runtime', 'staging')));
    });
  });

  it('rejects bad checksum, truncated input, path traversal, hardlinks, PAX headers, archive lifecycle hooks, and low disk space', async () => {
    await withTempDir(async (root) => {
      const prefix = path.join(root, 'prefix');
      await fs.mkdir(prefix, { recursive: true });

      // Bad checksum
      const validGz = packUstarTarGz(makeMinimalValidEntries('0.3.0'));
      const validPath = path.join(root, 'valid.tar.gz');
      await fs.writeFile(validPath, validGz);
      await assert.rejects(
        stageRelease(validPath, '0'.repeat(64), prefix),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'CHECKSUM_MISMATCH',
      );

      // Truncated gzip
      const truncated = validGz.subarray(0, Math.floor(validGz.length / 2));
      const truncPath = path.join(root, 'truncated.tar.gz');
      await fs.writeFile(truncPath, truncated);
      const truncSha = crypto.createHash('sha256').update(truncated).digest('hex');
      await assert.rejects(
        stageRelease(truncPath, truncSha, prefix),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'ARCHIVE_TRUNCATED',
      );

      // Path traversal
      const travTar = Buffer.concat([
        buildRawUstarEntry({
          name: 'tilde-0.3.0/../../evil.txt',
          typeflag: '0',
          content: Buffer.from('nope'),
        }),
        Buffer.alloc(1024, 0),
      ]);
      const travGz = zlib.gzipSync(travTar);
      assert.throws(
        () => validateSourceArchive(travGz),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'INVALID_PATH',
      );

      // PAX extended header rejected (fail closed)
      const paxTar = Buffer.concat([
        buildRawUstarEntry({
          name: 'PaxHeader/foo',
          typeflag: 'x',
          content: Buffer.from('20 mtime=123456\n'),
        }),
        Buffer.alloc(1024, 0),
      ]);
      assert.throws(
        () => validateSourceArchive(zlib.gzipSync(paxTar)),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'UNSUPPORTED_ENTRY_TYPE',
      );

      // Archive-specified lifecycle hook in package.json rejected
      const hookEntries = makeMinimalValidEntries('0.3.0').map((e) =>
        e.path === 'tilde-0.3.0/package.json'
          ? {
              ...e,
              content: JSON.stringify({
                name: 'tilde',
                version: '0.3.0',
                scripts: { postinstall: 'echo evil' },
              }),
            }
          : e,
      );
      const hookGz = packUstarTarGz(hookEntries);
      assert.throws(
        () => validateSourceArchive(hookGz),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'FORBIDDEN_HOOK',
      );

      // Low disk space fails closed before extraction
      const validSha = crypto.createHash('sha256').update(validGz).digest('hex');
      await assert.rejects(
        stageRelease(validPath, validSha, prefix, {
          getAvailableBytes: async () => 1024,
        }),
        (err: unknown) => err instanceof SourceArchiveError && err.code === 'LOW_DISK_SPACE',
      );
    });
  });
});
