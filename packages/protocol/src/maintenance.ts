import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir, UnsafePrivateDirError, type RuntimePaths } from './paths.js';

export type MaintenancePhase =
  | 'acquiring'
  | 'draining'
  | 'active'
  | 'committing'
  | 'recovering';

export interface MaintenanceMarker {
  version: 1;
  operationId: string;
  reason: string;
  phase: MaintenancePhase;
  pid: number;
  starttime: string;
  bootId?: string;
  createdAt: string;
  updatedAt: string;
}

export type MaintenanceInspection =
  | { status: 'missing' }
  | { status: 'live'; marker: MaintenanceMarker }
  | {
      status: 'stale';
      marker?: MaintenanceMarker;
      corrupt?: boolean;
      reason: 'corrupt' | 'boot_changed' | 'pid_exited' | 'pid_reused';
    };

export interface MaintenanceLease {
  readonly operationId: string;
  readonly lockPath: string;
  readonly phase: MaintenancePhase;
  setPhase(phase: MaintenancePhase): Promise<void>;
  release(): Promise<void>;
}

export interface AcquireMaintenanceOptions {
  reason?: string;
  operationId?: string;
  phase?: MaintenancePhase;
  recoverStalePreMutation?: boolean;
  /** Atomically take over a dead upgrader only for its matching journal. */
  recoverInterruptedUpgrade?: boolean;
}

export interface AssertAvailableOptions {
  expectedOperationId?: string;
}

export interface RecoverMaintenanceOptions {
  allowDirtyPhase?: boolean;
}

export interface MaintenanceRecoveryResult {
  recovered: boolean;
  previous?: MaintenanceMarker;
  corrupt?: boolean;
}

export class MaintenanceError extends Error {
  readonly code = 'MAINTENANCE';
  readonly operationId?: string;
  readonly phase?: MaintenancePhase;
  readonly pid?: number;
  readonly stale: boolean;

  constructor(
    message: string,
    details?: {
      operationId?: string;
      phase?: MaintenancePhase;
      pid?: number;
      stale?: boolean;
    },
  ) {
    super(message);
    this.name = 'MaintenanceError';
    this.operationId = details?.operationId;
    this.phase = details?.phase;
    this.pid = details?.pid;
    this.stale = details?.stale ?? false;
  }
}

export function isMaintenanceError(err: unknown): err is MaintenanceError {
  return (
    err instanceof MaintenanceError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === 'MAINTENANCE')
  );
}

const VALID_PHASES = new Set<MaintenancePhase>([
  'acquiring',
  'draining',
  'active',
  'committing',
  'recovering',
]);

const MUTATING_PHASES = new Set<MaintenancePhase>(['active', 'committing', 'recovering']);

const MAX_MARKER_BYTES = 16 * 1024;

function expectedUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

/**
 * Parses `/proc/<pid>/stat` field 22 (`starttime`), returning `undefined` for zombie processes.
 */
function parseProcStatStarttime(statText: string): string | undefined {
  const closeParenIdx = statText.lastIndexOf(')');
  if (closeParenIdx < 0) {
    return undefined;
  }
  const remainder = statText.slice(closeParenIdx + 1).trim();
  if (remainder.length === 0) {
    return undefined;
  }
  const fields = remainder.split(/\s+/);
  // Field 3 (state): 'Z' indicates a zombie (exited) process.
  if (fields[0] === 'Z') {
    return undefined;
  }
  // Field 3 is index 0, so field 22 (`starttime`) is index 19.
  const starttime = fields[19];
  return starttime && starttime.length > 0 ? starttime : undefined;
}

async function readProcessStarttime(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    const statText = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return parseProcStatStarttime(statText);
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readCurrentBootId(): Promise<string | undefined> {
  try {
    const raw = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function parseMarker(raw: string): MaintenanceMarker | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.version !== 1 ||
    typeof rec.operationId !== 'string' ||
    rec.operationId.length === 0 ||
    typeof rec.reason !== 'string' ||
    typeof rec.phase !== 'string' ||
    !VALID_PHASES.has(rec.phase as MaintenancePhase) ||
    typeof rec.pid !== 'number' ||
    !Number.isInteger(rec.pid) ||
    rec.pid <= 0 ||
    typeof rec.starttime !== 'string' ||
    rec.starttime.length === 0 ||
    typeof rec.createdAt !== 'string' ||
    typeof rec.updatedAt !== 'string'
  ) {
    return undefined;
  }
  if (rec.bootId !== undefined && typeof rec.bootId !== 'string') {
    return undefined;
  }
  return {
    version: 1,
    operationId: rec.operationId,
    reason: rec.reason,
    phase: rec.phase as MaintenancePhase,
    pid: rec.pid,
    starttime: rec.starttime,
    ...(rec.bootId !== undefined ? { bootId: rec.bootId } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

async function unlinkIfExists(filePath: string): Promise<void> {
  await fs.unlink(filePath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  });
}

async function fsyncDirBestEffort(dirPath: string): Promise<void> {
  let handle;
  try {
    handle = await fs.open(dirPath, 'r');
    await handle.sync();
  } catch {
    // Some filesystems do not support fsync on directories.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function tryCreateExclusive(targetPath: string, content: string): Promise<boolean> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }

    try {
      await fs.link(tmpPath, targetPath);
      await fsyncDirBestEffort(path.dirname(targetPath));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      if (code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
        let direct;
        try {
          direct = await fs.open(targetPath, 'wx', 0o600);
        } catch (openErr) {
          if ((openErr as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
          }
          throw openErr;
        }
        try {
          await direct.writeFile(content, 'utf8');
          await direct.chmod(0o600);
          await direct.sync();
          await fsyncDirBestEffort(path.dirname(targetPath));
          return true;
        } catch (writeErr) {
          await unlinkIfExists(targetPath).catch(() => undefined);
          throw writeErr;
        } finally {
          await direct.close().catch(() => undefined);
        }
      }
      throw err;
    }
  } finally {
    await unlinkIfExists(tmpPath).catch(() => undefined);
  }
}

async function atomicReplace(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, targetPath);
    await fsyncDirBestEffort(path.dirname(targetPath));
  } catch (err) {
    await unlinkIfExists(tmpPath).catch(() => undefined);
    throw err;
  }
}

export interface InspectMaintenanceOptions {
  isProcessAlive?: (pid: number) => boolean;
  readProcessStarttime?: (pid: number) => Promise<string | undefined>;
}

async function inspectMaintenanceFile(
  filePath: string,
  options?: InspectMaintenanceOptions,
): Promise<MaintenanceInspection> {
  let stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing' };
    }
    throw err;
  }

  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked maintenance lock: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new UnsafePrivateDirError(`Maintenance lock path is not a regular file: ${filePath}`);
  }
  if (stats.uid !== expectedUid()) {
    throw new UnsafePrivateDirError(
      `Maintenance lock owner UID ${stats.uid} does not match expected UID ${expectedUid()}: ${filePath}`,
    );
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(
      `Maintenance lock has unsafe permissions (${(stats.mode & 0o777).toString(8).padStart(4, '0')}): ${filePath}`,
      'permissions',
    );
  }
  if (stats.size > MAX_MARKER_BYTES) {
    return { status: 'stale', corrupt: true, reason: 'corrupt' };
  }

  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing' };
    }
    throw err;
  }

  const marker = parseMarker(raw);
  if (!marker) {
    return { status: 'stale', corrupt: true, reason: 'corrupt' };
  }

  const currentBootId = await readCurrentBootId();
  if (marker.bootId && currentBootId && marker.bootId !== currentBootId) {
    return { status: 'stale', marker, reason: 'boot_changed' };
  }

  const checkAlive = options?.isProcessAlive ?? isProcessAlive;
  const readStart = options?.readProcessStarttime ?? readProcessStarttime;

  if (!checkAlive(marker.pid)) {
    return { status: 'stale', marker, reason: 'pid_exited' };
  }

  const currentStarttime = await readStart(marker.pid);
  if (currentStarttime === undefined) {
    // Re-check liveness: if the PID is still alive (e.g., restricted /proc or EPERM),
    // fail closed as live rather than misclassifying as stale.
    if (checkAlive(marker.pid)) {
      return { status: 'live', marker };
    }
    return { status: 'stale', marker, reason: 'pid_exited' };
  }
  if (currentStarttime === marker.starttime) {
    // Live owner confirmed by PID + kernel starttime (never broken by age).
    return { status: 'live', marker };
  }

  return { status: 'stale', marker, reason: 'pid_reused' };
}

/**
 * Inspects the persistent data-root maintenance marker without mutating it.
 */
export async function readMaintenanceMarker(
  paths: RuntimePaths,
  options?: InspectMaintenanceOptions,
): Promise<MaintenanceInspection> {
  return await inspectMaintenanceFile(paths.maintenancePath, options);
}

/**
 * Asserts that no live or unrecovered maintenance fence blocks ordinary startup or writers.
 * Pass `expectedOperationId` only when the current live maintenance owner acquires a writer lock.
 */
export async function assertAvailable(
  paths: RuntimePaths,
  options?: AssertAvailableOptions,
): Promise<void> {
  const inspection = await inspectMaintenanceFile(paths.maintenancePath);
  if (inspection.status === 'missing') {
    return;
  }

  if (inspection.status === 'live') {
    const { marker } = inspection;
    if (
      options?.expectedOperationId &&
      marker.operationId === options.expectedOperationId &&
      marker.pid === process.pid
    ) {
      const selfStarttime = await readProcessStarttime(process.pid);
      if (selfStarttime !== undefined && selfStarttime === marker.starttime) {
        return;
      }
    }
    throw new MaintenanceError(
      `Tilde is unavailable during maintenance (${marker.reason}, phase ${marker.phase}, pid ${marker.pid}, operation ${marker.operationId})`,
      {
        operationId: marker.operationId,
        phase: marker.phase,
        pid: marker.pid,
        stale: false,
      },
    );
  }

  const detail = inspection.marker
    ? `interrupted maintenance (${inspection.marker.reason}, phase ${inspection.marker.phase}, operation ${inspection.marker.operationId})`
    : 'corrupted maintenance marker';
  throw new MaintenanceError(
    `Tilde is fenced by a stale ${detail}; run explicit maintenance recovery before starting`,
    {
      operationId: inspection.marker?.operationId,
      phase: inspection.marker?.phase,
      pid: inspection.marker?.pid,
      stale: true,
    },
  );
}

async function acquireReapGuard(reapPath: string): Promise<() => Promise<void>> {
  const starttime = await readProcessStarttime(process.pid);
  if (!starttime) {
    throw new Error('Cannot determine process starttime for maintenance recovery');
  }
  const now = new Date().toISOString();
  const payload = JSON.stringify({
    version: 1,
    operationId: `reap-${randomUUID()}`,
    reason: 'maintenance-recovery',
    phase: 'recovering',
    pid: process.pid,
    starttime,
    bootId: await readCurrentBootId(),
    createdAt: now,
    updatedAt: now,
  } satisfies MaintenanceMarker);

  if (!(await tryCreateExclusive(reapPath, payload))) {
    const existing = await inspectMaintenanceFile(reapPath);
    if (existing.status === 'live') {
      throw new MaintenanceError(
        `Another maintenance recovery is already active (pid ${existing.marker.pid})`,
        {
          operationId: existing.marker.operationId,
          phase: existing.marker.phase,
          pid: existing.marker.pid,
          stale: false,
        },
      );
    }
    if (existing.status === 'stale') {
      await unlinkIfExists(reapPath);
    }
    if (!(await tryCreateExclusive(reapPath, payload))) {
      throw new MaintenanceError('Concurrent maintenance recovery in progress', { stale: false });
    }
  }

  return async () => {
    await unlinkIfExists(reapPath).catch(() => undefined);
  };
}

/**
 * Explicitly recovers a stale maintenance fence left behind by an exited process.
 * Never breaks a live maintenance lock. Crashed mutating phases (`active`, `committing`,
 * `recovering`) or corrupt markers require `{ allowDirtyPhase: true }`.
 */
export async function recoverStaleMaintenance(
  paths: RuntimePaths,
  options?: RecoverMaintenanceOptions,
): Promise<MaintenanceRecoveryResult> {
  const initial = await inspectMaintenanceFile(paths.maintenancePath);
  if (initial.status === 'missing') {
    return { recovered: false };
  }
  if (initial.status === 'live') {
    throw new MaintenanceError(
      `Cannot recover active maintenance lock held by live pid ${initial.marker.pid} (operation ${initial.marker.operationId})`,
      {
        operationId: initial.marker.operationId,
        phase: initial.marker.phase,
        pid: initial.marker.pid,
        stale: false,
      },
    );
  }

  await ensurePrivateDir(paths.dataDir);
  const reapPath = `${paths.maintenancePath}.reap`;
  const releaseReap = await acquireReapGuard(reapPath);
  try {
    const current = await inspectMaintenanceFile(paths.maintenancePath);
    if (current.status === 'missing') {
      return { recovered: false };
    }
    if (current.status === 'live') {
      throw new MaintenanceError(
        `Cannot recover active maintenance lock held by live pid ${current.marker.pid} (operation ${current.marker.operationId})`,
        {
          operationId: current.marker.operationId,
          phase: current.marker.phase,
          pid: current.marker.pid,
          stale: false,
        },
      );
    }

    const isDirty =
      current.corrupt === true ||
      !current.marker ||
      MUTATING_PHASES.has(current.marker.phase);
    if (isDirty && current.marker &&
        (current.marker.reason === 'upgrade' || current.marker.reason === 'upgrade-recovery')) {
      throw new MaintenanceError('Interrupted upgrade requires scripts/recover.mjs --recover --prefix with its matching journal.', {
        operationId: current.marker.operationId, phase: current.marker.phase, stale: true,
      });
    }
    if (isDirty && !options?.allowDirtyPhase) {
      throw new MaintenanceError(
        current.marker
          ? `Interrupted maintenance operation ${current.marker.operationId} stopped during mutating phase "${current.marker.phase}"; explicit dirty-phase recovery is required`
          : 'Corrupted maintenance marker requires explicit dirty-phase recovery',
        {
          operationId: current.marker?.operationId,
          phase: current.marker?.phase,
          pid: current.marker?.pid,
          stale: true,
        },
      );
    }

    await unlinkIfExists(paths.maintenancePath);
    await fsyncDirBestEffort(path.dirname(paths.maintenancePath));
    return {
      recovered: true,
      ...(current.marker ? { previous: current.marker } : {}),
      ...(current.corrupt ? { corrupt: true } : {}),
    };
  } finally {
    await releaseReap();
  }
}

/**
 * Acquires the persistent data-root maintenance fence (`paths.maintenancePath`).
 * Blocks ordinary daemon/web startup across all runtime directories sharing `paths.dataDir`.
 */
export async function acquireMaintenance(
  paths: RuntimePaths,
  options?: AcquireMaintenanceOptions,
): Promise<MaintenanceLease> {
  await ensurePrivateDir(paths.dataDir);
  const starttime = await readProcessStarttime(process.pid);
  if (!starttime) {
    throw new Error('Cannot determine process starttime for maintenance lock');
  }
  const bootId = await readCurrentBootId();
  const operationId = options?.operationId ?? randomUUID();
  const reason = options?.reason ?? 'maintenance';
  let currentPhase: MaintenancePhase = options?.phase ?? 'draining';
  const createdAt = new Date().toISOString();

  const buildMarker = (phase: MaintenancePhase, updatedAt: string): MaintenanceMarker => ({
    version: 1,
    operationId,
    reason,
    phase,
    pid: process.pid,
    starttime,
    ...(bootId !== undefined ? { bootId } : {}),
    createdAt,
    updatedAt,
  });

  const lockPath = paths.maintenancePath;
  const initialContent = JSON.stringify(buildMarker(currentPhase, createdAt));

  let created = await tryCreateExclusive(lockPath, initialContent);
  if (!created) {
    const existing = await inspectMaintenanceFile(lockPath);
    if (options?.recoverInterruptedUpgrade && reason === 'upgrade-recovery' &&
        currentPhase === 'recovering' && existing.status === 'stale') {
      const releaseReap = await acquireReapGuard(`${lockPath}.reap`);
      try {
        const current = await inspectMaintenanceFile(lockPath);
        if (current.status === 'stale' && current.marker?.operationId === operationId &&
            (current.marker.reason === 'upgrade' || current.marker.reason === 'upgrade-recovery')) {
          await atomicReplace(lockPath, initialContent);
          created = true;
        }
      } finally {
        await releaseReap();
      }
    }
    if (
      options?.recoverStalePreMutation &&
      existing.status === 'stale' &&
      existing.marker &&
      !MUTATING_PHASES.has(existing.marker.phase)
    ) {
      await recoverStaleMaintenance(paths);
      created = await tryCreateExclusive(lockPath, initialContent);
    }
  }

  if (!created) {
    const existing = await inspectMaintenanceFile(lockPath);
    if (existing.status === 'live') {
      throw new MaintenanceError(
        `Maintenance is already active (${existing.marker.reason}, phase ${existing.marker.phase}, pid ${existing.marker.pid}, operation ${existing.marker.operationId})`,
        {
          operationId: existing.marker.operationId,
          phase: existing.marker.phase,
          pid: existing.marker.pid,
          stale: false,
        },
      );
    }
    throw new MaintenanceError(
      existing.status === 'stale' && existing.marker
        ? `Stale maintenance marker present (${existing.marker.reason}, phase ${existing.marker.phase}, operation ${existing.marker.operationId}); recover explicitly first`
        : 'Maintenance lock already exists; recover explicitly first',
      {
        operationId: existing.status === 'stale' ? existing.marker?.operationId : undefined,
        phase: existing.status === 'stale' ? existing.marker?.phase : undefined,
        pid: existing.status === 'stale' ? existing.marker?.pid : undefined,
        stale: true,
      },
    );
  }

  let released = false;
  let releasePromise: Promise<void> | undefined;

  return {
    operationId,
    lockPath,
    get phase(): MaintenancePhase {
      return currentPhase;
    },
    async setPhase(nextPhase: MaintenancePhase): Promise<void> {
      if (released) {
        throw new MaintenanceError('Cannot update phase after maintenance lock was released', {
          operationId,
          phase: currentPhase,
        });
      }
      const existing = await inspectMaintenanceFile(lockPath);
      if (
        existing.status !== 'live' ||
        existing.marker.operationId !== operationId ||
        existing.marker.pid !== process.pid ||
        existing.marker.starttime !== starttime
      ) {
        throw new MaintenanceError(
          `Lost ownership of maintenance lock for operation ${operationId}`,
          { operationId, phase: currentPhase },
        );
      }
      const updated = buildMarker(nextPhase, new Date().toISOString());
      await atomicReplace(lockPath, JSON.stringify(updated));
      currentPhase = nextPhase;
    },
    release(): Promise<void> {
      if (released) {
        return Promise.resolve();
      }
      if (releasePromise) {
        return releasePromise;
      }
      releasePromise = (async () => {
        try {
          const existing = await inspectMaintenanceFile(lockPath);
          if (
            existing.status === 'live' &&
            existing.marker.operationId === operationId &&
            existing.marker.pid === process.pid &&
            existing.marker.starttime === starttime
          ) {
            await unlinkIfExists(lockPath);
            await fsyncDirBestEffort(path.dirname(lockPath));
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
        } finally {
          released = true;
          releasePromise = undefined;
        }
      })();
      return releasePromise;
    },
  };
}
