import crypto from 'node:crypto';
import fsConstants from 'node:fs';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ensurePrivateDir,
  MAX_SKILL_DEPTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILES,
  MAX_SKILL_MAIN_BYTES,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_REFERENCES_BYTES,
  type RuntimePaths,
  type SkillBundle,
  type SkillError,
  type SkillRef,
  type SkillReferenceFile,
  type SkillReferenceSummary,
  type SkillSourceKind,
  type SkillView,
  type SkillWarning,
} from '@tilde/protocol';
import { isMap, isPair, isScalar, parseDocument, visit } from 'yaml';

export type SkillFileAccessHook = (filePath: string) => void;

export interface ScanSkillsOptions {
  expectedUid?: number;
  onFileRead?: SkillFileAccessHook;
}

export type SkillFileErrorCode =
  | 'SKILL_NOT_FOUND'
  | 'SKILL_INVALID'
  | 'SKILL_CONFLICT'
  | 'SKILL_DIGEST_MISMATCH'
  | 'SKILL_CHANGED_DURING_READ'
  | 'SKILL_UNSAFE_PATH';

export class SkillFileError extends Error {
  constructor(
    readonly code: SkillFileErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SkillFileError';
  }
}

export interface ParsedSkillDocument {
  name: string;
  description: string;
  body: string;
  frontmatter: Record<string, string>;
  warnings: SkillWarning[];
  errors: SkillError[];
}

interface ScannedRoot {
  kind: SkillSourceKind;
  rootPath: string;
  sourceIdentity: string;
  displayPrefix: string;
}

interface ScannedSkillInternal {
  view: SkillView;
  bundle?: SkillBundle;
  sourceIdentity: string;
  skillDirPath: string;
}

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_REFERENCE_EXTS = new Set(['.md', '.markdown', '.txt']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TOOL_GRANT_KEYS = new Set([
  'allowed-tools',
  'allowed_tools',
  'tools',
  'tool-grants',
  'tool_grants',
  'permissions',
  'capabilities',
]);
const HOOK_KEYS = new Set(['hooks', 'on-start', 'on-finish', 'triggers']);
const SCRIPT_KEYS = new Set(['scripts', 'exec', 'command', 'commands', 'shell', 'run']);
const SCHEDULE_KEYS = new Set(['schedule', 'cron', 'interval', 'cadence']);
const KNOWN_SAFE_METADATA_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'version',
  'author',
  'metadata',
]);

function defaultUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function appendLengthPrefixed(hash: crypto.Hash, value: Buffer | string): void {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.byteLength, 0);
  hash.update(len);
  hash.update(buf);
}

export function computeSkillId(sourceIdentity: string, skillName: string): string {
  return `skill_${sha256Hex(`${sourceIdentity}\0${skillName}`).slice(0, 24)}`;
}

export function computeSkillDigest(
  sourceIdentity: string,
  mainBytes: Buffer,
  references: ReadonlyArray<{ path: string; bytes: Buffer }>,
): string {
  const hash = crypto.createHash('sha256');
  hash.update('tilde-skill-v1\0', 'utf8');
  appendLengthPrefixed(hash, sourceIdentity);
  appendLengthPrefixed(hash, 'SKILL.md');
  appendLengthPrefixed(hash, mainBytes);

  const sorted = [...references].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')),
  );
  for (const ref of sorted) {
    appendLengthPrefixed(hash, ref.path);
    appendLengthPrefixed(hash, ref.bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function isValidSkillName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= MAX_SKILL_NAME_LENGTH &&
    SKILL_NAME_RE.test(name)
  );
}

export function isSafeReferenceRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\')) {
    return false;
  }
  if (path.posix.isAbsolute(relPath)) {
    return false;
  }
  const normalized = path.posix.normalize(relPath);
  if (normalized !== relPath) {
    return false;
  }
  if (!normalized.startsWith('references/')) {
    return false;
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  if (segments.length > MAX_SKILL_DEPTH + 1) {
    return false;
  }
  const ext = path.posix.extname(normalized).toLowerCase();
  return ALLOWED_REFERENCE_EXTS.has(ext);
}

function decodeStrictUtf8(buf: Buffer): string {
  if (buf.includes(0)) {
    throw new Error('File contains NUL bytes');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return decoder.decode(buf);
}

function splitFrontmatter(raw: string): { yamlText: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return null;
  }
  const rest = normalized.slice(4);
  const lines = rest.split('\n');
  let closeIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === '---') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    return null;
  }
  const yamlText = lines.slice(0, closeIndex).join('\n');
  const body = lines.slice(closeIndex + 1).join('\n');
  return { yamlText, body };
}

export function validateSkillDocument(
  rawText: string,
  expectedDirName?: string,
): ParsedSkillDocument {
  const errors: SkillError[] = [];
  const warnings: SkillWarning[] = [];
  const frontmatter: Record<string, string> = {};

  if (Buffer.byteLength(rawText, 'utf8') > MAX_SKILL_MAIN_BYTES) {
    errors.push({
      code: 'SKILL_TOO_LARGE',
      message: `SKILL.md exceeds ${MAX_SKILL_MAIN_BYTES} bytes.`,
      path: 'SKILL.md',
    });
    return {
      name: expectedDirName ?? '',
      description: '',
      body: '',
      frontmatter,
      warnings,
      errors,
    };
  }

  const parts = splitFrontmatter(rawText);
  if (!parts) {
    errors.push({
      code: 'MISSING_FRONTMATTER',
      message: 'SKILL.md must begin with YAML frontmatter delimited by --- lines.',
      path: 'SKILL.md',
    });
    return {
      name: expectedDirName ?? '',
      description: '',
      body: '',
      frontmatter,
      warnings,
      errors,
    };
  }

  const doc = parseDocument(parts.yamlText, {
    schema: 'core',
    uniqueKeys: true,
    customTags: [],
    strict: true,
  });

  if (doc.errors.length > 0) {
    for (const err of doc.errors) {
      errors.push({
        code: 'INVALID_YAML',
        message: err.message.split('\n')[0] ?? 'Invalid YAML frontmatter.',
        path: 'SKILL.md',
      });
    }
    return {
      name: expectedDirName ?? '',
      description: '',
      body: parts.body,
      frontmatter,
      warnings,
      errors,
    };
  }

  let hasUnsafeYamlConstruct = false;
  visit(doc, {
    Alias() {
      hasUnsafeYamlConstruct = true;
      errors.push({
        code: 'UNSAFE_YAML_ALIAS',
        message: 'YAML aliases are not allowed in skill frontmatter.',
        path: 'SKILL.md',
      });
    },
    Node(_key, node) {
      if (node && typeof node === 'object') {
        const tagged = node as { tag?: unknown; anchor?: unknown };
        if (typeof tagged.tag === 'string' && tagged.tag.length > 0) {
          hasUnsafeYamlConstruct = true;
          errors.push({
            code: 'UNSAFE_YAML_TAG',
            message: `YAML tags (${tagged.tag}) are not allowed in skill frontmatter.`,
            path: 'SKILL.md',
          });
        }
        if (typeof tagged.anchor === 'string' && tagged.anchor.length > 0) {
          hasUnsafeYamlConstruct = true;
          errors.push({
            code: 'UNSAFE_YAML_ANCHOR',
            message: 'YAML anchors are not allowed in skill frontmatter.',
            path: 'SKILL.md',
          });
        }
      }
    },
  });

  if (hasUnsafeYamlConstruct) {
    return {
      name: expectedDirName ?? '',
      description: '',
      body: parts.body,
      frontmatter,
      warnings,
      errors,
    };
  }

  if (!doc.contents || !isMap(doc.contents)) {
    errors.push({
      code: 'INVALID_FRONTMATTER_ROOT',
      message: 'SKILL.md frontmatter must be a flat YAML mapping.',
      path: 'SKILL.md',
    });
    return {
      name: expectedDirName ?? '',
      description: '',
      body: parts.body,
      frontmatter,
      warnings,
      errors,
    };
  }

  const seenKeys = new Set<string>();
  let rawName: unknown;
  let rawDescription: unknown;

  for (const item of doc.contents.items) {
    if (!isPair(item) || !isScalar(item.key) || typeof item.key.value !== 'string') {
      errors.push({
        code: 'INVALID_FRONTMATTER_KEY',
        message: 'Frontmatter keys must be plain strings.',
        path: 'SKILL.md',
      });
      continue;
    }
    const key = item.key.value;
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push({
        code: 'FORBIDDEN_FRONTMATTER_KEY',
        message: `Forbidden frontmatter key: ${key}`,
        path: 'SKILL.md',
      });
      continue;
    }
    if (seenKeys.has(key)) {
      errors.push({
        code: 'DUPLICATE_YAML_KEY',
        message: `Duplicate frontmatter key: ${key}`,
        path: 'SKILL.md',
      });
      continue;
    }
    seenKeys.add(key);

    const lowerKey = key.toLowerCase();
    if (TOOL_GRANT_KEYS.has(lowerKey)) {
      warnings.push({
        code: 'UNSUPPORTED_TOOL_GRANT',
        message: `Frontmatter field "${key}" grants no tool capabilities in Tilde.`,
        path: 'SKILL.md',
      });
      continue;
    }
    if (HOOK_KEYS.has(lowerKey)) {
      warnings.push({
        code: 'UNSUPPORTED_HOOK',
        message: `Frontmatter field "${key}" is ignored; hooks are not executed.`,
        path: 'SKILL.md',
      });
      continue;
    }
    if (SCRIPT_KEYS.has(lowerKey)) {
      warnings.push({
        code: 'UNSUPPORTED_SCRIPT',
        message: `Frontmatter field "${key}" is ignored; scripts are not executed.`,
        path: 'SKILL.md',
      });
      continue;
    }
    if (SCHEDULE_KEYS.has(lowerKey)) {
      warnings.push({
        code: 'UNSUPPORTED_SCHEDULE',
        message: `Frontmatter field "${key}" is ignored; skills cannot schedule themselves.`,
        path: 'SKILL.md',
      });
      continue;
    }

    if (key === 'name') {
      rawName = isScalar(item.value) ? item.value.value : { __nonScalar: true };
      continue;
    }
    if (key === 'description') {
      rawDescription = isScalar(item.value) ? item.value.value : { __nonScalar: true };
      continue;
    }

    if (!KNOWN_SAFE_METADATA_KEYS.has(lowerKey)) {
      warnings.push({
        code: 'UNSUPPORTED_FRONTMATTER_FIELD',
        message: `Frontmatter field "${key}" is ignored by Tilde.`,
        path: 'SKILL.md',
      });
      continue;
    }

    if (isScalar(item.value) && typeof item.value.value === 'string') {
      frontmatter[key] = item.value.value;
    } else if (isScalar(item.value) && item.value.value !== null && item.value.value !== undefined) {
      // Non-string scalar on optional metadata field: record only if string, otherwise warn
      warnings.push({
        code: 'UNSUPPORTED_FRONTMATTER_FIELD',
        message: `Non-string metadata field "${key}" is ignored.`,
        path: 'SKILL.md',
      });
    }
  }

  let name = '';
  if (typeof rawName !== 'string') {
    errors.push({
      code: 'INVALID_SKILL_NAME',
      message: 'Frontmatter "name" must be a plain string.',
      path: 'SKILL.md',
    });
  } else if (!isValidSkillName(rawName)) {
    errors.push({
      code: 'INVALID_SKILL_NAME',
      message:
        'Skill name must be 1–64 lowercase ASCII letters, digits, and single hyphens.',
      path: 'SKILL.md',
    });
  } else if (expectedDirName !== undefined && rawName !== expectedDirName) {
    errors.push({
      code: 'SKILL_NAME_MISMATCH',
      message: `Frontmatter name "${rawName}" does not match directory "${expectedDirName}".`,
      path: 'SKILL.md',
    });
  } else {
    name = rawName;
    frontmatter.name = name;
  }

  let description = '';
  if (typeof rawDescription !== 'string') {
    errors.push({
      code: 'INVALID_SKILL_DESCRIPTION',
      message: 'Frontmatter "description" must be a plain string.',
      path: 'SKILL.md',
    });
  } else {
    const trimmed = rawDescription.trim();
    if (trimmed.length === 0) {
      errors.push({
        code: 'INVALID_SKILL_DESCRIPTION',
        message: 'Frontmatter "description" must not be empty.',
        path: 'SKILL.md',
      });
    } else if (trimmed.length > MAX_SKILL_DESCRIPTION_LENGTH) {
      errors.push({
        code: 'INVALID_SKILL_DESCRIPTION',
        message: `Frontmatter "description" exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters.`,
        path: 'SKILL.md',
      });
    } else {
      description = trimmed;
      frontmatter.description = description;
    }
  }

  return {
    name: name || expectedDirName || '',
    description,
    body: parts.body,
    frontmatter,
    warnings,
    errors,
  };
}

function assertSafeDirStats(stats: Stats, expectedUid: number, label: string): void {
  if (stats.isSymbolicLink()) {
    throw new SkillFileError('SKILL_UNSAFE_PATH', `Refusing symlinked directory: ${label}`);
  }
  if (!stats.isDirectory()) {
    throw new SkillFileError('SKILL_UNSAFE_PATH', `Expected directory: ${label}`);
  }
  if (stats.uid !== expectedUid) {
    throw new SkillFileError(
      'SKILL_UNSAFE_PATH',
      `Directory owner UID ${stats.uid} does not match expected UID ${expectedUid}: ${label}`,
    );
  }
  if ((stats.mode & 0o022) !== 0) {
    throw new SkillFileError(
      'SKILL_UNSAFE_PATH',
      `Directory is group- or world-writable: ${label}`,
    );
  }
}

function assertSafeFileStats(
  stats: Stats,
  expectedUid: number,
  maxBytes: number,
  label: string,
): void {
  if (stats.isSymbolicLink()) {
    throw new SkillFileError('SKILL_UNSAFE_PATH', `Refusing symlinked file: ${label}`);
  }
  if (!stats.isFile()) {
    throw new SkillFileError('SKILL_UNSAFE_PATH', `Refusing non-regular file: ${label}`);
  }
  if (stats.uid !== expectedUid) {
    throw new SkillFileError(
      'SKILL_UNSAFE_PATH',
      `File owner UID ${stats.uid} does not match expected UID ${expectedUid}: ${label}`,
    );
  }
  if ((stats.mode & 0o022) !== 0) {
    throw new SkillFileError(
      'SKILL_UNSAFE_PATH',
      `File is group- or world-writable: ${label}`,
    );
  }
  if (stats.size > maxBytes) {
    throw new SkillFileError(
      'SKILL_INVALID',
      `File exceeds maximum allowed size (${maxBytes} bytes): ${label}`,
    );
  }
}

export async function readBoundedRegularFile(
  filePath: string,
  expectedUid: number,
  maxBytes: number,
  label: string,
  onFileRead?: SkillFileAccessHook,
): Promise<{ bytes: Buffer; text: string; stat: Stats }> {
  const parentDir = path.dirname(filePath);
  const parentBefore = await fs.lstat(parentDir);
  assertSafeDirStats(parentBefore, expectedUid, path.dirname(label));

  const preStat = await fs.lstat(filePath);
  assertSafeFileStats(preStat, expectedUid, maxBytes, label);

  const openFlags =
    fsConstants.constants.O_RDONLY |
    (fsConstants.constants.O_NOFOLLOW ?? 0) |
    (fsConstants.constants.O_NONBLOCK ?? 0);

  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(filePath, openFlags);
    const fdStat = await fh.stat();
    assertSafeFileStats(fdStat, expectedUid, maxBytes, label);
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new SkillFileError(
        'SKILL_CHANGED_DURING_READ',
        `File identity changed before read: ${label}`,
      );
    }

    onFileRead?.(filePath);

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(16_384, Math.max(1024, maxBytes + 1));
    const scratch = Buffer.allocUnsafe(chunkSize);

    while (true) {
      const remaining = maxBytes + 1 - total;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
      if (total > maxBytes) {
        throw new SkillFileError(
          'SKILL_INVALID',
          `File grew beyond maximum size (${maxBytes} bytes): ${label}`,
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }

    const postFdStat = await fh.stat();
    const postPathStat = await fs.lstat(filePath);
    const parentAfter = await fs.lstat(parentDir);

    if (
      parentAfter.dev !== parentBefore.dev ||
      parentAfter.ino !== parentBefore.ino
    ) {
      throw new SkillFileError(
        'SKILL_CHANGED_DURING_READ',
        `Parent directory changed while reading: ${label}`,
      );
    }
    if (
      postFdStat.dev !== fdStat.dev ||
      postFdStat.ino !== fdStat.ino ||
      postFdStat.size !== fdStat.size ||
      postFdStat.mtimeMs !== fdStat.mtimeMs ||
      postFdStat.ctimeMs !== fdStat.ctimeMs ||
      postPathStat.dev !== fdStat.dev ||
      postPathStat.ino !== fdStat.ino ||
      postPathStat.ctimeMs !== fdStat.ctimeMs
    ) {
      throw new SkillFileError(
        'SKILL_CHANGED_DURING_READ',
        `File changed while reading: ${label}`,
      );
    }

    const bytes = Buffer.concat(chunks, total);
    let text: string;
    try {
      text = decodeStrictUtf8(bytes);
    } catch {
      throw new SkillFileError(
        'SKILL_INVALID',
        `File is not valid UTF-8 text: ${label}`,
      );
    }

    return { bytes, text, stat: postFdStat };
  } catch (err) {
    if (err instanceof SkillFileError) {
      throw err;
    }
    const errno = err as NodeJS.ErrnoException;
    if (errno.code === 'ELOOP') {
      throw new SkillFileError('SKILL_UNSAFE_PATH', `Refusing symlinked file: ${label}`);
    }
    throw new SkillFileError(
      'SKILL_INVALID',
      `Unable to safely read ${label}: ${errno.message ?? String(err)}`,
    );
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

async function resolveScannedRoots(
  paths: RuntimePaths,
  externalRoots: readonly string[],
): Promise<ScannedRoot[]> {
  const roots: ScannedRoot[] = [
    {
      kind: 'tilde',
      rootPath: path.resolve(paths.skillsDir),
      sourceIdentity: 'tilde:skills',
      displayPrefix: 'tilde',
    },
  ];

  const seenCanonical = new Set<string>();
  try {
    seenCanonical.add(await fs.realpath(paths.skillsDir));
  } catch {
    seenCanonical.add(path.resolve(paths.skillsDir));
  }

  for (const rawRoot of externalRoots) {
    if (!rawRoot || !path.isAbsolute(rawRoot)) {
      continue;
    }
    const resolved = path.resolve(rawRoot);
    let canonical = resolved;
    try {
      canonical = await fs.realpath(resolved);
    } catch {
      // Keep resolved path for error reporting if root does not exist
    }
    if (seenCanonical.has(canonical)) {
      continue;
    }
    seenCanonical.add(canonical);
    const rootHash = sha256Hex(canonical).slice(0, 8);
    const baseLabel = path.basename(canonical).replace(/[^a-zA-Z0-9._-]/g, '_') || 'root';
    roots.push({
      kind: 'external',
      rootPath: resolved,
      sourceIdentity: `external:${canonical}`,
      displayPrefix: `external:${baseLabel}-${rootHash}`,
    });
  }

  return roots;
}

async function scanSingleSkillDir(
  root: ScannedRoot,
  dirName: string,
  expectedUid: number,
  onFileRead?: SkillFileAccessHook,
): Promise<ScannedSkillInternal> {
  const skillDirPath = path.join(root.rootPath, dirName);
  const id = computeSkillId(root.sourceIdentity, dirName);
  const source = `${root.displayPrefix}/${dirName}`;
  const errors: SkillError[] = [];
  const warnings: SkillWarning[] = [];

  const makeInvalid = (
    fallbackName = dirName,
    description = '',
    refs: SkillReferenceSummary[] = [],
  ): ScannedSkillInternal => ({
    sourceIdentity: root.sourceIdentity,
    skillDirPath,
    view: {
      id,
      digest: `invalid:${sha256Hex(`${root.sourceIdentity}\0${dirName}`).slice(0, 24)}`,
      name: fallbackName,
      description,
      source,
      sourceKind: root.kind,
      state: 'invalid',
      enabled: false,
      revision: '0',
      references: refs,
      warnings,
      errors,
    },
  });

  let skillDirBefore: Stats;
  try {
    skillDirBefore = await fs.lstat(skillDirPath);
    assertSafeDirStats(skillDirBefore, expectedUid, source);
  } catch (err) {
    errors.push({
      code: err instanceof SkillFileError ? err.code : 'SKILL_UNSAFE_PATH',
      message: err instanceof Error ? err.message : String(err),
      path: dirName,
    });
    return makeInvalid();
  }

  // Inspect top-level entries inside the skill directory
  let topEntries: fsConstants.Dirent[];
  try {
    topEntries = await fs.readdir(skillDirPath, { withFileTypes: true });
  } catch (err) {
    errors.push({
      code: 'SKILL_READ_ERROR',
      message: `Unable to read skill directory: ${err instanceof Error ? err.message : String(err)}`,
      path: dirName,
    });
    return makeInvalid();
  }
  topEntries.sort((a, b) => a.name.localeCompare(b.name));

  let fileCount = 0;
  let hasMain = false;
  let hasReferencesDir = false;

  for (const entry of topEntries) {
    const entryPath = path.join(skillDirPath, entry.name);
    let entryStat: Stats;
    try {
      entryStat = await fs.lstat(entryPath);
    } catch {
      errors.push({
        code: 'SKILL_READ_ERROR',
        message: `Unable to stat ${entry.name}`,
        path: entry.name,
      });
      continue;
    }

    if (entryStat.isSymbolicLink()) {
      errors.push({
        code: 'SKILL_UNSAFE_PATH',
        message: `Refusing symlink inside skill directory: ${entry.name}`,
        path: entry.name,
      });
      continue;
    }

    if (entry.name === 'SKILL.md') {
      hasMain = true;
      fileCount += 1;
      continue;
    }

    if (entry.name === 'references' && entryStat.isDirectory()) {
      hasReferencesDir = true;
      continue;
    }

    if (entry.name === 'scripts' && entryStat.isDirectory()) {
      warnings.push({
        code: 'UNSUPPORTED_SCRIPTS',
        message: 'Directory "scripts/" is not executed or loaded by Tilde.',
        path: 'scripts',
      });
      continue;
    }

    if (entry.name === 'hooks' && entryStat.isDirectory()) {
      warnings.push({
        code: 'UNSUPPORTED_HOOKS',
        message: 'Directory "hooks/" is not executed or loaded by Tilde.',
        path: 'hooks',
      });
      continue;
    }

    if (entryStat.isFile()) {
      fileCount += 1;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.sh' || ext === '.bash' || ext === '.py' || ext === '.js' || ext === '.mjs') {
        warnings.push({
          code: 'UNSUPPORTED_SCRIPTS',
          message: `Script file "${entry.name}" is ignored and never executed.`,
          path: entry.name,
        });
      }
    } else if (!entryStat.isDirectory()) {
      errors.push({
        code: 'SKILL_UNSAFE_PATH',
        message: `Refusing special file inside skill directory: ${entry.name}`,
        path: entry.name,
      });
    }
  }

  if (!hasMain) {
    errors.push({
      code: 'MISSING_SKILL_MD',
      message: 'Skill directory does not contain SKILL.md.',
      path: 'SKILL.md',
    });
  }

  if (errors.length > 0) {
    return makeInvalid();
  }

  // Read SKILL.md safely before reading references
  let mainRead: { bytes: Buffer; text: string; stat: Stats };
  try {
    mainRead = await readBoundedRegularFile(
      path.join(skillDirPath, 'SKILL.md'),
      expectedUid,
      MAX_SKILL_MAIN_BYTES,
      `${source}/SKILL.md`,
      onFileRead,
    );
  } catch (err) {
    errors.push({
      code: err instanceof SkillFileError ? err.code : 'SKILL_INVALID',
      message: err instanceof Error ? err.message : String(err),
      path: 'SKILL.md',
    });
    return makeInvalid();
  }

  const parsed = validateSkillDocument(mainRead.text, dirName);
  warnings.push(...parsed.warnings);
  errors.push(...parsed.errors);

  if (errors.length > 0) {
    return makeInvalid(parsed.name || dirName, parsed.description);
  }

  // Walk references/ if present
  const refFiles: Array<{ path: string; bytes: Buffer; text: string; digest: string }> = [];
  let totalRefBytes = 0;

  if (hasReferencesDir) {
    const walkReferences = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > MAX_SKILL_DEPTH) {
        errors.push({
          code: 'SKILL_DEPTH_EXCEEDED',
          message: `Skill directory exceeds maximum depth of ${MAX_SKILL_DEPTH}.`,
          path: relPrefix,
        });
        return;
      }

      let dirStat: Stats;
      try {
        dirStat = await fs.lstat(absDir);
        assertSafeDirStats(dirStat, expectedUid, `${source}/${relPrefix}`);
      } catch (err) {
        errors.push({
          code: err instanceof SkillFileError ? err.code : 'SKILL_UNSAFE_PATH',
          message: err instanceof Error ? err.message : String(err),
          path: relPrefix,
        });
        return;
      }

      const entries = await fs.readdir(absDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (entry.name === '.' || entry.name === '..' || entry.name.includes('\0')) {
          errors.push({
            code: 'SKILL_UNSAFE_PATH',
            message: `Invalid path component: ${entry.name}`,
            path: relPrefix,
          });
          return;
        }
        const childAbs = path.join(absDir, entry.name);
        const childRel = `${relPrefix}/${entry.name}`;
        let childStat: Stats;
        try {
          childStat = await fs.lstat(childAbs);
        } catch {
          errors.push({
            code: 'SKILL_READ_ERROR',
            message: `Unable to stat ${childRel}`,
            path: childRel,
          });
          return;
        }

        if (childStat.isSymbolicLink()) {
          errors.push({
            code: 'SKILL_UNSAFE_PATH',
            message: `Refusing symlinked reference: ${childRel}`,
            path: childRel,
          });
          return;
        }

        if (childStat.isDirectory()) {
          await walkReferences(childAbs, childRel, depth + 1);
          if (errors.length > 0) {
            return;
          }
          continue;
        }

        if (!childStat.isFile()) {
          errors.push({
            code: 'SKILL_UNSAFE_PATH',
            message: `Refusing non-regular reference file: ${childRel}`,
            path: childRel,
          });
          return;
        }

        fileCount += 1;
        if (fileCount > MAX_SKILL_FILES) {
          errors.push({
            code: 'SKILL_FILE_LIMIT_EXCEEDED',
            message: `Skill exceeds maximum of ${MAX_SKILL_FILES} files.`,
            path: childRel,
          });
          return;
        }

        if (childStat.uid !== expectedUid || (childStat.mode & 0o022) !== 0) {
          errors.push({
            code: 'SKILL_UNSAFE_PATH',
            message: `Unsafe ownership or writable permissions on ${childRel}`,
            path: childRel,
          });
          return;
        }

        const ext = path.posix.extname(entry.name).toLowerCase();
        if (!ALLOWED_REFERENCE_EXTS.has(ext)) {
          warnings.push({
            code: 'UNSUPPORTED_REFERENCE_TYPE',
            message: `Ignoring non-Markdown/text reference file: ${childRel}`,
            path: childRel,
          });
          continue;
        }

        if (!isSafeReferenceRelativePath(childRel)) {
          errors.push({
            code: 'SKILL_UNSAFE_PATH',
            message: `Unsafe reference path: ${childRel}`,
            path: childRel,
          });
          return;
        }

        const remainingBytes = MAX_SKILL_REFERENCES_BYTES - totalRefBytes;
        if (childStat.size > remainingBytes) {
          errors.push({
            code: 'SKILL_REFERENCES_TOO_LARGE',
            message: `Combined references exceed ${MAX_SKILL_REFERENCES_BYTES} bytes.`,
            path: childRel,
          });
          return;
        }

        try {
          const refRead = await readBoundedRegularFile(
            childAbs,
            expectedUid,
            remainingBytes,
            `${source}/${childRel}`,
            onFileRead,
          );
          totalRefBytes += refRead.bytes.byteLength;
          refFiles.push({
            path: childRel,
            bytes: refRead.bytes,
            text: refRead.text,
            digest: `sha256:${sha256Hex(refRead.bytes)}`,
          });
        } catch (err) {
          errors.push({
            code: err instanceof SkillFileError ? err.code : 'SKILL_INVALID',
            message: err instanceof Error ? err.message : String(err),
            path: childRel,
          });
          return;
        }
      }
    };

    await walkReferences(path.join(skillDirPath, 'references'), 'references', 1);
  }

  // Verify skill directory identity did not change while reading
  try {
    const skillDirAfter = await fs.lstat(skillDirPath);
    if (
      skillDirAfter.dev !== skillDirBefore.dev ||
      skillDirAfter.ino !== skillDirBefore.ino
    ) {
      errors.push({
        code: 'SKILL_CHANGED_DURING_READ',
        message: 'Skill directory changed while scanning.',
        path: dirName,
      });
    }
  } catch {
    errors.push({
      code: 'SKILL_CHANGED_DURING_READ',
      message: 'Skill directory disappeared while scanning.',
      path: dirName,
    });
  }

  if (errors.length > 0) {
    return makeInvalid(parsed.name, parsed.description);
  }

  refFiles.sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')),
  );

  const digest = computeSkillDigest(
    root.sourceIdentity,
    mainRead.bytes,
    refFiles.map((r) => ({ path: r.path, bytes: r.bytes })),
  );

  const refSummaries: SkillReferenceSummary[] = refFiles.map((r) => ({
    path: r.path,
    bytes: r.bytes.byteLength,
    digest: r.digest,
  }));

  const bundleRefs: SkillReferenceFile[] = refFiles.map((r) => ({
    path: r.path,
    bytes: r.bytes.byteLength,
    digest: r.digest,
    content: r.text,
  }));

  const ref: SkillRef = { id, digest };
  const view: SkillView = {
    id,
    digest,
    name: parsed.name,
    description: parsed.description,
    source,
    sourceKind: root.kind,
    state: 'disabled',
    enabled: false,
    revision: '0',
    references: refSummaries,
    warnings,
    errors: [],
  };

  const bundle: SkillBundle = {
    ref,
    name: parsed.name,
    description: parsed.description,
    source,
    sourceKind: root.kind,
    rawMarkdown: mainRead.text,
    body: parsed.body,
    frontmatter: parsed.frontmatter,
    references: bundleRefs,
    warnings,
  };

  return {
    view,
    bundle,
    sourceIdentity: root.sourceIdentity,
    skillDirPath,
  };
}

async function scanSkillsInternal(
  paths: RuntimePaths,
  externalRoots: readonly string[],
  options: ScanSkillsOptions = {},
): Promise<{ discovered: ScannedSkillInternal[]; rootWarnings: SkillWarning[] }> {
  const expectedUid = options.expectedUid ?? defaultUid();
  const roots = await resolveScannedRoots(paths, externalRoots);
  const discovered: ScannedSkillInternal[] = [];
  const rootWarnings: SkillWarning[] = [];

  for (const root of roots) {
    let rootStat: Stats;
    try {
      rootStat = await fs.lstat(root.rootPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      rootWarnings.push({
        code: 'UNSAFE_SKILL_ROOT',
        message: `Skill root "${root.displayPrefix}" could not be inspected.`,
        path: root.displayPrefix,
      });
      continue;
    }

    try {
      assertSafeDirStats(rootStat, expectedUid, root.displayPrefix);
    } catch (err) {
      rootWarnings.push({
        code: 'UNSAFE_SKILL_ROOT',
        message:
          err instanceof Error
            ? err.message
            : `Skill root "${root.displayPrefix}" has unsafe permissions or ownership.`,
        path: root.displayPrefix,
      });
      continue;
    }

    let entries: fsConstants.Dirent[];
    try {
      entries = await fs.readdir(root.rootPath, { withFileTypes: true });
    } catch {
      rootWarnings.push({
        code: 'UNSAFE_SKILL_ROOT',
        message: `Skill root "${root.displayPrefix}" could not be read.`,
        path: root.displayPrefix,
      });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const fullPath = path.join(root.rootPath, entry.name);
      let stat: Stats;
      try {
        stat = await fs.lstat(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || stat.isDirectory()) {
        const scanned = await scanSingleSkillDir(
          root,
          entry.name,
          expectedUid,
          options.onFileRead,
        );
        discovered.push(scanned);
      }
    }
  }

  // Detect duplicate names across roots (only valid skills with identical names, or colliding directory names)
  const byName = new Map<string, ScannedSkillInternal[]>();
  for (const item of discovered) {
    if (item.view.state === 'invalid') {
      continue;
    }
    const list = byName.get(item.view.name) ?? [];
    list.push(item);
    byName.set(item.view.name, list);
  }

  for (const [name, list] of byName.entries()) {
    if (list.length > 1) {
      for (const item of list) {
        item.view.state = 'conflict';
        item.view.errors.push({
          code: 'SKILL_NAME_CONFLICT',
          message: `Duplicate skill name "${name}" found across multiple roots.`,
          path: item.view.source,
        });
        item.bundle = undefined;
      }
    }
  }

  discovered.sort((a, b) => {
    const nameCmp = a.view.name.localeCompare(b.view.name);
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return a.view.source.localeCompare(b.view.source);
  });

  return { discovered, rootWarnings };
}

export async function scanSkillsWithWarnings(
  paths: RuntimePaths,
  externalRoots: readonly string[] = [],
  options: ScanSkillsOptions = {},
): Promise<{ items: SkillView[]; warnings: SkillWarning[] }> {
  const { discovered, rootWarnings } = await scanSkillsInternal(paths, externalRoots, options);
  return {
    items: discovered.map((item) => item.view),
    warnings: rootWarnings,
  };
}

export async function scanSkills(
  paths: RuntimePaths,
  externalRoots: readonly string[] = [],
  options: ScanSkillsOptions = {},
): Promise<SkillView[]> {
  const { discovered } = await scanSkillsInternal(paths, externalRoots, options);
  return discovered.map((item) => item.view);
}

export async function readSkill(
  ref: SkillRef,
  paths: RuntimePaths,
  externalRoots: readonly string[] = [],
  options: ScanSkillsOptions = {},
): Promise<SkillBundle> {
  if (!ref || typeof ref.id !== 'string' || typeof ref.digest !== 'string') {
    throw new SkillFileError('SKILL_INVALID', 'Skill reference requires id and digest.');
  }
  const { discovered } = await scanSkillsInternal(paths, externalRoots, options);
  const match = discovered.find((item) => item.view.id === ref.id);
  if (!match) {
    throw new SkillFileError('SKILL_NOT_FOUND', `Skill ${ref.id} was not found.`);
  }
  if (match.view.state === 'conflict') {
    throw new SkillFileError(
      'SKILL_CONFLICT',
      `Skill "${match.view.name}" is in conflict across multiple roots.`,
    );
  }
  if (match.view.state === 'invalid' || !match.bundle) {
    throw new SkillFileError(
      'SKILL_INVALID',
      `Skill "${match.view.name}" failed validation.`,
    );
  }
  if (match.view.digest !== ref.digest) {
    throw new SkillFileError(
      'SKILL_DIGEST_MISMATCH',
      `Skill "${match.view.name}" digest changed since approval or inspection.`,
    );
  }
  return match.bundle;
}

export async function readSkillForInspection(
  id: string,
  paths: RuntimePaths,
  externalRoots: readonly string[] = [],
  options: ScanSkillsOptions = {},
): Promise<{ view: SkillView; bundle?: SkillBundle }> {
  const { discovered } = await scanSkillsInternal(paths, externalRoots, options);
  const match = discovered.find((item) => item.view.id === id);
  if (!match) {
    throw new SkillFileError('SKILL_NOT_FOUND', `Skill ${id} was not found.`);
  }
  return { view: match.view, bundle: match.bundle };
}

export interface WriteSkillFileResult {
  id: string;
  digest: string;
  source: string;
  filePath: string;
}

const skillWriteQueues = new Map<string, Promise<unknown>>();

function serializeSkillWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = skillWriteQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  skillWriteQueues.set(key, tail);
  void tail.finally(() => {
    if (skillWriteQueues.get(key) === tail) {
      skillWriteQueues.delete(key);
    }
  });
  return next;
}

async function fsyncDirBestEffort(dirPath: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dirPath, 'r');
    await handle.sync();
  } catch {
    // Ignore on filesystems that do not support directory fsync.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface LocalSkillSnapshot {
  exists: boolean;
  content?: string;
  digest?: string;
}

/**
 * Safely inspects an existing local skill under `<skillsDir>/<name>` without creating directories.
 * Returns the full skill bundle digest (covering `SKILL.md` and all `references/`) when valid,
 * falling back to the `SKILL.md` digest only if the existing on-disk skill is currently invalid.
 */
export async function inspectLocalSkillSnapshot(
  paths: RuntimePaths,
  name: string,
  expectedUid: number = defaultUid(),
): Promise<LocalSkillSnapshot> {
  if (!isValidSkillName(name)) {
    return { exists: false };
  }
  const skillDir = path.join(paths.skillsDir, name);
  const targetPath = path.join(skillDir, 'SKILL.md');
  try {
    await fs.lstat(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false };
    }
    throw err;
  }

  const read = await readBoundedRegularFile(
    targetPath,
    expectedUid,
    MAX_SKILL_MAIN_BYTES,
    `tilde/${name}/SKILL.md`,
  );

  const root: ScannedRoot = {
    kind: 'tilde',
    rootPath: path.resolve(paths.skillsDir),
    sourceIdentity: 'tilde:skills',
    displayPrefix: 'tilde',
  };
  const scanned = await scanSingleSkillDir(root, name, expectedUid);
  const digest =
    scanned.view.state !== 'invalid'
      ? scanned.view.digest
      : `sha256:${sha256Hex(read.bytes)}`;

  return {
    exists: true,
    content: read.text,
    digest,
  };
}

/**
 * Atomically publishes a validated SKILL.md into `<configDir>/skills/<name>/SKILL.md`
 * with `0700` directories and `0600` file permissions.
 *
 * - Serializes concurrent writes per skill target path to prevent replacement TOCTOU races.
 * - New skills use strict `O_CREAT | O_EXCL` (`wx`) no-overwrite creation.
 * - Replacements re-verify `expectedExistingDigest` against the live on-disk bundle
 *   before staging a private temp file, fsyncing, and atomically renaming.
 */
export async function writeSkillFileAtomically(
  paths: RuntimePaths,
  name: string,
  content: string,
  options: {
    isReplacement: boolean;
    expectedExistingDigest?: string;
    expectedUid?: number;
  },
): Promise<WriteSkillFileResult> {
  if (!isValidSkillName(name)) {
    throw new SkillFileError('SKILL_INVALID', `Invalid skill name "${name}".`);
  }
  const lockKey = path.resolve(paths.skillsDir, name);
  return await serializeSkillWrite(lockKey, async () => {
    const expectedUid = options.expectedUid ?? defaultUid();
    const payload = Buffer.from(content, 'utf8');
    if (payload.byteLength > MAX_SKILL_MAIN_BYTES) {
      throw new SkillFileError(
        'SKILL_INVALID',
        `SKILL.md exceeds ${MAX_SKILL_MAIN_BYTES} bytes.`,
      );
    }

    const skillDir = path.join(paths.skillsDir, name);
    const targetPath = path.join(skillDir, 'SKILL.md');
    const sourceIdentity = 'tilde:skills';
    const id = computeSkillId(sourceIdentity, name);
    const source = `tilde/${name}`;

    if (!options.isReplacement) {
      await ensurePrivateDir(paths.configDir, expectedUid);
      await ensurePrivateDir(paths.skillsDir, expectedUid);
      await ensurePrivateDir(skillDir, expectedUid);
      let fh: fs.FileHandle | undefined;
      try {
        fh = await fs.open(targetPath, 'wx', 0o600);
        await fh.writeFile(payload);
        await fh.chmod(0o600);
        await fh.sync();
        await fh.close();
        fh = undefined;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new SkillFileError(
            'SKILL_CHANGED_DURING_READ',
            `Skill "${name}" already exists on disk; review replacement diff before saving.`,
          );
        }
        throw err;
      } finally {
        await fh?.close().catch(() => undefined);
      }
      await fsyncDirBestEffort(skillDir);
      await fsyncDirBestEffort(paths.skillsDir);
      const digest = computeSkillDigest(sourceIdentity, payload, []);
      return { id, digest, source, filePath: targetPath };
    }

    // Replacement path: verify target existence and full bundle digest BEFORE creating or touching directories.
    let existing: LocalSkillSnapshot;
    try {
      existing = await inspectLocalSkillSnapshot(paths, name, expectedUid);
    } catch (err) {
      throw new SkillFileError(
        'SKILL_CHANGED_DURING_READ',
        `Existing skill "${name}" changed or disappeared before replacement: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!existing.exists || !existing.digest) {
      throw new SkillFileError(
        'SKILL_CHANGED_DURING_READ',
        `Existing skill "${name}" disappeared before replacement; preview a fresh draft before saving.`,
      );
    }
    if (!options.expectedExistingDigest || existing.digest !== options.expectedExistingDigest) {
      throw new SkillFileError(
        'SKILL_CHANGED_DURING_READ',
        `Skill "${name}" was modified concurrently on disk; preview a fresh diff before replacing.`,
      );
    }

    await ensurePrivateDir(paths.configDir, expectedUid);
    await ensurePrivateDir(paths.skillsDir, expectedUid);
    await ensurePrivateDir(skillDir, expectedUid);

    const tmpPath = path.join(
      skillDir,
      `.SKILL.md.tmp-${process.pid}-${crypto.randomUUID()}`,
    );
    let fh: fs.FileHandle | undefined;
    try {
      fh = await fs.open(tmpPath, 'wx', 0o600);
      await fh.writeFile(payload);
      await fh.chmod(0o600);
      await fh.sync();
      await fh.close();
      fh = undefined;
      await fs.rename(tmpPath, targetPath);
    } catch (err) {
      await fh?.close().catch(() => undefined);
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    await fsyncDirBestEffort(skillDir);

    const scanned = await scanSkills(paths, [], { expectedUid });
    const updated = scanned.find((s) => s.id === id);
    const digest = updated?.digest ?? computeSkillDigest(sourceIdentity, payload, []);
    return { id, digest, source, filePath: targetPath };
  });
}

export async function validateExternalRootPath(
  rootPath: string,
  expectedUid: number = defaultUid(),
): Promise<string> {
  if (!rootPath || !path.isAbsolute(rootPath)) {
    throw new SkillFileError('SKILL_UNSAFE_PATH', 'External skill root must be an absolute path.');
  }
  const resolved = path.resolve(rootPath);
  let stat: Stats;
  try {
    stat = await fs.lstat(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const reason =
      code === 'ENOENT'
        ? 'External skill root does not exist.'
        : code === 'EACCES' || code === 'EPERM'
          ? 'External skill root is not accessible (permission denied).'
          : code === 'ENOTDIR'
            ? 'External skill root path is not a directory.'
            : 'External skill root is not accessible.';
    throw new SkillFileError('SKILL_UNSAFE_PATH', reason);
  }
  assertSafeDirStats(stat, expectedUid, 'external-root');
  return resolved;
}
