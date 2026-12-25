import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  acquireMaintenance,
  assertAvailable,
  UnsafePrivateDirError,
  type MaintenanceLease,
  type RuntimePaths,
} from '@tilde/protocol';
import {
  checkMaintenanceReadiness,
  type MaintenanceBlocker,
} from './execution-evidence.js';
import { PlanStore } from './plans.js';

export const SNAPSHOT_FORMAT_VERSION = 1;

export type SnapshotMode = 'backup' | 'rollback';

export interface SnapshotFileEntry {
  root: 'data' | 'config';
  relativePath: string;
  size: number;
  sha256: string;
  mode: number;
}

export interface SnapshotWebPolicySummary {
  mode: 'local' | 'proxy' | 'direct';
  bind: string;
  port: number;
  origin?: string;
  claimed: boolean;
}

export interface SnapshotManifest {
  formatVersion: 1;
  mode: SnapshotMode;
  sourceVersion: string;
  createdAt: string;
  machineId: string;
  uid: number;
  workspaceSchema?: number;
  webPolicySummary?: SnapshotWebPolicySummary;
  includesWebAccessState: boolean;
  files: SnapshotFileEntry[];
}

export interface CaptureSnapshotOptions {
  /** Maintenance operation ID if caller already holds the maintenance fence and writer locks. */
  maintenanceOperationId?: string;
  /** Override host boot ID for deterministic testing. */
  currentBootId?: string;
  /** Override source Tilde version recorded in manifest. */
  sourceVersion?: string;
  /** Optional check for active live submissions before stopping services. */
  checkActiveSubmissions?: () => Promise<number>;
}

export class SnapshotBusyError extends Error {
  readonly code = 'SNAPSHOT_BUSY';
  readonly blockingPlanId?: string;
  readonly blockers: readonly MaintenanceBlocker[];
  readonly activeSubmissions: number;

  constructor(
    message: string,
    details: {
      blockingPlanId?: string;
      blockers?: readonly MaintenanceBlocker[];
      activeSubmissions?: number;
    },
  ) {
    super(`SNAPSHOT_BUSY: ${message}`);
    this.name = 'SnapshotBusyError';
    this.blockingPlanId = details.blockingPlanId;
    this.blockers = details.blockers ?? [];
    this.activeSubmissions = details.activeSubmissions ?? 0;
  }
}

export class SnapshotTargetError extends Error {
  readonly code = 'SNAPSHOT_TARGET_INVALID';

  constructor(message: string) {
    super(`SNAPSHOT_TARGET_INVALID: ${message}`);
    this.name = 'SnapshotTargetError';
  }
}

export class SnapshotIntegrityError extends Error {
  readonly code = 'SNAPSHOT_INTEGRITY_FAILED';

  constructor(message: string) {
    super(`SNAPSHOT_INTEGRITY_FAILED: ${message}`);
    this.name = 'SnapshotIntegrityError';
  }
}

const ALLOWED_RUN_FILE_RE = /^[A-Za-z0-9._-]+\.(?:json|log|exit)$/;

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

export async function readMachineId(): Promise<string> {
  for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const raw = (await fs.readFile(candidate, 'utf8')).trim();
      if (raw.length > 0) {
        return raw;
      }
    } catch {
      // Try next source.
    }
  }
  return crypto
    .createHash('sha256')
    .update(`${os.hostname()}:${currentUid()}`)
    .digest('hex')
    .slice(0, 32);
}

async function readOwnPackageVersion(): Promise<string> {
  try {
    const raw = await fs.readFile(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fallback.
  }
  return '0.3.0';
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

async function assertSafeSourceFile(
  filePath: string,
  expectedUid: number,
): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  let stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked source file: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new UnsafePrivateDirError(`Refusing non-regular source file: ${filePath}`);
  }
  if (stats.uid !== expectedUid) {
    throw new UnsafePrivateDirError(
      `Source file owner UID ${stats.uid} does not match expected UID ${expectedUid}: ${filePath}`,
    );
  }
  return stats;
}

function checkpointAndVerifySqlite(dbPath: string, label: string): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Non-WAL database; quick_check still validates integrity.
    }
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
    if (check?.quick_check !== 'ok') {
      throw new SnapshotIntegrityError(`${label} failed SQLite PRAGMA quick_check`);
    }
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new SnapshotIntegrityError(`${label} is not a valid SQLite database: ${msg}`);
  } finally {
    db?.close();
  }
}

function readWebPolicySummarySafe(webAccessPath: string): SnapshotWebPolicySummary | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(webAccessPath, { readOnly: true });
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

async function readWorkspaceSchemaSafe(manifestPath: string): Promise<number | undefined> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as { expectedSchema?: unknown };
    if (typeof parsed.expectedSchema === 'number' && Number.isInteger(parsed.expectedSchema)) {
      return parsed.expectedSchema;
    }
  } catch {
    // Absent on 0.2.x roots.
  }
  return undefined;
}

async function copyFileNoFollow(
  srcPath: string,
  destPath: string,
  expectedUid: number,
): Promise<{ size: number; sha256: string }> {
  await fs.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const srcHandle = await fs.open(srcPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let buf: Buffer;
  try {
    const st = await srcHandle.stat();
    if (!st.isFile() || st.uid !== expectedUid) {
      throw new UnsafePrivateDirError(`Unsafe source file during copy: ${srcPath}`);
    }
    buf = await srcHandle.readFile();
  } finally {
    await srcHandle.close();
  }

  const destHandle = await fs.open(destPath, 'wx', 0o600);
  try {
    await destHandle.writeFile(buf);
    await destHandle.chmod(0o600);
    await destHandle.sync();
  } finally {
    await destHandle.close();
  }

  // Re-read staged file to verify exact size and SHA-256 digest before publishing.
  const verifyBuf = await fs.readFile(destPath);
  const srcDigest = crypto.createHash('sha256').update(buf).digest('hex');
  const dstDigest = crypto.createHash('sha256').update(verifyBuf).digest('hex');
  if (verifyBuf.length !== buf.length || srcDigest !== dstDigest) {
    throw new SnapshotIntegrityError(`Digest mismatch verifying staged copy of ${srcPath}`);
  }
  return { size: verifyBuf.length, sha256: dstDigest };
}

async function collectSkillsFiles(
  skillsRoot: string,
  relPrefix: string,
  expectedUid: number,
  out: Array<{ srcPath: string; relativePath: string }>,
): Promise<void> {
  let entries;
  try {
    const rootStats = await fs.lstat(skillsRoot);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory() || rootStats.uid !== expectedUid) {
      return;
    }
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.includes('..')) {
      continue;
    }
    const full = path.join(skillsRoot, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    const st = await fs.lstat(full);
    if (st.isSymbolicLink()) {
      throw new UnsafePrivateDirError(`Refusing symlink inside skills directory: ${full}`);
    }
    if (st.isDirectory()) {
      await collectSkillsFiles(full, rel, expectedUid, out);
    } else if (st.isFile()) {
      if (st.uid !== expectedUid) {
        throw new UnsafePrivateDirError(`Unsafe skill file owner UID ${st.uid}: ${full}`);
      }
      out.push({ srcPath: full, relativePath: rel });
    }
  }
}

/**
 * Captures a verified, private, same-machine offline snapshot (`backup` or `rollback`).
 *
 * - Refuses existing target destinations and unsafe symlinks.
 * - Checks plan execution readiness and active writers before stopping and again under exclusion.
 * - Flushes SQLite WALs and verifies `PRAGMA quick_check` on source and staged copies.
 * - `'backup'` omits web-access DB, marker, owner verifiers, sessions, locks, permits, executable
 *   scripts, and external Pi credentials.
 * - `'rollback'` includes paired `web-access.sqlite` and `web-access.json` for same-installation
 *   rollback only (never user exports).
 */
export async function captureSnapshot(
  paths: RuntimePaths,
  target: string,
  mode: SnapshotMode,
  options?: CaptureSnapshotOptions,
): Promise<SnapshotManifest> {
  if (mode !== 'backup' && mode !== 'rollback') {
    throw new RangeError(`Invalid snapshot mode: ${String(mode)}`);
  }
  if (!target || target.trim().length === 0) {
    throw new SnapshotTargetError('Snapshot target directory must be non-empty');
  }

  const resolvedTarget = path.resolve(target);
  const expectedUid = currentUid();

  // 1. Refuse existing target destination (including symlinks).
  const targetExists = await fs
    .lstat(resolvedTarget)
    .then(() => true)
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
  if (targetExists) {
    throw new SnapshotTargetError(`Refusing to overwrite existing destination: ${resolvedTarget}`);
  }

  // 2. Non-mutating pre-check BEFORE acquiring locks or stopping work.
  const planStore = new PlanStore(paths.runsDir);
  const preReadiness = await checkMaintenanceReadiness(planStore, {
    currentBootId: options?.currentBootId,
  });
  if (!preReadiness.ready) {
    const first = preReadiness.blockers[0]!;
    throw new SnapshotBusyError(
      `Cannot snapshot while plan ${first.planId} is unresolved (${first.reason})`,
      {
        blockingPlanId: first.planId,
        blockers: preReadiness.blockers,
      },
    );
  }
  if (options?.checkActiveSubmissions) {
    const activeCount = await options.checkActiveSubmissions();
    if (activeCount > 0) {
      throw new SnapshotBusyError(
        `Cannot snapshot while ${activeCount} active submission(s) are running`,
        { activeSubmissions: activeCount },
      );
    }
  }

  // 3. Ensure maintenance exclusion is held.
  let ownLease: MaintenanceLease | undefined;
  if (options?.maintenanceOperationId) {
    await assertAvailable(paths, { expectedOperationId: options.maintenanceOperationId });
  } else {
    ownLease = await acquireMaintenance(paths, { reason: `snapshot:${mode}`, phase: 'active' });
  }

  const parentDir = path.dirname(resolvedTarget);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  const stagingDir = path.join(
    parentDir,
    `.tilde-snapshot-${process.pid}-${crypto.randomUUID()}`,
  );

  try {
    // Re-check plan readiness under maintenance exclusion.
    const lockedReadiness = await checkMaintenanceReadiness(planStore, {
      currentBootId: options?.currentBootId,
    });
    if (!lockedReadiness.ready) {
      const first = lockedReadiness.blockers[0]!;
      throw new SnapshotBusyError(
        `Plan ${first.planId} requires attention under maintenance exclusion (${first.reason})`,
        {
          blockingPlanId: first.planId,
          blockers: lockedReadiness.blockers,
        },
      );
    }

    // 4. Flush SQLite WALs and verify source integrity before copying.
    const sqlitesToVerify: Array<{ filePath: string; label: string }> = [
      { filePath: paths.stateDbPath, label: 'state.sqlite' },
      { filePath: paths.workspaceDbPath, label: 'workspace.sqlite' },
      // Always verify web-access.sqlite when present so backup cannot silently drop non-local policy summary.
      { filePath: paths.webAccessPath, label: 'web-access.sqlite' },
    ];
    for (const item of sqlitesToVerify) {
      const st = await assertSafeSourceFile(item.filePath, expectedUid);
      if (st) {
        checkpointAndVerifySqlite(item.filePath, item.label);
      }
    }

    // 5. Build strict allowlist of files to stage.
    const allowlist: Array<{
      root: 'data' | 'config';
      relativePath: string;
      srcPath: string;
      isSqlite?: boolean;
    }> = [];

    const addIfPresent = async (
      root: 'data' | 'config',
      relativePath: string,
      srcPath: string,
      isSqlite = false,
    ): Promise<void> => {
      const st = await assertSafeSourceFile(srcPath, expectedUid);
      if (st) {
        allowlist.push({ root, relativePath, srcPath, isSqlite });
      }
    };

    await addIfPresent('data', 'state.sqlite', paths.stateDbPath, true);
    await addIfPresent('data', 'workspace.sqlite', paths.workspaceDbPath, true);
    await addIfPresent('data', 'memory.md', paths.memoryPath);

    // Retained non-executable plan evidence ONLY (excludes .sh, .ready, .claimed, .pid, .tmp).
    let runEntries: string[] = [];
    try {
      const runsStat = await fs.lstat(paths.runsDir);
      if (runsStat.isSymbolicLink()) {
        throw new UnsafePrivateDirError(`Refusing symlinked runs directory: ${paths.runsDir}`);
      }
      if (runsStat.isDirectory()) {
        runEntries = (await fs.readdir(paths.runsDir)).sort();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    for (const name of runEntries) {
      if (!ALLOWED_RUN_FILE_RE.test(name)) {
        continue;
      }
      await addIfPresent('data', `runs/${name}`, path.join(paths.runsDir, name));
    }

    await addIfPresent('config', 'config.json', paths.configPath);
    await addIfPresent('config', 'workspace-manifest.json', paths.workspaceManifestPath);

    // Tilde-owned local skills under <configDir>/skills (M4 compatibility).
    const skillFiles: Array<{ srcPath: string; relativePath: string }> = [];
    await collectSkillsFiles(paths.skillsDir, 'skills', expectedUid, skillFiles);
    for (const sf of skillFiles) {
      allowlist.push({ root: 'config', relativePath: sf.relativePath, srcPath: sf.srcPath });
    }

    // Rollback mode ONLY: include paired web-access.sqlite and web-access.json marker.
    const hasWebAccessDb = Boolean(await assertSafeSourceFile(paths.webAccessPath, expectedUid));
    const hasWebAccessMarker = Boolean(
      await assertSafeSourceFile(paths.webAccessMarkerPath, expectedUid),
    );
    if (mode === 'rollback') {
      if (hasWebAccessDb !== hasWebAccessMarker) {
        throw new SnapshotIntegrityError(
          'Incomplete web access state (web-access.sqlite and web-access.json must be paired)',
        );
      }
      if (hasWebAccessDb && hasWebAccessMarker) {
        await addIfPresent('data', 'web-access.sqlite', paths.webAccessPath, true);
        await addIfPresent('config', 'web-access.json', paths.webAccessMarkerPath);
      }
    }

    // 6. Stage into private 0700 directory and verify every copied file.
    await fs.mkdir(stagingDir, { mode: 0o700 });
    await fs.chmod(stagingDir, 0o700);

    const manifestFiles: SnapshotFileEntry[] = [];
    for (const item of allowlist) {
      const destPath = path.join(stagingDir, item.root, item.relativePath);
      let { size, sha256 } = await copyFileNoFollow(item.srcPath, destPath, expectedUid);
      if (item.isSqlite) {
        if (mode === 'backup' && item.root === 'data' && item.relativePath === 'workspace.sqlite') {
          // Strip host-local cron bindings from backups while preserving definitions and history.
          // Rollback snapshots preserve live bindings for same-installation recovery.
          const stagedDb = new DatabaseSync(destPath);
          try {
            const bindingsTable = stagedDb
              .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schedule_bindings'`)
              .get();
            if (bindingsTable) {
              stagedDb.exec('BEGIN IMMEDIATE; DELETE FROM schedule_bindings; COMMIT;');
            }
          } finally {
            stagedDb.close();
          }
          checkpointAndVerifySqlite(destPath, `staged ${item.relativePath}`);
          const strippedBuf = await fs.readFile(destPath);
          size = strippedBuf.length;
          sha256 = crypto.createHash('sha256').update(strippedBuf).digest('hex');
        } else {
          checkpointAndVerifySqlite(destPath, `staged ${item.relativePath}`);
        }
      }
      manifestFiles.push({
        root: item.root,
        relativePath: item.relativePath,
        size,
        sha256,
        mode: 0o600,
      });
    }

    let webPolicySummary: SnapshotWebPolicySummary | undefined;
    if (hasWebAccessDb) {
      webPolicySummary = readWebPolicySummarySafe(paths.webAccessPath);
      if (!webPolicySummary) {
        throw new SnapshotIntegrityError(
          'web-access.sqlite exists but its access policy could not be read; refusing fail-open backup',
        );
      }
    }
    const workspaceSchema = await readWorkspaceSchemaSafe(paths.workspaceManifestPath);
    const machineId = await readMachineId();
    const sourceVersion = options?.sourceVersion ?? (await readOwnPackageVersion());

    const manifest: SnapshotManifest = {
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      mode,
      sourceVersion,
      createdAt: new Date().toISOString(),
      machineId,
      uid: expectedUid,
      ...(workspaceSchema !== undefined ? { workspaceSchema } : {}),
      ...(webPolicySummary !== undefined ? { webPolicySummary } : {}),
      includesWebAccessState: mode === 'rollback' && hasWebAccessDb && hasWebAccessMarker,
      files: manifestFiles,
    };

    const manifestPath = path.join(stagingDir, 'manifest.json');
    const manifestHandle = await fs.open(manifestPath, 'wx', 0o600);
    try {
      await manifestHandle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      await manifestHandle.chmod(0o600);
      await manifestHandle.sync();
    } finally {
      await manifestHandle.close();
    }

    await fsyncDirBestEffort(stagingDir);
    await fs.rename(stagingDir, resolvedTarget);
    await fsyncDirBestEffort(parentDir);

    return manifest;
  } catch (err) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  } finally {
    await ownLease?.release().catch(() => undefined);
  }
}
