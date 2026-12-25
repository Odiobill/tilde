#!/usr/bin/env node
/**
 * Reproducible local candidate source packager (M5.7).
 *
 * Usage:
 *   node scripts/package-release.mjs --output <new-directory> [--json]
 *
 * Packages tracked git source files ONLY into a POSIX ustar `.tar.gz` matching
 * M5.2's documented `tilde-<version>/` layout, validates every member with
 * `validateSourceArchive`, and writes `tilde-<version>.tar.gz` + `SHA256SUMS`.
 * Never touches the network or publishes anything.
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

function listTrackedFiles(repoRoot) {
  const res = spawnSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'buffer',
  });
  if (res.status !== 0) {
    throw new Error(`git ls-files failed: ${res.stderr.toString('utf8')}`);
  }
  return res.stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort();
}

function getTreeSha(repoRoot) {
  const res = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return res.status === 0 ? res.stdout.trim() : undefined;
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

  const rootPkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const version = String(rootPkg.version ?? '').trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid package version "${version}"`);
  }

  const rootDirName = `tilde-${version}`;
  const tracked = listTrackedFiles(repoRoot);
  const entries = [{ path: `${rootDirName}/`, type: 'directory', mode: 0o755 }];
  const seenDirs = new Set(['']);

  for (const rel of tracked) {
    const normRel = rel.replace(/\\/g, '/');
    if (isExcludedRelativePath(normRel)) {
      continue;
    }
    const fullPath = path.join(repoRoot, normRel);
    let stat;
    try {
      stat = await fs.lstat(fullPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        // Tracked file deleted in working tree; skip cleanly.
        continue;
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }

    // Emit explicit directory entries in deterministic sorted order.
    const parts = normRel.split('/');
    let dirAccum = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      dirAccum = dirAccum ? `${dirAccum}/${parts[i]}` : parts[i];
      if (!seenDirs.has(dirAccum)) {
        seenDirs.add(dirAccum);
        entries.push({ path: `${rootDirName}/${dirAccum}/`, type: 'directory', mode: 0o755 });
      }
    }

    const content = await fs.readFile(fullPath);
    const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644;
    entries.push({
      path: `${rootDirName}/${normRel}`,
      type: 'file',
      content,
      mode,
    });
  }

  const archiveBytes = packUstarTarGz(entries);
  // Self-validate with M5.2 strict ustar source-archive validator before publishing to outputDir.
  const validated = validateSourceArchive(archiveBytes);
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');

  const archiveName = `tilde-${version}.tar.gz`;
  const archivePath = path.join(outputDir, archiveName);
  const sha256SumsPath = path.join(outputDir, 'SHA256SUMS');

  await fs.mkdir(outputDir, { recursive: true, mode: 0o755 });
  await fs.writeFile(archivePath, archiveBytes, { mode: 0o644 });
  await fs.writeFile(sha256SumsPath, `${sha256}  ${archiveName}\n`, { mode: 0o644 });

  return {
    version,
    archiveName,
    archivePath,
    sha256SumsPath,
    sha256,
    sizeBytes: archiveBytes.length,
    entryCount: validated.entries.length,
    treeSha: getTreeSha(repoRoot),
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
        `Packaged ${res.archiveName} (${res.entryCount} entries, ${res.sizeBytes} bytes)\n` +
          `SHA-256: ${res.sha256}\n` +
          `Output:  ${res.archivePath}\n`,
      );
    }
  })().catch((err) => {
    process.stderr.write(`package-release.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
