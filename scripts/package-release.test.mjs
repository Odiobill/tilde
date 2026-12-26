import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateSourceArchive } from '../packages/linux/dist/index.js';
import { packageRelease } from './package-release.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('candidate release packaging (M5.7)', () => {
  it('release package matches the stable site, upgrade guide and recovery instructions', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-pkg-rel-'));
    const outDir = path.join(tmpRoot, 'out');

    try {
      const rootPkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
      const candidateVersion = rootPkg.version;

      const indexHtml = await fs.readFile(path.join(REPO_ROOT, 'docs', 'site', 'index.html'), 'utf8');
      const stableMatch = indexHtml.match(/Tilde (\d+\.\d+\.\d+) <span>Stable release<\/span>/);
      assert.ok(stableMatch, 'index.html must contain the published stable release badge');
      const stableTag = `v${stableMatch[1]}`;

      const result = await packageRelease({ outputDir: outDir, repoRoot: REPO_ROOT });
      assert.equal(result.version, candidateVersion);
      assert.equal(path.basename(result.archivePath), `tilde-${candidateVersion}.tar.gz`);

      const archiveBytes = await fs.readFile(result.archivePath);
      const actualSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
      assert.equal(actualSha, result.sha256);

      const shaFile = await fs.readFile(result.sha256SumsPath, 'utf8');
      assert.equal(shaFile.trim(), `${actualSha}  tilde-${candidateVersion}.tar.gz`);

      // Must pass M5.2 strict ustar source-archive validator
      const validated = validateSourceArchive(archiveBytes);
      assert.equal(validated.version, candidateVersion);

      const unexpectedArchiveMembers = validated.entries
        .map((e) => e.relativePath)
        .filter(
          (p) =>
            p.startsWith('.git/') ||
            p.startsWith('.superpowers/') ||
            p.startsWith('.worktrees/') ||
            p.startsWith('node_modules/') ||
            p.includes('/dist/') ||
            p.endsWith('.tsbuildinfo') ||
            p.endsWith('.sqlite') ||
            p.endsWith('auth.json'),
        );

      const releaseNotes = await fs.readFile(
        path.join(REPO_ROOT, 'docs', 'releases', `${candidateVersion}.md`),
        'utf8',
      );
      assert.equal(stableTag, `v${candidateVersion}`);
      assert.deepEqual(unexpectedArchiveMembers, []);
      assert.match(releaseNotes, /unrun/i);
      assert.match(releaseNotes, /npm ci --ignore-scripts && npm run build[\s\S]*scripts\/recover\.mjs/);
      assert.match(releaseNotes, /--system-node/);
      assert.match(releaseNotes, /lib\/tilde-node\/bin/);
      assert.ok(releaseNotes.includes(`tilde-${candidateVersion}.tar.gz`));
      assert.ok(releaseNotes.includes('SHA256SUMS'));
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('packages blobs directly from HEAD tree so uncommitted edits cannot diverge from treeSha (M5 review I6)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-pkg-head-'));
    const outDir = path.join(tmpRoot, 'out');
    try {
      const result = await packageRelease({ outputDir: outDir, repoRoot: REPO_ROOT });
      assert.equal(result.source, 'git-head-tree');
      assert.ok(result.treeSha && /^[0-9a-f]{40}$/.test(result.treeSha));
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
