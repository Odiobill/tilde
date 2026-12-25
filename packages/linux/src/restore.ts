import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CURRENT_WORKSPACE_SCHEMA,
  acquireMaintenance,
  assertAvailable,
  ensurePrivateDir,
  type MaintenanceLease,
  type RuntimePaths,
} from '@tilde/protocol';
import { checkMaintenanceReadiness } from './execution-evidence.js';
import { PlanStore } from './plans.js';
import {
  readMachineId,
  SNAPSHOT_FORMAT_VERSION,
  SnapshotBusyError,
  type SnapshotFileEntry,
  type SnapshotManifest,
  type SnapshotMode,
  type SnapshotWebPolicySummary,
} from './snapshot.js';

export const RESTORE_JOURNAL_FILENAME = 'restore-journal.json';
export const WEB_RESTORE_PENDING_FILENAME = 'web-restore-pending.json';
export const LEGACY_PREFLIGHT_VERIFIED_FILENAME = 'legacy-preflight-verified.json';
export const SUPPORTED_WORKSPACE_SCHEMA = CURRENT_WORKSPACE_SCHEMA;

export type RestoreJournalPhase =
  | 'staging'
  | 'preserved'
  | 'switching_data'
  | 'switching_config'
  | 'reconciling'
  | 'committed';

export interface RestoreJournal {
  operationId: string;
  snapshotRoot: string;
  mode: SnapshotMode;
  phase: RestoreJournalPhase;
  dataStageDir: string;
  configStageDir: string;
  dataPrevDir: string;
  configPrevDir: string;
  dataManaged: string[];
  configManaged: string[];
  startedAt: string;
  updatedAt: string;
}

export interface WebRestorePendingRecord {
  requiresHostClaim: true;
  restoredAt: string;
  expectedPolicy?: SnapshotWebPolicySummary;
  priorPolicy?: SnapshotWebPolicySummary;
}

export interface CheckSnapshotOptions {
  expectedMachineId?: string;
  expectedUid?: number;
  maxWorkspaceSchema?: number;
}

export interface RestoreSnapshotOptions extends CheckSnapshotOptions {
  /** Maintenance operation ID if caller already holds the maintenance fence and writer locks. */
  maintenanceOperationId?: string;
  /** Override host boot ID for deterministic readiness verification. */
  currentBootId?: string;
  /** Crash boundary hooks for deterministic recovery testing. */
  onCrashAfterPreserve?: () => void | Promise<void>;
  onCrashBetweenDataAndConfig?: () => void | Promise<void>;
  onCrashBeforeCommit?: () => void | Promise<void>;
}

export interface RecoverInterruptedRestoreResult {
  recovered: boolean;
  action: 'none' | 'rolled_back' | 'completed_cleanup';
}

export class SnapshotValidationError extends Error {
  readonly code = 'SNAPSHOT_INVALID';

  constructor(message: string) {
    super(`SNAPSHOT_INVALID: ${message}`);
    this.name = 'SnapshotValidationError';
  }
}

export class RestoreInterruptedError extends Error {
  readonly code = 'RESTORE_INTERRUPTED';

  constructor(message: string) {
    super(`RESTORE_INTERRUPTED: ${message}`);
    this.name = 'RestoreInterruptedError';
  }
}

export class WebRestoreClaimRequiredError extends Error {
  readonly code = 'WEB_RESTORE_CLAIM_REQUIRED';

  constructor(message: string) {
    super(`WEB_RESTORE_CLAIM_REQUIRED: ${message}`);
    this.name = 'WebRestoreClaimRequiredError';
  }
}

const ALLOWED_RUN_FILE_RE = /^runs\/[A-Za-z0-9._-]+\.(?:json|log|exit)$/;
const FORBIDDEN_SUFFIXES = [
  '.sh',
  '.ready',
  '.claimed',
  '.pid',
  '.tmp',
  '.lock',
  '.sock',
  '-wal',
  '-shm',
  '-journal',
];
const FORBIDDEN_BASENAMES = new Set([
  'web.json',
  'auth.json',
  'maintenance.lock',
  RESTORE_JOURNAL_FILENAME,
  WEB_RESTORE_PENDING_FILENAME,
  LEGACY_PREFLIGHT_VERIFIED_FILENAME,
]);

const MANAGED_DATA_ENTRIES = [
  'state.sqlite',
  'state.sqlite-wal',
  'state.sqlite-shm',
  'state.sqlite-journal',
  'workspace.sqlite',
  'workspace.sqlite-wal',
  'workspace.sqlite-shm',
  'workspace.sqlite-journal',
  'memory.md',
  'runs',
  'web-access.sqlite',
  'web-access.sqlite-wal',
  'web-access.sqlite-shm',
  'web-access.sqlite-journal',
] as const;

const MANAGED_CONFIG_ENTRIES = [
  'config.json',
  'workspace-manifest.json',
  'skills',
  'web-access.json',
] as const;

const MANAGED_DATA_SET: ReadonlySet<string> = new Set(MANAGED_DATA_ENTRIES);
const MANAGED_CONFIG_SET: ReadonlySet<string> = new Set(MANAGED_CONFIG_ENTRIES);

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

export function restoreJournalPath(paths: RuntimePaths): string {
  return path.join(paths.configDir, RESTORE_JOURNAL_FILENAME);
}

export function webRestorePendingPath(paths: RuntimePaths): string {
  return path.join(paths.configDir, WEB_RESTORE_PENDING_FILENAME);
}

async function fsyncDirBestEffort(dirPath: string): Promise<void> {
  let handle;
  try {
    handle = await fs.open(dirPath, 'r');
    await handle.sync();
  } catch {
    // Ignore on filesystems that do not support directory fsync.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeAtomicJsonFile(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.chmod(0o600);
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await fs.unlink(tempPath).catch(() => undefined);
    throw err;
  }
  await handle.close();
  await fs.rename(tempPath, filePath);
  await fsyncDirBestEffort(dir);
}

function assertSafeRelativePath(relPath: string): string[] {
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.includes('\0') ||
    relPath.includes('\\') ||
    relPath.startsWith('/') ||
    relPath.endsWith('/')
  ) {
    throw new SnapshotValidationError(`Invalid relative path in manifest: ${String(relPath)}`);
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new SnapshotValidationError(`Path traversal or empty segment in manifest: ${relPath}`);
    }
  }
  return segments;
}

function isAllowedManifestEntry(
  root: 'data' | 'config',
  relPath: string,
  mode: SnapshotMode,
): boolean {
  const base = path.posix.basename(relPath);
  if (FORBIDDEN_BASENAMES.has(base)) {
    return false;
  }
  for (const suffix of FORBIDDEN_SUFFIXES) {
    if (base.endsWith(suffix)) {
      return false;
    }
  }

  if (root === 'data') {
    if (relPath === 'state.sqlite' || relPath === 'workspace.sqlite' || relPath === 'memory.md') {
      return true;
    }
    if (ALLOWED_RUN_FILE_RE.test(relPath)) {
      return true;
    }
    if (relPath === 'web-access.sqlite') {
      return mode === 'rollback';
    }
    return false;
  }

  // config root
  if (relPath === 'config.json' || relPath === 'workspace-manifest.json') {
    return true;
  }
  if (relPath.startsWith('skills/') && relPath.length > 'skills/'.length) {
    const segs = relPath.split('/');
    return segs.every((s) => !s.startsWith('.'));
  }
  if (relPath === 'web-access.json') {
    return mode === 'rollback';
  }
  return false;
}

function toImmutableSqliteUri(filePath: string): string {
  const encoded = path
    .resolve(filePath)
    .replace(/%/g, '%25')
    .replace(/\?/g, '%3F')
    .replace(/#/g, '%23');
  return `file:${encoded}?immutable=1`;
}

function verifySqliteReadOnly(filePath: string, label: string, immutable = true): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(immutable ? toImmutableSqliteUri(filePath) : filePath, { readOnly: true });
    db.exec('PRAGMA trusted_schema = OFF;');
    const row = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
    if (row?.quick_check !== 'ok') {
      throw new SnapshotValidationError(`${label} failed SQLite PRAGMA quick_check`);
    }
  } catch (err) {
    if (err instanceof SnapshotValidationError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new SnapshotValidationError(`${label} is not a valid SQLite database: ${msg}`);
  } finally {
    db?.close();
  }
}

function readWebPolicySummarySafe(
  webAccessPath: string,
  immutable = false,
): SnapshotWebPolicySummary | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(immutable ? toImmutableSqliteUri(webAccessPath) : webAccessPath, {
      readOnly: true,
    });
    const row = db.prepare('SELECT json FROM access WHERE id = 1').get() as
      | { json?: unknown }
      | undefined;
    if (!row || typeof row.json !== 'string') {
      return undefined;
    }
    const parsed = JSON.parse(row.json) as {
      policy?: { mode?: unknown; bind?: unknown; port?: unknown; origin?: unknown };
      owner?: unknown;
    };
    const policy = parsed.policy;
    if (
      !policy ||
      (policy.mode !== 'local' && policy.mode !== 'proxy' && policy.mode !== 'direct') ||
      typeof policy.bind !== 'string' ||
      typeof policy.port !== 'number'
    ) {
      return undefined;
    }
    return {
      mode: policy.mode,
      bind: policy.bind,
      port: policy.port,
      ...(typeof policy.origin === 'string' ? { origin: policy.origin } : {}),
      claimed: Boolean(parsed.owner),
    };
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

async function scanSubtreeFiles(
  dirPath: string,
  relPrefix: string,
  expectedUid: number,
  out: Set<string>,
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const rel = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
    const st = await fs.lstat(full);
    if (st.isSymbolicLink()) {
      throw new SnapshotValidationError(`Refusing symlink inside snapshot: ${rel}`);
    }
    if (st.uid !== expectedUid) {
      throw new SnapshotValidationError(
        `Snapshot entry owner UID ${st.uid} does not match expected UID ${expectedUid}: ${rel}`,
      );
    }
    if (st.isDirectory()) {
      await scanSubtreeFiles(full, rel, expectedUid, out);
    } else if (st.isFile()) {
      out.add(rel);
    } else {
      throw new SnapshotValidationError(`Refusing non-regular file inside snapshot: ${rel}`);
    }
  }
}

/**
 * Validates a snapshot directory completely without mutating either the snapshot or target paths.
 */
export async function checkSnapshot(
  root: string,
  _paths: RuntimePaths,
  options?: CheckSnapshotOptions,
): Promise<SnapshotManifest> {
  if (!root || root.trim().length === 0) {
    throw new SnapshotValidationError('Snapshot directory path must be non-empty');
  }

  const resolvedRoot = path.resolve(root);
  const expectedUid = options?.expectedUid ?? currentUid();
  const expectedMachineId = options?.expectedMachineId ?? (await readMachineId());
  const maxSchema = options?.maxWorkspaceSchema ?? SUPPORTED_WORKSPACE_SCHEMA;

  let rootStat;
  try {
    rootStat = await fs.lstat(resolvedRoot);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SnapshotValidationError(`Cannot access snapshot directory: ${msg}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SnapshotValidationError(`Snapshot root must be a regular directory: ${resolvedRoot}`);
  }
  if (rootStat.uid !== expectedUid) {
    throw new SnapshotValidationError(
      `Snapshot root owner UID ${rootStat.uid} does not match expected UID ${expectedUid}`,
    );
  }
  if ((rootStat.mode & 0o077) !== 0) {
    throw new SnapshotValidationError(
      `Snapshot root has unsafe permissions (${(rootStat.mode & 0o7777).toString(8)}); expected 0700`,
    );
  }

  const topEntries = await fs.readdir(resolvedRoot);
  for (const name of topEntries) {
    if (name !== 'manifest.json' && name !== 'data' && name !== 'config') {
      throw new SnapshotValidationError(`Unrecognized top-level snapshot entry: ${name}`);
    }
  }

  // Read and validate manifest.json without following symlinks.
  const manifestPath = path.join(resolvedRoot, 'manifest.json');
  let manifestRaw: string;
  try {
    const manifestStat = await fs.lstat(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new SnapshotValidationError('Snapshot manifest.json must be a regular non-symlink file');
    }
    if (manifestStat.uid !== expectedUid) {
      throw new SnapshotValidationError(
        `Snapshot manifest owner UID ${manifestStat.uid} does not match expected UID ${expectedUid}`,
      );
    }
    const handle = await fs.open(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      manifestRaw = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err instanceof SnapshotValidationError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new SnapshotValidationError(`Failed to read manifest.json: ${msg}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    throw new SnapshotValidationError('Snapshot manifest.json is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SnapshotValidationError('Snapshot manifest.json must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    throw new SnapshotValidationError(
      `Unsupported snapshot formatVersion: ${String(obj.formatVersion)}`,
    );
  }
  if (obj.mode !== 'backup' && obj.mode !== 'rollback') {
    throw new SnapshotValidationError(`Invalid snapshot mode: ${String(obj.mode)}`);
  }
  const mode: SnapshotMode = obj.mode;
  if (typeof obj.sourceVersion !== 'string' || obj.sourceVersion.length === 0) {
    throw new SnapshotValidationError('Missing snapshot sourceVersion');
  }
  if (typeof obj.createdAt !== 'string' || obj.createdAt.length === 0) {
    throw new SnapshotValidationError('Missing snapshot createdAt');
  }
  if (typeof obj.machineId !== 'string' || obj.machineId !== expectedMachineId) {
    throw new SnapshotValidationError(
      'Snapshot machineId does not match this machine (cross-machine restore is unsupported)',
    );
  }
  if (typeof obj.uid !== 'number' || !Number.isInteger(obj.uid) || obj.uid !== expectedUid) {
    throw new SnapshotValidationError(
      `Snapshot UID ${String(obj.uid)} does not match current user UID ${expectedUid}`,
    );
  }
  if (obj.workspaceSchema !== undefined) {
    if (
      typeof obj.workspaceSchema !== 'number' ||
      !Number.isInteger(obj.workspaceSchema) ||
      obj.workspaceSchema < 1 ||
      obj.workspaceSchema > maxSchema
    ) {
      throw new SnapshotValidationError(
        `Unsupported snapshot workspaceSchema ${String(obj.workspaceSchema)} (max supported: ${maxSchema})`,
      );
    }
  }
  if (typeof obj.includesWebAccessState !== 'boolean') {
    throw new SnapshotValidationError('Invalid includesWebAccessState flag in manifest');
  }
  if (mode === 'backup' && obj.includesWebAccessState) {
    throw new SnapshotValidationError('Backup snapshot must not include web access state');
  }
  if (!Array.isArray(obj.files)) {
    throw new SnapshotValidationError('Snapshot manifest files must be an array');
  }

  // Scan actual files on disk under data/ and config/ to detect extra/unrecognized files and symlinks.
  const actualFiles = new Set<string>();
  for (const sub of ['data', 'config'] as const) {
    const subPath = path.join(resolvedRoot, sub);
    let subStat;
    try {
      subStat = await fs.lstat(subPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
      throw new SnapshotValidationError(`Snapshot subdirectory ${sub} must be a regular directory`);
    }
    if (subStat.uid !== expectedUid) {
      throw new SnapshotValidationError(`Snapshot subdirectory ${sub} has wrong owner UID`);
    }
    await scanSubtreeFiles(subPath, sub, expectedUid, actualFiles);
  }

  const seenManifestKeys = new Set<string>();
  const validatedFiles: SnapshotFileEntry[] = [];
  let hasWebDb = false;
  let hasWebMarker = false;

  for (const rawEntry of obj.files) {
    if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
      throw new SnapshotValidationError('Invalid file entry in manifest');
    }
    const entry = rawEntry as Record<string, unknown>;
    if (entry.root !== 'data' && entry.root !== 'config') {
      throw new SnapshotValidationError(`Invalid entry root: ${String(entry.root)}`);
    }
    if (typeof entry.relativePath !== 'string') {
      throw new SnapshotValidationError('Invalid entry relativePath');
    }
    assertSafeRelativePath(entry.relativePath);
    if (!isAllowedManifestEntry(entry.root, entry.relativePath, mode)) {
      throw new SnapshotValidationError(
        `Disallowed or unrecognized snapshot entry: ${entry.root}/${entry.relativePath}`,
      );
    }
    if (
      typeof entry.size !== 'number' ||
      !Number.isInteger(entry.size) ||
      entry.size < 0
    ) {
      throw new SnapshotValidationError(`Invalid size for ${entry.root}/${entry.relativePath}`);
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new SnapshotValidationError(`Invalid sha256 for ${entry.root}/${entry.relativePath}`);
    }
    if (typeof entry.mode !== 'number' || !Number.isInteger(entry.mode)) {
      throw new SnapshotValidationError(`Invalid mode for ${entry.root}/${entry.relativePath}`);
    }

    const key = `${entry.root}/${entry.relativePath}`;
    if (seenManifestKeys.has(key)) {
      throw new SnapshotValidationError(`Duplicate manifest entry: ${key}`);
    }
    seenManifestKeys.add(key);

    if (entry.root === 'data' && entry.relativePath === 'web-access.sqlite') hasWebDb = true;
    if (entry.root === 'config' && entry.relativePath === 'web-access.json') hasWebMarker = true;

    const fullPath = path.resolve(resolvedRoot, entry.root, entry.relativePath);
    if (!fullPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new SnapshotValidationError(`Snapshot entry escapes root: ${key}`);
    }
    if (!actualFiles.has(key)) {
      throw new SnapshotValidationError(`Manifest entry missing from snapshot: ${key}`);
    }

    // Verify exact content size, SHA-256, and SQLite integrity.
    const handle = await fs.open(fullPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let buf: Buffer;
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.uid !== expectedUid) {
        throw new SnapshotValidationError(`Unsafe snapshot file: ${key}`);
      }
      if (st.size !== entry.size) {
        throw new SnapshotValidationError(
          `Size mismatch for ${key}: expected ${entry.size}, got ${st.size}`,
        );
      }
      buf = await handle.readFile();
    } finally {
      await handle.close();
    }

    const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
    if (buf.length !== entry.size || actualSha !== entry.sha256) {
      throw new SnapshotValidationError(`SHA-256 digest mismatch for ${key}`);
    }

    if (entry.relativePath.endsWith('.sqlite')) {
      verifySqliteReadOnly(fullPath, key);
    }

    validatedFiles.push({
      root: entry.root,
      relativePath: entry.relativePath,
      size: entry.size,
      sha256: entry.sha256,
      mode: entry.mode,
    });
  }

  // Reject any file present on disk that is not declared in manifest.json.
  for (const actual of actualFiles) {
    if (!seenManifestKeys.has(actual)) {
      throw new SnapshotValidationError(`Undeclared file found in snapshot: ${actual}`);
    }
  }

  if (mode === 'rollback') {
    if (hasWebDb !== hasWebMarker || hasWebDb !== obj.includesWebAccessState) {
      throw new SnapshotValidationError(
        'Rollback snapshot web access files are inconsistent with manifest',
      );
    }
  }

  return {
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    mode,
    sourceVersion: obj.sourceVersion,
    createdAt: obj.createdAt,
    machineId: obj.machineId,
    uid: obj.uid,
    ...(typeof obj.workspaceSchema === 'number' ? { workspaceSchema: obj.workspaceSchema } : {}),
    ...(obj.webPolicySummary !== undefined
      ? { webPolicySummary: obj.webPolicySummary as SnapshotWebPolicySummary }
      : {}),
    includesWebAccessState: obj.includesWebAccessState,
    files: validatedFiles,
  };
}

/**
 * Throws `RestoreInterruptedError` if an unfinished restore journal is present.
 * Callers (daemon, web gateway) must call this before opening writable stores.
 */
export async function assertRestoreNotPending(paths: RuntimePaths): Promise<void> {
  const jPath = restoreJournalPath(paths);
  try {
    await fs.lstat(jPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }
  throw new RestoreInterruptedError(
    `An interrupted restore journal exists at ${jPath}. Run 'tilde restore --recover' before starting Tilde.`,
  );
}

/**
 * Reads the pending post-restore web host-claim marker if present.
 */
export async function readWebRestorePending(
  paths: RuntimePaths,
): Promise<WebRestorePendingRecord | undefined> {
  const p = webRestorePendingPath(paths);
  let raw: string;
  try {
    const st = await fs.lstat(p);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new WebRestoreClaimRequiredError(`Unsafe web restore marker: ${p}`);
    }
    raw = await fs.readFile(p, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as WebRestorePendingRecord;
    if (parsed && parsed.requiresHostClaim === true) {
      return parsed;
    }
  } catch {
    // Corrupt marker fails closed as claim required.
  }
  return {
    requiresHostClaim: true,
    restoredAt: new Date(0).toISOString(),
  };
}

/**
 * Clears the pending post-restore web host-claim marker after explicit reconfiguration.
 */
export async function clearWebRestorePending(paths: RuntimePaths): Promise<void> {
  const p = webRestorePendingPath(paths);
  try {
    await fs.unlink(p);
    await fsyncDirBestEffort(paths.configDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

async function copyVerifiedFile(
  srcPath: string,
  destPath: string,
  expectedSha: string,
  expectedSize: number,
  expectedUid: number,
): Promise<void> {
  await fs.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const srcHandle = await fs.open(srcPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let buf: Buffer;
  try {
    const st = await srcHandle.stat();
    if (!st.isFile() || st.uid !== expectedUid) {
      throw new SnapshotValidationError(`Unsafe snapshot source file: ${srcPath}`);
    }
    buf = await srcHandle.readFile();
  } finally {
    await srcHandle.close();
  }

  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (buf.length !== expectedSize || sha !== expectedSha) {
    throw new SnapshotValidationError(`Snapshot file changed during staging: ${srcPath}`);
  }

  const destHandle = await fs.open(destPath, 'wx', 0o600);
  try {
    await destHandle.writeFile(buf);
    await destHandle.chmod(0o600);
    await destHandle.sync();
  } finally {
    await destHandle.close();
  }
}

async function moveEntryIfPresent(src: string, dest: string): Promise<boolean> {
  try {
    await fs.lstat(src);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  await fs.rename(src, dest);
  return true;
}

async function moveTopLevelChildren(srcDir: string, destDir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(srcDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }
  for (const name of entries) {
    await fs.rename(path.join(srcDir, name), path.join(destDir, name));
  }
}

function disableRestoredSkillApprovals(workspaceDbPath: string): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(workspaceDbPath);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    const approvalsTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_approvals'")
      .get() as { name?: string } | undefined;
    const rootsTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_roots'")
      .get() as { name?: string } | undefined;
    const contextTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_context'")
      .get() as { name?: string } | undefined;
    let hasSkillsContext = false;
    if (contextTable) {
      const cols = db.prepare('PRAGMA table_info(conversation_context)').all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      hasSkillsContext =
        colNames.has('skills_enabled') &&
        colNames.has('rev_seq') &&
        colNames.has('context_revision');
    }
    const schedulesTable = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schedules'`)
      .get();
    const scheduleBindingsTable = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schedule_bindings'`)
      .get();

    if (approvalsTable || rootsTable || hasSkillsContext || schedulesTable || scheduleBindingsTable) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (approvalsTable) {
          db.exec(`
            UPDATE skill_approvals
            SET enabled = 0,
                review_required = CASE
                  WHEN enabled = 1 OR approved_digest IS NOT NULL THEN 1
                  ELSE review_required
                END,
                approved_digest = NULL,
                rev_seq = rev_seq + 1,
                revision = 'skill:' || skill_id || ':' || (rev_seq + 1)
          `);
        }
        if (rootsTable) {
          db.exec('DELETE FROM skill_roots');
        }
        if (scheduleBindingsTable) {
          db.exec('DELETE FROM schedule_bindings');
        }
        if (schedulesTable) {
          const now = new Date().toISOString();
          const armedRows = db
            .prepare(`SELECT id, rev_seq FROM schedules WHERE status = 'armed'`)
            .all() as Array<{ id: string; rev_seq: number }>;
          const pauseStmt = db.prepare(
            `UPDATE schedules
             SET status = 'paused',
                 pause_reason = 'restored',
                 rev_seq = ?,
                 revision = ?,
                 updated_at = ?
             WHERE id = ?`,
          );
          for (const row of armedRows) {
            const nextSeq = row.rev_seq + 1;
            const nextRev = `sched:${row.id}:${nextSeq}:${crypto.randomBytes(4).toString('hex')}`;
            pauseStmt.run(nextSeq, nextRev, now, row.id);
          }
        }
        if (hasSkillsContext) {
          const now = new Date().toISOString();
          const rows = db
            .prepare(
              'SELECT conversation_id, rev_seq FROM conversation_context WHERE skills_enabled != 0',
            )
            .all() as Array<{ conversation_id: string; rev_seq: number }>;
          const updateStmt = db.prepare(
            `UPDATE conversation_context
             SET rev_seq = ?, context_revision = ?, updated_at = ?
             WHERE conversation_id = ?`,
          );
          for (const row of rows) {
            const nextSeq = row.rev_seq + 1;
            const nextRev = `ctx:${row.conversation_id}:${nextSeq}:${crypto.randomBytes(4).toString('hex')}`;
            updateStmt.run(nextSeq, nextRev, now, row.conversation_id);
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        if (db.isTransaction) {
          db.exec('ROLLBACK');
        }
        throw err;
      }
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore if database is not in WAL mode.
      }
    }
  } finally {
    db?.close();
  }
}

/**
 * Restores a verified snapshot across `dataDir` and `configDir` using per-filesystem staging,
 * separate preservation of previous state, fsynced phase journaling, and read-only reconciliation.
 *
 * - Never restores launch material (`.sh`, `.ready`, `.claimed`, `.pid`).
 * - Explicit `'backup'` restores invalidate old web sessions/access DB and write
 *   `web-restore-pending.json` whenever prior or backed-up web policy was non-local/claimed.
 */
export async function restoreSnapshot(
  root: string,
  paths: RuntimePaths,
  options?: RestoreSnapshotOptions,
): Promise<void> {
  await assertRestoreNotPending(paths);

  // 1. Pre-check snapshot without mutating anything.
  await checkSnapshot(root, paths, options);

  // 2. Ensure maintenance exclusion is held.
  let ownLease: MaintenanceLease | undefined;
  if (options?.maintenanceOperationId) {
    await assertAvailable(paths, { expectedOperationId: options.maintenanceOperationId });
  } else {
    ownLease = await acquireMaintenance(paths, { reason: 'restore', phase: 'active' });
  }

  const expectedUid = options?.expectedUid ?? currentUid();
  const opId = `${process.pid}-${crypto.randomUUID()}`;
  const dataStageDir = path.join(paths.dataDir, `.restore-stage-${opId}`);
  const configStageDir = path.join(paths.configDir, `.restore-stage-${opId}`);
  const dataPrevDir = path.join(paths.dataDir, `.restore-prev-${opId}`);
  const configPrevDir = path.join(paths.configDir, `.restore-prev-${opId}`);
  const jPath = restoreJournalPath(paths);

  let phase: RestoreJournalPhase = 'staging';
  let journalWritten = false;

  const persistJournal = async (nextPhase: RestoreJournalPhase, manifest: SnapshotManifest): Promise<void> => {
    phase = nextPhase;
    const journal: RestoreJournal = {
      operationId: opId,
      snapshotRoot: path.resolve(root),
      mode: manifest.mode,
      phase: nextPhase,
      dataStageDir,
      configStageDir,
      dataPrevDir,
      configPrevDir,
      dataManaged: [...MANAGED_DATA_ENTRIES],
      configManaged: [...MANAGED_CONFIG_ENTRIES],
      startedAt,
      updatedAt: new Date().toISOString(),
    };
    await writeAtomicJsonFile(jPath, journal);
    journalWritten = true;
  };

  const startedAt = new Date().toISOString();

  try {
    await assertRestoreNotPending(paths);

    // Check readiness of current installation under maintenance exclusion.
    const currentPlans = new PlanStore(paths.runsDir);
    const currentReadiness = await checkMaintenanceReadiness(currentPlans, {
      currentBootId: options?.currentBootId,
    });
    if (!currentReadiness.ready) {
      const first = currentReadiness.blockers[0]!;
      throw new SnapshotBusyError(
        `Cannot restore while current plan ${first.planId} is unresolved (${first.reason})`,
        {
          blockingPlanId: first.planId,
          blockers: currentReadiness.blockers,
        },
      );
    }

    // Repeat full checkSnapshot under lock before switching.
    const manifest = await checkSnapshot(root, paths, options);

    await ensurePrivateDir(paths.dataDir);
    await ensurePrivateDir(paths.configDir);

    const priorWebPolicy = readWebPolicySummarySafe(paths.webAccessPath);

    // 3. Stage per filesystem and journal 'staging'.
    await fs.mkdir(dataStageDir, { mode: 0o700 });
    await fs.mkdir(configStageDir, { mode: 0o700 });
    await fs.mkdir(dataPrevDir, { mode: 0o700 });
    await fs.mkdir(configPrevDir, { mode: 0o700 });
    await persistJournal('staging', manifest);

    const resolvedRoot = path.resolve(root);
    for (const entry of manifest.files) {
      const srcPath = path.join(resolvedRoot, entry.root, entry.relativePath);
      const destBase = entry.root === 'data' ? dataStageDir : configStageDir;
      const destPath = path.join(destBase, entry.relativePath);
      await copyVerifiedFile(srcPath, destPath, entry.sha256, entry.size, expectedUid);
      if (entry.relativePath.endsWith('.sqlite')) {
        verifySqliteReadOnly(destPath, `staged ${entry.root}/${entry.relativePath}`);
      }
    }

    // Reconcile staged plan evidence read-only BEFORE preserving or switching live roots.
    const stagedRunsDir = path.join(dataStageDir, 'runs');
    const stagedReadiness = await checkMaintenanceReadiness(new PlanStore(stagedRunsDir), {
      currentBootId: options?.currentBootId,
    });
    if (!stagedReadiness.ready) {
      const first = stagedReadiness.blockers[0]!;
      throw new SnapshotBusyError(
        `Snapshot plan ${first.planId} is unresolved (${first.reason})`,
        {
          blockingPlanId: first.planId,
          blockers: stagedReadiness.blockers,
        },
      );
    }

    await fsyncDirBestEffort(dataStageDir);
    await fsyncDirBestEffort(configStageDir);

    // 4. Preserve current state separately on each filesystem.
    for (const name of MANAGED_DATA_ENTRIES) {
      await moveEntryIfPresent(path.join(paths.dataDir, name), path.join(dataPrevDir, name));
    }
    for (const name of MANAGED_CONFIG_ENTRIES) {
      await moveEntryIfPresent(path.join(paths.configDir, name), path.join(configPrevDir, name));
    }
    await fsyncDirBestEffort(dataPrevDir);
    await fsyncDirBestEffort(configPrevDir);
    await fsyncDirBestEffort(paths.dataDir);
    await fsyncDirBestEffort(paths.configDir);

    await persistJournal('preserved', manifest);
    await options?.onCrashAfterPreserve?.();

    // 5. Switch dataDir.
    await persistJournal('switching_data', manifest);
    await moveTopLevelChildren(dataStageDir, paths.dataDir);
    await fsyncDirBestEffort(paths.dataDir);

    await options?.onCrashBetweenDataAndConfig?.();

    // 6. Switch configDir.
    await persistJournal('switching_config', manifest);
    await moveTopLevelChildren(configStageDir, paths.configDir);
    await fsyncDirBestEffort(paths.configDir);

    // 7. Reconcile restored SQLite stores read-only and enforce web claim gate for explicit backup restores.
    await persistJournal('reconciling', manifest);
    for (const dbPath of [paths.stateDbPath, paths.workspaceDbPath, paths.webAccessPath]) {
      const exists = await fs
        .lstat(dbPath)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        verifySqliteReadOnly(dbPath, `restored ${path.basename(dbPath)}`);
      }
    }

    if (manifest.mode === 'backup') {
      const wsExists = await fs
        .lstat(paths.workspaceDbPath)
        .then(() => true)
        .catch(() => false);
      if (wsExists) {
        disableRestoredSkillApprovals(paths.workspaceDbPath);
        verifySqliteReadOnly(paths.workspaceDbPath, 'restored workspace.sqlite', false);
      }
    }

    const requiresWebClaim =
      manifest.mode === 'backup' &&
      ((manifest.webPolicySummary !== undefined &&
        (manifest.webPolicySummary.mode !== 'local' || manifest.webPolicySummary.claimed)) ||
        (priorWebPolicy !== undefined &&
          (priorWebPolicy.mode !== 'local' || priorWebPolicy.claimed)));

    if (requiresWebClaim) {
      const pendingRecord: WebRestorePendingRecord = {
        requiresHostClaim: true,
        restoredAt: new Date().toISOString(),
        ...(manifest.webPolicySummary ? { expectedPolicy: manifest.webPolicySummary } : {}),
        ...(priorWebPolicy ? { priorPolicy: priorWebPolicy } : {}),
      };
      await writeAtomicJsonFile(webRestorePendingPath(paths), pendingRecord);
    }

    // If restoring a verified legacy 0.2.x snapshot (state.sqlite present, workspace-manifest.json absent),
    // record a private preflight-verified marker so `openWorkspace` allows clean v1 workspace creation on startup.
    const restoredStateExists = manifest.files.some(
      (f) => f.root === 'data' && f.relativePath === 'state.sqlite',
    );
    const restoredManifestExists = manifest.files.some(
      (f) => f.root === 'config' && f.relativePath === 'workspace-manifest.json',
    );
    if (restoredStateExists && !restoredManifestExists) {
      await writeAtomicJsonFile(path.join(paths.configDir, LEGACY_PREFLIGHT_VERIFIED_FILENAME), {
        verifiedAt: new Date().toISOString(),
        sourceVersion: manifest.sourceVersion,
        snapshotMode: manifest.mode,
      });
    }

    await options?.onCrashBeforeCommit?.();

    // 8. Commit and clean up staging, previous generation, and journal.
    await persistJournal('committed', manifest);
    await fs.rm(dataStageDir, { recursive: true, force: true });
    await fs.rm(configStageDir, { recursive: true, force: true });
    await fs.rm(dataPrevDir, { recursive: true, force: true });
    await fs.rm(configPrevDir, { recursive: true, force: true });
    await fs.unlink(jPath).catch(() => undefined);
    await fsyncDirBestEffort(paths.dataDir);
    await fsyncDirBestEffort(paths.configDir);
  } catch (err) {
    // If failure happened before we preserved/touched live roots, clean up cleanly.
    if (phase === 'staging') {
      await fs.rm(dataStageDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(configStageDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(dataPrevDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(configPrevDir, { recursive: true, force: true }).catch(() => undefined);
      if (journalWritten) {
        await fs.unlink(jPath).catch(() => undefined);
        await fsyncDirBestEffort(paths.configDir);
      }
    }
    throw err;
  } finally {
    await ownLease?.release().catch(() => undefined);
  }
}

function assertContainedDir(baseDir: string, candidate: string, label: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidate);
  if (!resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new RestoreInterruptedError(`Journal ${label} escapes root directory`);
  }
  return resolvedCandidate;
}

/**
 * Recovers an interrupted restore by rolling back both `dataDir` and `configDir` cleanly to the
 * preserved previous generation (or finishing cleanup if already committed).
 * If rollback cannot prove completeness, throws `RestoreInterruptedError` and leaves the
 * restore journal in place so normal startup remains fenced.
 */
export async function recoverInterruptedRestore(
  paths: RuntimePaths,
  options?: { maintenanceOperationId?: string },
): Promise<RecoverInterruptedRestoreResult> {
  const jPath = restoreJournalPath(paths);
  let raw: string;
  try {
    const st = await fs.lstat(jPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new RestoreInterruptedError(`Restore journal is not a regular file: ${jPath}`);
    }
    raw = await fs.readFile(jPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { recovered: false, action: 'none' };
    }
    throw err;
  }

  let journal: RestoreJournal;
  try {
    journal = JSON.parse(raw) as RestoreJournal;
  } catch {
    throw new RestoreInterruptedError('Restore journal is corrupt JSON; remaining fenced');
  }

  let ownLease: MaintenanceLease | undefined;
  if (options?.maintenanceOperationId) {
    await assertAvailable(paths, { expectedOperationId: options.maintenanceOperationId });
  } else {
    ownLease = await acquireMaintenance(paths, { reason: 'restore-recovery', phase: 'active' });
  }

  try {
    const dataStageDir = assertContainedDir(paths.dataDir, journal.dataStageDir, 'dataStageDir');
    const configStageDir = assertContainedDir(
      paths.configDir,
      journal.configStageDir,
      'configStageDir',
    );
    const dataPrevDir = assertContainedDir(paths.dataDir, journal.dataPrevDir, 'dataPrevDir');
    const configPrevDir = assertContainedDir(
      paths.configDir,
      journal.configPrevDir,
      'configPrevDir',
    );

    if (journal.phase === 'committed') {
      await fs.rm(dataStageDir, { recursive: true, force: true });
      await fs.rm(configStageDir, { recursive: true, force: true });
      await fs.rm(dataPrevDir, { recursive: true, force: true });
      await fs.rm(configPrevDir, { recursive: true, force: true });
      await fs.unlink(jPath);
      await fsyncDirBestEffort(paths.dataDir);
      await fsyncDirBestEffort(paths.configDir);
      return { recovered: true, action: 'completed_cleanup' };
    }

    if (journal.phase === 'staging') {
      await fs.rm(dataStageDir, { recursive: true, force: true });
      await fs.rm(configStageDir, { recursive: true, force: true });
      await fs.rm(dataPrevDir, { recursive: true, force: true });
      await fs.rm(configPrevDir, { recursive: true, force: true });
      await fs.unlink(jPath);
      await fsyncDirBestEffort(paths.dataDir);
      await fsyncDirBestEffort(paths.configDir);
      return { recovered: true, action: 'rolled_back' };
    }

    // Phases preserved / switching_data / switching_config / reconciling -> roll back BOTH roots
    // to dataPrevDir and configPrevDir. Both preservation directories must exist!
    for (const [label, dir] of [
      ['dataPrevDir', dataPrevDir],
      ['configPrevDir', configPrevDir],
    ] as const) {
      let st;
      try {
        st = await fs.lstat(dir);
      } catch {
        throw new RestoreInterruptedError(
          `Cannot roll back interrupted restore: ${label} is missing; remaining fenced`,
        );
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new RestoreInterruptedError(
          `Cannot roll back interrupted restore: ${label} is not a directory; remaining fenced`,
        );
      }
    }

    const managedData = Array.isArray(journal.dataManaged)
      ? journal.dataManaged
      : [...MANAGED_DATA_ENTRIES];
    const managedConfig = Array.isArray(journal.configManaged)
      ? journal.configManaged
      : [...MANAGED_CONFIG_ENTRIES];

    for (const name of managedData) {
      if (typeof name !== 'string' || !MANAGED_DATA_SET.has(name)) {
        throw new RestoreInterruptedError(
          `Restore journal contains disallowed dataManaged entry "${String(name)}"; remaining fenced`,
        );
      }
    }
    for (const name of managedConfig) {
      if (typeof name !== 'string' || !MANAGED_CONFIG_SET.has(name)) {
        throw new RestoreInterruptedError(
          `Restore journal contains disallowed configManaged entry "${String(name)}"; remaining fenced`,
        );
      }
    }

    for (const name of managedData) {
      await fs.rm(path.join(paths.dataDir, name), { recursive: true, force: true });
    }
    for (const name of managedConfig) {
      await fs.rm(path.join(paths.configDir, name), { recursive: true, force: true });
    }
    // Clear any uncommitted post-restore markers created during 'reconciling'.
    await fs.unlink(webRestorePendingPath(paths)).catch(() => undefined);
    await fs.unlink(path.join(paths.configDir, LEGACY_PREFLIGHT_VERIFIED_FILENAME)).catch(() => undefined);

    await moveTopLevelChildren(dataPrevDir, paths.dataDir);
    await moveTopLevelChildren(configPrevDir, paths.configDir);

    // Verify rolled-back SQLite databases (non-immutable so any WAL sidecars are validated too).
    for (const dbPath of [paths.stateDbPath, paths.workspaceDbPath, paths.webAccessPath]) {
      const exists = await fs
        .lstat(dbPath)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        try {
          verifySqliteReadOnly(dbPath, `rolled-back ${path.basename(dbPath)}`, false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new RestoreInterruptedError(
            `Rollback verification failed for ${path.basename(dbPath)}: ${msg}; remaining fenced`,
          );
        }
      }
    }

    await fs.rm(dataStageDir, { recursive: true, force: true });
    await fs.rm(configStageDir, { recursive: true, force: true });
    await fs.rm(dataPrevDir, { recursive: true, force: true });
    await fs.rm(configPrevDir, { recursive: true, force: true });
    await fs.unlink(jPath);
    await fsyncDirBestEffort(paths.dataDir);
    await fsyncDirBestEffort(paths.configDir);

    return { recovered: true, action: 'rolled_back' };
  } finally {
    await ownLease?.release().catch(() => undefined);
  }
}
