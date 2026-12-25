import fs from 'node:fs/promises';
import path from 'node:path';
import type { DiskObservation, KnownMountInfo } from '@tilde/protocol';

export type DiskReportErrorCode =
  | 'INVALID_MOUNT'
  | 'INVALID_BACKUP_BYTES'
  | 'MOUNT_UNAVAILABLE'
  | 'MOUNT_IDENTITY_CHANGED'
  | 'COLLECTION_FAILED';

export class DiskReportError extends Error {
  constructor(
    readonly code: DiskReportErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DiskReportError';
  }
}

export interface MountInfoEntry {
  mountNumericId: number;
  parentId: number;
  majorMinor: string;
  root: string;
  mountPoint: string;
  fsType: string;
  mountSource: string;
}

export interface StatFsBigIntLike {
  type: bigint;
  bsize: bigint;
  blocks: bigint;
  bfree: bigint;
  bavail: bigint;
  files: bigint;
  ffree: bigint;
}

export interface LstatBigIntLike {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  dev: bigint;
}

export interface CollectDiskOptions {
  readMountInfo?: () => Promise<string>;
  lstat?: (mountPath: string) => Promise<LstatBigIntLike>;
  statfs?: (mountPath: string) => Promise<StatFsBigIntLike>;
  now?: () => Date;
}

function unescapeMountField(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

export function parseMountInfo(content: string): MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const sepIdx = line.indexOf(' - ');
    if (sepIdx < 0) continue;
    const left = line.slice(0, sepIdx).split(' ');
    const right = line.slice(sepIdx + 3).split(' ');
    if (left.length < 6 || right.length < 2) continue;

    const mountNumericId = Number.parseInt(left[0]!, 10);
    const parentId = Number.parseInt(left[1]!, 10);
    const majorMinor = left[2]!;
    const root = unescapeMountField(left[3]!);
    const mountPoint = unescapeMountField(left[4]!);
    const fsType = unescapeMountField(right[0]!);
    const mountSource = unescapeMountField(right[1]!);

    if (!Number.isInteger(mountNumericId) || !Number.isInteger(parentId)) {
      continue;
    }
    entries.push({
      mountNumericId,
      parentId,
      majorMinor,
      root,
      mountPoint,
      fsType,
      mountSource,
    });
  }
  return entries;
}

function validateMountId(mountId: string): string {
  if (
    typeof mountId !== 'string' ||
    mountId.length === 0 ||
    !mountId.startsWith('/') ||
    /[\0\r\n]/.test(mountId)
  ) {
    throw new DiskReportError('INVALID_MOUNT', 'Mount identity must be a normalized absolute path');
  }
  const normalized = path.posix.normalize(mountId);
  if (normalized !== mountId || (normalized.length > 1 && normalized.endsWith('/'))) {
    throw new DiskReportError(
      'INVALID_MOUNT',
      `Mount identity must be canonical without traversal or trailing slash: ${mountId}`,
    );
  }
  return normalized;
}

function parsePositiveBigIntBytes(backupBytes: string): bigint {
  if (typeof backupBytes !== 'string' || !/^[1-9]\d*$/.test(backupBytes)) {
    throw new DiskReportError(
      'INVALID_BACKUP_BYTES',
      'Expected backup size must be a positive base-10 integer string',
    );
  }
  const value = BigInt(backupBytes);
  if (value <= 0n) {
    throw new DiskReportError(
      'INVALID_BACKUP_BYTES',
      'Expected backup size must be greater than zero',
    );
  }
  return value;
}

function findTopmostMount(entries: MountInfoEntry[], mountPoint: string): MountInfoEntry | undefined {
  let match: MountInfoEntry | undefined;
  for (const entry of entries) {
    if (entry.mountPoint === mountPoint) {
      match = entry;
    }
  }
  return match;
}

function sameMountIdentity(a: MountInfoEntry, b: MountInfoEntry): boolean {
  return (
    a.mountPoint === b.mountPoint &&
    a.mountNumericId === b.mountNumericId &&
    a.parentId === b.parentId &&
    a.majorMinor === b.majorMinor &&
    a.root === b.root &&
    a.fsType === b.fsType &&
    a.mountSource === b.mountSource
  );
}

async function defaultReadMountInfo(): Promise<string> {
  return fs.readFile('/proc/self/mountinfo', 'utf8');
}

async function defaultLstat(mountPath: string): Promise<LstatBigIntLike> {
  return fs.lstat(mountPath, { bigint: true });
}

async function defaultStatfs(mountPath: string): Promise<StatFsBigIntLike> {
  return fs.statfs(mountPath, { bigint: true });
}

export async function listKnownMounts(
  options?: Pick<CollectDiskOptions, 'readMountInfo'>,
): Promise<KnownMountInfo[]> {
  const readMountInfo = options?.readMountInfo ?? defaultReadMountInfo;
  const raw = await readMountInfo();
  const entries = parseMountInfo(raw);
  const byMountPoint = new Map<string, KnownMountInfo>();
  for (const entry of entries) {
    byMountPoint.set(entry.mountPoint, {
      mountPoint: entry.mountPoint,
      fsType: entry.fsType,
    });
  }
  return [...byMountPoint.values()].sort((a, b) => a.mountPoint.localeCompare(b.mountPoint));
}

/**
 * Collects bounded, read-only disk capacity and available space for a validated mount
 * using `node:fs` `statfs` with bigint precision and mount-identity rechecks before
 * and after collection. Never executes shell commands or reports parent filesystems.
 */
export async function collectDisk(
  mountId: string,
  backupBytes: string,
  options?: CollectDiskOptions,
): Promise<DiskObservation> {
  const validMount = validateMountId(mountId);
  const expectedBackup = parsePositiveBigIntBytes(backupBytes);

  const readMountInfo = options?.readMountInfo ?? defaultReadMountInfo;
  const lstatFn = options?.lstat ?? defaultLstat;
  const statfsFn = options?.statfs ?? defaultStatfs;
  const nowFn = options?.now ?? (() => new Date());

  let mountBefore: MountInfoEntry | undefined;
  try {
    const infoBefore = parseMountInfo(await readMountInfo());
    mountBefore = findTopmostMount(infoBefore, validMount);
  } catch (err) {
    throw new DiskReportError(
      'COLLECTION_FAILED',
      `Failed to read mount table: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!mountBefore) {
    throw new DiskReportError(
      'MOUNT_UNAVAILABLE',
      `Mount ${validMount} is not currently mounted`,
    );
  }

  let lstatBefore: LstatBigIntLike;
  try {
    lstatBefore = await lstatFn(validMount);
  } catch {
    throw new DiskReportError(
      'MOUNT_UNAVAILABLE',
      `Mount ${validMount} cannot be inspected`,
    );
  }
  if (lstatBefore.isSymbolicLink() || !lstatBefore.isDirectory()) {
    throw new DiskReportError(
      'MOUNT_UNAVAILABLE',
      `Mount ${validMount} is not a mounted directory`,
    );
  }

  let stats: StatFsBigIntLike;
  try {
    stats = await statfsFn(validMount);
  } catch {
    throw new DiskReportError(
      'MOUNT_UNAVAILABLE',
      `Mount ${validMount} is unavailable during statfs`,
    );
  }

  let mountAfter: MountInfoEntry | undefined;
  let lstatAfter: LstatBigIntLike;
  try {
    const infoAfter = parseMountInfo(await readMountInfo());
    mountAfter = findTopmostMount(infoAfter, validMount);
  } catch (err) {
    throw new DiskReportError(
      'COLLECTION_FAILED',
      `Failed to verify mount table after collection: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!mountAfter) {
    throw new DiskReportError(
      'MOUNT_UNAVAILABLE',
      `Mount ${validMount} disappeared during collection`,
    );
  }

  try {
    lstatAfter = await lstatFn(validMount);
  } catch {
    throw new DiskReportError(
      'MOUNT_UNAVAILABLE',
      `Mount ${validMount} became inaccessible after collection`,
    );
  }

  if (
    lstatAfter.isSymbolicLink() ||
    !lstatAfter.isDirectory() ||
    lstatAfter.dev !== lstatBefore.dev ||
    !sameMountIdentity(mountBefore, mountAfter)
  ) {
    throw new DiskReportError(
      'MOUNT_IDENTITY_CHANGED',
      `Mount ${validMount} changed identity during collection`,
    );
  }

  const blockSize = stats.bsize;
  if (blockSize <= 0n || stats.blocks < 0n || stats.bavail < 0n) {
    throw new DiskReportError(
      'COLLECTION_FAILED',
      `Invalid statfs counters returned for ${validMount}`,
    );
  }

  const totalBytes = stats.blocks * blockSize;
  const availableBytes = stats.bavail * blockSize;
  const fits = availableBytes >= expectedBackup;
  const shortfallBytes = fits ? 0n : expectedBackup - availableBytes;

  return {
    kind: 'disk_headroom',
    mountId: validMount,
    fsType: mountAfter.fsType,
    totalBytes: totalBytes.toString(10),
    availableBytes: availableBytes.toString(10),
    expectedBackupBytes: expectedBackup.toString(10),
    fits,
    shortfallBytes: shortfallBytes.toString(10),
    checkedAt: nowFn().toISOString(),
  };
}
