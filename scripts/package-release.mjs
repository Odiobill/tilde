#!/usr/bin/env node
/**
 * Reproducible local candidate source packager (M5.7).
 *
 * Usage:
 *   node scripts/package-release.mjs --output <new-directory> [--json]
 *
 * Reads tracked source blobs directly from `HEAD` (`git ls-tree -r -z HEAD` +
 * `git cat-file blob`) so uncommitted working-tree modifications can never diverge
 * from the recorded `treeSha`. Packs into a POSIX ustar `.tar.gz` matching M5.2's
 * documented `tilde-<version>/` layout, validates every member with `validateSourceArchive`,
 * and writes `tilde-<version>.tar.gz` + `SHA256SUMS`. Never touches the network.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packUstarTarGz, validateSourceArchive } from '../packages/linux/dist/index.js';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXCLUDED_PREFIXES = [
  '.git/',
  '.superpowers/',
  '.worktrees/',
  'node_modules/',
  'docs/superpowers/',
];

function isExcludedRelativePath(relPath) {
  if (EXCLUDED_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
    return true;
  }
  if (relPath.includes('/dist/') || relPath.startsWith('dist/')) {
    return true;
  }
  if (
    relPath.endsWith('.tsbuildinfo') ||
    relPath.endsWith('.sqlite') ||
    relPath.endsWith('.sqlite-wal') ||
    relPath.endsWith('.sqlite-shm') ||
    relPath.endsWith('.key') ||
    relPath.endsWith('.pem') ||
    path.posix.basename(relPath) === 'auth.json' ||
    path.posix.basename(relPath).startsWith('.env')
  ) {
    return true;
  }
  return false;
}

function listHeadTreeEntries(repoRoot) {
  const res = spawnSync('git', ['ls-tree', '-r', '-z', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git ls-tree HEAD failed: ${res.stderr.toString('utf8')}`);
  }
  const records = res.stdout.toString('utf8').split('\0').filter(Boolean);
  const parsed = [];
  for (const rec of records) {
    const tabIdx = rec.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = rec.slice(0, tabIdx).split(' ');
    const gitMode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    const relPath = rec.slice(tabIdx + 1).replace(/\\/g, '/');
    // Include regular files (100644 / 100755) only; exclude symlinks (120000) and submodules (160000).
    if (type !== 'blob' || (gitMode !== '100644' && gitMode !== '100755')) {
      continue;
    }
    parsed.push({
      relPath,
      oid,
      mode: gitMode === '100755' ? 0o755 : 0o644,
    });
  }
  parsed.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return parsed;
}

function readGitBlob(repoRoot, oid) {
  const res = spawnSync('git', ['cat-file', 'blob', oid], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git cat-file blob ${oid} failed: ${res.stderr.toString('utf8')}`);
  }
  return res.stdout;
}

function getTreeSha(repoRoot) {
  const res = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`git rev-parse HEAD^{tree} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

export async function packageRelease(options) {
  const repoRoot = path.resolve(options?.repoRoot ?? DEFAULT_REPO_ROOT);
  const outputDir = options?.outputDir ? path.resolve(options.outputDir) : '';
  if (!outputDir) {
    throw new Error('--output <new-directory> is required');
  }

  // Refuse writing into a non-empty existing directory to avoid mixing artifacts.
  const existing = await fs.readdir(outputDir).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (existing !== null && existing.length > 0) {
    throw new Error(`Output directory must be new or empty: ${outputDir}`);
  }

  const treeSha = getTreeSha(repoRoot);
  const treeEntries = listHeadTreeEntries(repoRoot);
  const pkgEntry = treeEntries.find((e) => e.relPath === 'package.json');
  if (!pkgEntry) {
    throw new Error('HEAD tree is missing root package.json');
  }
  const rootPkg = JSON.parse(readGitBlob(repoRoot, pkgEntry.oid).toString('utf8'));
  const version = String(rootPkg.version ?? '').trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid package version "${version}"`);
  }

  const rootDirName = `tilde-${version}`;
  const entries = [{ path: `${rootDirName}/`, type: 'directory', mode: 0o755 }];
  const seenDirs = new Set(['']);

  for (const item of treeEntries) {
    if (isExcludedRelativePath(item.relPath)) {
      continue;
    }
    const parts = item.relPath.split('/');
    let dirAccum = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      dirAccum = dirAccum ? `${dirAccum}/${parts[i]}` : parts[i];
      if (!seenDirs.has(dirAccum)) {
        seenDirs.add(dirAccum);
        entries.push({ path: `${rootDirName}/${dirAccum}/`, type: 'directory', mode: 0o755 });
      }
    }
    const content = readGitBlob(repoRoot, item.oid);
    entries.push({
      path: `${rootDirName}/${item.relPath}`,
      type: 'file',
      content,
      mode: item.mode,
    });
  }

  const archiveBytes = packUstarTarGz(entries);
  const validated = validateSourceArchive(archiveBytes);
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');

  const archiveName = `tilde-${version}.tar.gz`;
  const archivePath = path.join(outputDir, archiveName);
  const sha256SumsPath = path.join(outputDir, 'SHA256SUMS');

  await fs.mkdir(outputDir, { recursive: true, mode: 0o755 });
  await fs.writeFile(archivePath, archiveBytes, { mode: 0o644 });
  await fs.writeFile(sha256SumsPath, `${sha256}  ${archiveName}\n`, { mode: 0o644 });

  return {
    source: 'git-head-tree',
    version,
    archiveName,
    archivePath,
    sha256SumsPath,
    sha256,
    sizeBytes: archiveBytes.length,
    entryCount: validated.entries.length,
    treeSha,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    let outputDir = '';
    let json = false;
    for (let i = 2; i < process.argv.length; i += 1) {
      const arg = process.argv[i];
      if (arg === '--output' || arg === '-o') {
        outputDir = process.argv[++i] ?? '';
      } else if (arg === '--json') {
        json = true;
      } else if (arg === '-h' || arg === '--help') {
        process.stdout.write('Usage: node scripts/package-release.mjs --output <new-directory> [--json]\n');
        return;
      } else {
        throw new Error(`Unknown argument: ${arg}`);
      }
    }
    const res = await packageRelease({ outputDir });
    if (json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Packaged ${res.archiveName} from HEAD tree ${res.treeSha} (${res.entryCount} entries, ${res.sizeBytes} bytes)\n` +
          `SHA-256: ${res.sha256}\n` +
          `Output:  ${res.archivePath}\n`,
      );
    }
  })().catch((err) => {
    process.stderr.write(`package-release.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
