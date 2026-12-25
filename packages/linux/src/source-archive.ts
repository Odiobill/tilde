import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ensurePrivateDir, resolveInstallationPaths } from '@tilde/protocol';

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024; // 64 MiB compressed
export const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB uncompressed
export const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB per file
export const MAX_ARCHIVE_ENTRIES = 10_000;
export const DEFAULT_MIN_FREE_BYTES = 64 * 1024 * 1024; // 64 MiB minimum disk headroom

const REQUIRED_WORKSPACE_FILES = [
  'package.json',
  'package-lock.json',
  'packages/protocol/package.json',
  'packages/linux/package.json',
  'packages/core/package.json',
  'apps/daemon/package.json',
  'apps/cli/package.json',
  'apps/web/package.json',
] as const;

const WORKSPACE_DIRS = [
  'packages/protocol',
  'packages/linux',
  'packages/core',
  'apps/daemon',
  'apps/cli',
  'apps/web',
] as const;

const FORBIDDEN_PACKAGE_HOOKS = new Set([
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'preprepare',
  'postprepare',
  'prepublish',
  'prepublishOnly',
  'prepack',
  'postpack',
]);

const ROOT_DIR_RE = /^tilde-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type SourceArchiveErrorCode =
  | 'INVALID_SHA256'
  | 'ARCHIVE_MISSING'
  | 'ARCHIVE_TOO_LARGE'
  | 'CHECKSUM_MISMATCH'
  | 'LOW_DISK_SPACE'
  | 'ARCHIVE_TRUNCATED'
  | 'INVALID_HEADER'
  | 'UNSUPPORTED_ENTRY_TYPE'
  | 'INVALID_PATH'
  | 'DUPLICATE_TARGET'
  | 'INVALID_LAYOUT'
  | 'FORBIDDEN_HOOK'
  | 'BUILD_FAILED'
  | 'VERIFY_FAILED'
  | 'NODE_UNSUPPORTED'
  | 'ROOT_FORBIDDEN';

export class SourceArchiveError extends Error {
  constructor(
    readonly code: SourceArchiveErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SourceArchiveError';
  }
}

export interface ValidatedArchiveEntry {
  /** Normalized path relative to the archive root directory (e.g. `package.json`). */
  relativePath: string;
  type: 'file' | 'directory';
  mode: number;
  size: number;
  content?: Buffer;
}

export interface ValidatedSourceArchive {
  rootDirName: string;
  version: string;
  entries: ValidatedArchiveEntry[];
  totalUncompressedBytes: number;
}

export interface StagedRelease {
  stageId: string;
  stageDir: string;
  archiveCopyPath: string;
  sourceDir: string;
  appDir: string;
  prefix: string;
  version: string;
  sha256: string;
  nodeBin: string;
  runtimeOwned: boolean;
  entryCount: number;
  verifiedAt: string;
}

export interface TarEntryInput {
  path: string;
  type?: 'file' | 'directory';
  content?: string | Buffer;
  mode?: number;
}

export interface StageReleaseOptions {
  uid?: number;
  env?: NodeJS.ProcessEnv;
  nodeBin?: string;
  runtimeOwned?: boolean;
  offline?: boolean;
  minFreeBytes?: number;
  getAvailableBytes?: (dirPath: string) => Promise<number>;
  runNpmCi?: (cwd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
  runBuildStep?: (sourceDir: string, nodeBin: string, env: NodeJS.ProcessEnv) => Promise<void>;
  verifyAppVersion?: (appDir: string, nodeBin: string, env: NodeJS.ProcessEnv) => Promise<string>;
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function parseOctal(buf: Buffer, start: number, length: number, fieldName: string): number {
  const raw = buf
    .subarray(start, start + length)
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim();
  if (raw.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/.test(raw)) {
    throw new SourceArchiveError('INVALID_HEADER', `Invalid octal field ${fieldName}`);
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SourceArchiveError('INVALID_HEADER', `Out-of-range octal field ${fieldName}`);
  }
  return value;
}

function readAsciiCString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  const end = nul === -1 ? slice.length : nul;
  return slice.subarray(0, end).toString('utf8');
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i++) {
    if (buf[offset + i] !== 0) {
      return false;
    }
  }
  return true;
}

function verifyUstarChecksum(header: Buffer): void {
  const expected = parseOctal(header, 148, 8, 'chksum');
  let unsignedSum = 0;
  for (let i = 0; i < 512; i++) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (unsignedSum !== expected) {
    throw new SourceArchiveError('INVALID_HEADER', 'TAR header checksum mismatch');
  }
}

function validateAndSplitArchivePath(rawPath: string): { rootDirName: string; relativePath: string } {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new SourceArchiveError('INVALID_PATH', `Archive path contains forbidden characters: ${rawPath}`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new SourceArchiveError('INVALID_PATH', 'Archive path contains control characters');
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new SourceArchiveError('INVALID_PATH', `Archive path must be relative: ${rawPath}`);
  }

  const trimmed = rawPath.replace(/\/+$/, '');
  if (!trimmed) {
    throw new SourceArchiveError('INVALID_PATH', 'Empty archive path');
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new SourceArchiveError('INVALID_PATH', `Invalid path segment in archive entry: ${rawPath}`);
    }
  }
  const rootDirName = segments[0]!;
  if (!ROOT_DIR_RE.test(rootDirName)) {
    throw new SourceArchiveError(
      'INVALID_LAYOUT',
      `Archive root directory "${rootDirName}" must match "tilde-<version>"`,
    );
  }
  const relativePath = segments.slice(1).join('/');
  return { rootDirName, relativePath };
}

function checkPackageJsonHooks(relativePath: string, content: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.toString('utf8'));
  } catch (err) {
    throw new SourceArchiveError(
      'INVALID_LAYOUT',
      `Invalid JSON in ${relativePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SourceArchiveError('INVALID_LAYOUT', `${relativePath} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.scripts && typeof obj.scripts === 'object' && !Array.isArray(obj.scripts)) {
    for (const key of Object.keys(obj.scripts as Record<string, unknown>)) {
      if (FORBIDDEN_PACKAGE_HOOKS.has(key)) {
        throw new SourceArchiveError(
          'FORBIDDEN_HOOK',
          `Archive ${relativePath} declares forbidden lifecycle hook "${key}"`,
        );
      }
    }
  }
  return obj;
}

/**
 * Decompresses and strictly validates a `.tar.gz` POSIX ustar source bundle completely
 * in memory before any filesystem write occurs.
 */
export function validateSourceArchive(gzippedBytes: Buffer): ValidatedSourceArchive {
  if (gzippedBytes.length === 0) {
    throw new SourceArchiveError('ARCHIVE_TRUNCATED', 'Archive is empty');
  }
  if (gzippedBytes.length > MAX_ARCHIVE_BYTES) {
    throw new SourceArchiveError(
      'ARCHIVE_TOO_LARGE',
      `Compressed archive exceeds ${MAX_ARCHIVE_BYTES} bytes`,
    );
  }

  let tarBuf: Buffer;
  try {
    tarBuf = zlib.gunzipSync(gzippedBytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new SourceArchiveError(
        'ARCHIVE_TOO_LARGE',
        `Decompressed archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
      );
    }
    throw new SourceArchiveError(
      'ARCHIVE_TRUNCATED',
      `Failed to decompress gzip archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (tarBuf.length < 1024 || tarBuf.length % 512 !== 0) {
    throw new SourceArchiveError(
      'ARCHIVE_TRUNCATED',
      'Decompressed TAR stream is truncated or not 512-byte aligned',
    );
  }

  const entries: ValidatedArchiveEntry[] = [];
  const seenTargets = new Map<string, 'file' | 'directory'>();
  const seenFiles = new Set<string>();
  let expectedRootDir: string | undefined;
  let totalUncompressedBytes = 0;
  let offset = 0;
  let sawEndOfArchive = false;

  while (offset + 512 <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      if (offset + 1024 <= tarBuf.length && isZeroBlock(tarBuf, offset + 512)) {
        sawEndOfArchive = true;
        break;
      }
      throw new SourceArchiveError('ARCHIVE_TRUNCATED', 'Incomplete TAR end-of-archive marker');
    }

    const header = tarBuf.subarray(offset, offset + 512);
    verifyUstarChecksum(header);

    const magic = header.subarray(257, 263).toString('ascii');
    if (magic !== 'ustar\0' && magic !== 'ustar ') {
      throw new SourceArchiveError('INVALID_HEADER', `Unsupported TAR magic "${magic.replace(/\0/g, '\\0')}"`);
    }

    const typeByte = header[156]!;
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    if (typeChar !== '0' && typeChar !== '5') {
      throw new SourceArchiveError(
        'UNSUPPORTED_ENTRY_TYPE',
        `Rejected unsupported TAR entry type "${typeChar}" (links, devices, FIFOs, and PAX/GNU headers are forbidden)`,
      );
    }

    const nameField = readAsciiCString(header, 0, 100);
    const prefixField = readAsciiCString(header, 345, 155);
    const fullRawPath = prefixField ? `${prefixField}/${nameField}` : nameField;
    const { rootDirName, relativePath } = validateAndSplitArchivePath(fullRawPath);

    if (expectedRootDir === undefined) {
      expectedRootDir = rootDirName;
    } else if (rootDirName !== expectedRootDir) {
      throw new SourceArchiveError(
        'INVALID_LAYOUT',
        `Archive contains multiple top-level directories ("${expectedRootDir}" and "${rootDirName}")`,
      );
    }

    const mode = parseOctal(header, 100, 8, 'mode') & 0o777;
    const size = parseOctal(header, 124, 12, 'size');

    if (typeChar === '5' && size !== 0) {
      throw new SourceArchiveError('INVALID_HEADER', `Directory entry ${fullRawPath} has non-zero size`);
    }
    if (size > MAX_SINGLE_FILE_BYTES) {
      throw new SourceArchiveError(
        'ARCHIVE_TOO_LARGE',
        `Entry ${fullRawPath} exceeds single-file limit (${MAX_SINGLE_FILE_BYTES} bytes)`,
      );
    }

    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    const nextOffset = dataStart + paddedSize;
    if (nextOffset > tarBuf.length) {
      throw new SourceArchiveError(
        'ARCHIVE_TRUNCATED',
        `Entry ${fullRawPath} declares ${size} bytes past end of archive`,
      );
    }

    totalUncompressedBytes += size;
    if (totalUncompressedBytes > MAX_DECOMPRESSED_BYTES) {
      throw new SourceArchiveError(
        'ARCHIVE_TOO_LARGE',
        `Archive content exceeds ${MAX_DECOMPRESSED_BYTES} bytes`,
      );
    }

    if (entries.length >= MAX_ARCHIVE_ENTRIES) {
      throw new SourceArchiveError(
        'ARCHIVE_TOO_LARGE',
        `Archive exceeds maximum entry count (${MAX_ARCHIVE_ENTRIES})`,
      );
    }

    const entryType: 'file' | 'directory' = typeChar === '5' ? 'directory' : 'file';

    if (relativePath === '') {
      if (entryType !== 'directory') {
        throw new SourceArchiveError('INVALID_LAYOUT', 'Top-level archive entry must be a directory');
      }
      if (seenTargets.has('')) {
        throw new SourceArchiveError('DUPLICATE_TARGET', `Duplicate root directory "${rootDirName}"`);
      }
      seenTargets.set('', 'directory');
    } else {
      if (seenTargets.has(relativePath)) {
        throw new SourceArchiveError('DUPLICATE_TARGET', `Duplicate archive target: ${relativePath}`);
      }
      // Ensure no ancestor of this path was previously registered as a regular file.
      const parts = relativePath.split('/');
      let prefixPath = '';
      for (let i = 0; i < parts.length - 1; i++) {
        prefixPath = prefixPath ? `${prefixPath}/${parts[i]!}` : parts[i]!;
        if (seenTargets.get(prefixPath) === 'file') {
          throw new SourceArchiveError(
            'DUPLICATE_TARGET',
            `Path conflict: "${prefixPath}" is both a file and a parent directory`,
          );
        }
      }
      if (entryType === 'file') {
        // Also ensure no previously registered child lives under this file path.
        const childPrefix = `${relativePath}/`;
        for (const existing of seenTargets.keys()) {
          if (existing.startsWith(childPrefix)) {
            throw new SourceArchiveError(
              'DUPLICATE_TARGET',
              `Path conflict: "${relativePath}" collides with child "${existing}"`,
            );
          }
        }
      }

      seenTargets.set(relativePath, entryType);
      const content = entryType === 'file' ? Buffer.from(tarBuf.subarray(dataStart, dataStart + size)) : undefined;
      entries.push({
        relativePath,
        type: entryType,
        mode: entryType === 'directory' ? 0o755 : (mode & 0o111) !== 0 ? 0o755 : 0o644,
        size,
        ...(content !== undefined ? { content } : {}),
      });
      if (entryType === 'file') {
        seenFiles.add(relativePath);
      }
    }

    offset = nextOffset;
  }

  if (!sawEndOfArchive) {
    throw new SourceArchiveError('ARCHIVE_TRUNCATED', 'Archive is missing TAR end-of-archive blocks');
  }
  if (!expectedRootDir) {
    throw new SourceArchiveError('INVALID_LAYOUT', 'Archive contains no entries');
  }

  for (const required of REQUIRED_WORKSPACE_FILES) {
    if (!seenFiles.has(required)) {
      throw new SourceArchiveError(
        'INVALID_LAYOUT',
        `Archive is missing required file "${expectedRootDir}/${required}"`,
      );
    }
  }

  let rootVersion = '';
  for (const entry of entries) {
    if (entry.type === 'file' && entry.content && path.posix.basename(entry.relativePath) === 'package.json') {
      const pkgObj = checkPackageJsonHooks(entry.relativePath, entry.content);
      if (entry.relativePath === 'package.json') {
        if (pkgObj.name !== 'tilde' || typeof pkgObj.version !== 'string' || !pkgObj.version.trim()) {
          throw new SourceArchiveError(
            'INVALID_LAYOUT',
            'Root package.json must have name "tilde" and a non-empty version',
          );
        }
        rootVersion = pkgObj.version.trim();
      }
    }
  }

  const rootMatch = ROOT_DIR_RE.exec(expectedRootDir);
  const dirVersion = rootMatch?.[1];
  if (!dirVersion || dirVersion !== rootVersion) {
    throw new SourceArchiveError(
      'INVALID_LAYOUT',
      `Root directory version "${dirVersion ?? 'unknown'}" does not match package.json version "${rootVersion}"`,
    );
  }

  return {
    rootDirName: expectedRootDir,
    version: rootVersion,
    entries,
    totalUncompressedBytes,
  };
}

function splitUstarName(fullPath: string): { name: string; prefix: string } {
  const bytes = Buffer.byteLength(fullPath, 'utf8');
  if (bytes <= 100) {
    return { name: fullPath, prefix: '' };
  }
  const slashIdx = fullPath.lastIndexOf('/');
  if (slashIdx <= 0) {
    throw new Error(`Archive path too long for POSIX ustar without directory prefix: ${fullPath}`);
  }
  const prefix = fullPath.slice(0, slashIdx);
  const name = fullPath.slice(slashIdx + 1);
  if (Buffer.byteLength(prefix, 'utf8') > 155 || Buffer.byteLength(name, 'utf8') > 100) {
    throw new Error(`Archive path exceeds POSIX ustar 255-byte limit: ${fullPath}`);
  }
  return { name, prefix };
}

/**
 * Deterministically packs regular files and directories into a POSIX ustar `.tar.gz`
 * archive matching Tilde's documented release layout.
 */
export function packUstarTarGz(entries: TarEntryInput[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? (entry.path.endsWith('/') ? 'directory' : 'file');
    const cleanPath = type === 'directory' ? `${entry.path.replace(/\/+$/, '')}/` : entry.path;
    const { name, prefix } = splitUstarName(cleanPath);
    const content =
      type === 'directory'
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? '', 'utf8');
    const mode = entry.mode ?? (type === 'directory' ? 0o755 : 0o644);

    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write(`${(mode & 0o777).toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
    header.write(`${'0'.repeat(7)}\0`, 108, 8, 'ascii');
    header.write(`${'0'.repeat(7)}\0`, 116, 8, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${'0'.repeat(11)}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(type === 'directory' ? '5' : '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    if (prefix) {
      header.write(prefix, 345, 155, 'utf8');
    }

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    chunks.push(header);
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
      content.copy(padded);
      chunks.push(padded);
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

function runSpawnChecked(
  cmd: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {}
      }, options.timeoutMs);
      timer.unref();
    }
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.once('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function defaultGetAvailableBytes(dirPath: string): Promise<number> {
  const stats = await fs.statfs(dirPath);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true, mode: 0o700 });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      throw new SourceArchiveError('UNSUPPORTED_ENTRY_TYPE', `Unexpected symlink in build output: ${srcPath}`);
    }
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function verifyNodeBinaryVersion(nodeBin: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const res = await runSpawnChecked(
      nodeBin,
      [
        '-e',
        'const [maj=0,min=0,pat=0]=process.versions.node.split(".").map(Number);process.exit(maj>22||(maj===22&&(min>19||(min===19&&pat>=0)))?0:1)',
      ],
      { cwd: os.tmpdir(), env, timeoutMs: 5000 },
    );
    void res;
  } catch (err) {
    throw new SourceArchiveError(
      'NODE_UNSUPPORTED',
      `Node binary ${nodeBin} does not satisfy >= 22.19.0: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Verifies a local source archive against an independently supplied SHA-256 digest,
 * validates every member before extraction, builds in a private staging directory under
 * `<prefix>/lib/tilde-runtime/staging/` with lifecycle scripts disabled, and verifies the
 * staged app version without touching active files or starting any services.
 */
export async function stageRelease(
  archive: string,
  sha256: string,
  prefix: string,
  options?: StageReleaseOptions,
): Promise<StagedRelease> {
  const uid = options?.uid ?? currentUid();
  if (uid <= 0) {
    throw new SourceArchiveError('ROOT_FORBIDDEN', 'Refusing to stage a release as root');
  }

  const normalizedSha = sha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalizedSha)) {
    throw new SourceArchiveError(
      'INVALID_SHA256',
      'Expected a 64-character hexadecimal SHA-256 digest',
    );
  }

  const installPaths = resolveInstallationPaths(prefix);
  const env: NodeJS.ProcessEnv = {
    ...(options?.env ?? process.env),
    TILDE_NO_AUTOSTART: '1',
  };
  const nodeBin = options?.nodeBin ?? process.execPath;
  await verifyNodeBinaryVersion(nodeBin, env);

  await ensurePrivateDir(installPaths.privateStateDir, uid);
  await ensurePrivateDir(installPaths.stagingDir, uid);

  const minFreeBytes = options?.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
  const getAvail = options?.getAvailableBytes ?? defaultGetAvailableBytes;
  const availableBytes = await getAvail(installPaths.stagingDir);
  if (availableBytes < minFreeBytes) {
    throw new SourceArchiveError(
      'LOW_DISK_SPACE',
      `Insufficient disk space in ${installPaths.stagingDir}: ${availableBytes} bytes available, ${minFreeBytes} required`,
    );
  }

  const stageId = `stage-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const stageDir = path.join(installPaths.stagingDir, stageId);
  const archiveCopyPath = path.join(stageDir, 'source.tar.gz');
  const sourceDir = path.join(stageDir, 'src');
  const appDir = path.join(stageDir, 'app');

  await ensurePrivateDir(stageDir, uid);

  try {
    // 1. Copy user-supplied archive into private immutable staging file first, then hash THAT copy.
    let srcBytes: Buffer;
    try {
      const stat = await fs.stat(archive);
      if (!stat.isFile()) {
        throw new SourceArchiveError('ARCHIVE_MISSING', `Archive path is not a regular file: ${archive}`);
      }
      if (stat.size > MAX_ARCHIVE_BYTES) {
        throw new SourceArchiveError(
          'ARCHIVE_TOO_LARGE',
          `Archive exceeds maximum size (${MAX_ARCHIVE_BYTES} bytes)`,
        );
      }
      srcBytes = await fs.readFile(archive);
    } catch (err) {
      if (err instanceof SourceArchiveError) throw err;
      throw new SourceArchiveError(
        'ARCHIVE_MISSING',
        `Cannot read archive ${archive}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const handle = await fs.open(archiveCopyPath, 'wx', 0o600);
    try {
      await handle.writeFile(srcBytes);
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const immutableBytes = await fs.readFile(archiveCopyPath);
    const actualSha = crypto.createHash('sha256').update(immutableBytes).digest('hex');
    if (
      !crypto.timingSafeEqual(
        Buffer.from(actualSha, 'ascii'),
        Buffer.from(normalizedSha, 'ascii'),
      )
    ) {
      throw new SourceArchiveError(
        'CHECKSUM_MISMATCH',
        `Archive SHA-256 mismatch: expected ${normalizedSha}, got ${actualSha}`,
      );
    }

    // 2. Validate every entry in memory BEFORE writing a single extracted file.
    const validated = validateSourceArchive(immutableBytes);

    // Recheck available disk space against extracted size + headroom.
    const requiredBytes = Math.max(minFreeBytes, validated.totalUncompressedBytes * 3);
    const availBeforeExtract = await getAvail(stageDir);
    if (availBeforeExtract < requiredBytes) {
      throw new SourceArchiveError(
        'LOW_DISK_SPACE',
        `Insufficient disk space for extraction: ${availBeforeExtract} bytes available, ${requiredBytes} required`,
      );
    }

    // 3. Extract validated files strictly inside sourceDir.
    await ensurePrivateDir(sourceDir, uid);
    for (const entry of validated.entries) {
      const targetPath = path.join(sourceDir, entry.relativePath);
      const relCheck = path.relative(sourceDir, targetPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new SourceArchiveError('INVALID_PATH', `Extraction escape blocked: ${entry.relativePath}`);
      }
      if (entry.type === 'directory') {
        await fs.mkdir(targetPath, { recursive: true, mode: 0o700 });
      } else {
        await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
        const fh = await fs.open(targetPath, 'wx', entry.mode & 0o755);
        try {
          await fh.writeFile(entry.content ?? Buffer.alloc(0));
        } finally {
          await fh.close();
        }
      }
    }

    // 4. Install locked dependencies with scripts disabled and compile via tsc directly (zero archive hooks).
    const npmBin = path.join(path.dirname(nodeBin), 'npm');
    const resolvedNpm = await fs
      .access(npmBin)
      .then(() => npmBin)
      .catch(() => 'npm');

    const npmCiRunner =
      options?.runNpmCi ??
      (async (cwd: string, args: string[], runEnv: NodeJS.ProcessEnv) => {
        try {
          await runSpawnChecked(resolvedNpm, args, { cwd, env: runEnv, timeoutMs: 300_000 });
        } catch (err) {
          throw new SourceArchiveError(
            'BUILD_FAILED',
            `Locked dependency install failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });

    const npmBaseArgs = [
      'ci',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      options?.offline ? '--offline' : '--prefer-offline',
    ];
    await npmCiRunner(sourceDir, npmBaseArgs, env);

    const buildRunner =
      options?.runBuildStep ??
      (async (srcDir: string, buildNode: string, runEnv: NodeJS.ProcessEnv) => {
        const tscBin = path.join(srcDir, 'node_modules', 'typescript', 'bin', 'tsc');
        try {
          await runSpawnChecked(buildNode, [tscBin, '-b'], {
            cwd: srcDir,
            env: runEnv,
            timeoutMs: 300_000,
          });
        } catch (err) {
          throw new SourceArchiveError(
            'BUILD_FAILED',
            `TypeScript build failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    await buildRunner(sourceDir, nodeBin, env);

    // 5. Assemble staged production app directory (`appDir`) matching install.sh layout.
    await ensurePrivateDir(appDir, uid);
    await fs.copyFile(path.join(sourceDir, 'package.json'), path.join(appDir, 'package.json'));
    await fs.copyFile(
      path.join(sourceDir, 'package-lock.json'),
      path.join(appDir, 'package-lock.json'),
    );

    for (const ws of WORKSPACE_DIRS) {
      const wsSrc = path.join(sourceDir, ws);
      const wsDest = path.join(appDir, ws);
      await fs.mkdir(wsDest, { recursive: true, mode: 0o700 });
      await fs.copyFile(path.join(wsSrc, 'package.json'), path.join(wsDest, 'package.json'));
      const distSrc = path.join(wsSrc, 'dist');
      const hasDist = await fs
        .stat(distSrc)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (hasDist) {
        await copyDirRecursive(distSrc, path.join(wsDest, 'dist'));
      }
      const pubSrc = path.join(wsSrc, 'public');
      const hasPub = await fs
        .stat(pubSrc)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (hasPub) {
        await copyDirRecursive(pubSrc, path.join(wsDest, 'public'));
      }
    }

    await npmCiRunner(
      appDir,
      ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', options?.offline ? '--offline' : '--prefer-offline'],
      env,
    );

    // 6. Verify staged app version without starting any services.
    const verifyFn =
      options?.verifyAppVersion ??
      (async (targetAppDir: string, verifyNode: string, runEnv: NodeJS.ProcessEnv): Promise<string> => {
        const cliMain = path.join(targetAppDir, 'apps', 'cli', 'dist', 'main.js');
        try {
          const res = await runSpawnChecked(verifyNode, [cliMain, '--version'], {
            cwd: targetAppDir,
            env: { ...runEnv, TILDE_NO_AUTOSTART: '1' },
            timeoutMs: 10_000,
          });
          return res.stdout.trim();
        } catch (err) {
          throw new SourceArchiveError(
            'VERIFY_FAILED',
            `Staged CLI version verification failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });

    const reportedVersion = await verifyFn(appDir, nodeBin, env);
    if (reportedVersion !== validated.version) {
      throw new SourceArchiveError(
        'VERIFY_FAILED',
        `Staged CLI reported version "${reportedVersion}", expected "${validated.version}"`,
      );
    }

    return {
      stageId,
      stageDir,
      archiveCopyPath,
      sourceDir,
      appDir,
      prefix: installPaths.prefixDir,
      version: validated.version,
      sha256: actualSha,
      nodeBin,
      runtimeOwned: Boolean(options?.runtimeOwned),
      entryCount: validated.entries.length,
      verifiedAt: new Date().toISOString(),
    };
  } catch (err) {
    // Never leave broken partial staging directories behind.
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
