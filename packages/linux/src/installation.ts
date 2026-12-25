import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ensurePrivateDir,
  resolveInstallationPaths,
  type RuntimePaths,
} from '@tilde/protocol';

export const INSTALLATION_MANIFEST_VERSION = 1 as const;

export type InstallationOwnerKind = 'managed' | 'package-managed';
export type InstallationFileKind = 'launcher' | 'unit' | 'desktop' | 'icon' | 'app-meta';
export type InstallationFileStatus = 'intact' | 'modified' | 'missing' | 'unsafe';

export interface InstallationFileRecord {
  path: string;
  kind: InstallationFileKind;
  sha256: string;
  size: number;
  mode: number;
}

export interface InstallationUnitRecord {
  name: string;
  path: string;
  sha256: string;
}

export interface InstallationManifest {
  manifestVersion: 1;
  installationId: string;
  prefix: string;
  uid: number;
  version: string;
  installedAt: string;
  updatedAt: string;
  ownerKind: InstallationOwnerKind;
  runtimeOwned: boolean;
  nodePath: string;
  nodeVersion?: string;
  runtimeDigest?: string;
  managedFiles: InstallationFileRecord[];
  ownedDirectories: string[];
  ownedUnits: InstallationUnitRecord[];
  desktopResources?: InstallationFileRecord[];
  adoptedFromLegacy?: boolean;
}

export interface InspectedFileEntry {
  path: string;
  kind: InstallationFileKind;
  status: InstallationFileStatus;
  expectedSha256: string;
  actualSha256?: string;
  detail?: string;
}

export interface InspectedUnitEntry {
  name: string;
  path: string;
  status: InstallationFileStatus;
  expectedSha256: string;
  actualSha256?: string;
  detail?: string;
}

export interface InstallationReport {
  prefix: string;
  status: 'managed' | 'legacy' | 'package-managed' | 'uninstalled' | 'corrupt';
  managedRemoval: boolean;
  adoptionRequired: boolean;
  runtimeOwned: boolean;
  installationId?: string;
  version?: string;
  nodePath?: string;
  nodeVersion?: string;
  manifestPath: string;
  manifestValid: boolean;
  manifestError?: string;
  packageManagerHint?: string;
  ownedFiles: InspectedFileEntry[];
  modifiedFiles: string[];
  missingFiles: string[];
  unsafeFiles: string[];
  ownedUnits: InspectedUnitEntry[];
  desktopResources: InspectedFileEntry[];
  permissionIssues: string[];
  warnings: string[];
  nextSteps: string[];
  manifest?: InstallationManifest;
}

export type InstallationErrorCode =
  | 'MANIFEST_MISSING'
  | 'MANIFEST_INVALID'
  | 'MANIFEST_UNSAFE'
  | 'UID_MISMATCH'
  | 'PREFIX_MISMATCH'
  | 'ROOT_FORBIDDEN';

export class InstallationError extends Error {
  constructor(
    readonly code: InstallationErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'InstallationError';
  }
}

export interface ReadInstallationOptions {
  expectedUid?: number;
}

export interface InspectInstallationOptions {
  expectedUid?: number;
  paths?: RuntimePaths;
  env?: NodeJS.ProcessEnv;
}

export interface RemovalPlan {
  prefix: string;
  installationId: string;
  version: string;
  canProceed: boolean;
  ownedToRemove: string[];
  ownedUnitsToRemove: Array<{ name: string; path: string }>;
  ownedDirectoriesToRemove: string[];
  modifiedToPreserve: string[];
  sharedToPreserve: string[];
  retainedUserData: string[];
  missingPaths: string[];
  unsafePaths: Array<{ path: string; reason: string }>;
  blockers: string[];
}

export interface PlanRemovalOptions {
  expectedUid?: number;
  paths?: RuntimePaths;
  env?: NodeJS.ProcessEnv;
}

function isContainedInDir(targetPath: string, rootDir: string): boolean {
  const rel = path.posix.relative(path.posix.normalize(rootDir), path.posix.normalize(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.posix.isAbsolute(rel);
}

/**
 * Builds a strict removal plan from a verified v1 installation manifest.
 * Never marks modified files, shared runtimes, unsafe/symlinked paths, or user data for removal.
 */
export async function planRemoval(
  manifest: InstallationManifest,
  options?: PlanRemovalOptions,
): Promise<RemovalPlan> {
  const validated = validateInstallationManifest(manifest);
  const expectedUid = options?.expectedUid ?? currentUid();
  const installPaths = resolveInstallationPaths(validated.prefix);
  const env = options?.env ?? process.env;

  const ownedToRemove: string[] = [];
  const ownedUnitsToRemove: Array<{ name: string; path: string }> = [];
  const ownedDirectoriesToRemove: string[] = [];
  const modifiedToPreserve: string[] = [];
  const sharedToPreserve: string[] = [];
  const missingPaths: string[] = [];
  const unsafePaths: Array<{ path: string; reason: string }> = [];
  const blockers: string[] = [];

  if (validated.ownerKind !== 'managed') {
    blockers.push('Installation is package-managed; use your distribution package manager to remove it.');
  }
  if (validated.uid !== expectedUid) {
    blockers.push(`Installation owner UID ${validated.uid} does not match current UID ${expectedUid}.`);
  }

  const systemdUserDir =
    env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? path.posix.join(path.posix.normalize(env.XDG_CONFIG_HOME), 'systemd', 'user')
      : env.HOME && path.isAbsolute(env.HOME)
        ? path.posix.join(path.posix.normalize(env.HOME), '.config', 'systemd', 'user')
        : undefined;

  const allManagedFiles = [
    ...validated.managedFiles,
    ...(validated.desktopResources ?? []),
  ];
  for (const record of allManagedFiles) {
    if (!isContainedInDir(record.path, installPaths.prefixDir)) {
      unsafePaths.push({
        path: record.path,
        reason: `Managed file escapes installation prefix "${installPaths.prefixDir}"`,
      });
      continue;
    }
    const inspected = await inspectManagedFile(record, expectedUid);
    if (inspected.status === 'intact') {
      ownedToRemove.push(record.path);
    } else if (inspected.status === 'modified') {
      modifiedToPreserve.push(record.path);
    } else if (inspected.status === 'missing') {
      missingPaths.push(record.path);
    } else {
      unsafePaths.push({ path: record.path, reason: inspected.detail ?? 'Failed ownership/safety check' });
    }
  }

  for (const unit of validated.ownedUnits) {
    const expectedUnitPath = systemdUserDir
      ? path.posix.join(path.posix.normalize(systemdUserDir), unit.name)
      : undefined;
    const unitSafeRoot = Boolean(
      systemdUserDir &&
        expectedUnitPath &&
        isContainedInDir(unit.path, systemdUserDir) &&
        path.posix.normalize(unit.path) === expectedUnitPath,
    );
    if (!unitSafeRoot) {
      unsafePaths.push({
        path: unit.path,
        reason: `Owned unit path "${unit.path}" is outside expected systemd user unit directory`,
      });
      continue;
    }
    const inspected = await inspectManagedUnit(unit, expectedUid);
    if (inspected.status === 'intact') {
      ownedUnitsToRemove.push({ name: unit.name, path: unit.path });
    } else if (inspected.status === 'modified') {
      modifiedToPreserve.push(unit.path);
    } else if (inspected.status === 'missing') {
      missingPaths.push(unit.path);
    } else {
      unsafePaths.push({ path: unit.path, reason: inspected.detail ?? 'Unit failed safety check' });
    }
  }

  // Only allow removing explicitly owned app/runtime directories under <prefix>/lib/
  const allowedOwnedDirs = new Set<string>([installPaths.libDir]);
  if (validated.runtimeOwned) {
    allowedOwnedDirs.add(installPaths.portableNodeDir);
  }
  for (const dirPath of validated.ownedDirectories) {
    const norm = path.posix.normalize(dirPath);
    if (!allowedOwnedDirs.has(norm)) {
      unsafePaths.push({
        path: norm,
        reason: `Directory "${norm}" is not an explicitly removable Tilde-owned directory`,
      });
      continue;
    }
    try {
      const stats = await fs.lstat(norm);
      if (stats.isSymbolicLink() || !stats.isDirectory() || stats.uid !== expectedUid) {
        unsafePaths.push({
          path: norm,
          reason: 'Owned directory is a symlink, non-directory, or owned by another UID',
        });
      } else {
        ownedDirectoriesToRemove.push(norm);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        missingPaths.push(norm);
      } else {
        unsafePaths.push({
          path: norm,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (!validated.runtimeOwned) {
    sharedToPreserve.push(validated.nodePath);
  }

  const retainedUserData: string[] = [];
  if (options?.paths) {
    retainedUserData.push(
      options.paths.dataDir,
      options.paths.configDir,
      options.paths.defaultPiAuthPath,
    );
  }
  retainedUserData.push(installPaths.rollbackDir);

  if (unsafePaths.length > 0) {
    blockers.push(`${unsafePaths.length} managed path(s) failed safety or containment checks.`);
  }

  return {
    prefix: installPaths.prefixDir,
    installationId: validated.installationId,
    version: validated.version,
    canProceed: blockers.length === 0,
    ownedToRemove,
    ownedUnitsToRemove,
    ownedDirectoriesToRemove,
    modifiedToPreserve,
    sharedToPreserve,
    retainedUserData,
    missingPaths,
    unsafePaths,
    blockers,
  };
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isAbsolutePosix(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && path.posix.isAbsolute(value) && !value.includes('\0');
}

function validateFileRecord(entry: unknown, label: string): InstallationFileRecord {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new InstallationError('MANIFEST_INVALID', `${label} must be an object`);
  }
  const obj = entry as Record<string, unknown>;
  const validKinds = new Set<InstallationFileKind>(['launcher', 'unit', 'desktop', 'icon', 'app-meta']);
  if (
    !isAbsolutePosix(obj.path) ||
    typeof obj.kind !== 'string' ||
    !validKinds.has(obj.kind as InstallationFileKind) ||
    !isSha256Hex(obj.sha256) ||
    typeof obj.size !== 'number' ||
    !Number.isInteger(obj.size) ||
    obj.size < 0 ||
    typeof obj.mode !== 'number' ||
    !Number.isInteger(obj.mode) ||
    obj.mode < 0 ||
    obj.mode > 0o7777
  ) {
    throw new InstallationError('MANIFEST_INVALID', `${label} has invalid fields`);
  }
  return {
    path: path.posix.normalize(obj.path),
    kind: obj.kind as InstallationFileKind,
    sha256: obj.sha256,
    size: obj.size,
    mode: obj.mode,
  };
}

const ALLOWED_SYSTEMD_UNIT_NAMES = new Set(['tilde-agentd.service', 'tilde-web.service']);

function validateUnitRecord(entry: unknown, label: string): InstallationUnitRecord {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new InstallationError('MANIFEST_INVALID', `${label} must be an object`);
  }
  const obj = entry as Record<string, unknown>;
  if (
    typeof obj.name !== 'string' ||
    !ALLOWED_SYSTEMD_UNIT_NAMES.has(obj.name) ||
    !isAbsolutePosix(obj.path) ||
    !isSha256Hex(obj.sha256)
  ) {
    throw new InstallationError('MANIFEST_INVALID', `${label} has invalid unit fields`);
  }
  return {
    name: obj.name,
    path: path.posix.normalize(obj.path),
    sha256: obj.sha256,
  };
}

export function validateInstallationManifest(raw: unknown): InstallationManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InstallationError('MANIFEST_INVALID', 'Installation manifest must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.manifestVersion !== INSTALLATION_MANIFEST_VERSION) {
    throw new InstallationError(
      'MANIFEST_INVALID',
      `Unsupported installation manifest version: ${String(obj.manifestVersion)}`,
    );
  }
  if (typeof obj.installationId !== 'string' || obj.installationId.trim().length === 0) {
    throw new InstallationError('MANIFEST_INVALID', 'installationId must be a non-empty string');
  }
  if (!isAbsolutePosix(obj.prefix)) {
    throw new InstallationError('MANIFEST_INVALID', 'prefix must be an absolute path');
  }
  if (typeof obj.uid !== 'number' || !Number.isInteger(obj.uid) || obj.uid <= 0) {
    throw new InstallationError('MANIFEST_INVALID', 'uid must be a positive non-root integer');
  }
  if (typeof obj.version !== 'string' || obj.version.trim().length === 0) {
    throw new InstallationError('MANIFEST_INVALID', 'version must be a non-empty string');
  }
  if (typeof obj.installedAt !== 'string' || typeof obj.updatedAt !== 'string') {
    throw new InstallationError('MANIFEST_INVALID', 'installedAt and updatedAt must be strings');
  }
  if (obj.ownerKind !== 'managed' && obj.ownerKind !== 'package-managed') {
    throw new InstallationError('MANIFEST_INVALID', 'ownerKind must be managed or package-managed');
  }
  if (typeof obj.runtimeOwned !== 'boolean') {
    throw new InstallationError('MANIFEST_INVALID', 'runtimeOwned must be a boolean');
  }
  if (!isAbsolutePosix(obj.nodePath)) {
    throw new InstallationError('MANIFEST_INVALID', 'nodePath must be an absolute path');
  }
  if (!Array.isArray(obj.managedFiles) || !Array.isArray(obj.ownedDirectories) || !Array.isArray(obj.ownedUnits)) {
    throw new InstallationError(
      'MANIFEST_INVALID',
      'managedFiles, ownedDirectories, and ownedUnits must be arrays',
    );
  }

  const managedFiles = obj.managedFiles.map((item, idx) =>
    validateFileRecord(item, `managedFiles[${idx}]`),
  );
  const ownedDirectories = obj.ownedDirectories.map((item, idx) => {
    if (!isAbsolutePosix(item)) {
      throw new InstallationError('MANIFEST_INVALID', `ownedDirectories[${idx}] must be an absolute path`);
    }
    return path.posix.normalize(item);
  });
  const ownedUnits = obj.ownedUnits.map((item, idx) =>
    validateUnitRecord(item, `ownedUnits[${idx}]`),
  );
  const desktopResources =
    obj.desktopResources !== undefined
      ? (Array.isArray(obj.desktopResources)
          ? obj.desktopResources.map((item, idx) =>
              validateFileRecord(item, `desktopResources[${idx}]`),
            )
          : (() => {
              throw new InstallationError('MANIFEST_INVALID', 'desktopResources must be an array');
            })())
      : undefined;

  return {
    manifestVersion: 1,
    installationId: obj.installationId.trim(),
    prefix: path.posix.normalize(obj.prefix),
    uid: obj.uid,
    version: obj.version.trim(),
    installedAt: obj.installedAt,
    updatedAt: obj.updatedAt,
    ownerKind: obj.ownerKind,
    runtimeOwned: obj.runtimeOwned,
    nodePath: path.posix.normalize(obj.nodePath),
    ...(typeof obj.nodeVersion === 'string' ? { nodeVersion: obj.nodeVersion } : {}),
    ...(isSha256Hex(obj.runtimeDigest) ? { runtimeDigest: obj.runtimeDigest } : {}),
    managedFiles,
    ownedDirectories,
    ownedUnits,
    ...(desktopResources !== undefined ? { desktopResources } : {}),
    ...(typeof obj.adoptedFromLegacy === 'boolean'
      ? { adoptedFromLegacy: obj.adoptedFromLegacy }
      : {}),
  };
}

export async function computeFileSha256(
  filePath: string,
): Promise<{ sha256: string; size: number; mode: number }> {
  const stats = await fs.lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new InstallationError('MANIFEST_UNSAFE', `Expected regular non-symlink file: ${filePath}`);
  }
  const content = await fs.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  return {
    sha256,
    size: content.length,
    mode: stats.mode & 0o777,
  };
}

async function assertPrivateManifestPermissions(
  dirPath: string,
  filePath: string,
  expectedUid: number,
): Promise<void> {
  const dirStats = await fs.lstat(dirPath);
  if (
    dirStats.isSymbolicLink() ||
    !dirStats.isDirectory() ||
    dirStats.uid !== expectedUid ||
    (dirStats.mode & 0o077) !== 0
  ) {
    throw new InstallationError(
      'MANIFEST_UNSAFE',
      `Private installation directory has unsafe ownership or permissions: ${dirPath}`,
    );
  }
  const fileStats = await fs.lstat(filePath);
  if (
    fileStats.isSymbolicLink() ||
    !fileStats.isFile() ||
    fileStats.uid !== expectedUid ||
    (fileStats.mode & 0o077) !== 0
  ) {
    throw new InstallationError(
      'MANIFEST_UNSAFE',
      `Installation manifest has unsafe ownership or permissions: ${filePath}`,
    );
  }
}

/**
 * Atomically writes installation manifest v1 to `<prefix>/lib/tilde-runtime/installation.json`
 * (`0700` dir, `0600` file, `fsync` + atomic rename).
 */
export async function writeInstallationManifest(
  manifest: InstallationManifest,
  expectedUid: number = currentUid(),
): Promise<void> {
  if (expectedUid <= 0) {
    throw new InstallationError('ROOT_FORBIDDEN', 'Refusing to write installation manifest as root');
  }
  const validated = validateInstallationManifest(manifest);
  if (validated.uid !== expectedUid) {
    throw new InstallationError(
      'UID_MISMATCH',
      `Manifest UID ${validated.uid} does not match expected UID ${expectedUid}`,
    );
  }
  const installPaths = resolveInstallationPaths(validated.prefix);
  if (validated.prefix !== installPaths.prefixDir) {
    throw new InstallationError(
      'PREFIX_MISMATCH',
      `Manifest prefix "${validated.prefix}" does not match resolved prefix "${installPaths.prefixDir}"`,
    );
  }

  await ensurePrivateDir(installPaths.privateStateDir, expectedUid);

  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  const tmpPath = path.join(
    installPaths.privateStateDir,
    `.installation.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, installPaths.manifestPath);
    await fs.unlink(path.join(installPaths.privateStateDir, 'uninstalled.json')).catch(() => undefined);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/**
 * Reads and validates the private installation manifest v1 for `prefix`.
 */
export async function readInstallation(
  prefix: string,
  options?: ReadInstallationOptions,
): Promise<InstallationManifest> {
  const expectedUid = options?.expectedUid ?? currentUid();
  if (expectedUid <= 0) {
    throw new InstallationError('ROOT_FORBIDDEN', 'Refusing to read installation manifest as root');
  }
  const installPaths = resolveInstallationPaths(prefix);
  try {
    await assertPrivateManifestPermissions(
      installPaths.privateStateDir,
      installPaths.manifestPath,
      expectedUid,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new InstallationError(
        'MANIFEST_MISSING',
        `No installation manifest found at ${installPaths.manifestPath}`,
      );
    }
    throw err;
  }

  let rawJson: unknown;
  try {
    const text = await fs.readFile(installPaths.manifestPath, 'utf8');
    rawJson = JSON.parse(text);
  } catch (err) {
    throw new InstallationError(
      'MANIFEST_INVALID',
      `Failed to parse installation manifest: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const manifest = validateInstallationManifest(rawJson);
  if (manifest.uid !== expectedUid) {
    throw new InstallationError(
      'UID_MISMATCH',
      `Manifest UID ${manifest.uid} does not match expected UID ${expectedUid}`,
    );
  }
  if (manifest.prefix !== installPaths.prefixDir) {
    throw new InstallationError(
      'PREFIX_MISMATCH',
      `Manifest prefix "${manifest.prefix}" does not match "${installPaths.prefixDir}"`,
    );
  }
  return manifest;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function readPackageVersion(libDir: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(libDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim().length > 0
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

async function detectPackageManagedHint(
  prefixDir: string,
  libDir: string,
  expectedUid: number,
): Promise<string | undefined> {
  const markerPath = path.join(libDir, '.package-managed');
  try {
    const raw = await fs.readFile(markerPath, 'utf8');
    try {
      const parsed = JSON.parse(raw) as { manager?: unknown; package?: unknown };
      const manager = typeof parsed.manager === 'string' && parsed.manager.trim() ? parsed.manager.trim() : 'system package manager';
      const pkg = typeof parsed.package === 'string' && parsed.package.trim() ? parsed.package.trim() : 'tilde';
      return `Managed by ${manager} (${pkg}); use your distribution package manager to upgrade or remove.`;
    } catch {
      const text = raw.trim();
      return text || 'Managed by system package manager; use your distribution package manager to upgrade or remove.';
    }
  } catch {
    // No explicit marker file.
  }

  if (prefixDir === '/usr') {
    try {
      const stats = await fs.lstat(libDir);
      if (stats.uid !== expectedUid) {
        return 'Installed under /usr and owned by another account (likely a distribution package); use your package manager to upgrade or remove.';
      }
    } catch {
      // Nothing installed under /usr/lib/tilde.
    }
  }

  return undefined;
}

async function inspectManagedFile(
  record: InstallationFileRecord,
  expectedUid: number,
): Promise<InspectedFileEntry> {
  try {
    const stats = await fs.lstat(record.path);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return {
        path: record.path,
        kind: record.kind,
        status: 'unsafe',
        expectedSha256: record.sha256,
        detail: 'Path is a symlink or non-regular file',
      };
    }
    if (stats.uid !== expectedUid) {
      return {
        path: record.path,
        kind: record.kind,
        status: 'unsafe',
        expectedSha256: record.sha256,
        detail: `File owned by UID ${stats.uid} instead of ${expectedUid}`,
      };
    }
    const actual = await computeFileSha256(record.path);
    if (actual.sha256 !== record.sha256) {
      return {
        path: record.path,
        kind: record.kind,
        status: 'modified',
        expectedSha256: record.sha256,
        actualSha256: actual.sha256,
        detail: 'File content differs from installed digest',
      };
    }
    return {
      path: record.path,
      kind: record.kind,
      status: 'intact',
      expectedSha256: record.sha256,
      actualSha256: actual.sha256,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        path: record.path,
        kind: record.kind,
        status: 'missing',
        expectedSha256: record.sha256,
      };
    }
    return {
      path: record.path,
      kind: record.kind,
      status: 'unsafe',
      expectedSha256: record.sha256,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function inspectManagedUnit(
  record: InstallationUnitRecord,
  expectedUid: number,
): Promise<InspectedUnitEntry> {
  const inspected = await inspectManagedFile(
    {
      path: record.path,
      kind: 'unit',
      sha256: record.sha256,
      size: 0,
      mode: 0o644,
    },
    expectedUid,
  );
  return {
    name: record.name,
    path: record.path,
    status: inspected.status,
    expectedSha256: record.sha256,
    ...(inspected.actualSha256 ? { actualSha256: inspected.actualSha256 } : {}),
    ...(inspected.detail ? { detail: inspected.detail } : {}),
  };
}

async function checkPrivateDirPermission(
  label: string,
  dirPath: string,
  expectedUid: number,
  issues: string[],
): Promise<void> {
  try {
    const stats = await fs.lstat(dirPath);
    if (stats.isSymbolicLink()) {
      issues.push(`${label} (${dirPath}) is a symlink`);
    } else if (!stats.isDirectory()) {
      issues.push(`${label} (${dirPath}) is not a directory`);
    } else if (stats.uid !== expectedUid) {
      issues.push(`${label} (${dirPath}) is owned by UID ${stats.uid} instead of ${expectedUid}`);
    } else if ((stats.mode & 0o077) !== 0) {
      issues.push(
        `${label} (${dirPath}) has mode ${(stats.mode & 0o777).toString(8).padStart(4, '0')}; expected 0700`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      issues.push(`${label} (${dirPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Inspects a Tilde installation prefix without modifying files or starting services.
 * Distinguishes managed installs, legacy 0.2.x layouts, package-managed installs,
 * shared vs owned runtimes, modified files, and permission problems.
 */
export async function inspectInstallation(
  prefix: string,
  options?: InspectInstallationOptions,
): Promise<InstallationReport> {
  const expectedUid = options?.expectedUid ?? currentUid();
  const installPaths = resolveInstallationPaths(prefix);
  const permissionIssues: string[] = [];
  const warnings: string[] = [];
  const nextSteps: string[] = [];

  await checkPrivateDirPermission(
    'Private runtime directory',
    installPaths.privateStateDir,
    expectedUid,
    permissionIssues,
  );
  if (options?.paths) {
    await checkPrivateDirPermission('Data directory', options.paths.dataDir, expectedUid, permissionIssues);
    await checkPrivateDirPermission('Config directory', options.paths.configDir, expectedUid, permissionIssues);
    await checkPrivateDirPermission('Socket directory', options.paths.socketDir, expectedUid, permissionIssues);
  }

  const pkgHint = await detectPackageManagedHint(
    installPaths.prefixDir,
    installPaths.libDir,
    expectedUid,
  );

  let manifest: InstallationManifest | undefined;
  let manifestError: string | undefined;
  let manifestMissing = false;

  try {
    manifest = await readInstallation(installPaths.prefixDir, { expectedUid });
  } catch (err) {
    if (err instanceof InstallationError && err.code === 'MANIFEST_MISSING') {
      manifestMissing = true;
    } else {
      manifestError = err instanceof Error ? err.message : String(err);
      if (err instanceof InstallationError && err.code === 'MANIFEST_UNSAFE') {
        permissionIssues.push(err.message);
      }
    }
  }

  if (pkgHint && (!manifest || manifest.ownerKind === 'package-managed')) {
    const detectedVersion = manifest?.version ?? (await readPackageVersion(installPaths.libDir));
    return {
      prefix: installPaths.prefixDir,
      status: 'package-managed',
      managedRemoval: false,
      adoptionRequired: false,
      runtimeOwned: false,
      ...(manifest?.installationId ? { installationId: manifest.installationId } : {}),
      ...(detectedVersion ? { version: detectedVersion } : {}),
      ...(manifest?.nodePath ? { nodePath: manifest.nodePath } : {}),
      manifestPath: installPaths.manifestPath,
      manifestValid: Boolean(manifest),
      ...(manifestError ? { manifestError } : {}),
      packageManagerHint: pkgHint,
      ownedFiles: [],
      modifiedFiles: [],
      missingFiles: [],
      unsafeFiles: [],
      ownedUnits: [],
      desktopResources: [],
      permissionIssues,
      warnings,
      nextSteps: [pkgHint],
      ...(manifest ? { manifest } : {}),
    };
  }

  if (manifest) {
    if (manifest.ownerKind === 'package-managed') {
      const hint = 'Managed by system package manager; use your distribution package manager to upgrade or remove.';
      return {
        prefix: installPaths.prefixDir,
        status: 'package-managed',
        managedRemoval: false,
        adoptionRequired: false,
        runtimeOwned: false,
        installationId: manifest.installationId,
        version: manifest.version,
        nodePath: manifest.nodePath,
        ...(manifest.nodeVersion ? { nodeVersion: manifest.nodeVersion } : {}),
        manifestPath: installPaths.manifestPath,
        manifestValid: true,
        packageManagerHint: hint,
        ownedFiles: [],
        modifiedFiles: [],
        missingFiles: [],
        unsafeFiles: [],
        ownedUnits: [],
        desktopResources: [],
        permissionIssues,
        warnings,
        nextSteps: [hint],
        manifest,
      };
    }

    const ownedFiles = await Promise.all(
      manifest.managedFiles.map((rec) => inspectManagedFile(rec, expectedUid)),
    );
    const ownedUnits = await Promise.all(
      manifest.ownedUnits.map((rec) => inspectManagedUnit(rec, expectedUid)),
    );
    const desktopResources = await Promise.all(
      (manifest.desktopResources ?? []).map((rec) => inspectManagedFile(rec, expectedUid)),
    );

    const allFiles = [...ownedFiles, ...desktopResources];
    const modifiedFiles = [
      ...allFiles.filter((f) => f.status === 'modified').map((f) => f.path),
      ...ownedUnits.filter((u) => u.status === 'modified').map((u) => u.path),
    ];
    const missingFiles = [
      ...allFiles.filter((f) => f.status === 'missing').map((f) => f.path),
      ...ownedUnits.filter((u) => u.status === 'missing').map((u) => u.path),
    ];
    const unsafeFiles = [
      ...allFiles.filter((f) => f.status === 'unsafe').map((f) => f.path),
      ...ownedUnits.filter((u) => u.status === 'unsafe').map((u) => u.path),
    ];

    const portableDirExists = await pathExists(installPaths.portableNodeDir);
    const runtimeOwned = manifest.runtimeOwned && portableDirExists;
    if (manifest.runtimeOwned && !portableDirExists) {
      warnings.push(`Owned portable Node.js directory is missing: ${installPaths.portableNodeDir}`);
    }
    if (modifiedFiles.length > 0) {
      warnings.push(`${modifiedFiles.length} managed file(s) were modified after installation and will be preserved on removal.`);
    }
    if (missingFiles.length > 0) {
      warnings.push(`${missingFiles.length} managed file(s) are missing from the prefix.`);
    }
    if (unsafeFiles.length > 0) {
      warnings.push(`${unsafeFiles.length} managed path(s) failed safety or ownership checks.`);
      nextSteps.push('Inspect unexpected symlinks or foreign-owned files before running tilde upgrade or tilde uninstall.');
    }

    return {
      prefix: installPaths.prefixDir,
      status: 'managed',
      managedRemoval: unsafeFiles.length === 0 && permissionIssues.length === 0,
      adoptionRequired: false,
      runtimeOwned,
      installationId: manifest.installationId,
      version: manifest.version,
      nodePath: manifest.nodePath,
      ...(manifest.nodeVersion ? { nodeVersion: manifest.nodeVersion } : {}),
      manifestPath: installPaths.manifestPath,
      manifestValid: true,
      ownedFiles,
      modifiedFiles,
      missingFiles,
      unsafeFiles,
      ownedUnits,
      desktopResources,
      permissionIssues,
      warnings,
      nextSteps,
      manifest,
    };
  }

  if (!manifestMissing && manifestError) {
    warnings.push(`Installation manifest could not be verified: ${manifestError}`);
    nextSteps.push(
      `Verify permissions (0700 on ${installPaths.privateStateDir}, 0600 on ${installPaths.manifestPath}) or reinstall cleanly into "${installPaths.prefixDir}".`,
    );
    return {
      prefix: installPaths.prefixDir,
      status: 'corrupt',
      managedRemoval: false,
      adoptionRequired: false,
      runtimeOwned: false,
      version: await readPackageVersion(installPaths.libDir),
      manifestPath: installPaths.manifestPath,
      manifestValid: false,
      manifestError,
      ownedFiles: [],
      modifiedFiles: [],
      missingFiles: [],
      unsafeFiles: [],
      ownedUnits: [],
      desktopResources: [],
      permissionIssues,
      warnings,
      nextSteps,
    };
  }

  // No manifest present: check if cleanly uninstalled previously (even if user-edited files were preserved).
  const uninstalledMarkerPath = path.join(installPaths.privateStateDir, 'uninstalled.json');
  const [hasLib, hasTildeBin, hasAgentdBin, hasUninstalledMarker] = await Promise.all([
    pathExists(installPaths.libDir),
    pathExists(installPaths.tildeBin),
    pathExists(installPaths.agentdBin),
    pathExists(uninstalledMarkerPath),
  ]);
  if (!hasLib && hasUninstalledMarker) {
    return {
      prefix: installPaths.prefixDir,
      status: 'uninstalled',
      managedRemoval: false,
      adoptionRequired: false,
      runtimeOwned: false,
      manifestPath: installPaths.manifestPath,
      manifestValid: false,
      ownedFiles: [],
      modifiedFiles: [],
      missingFiles: [],
      unsafeFiles: [],
      ownedUnits: [],
      desktopResources: [],
      permissionIssues,
      warnings,
      nextSteps: [],
    };
  }
  if (hasLib || hasTildeBin || hasAgentdBin) {
    const legacyVersion = await readPackageVersion(installPaths.libDir);
    warnings.push(
      'Legacy Tilde installation detected without a v1 ownership manifest; managed removal is disabled until adopted.',
    );
    nextSteps.push(
      `Reinstall or upgrade into "${installPaths.prefixDir}" to adopt this installation before running tilde uninstall.`,
    );
    return {
      prefix: installPaths.prefixDir,
      status: 'legacy',
      managedRemoval: false,
      adoptionRequired: true,
      runtimeOwned: false,
      ...(legacyVersion ? { version: legacyVersion } : {}),
      manifestPath: installPaths.manifestPath,
      manifestValid: false,
      ownedFiles: [],
      modifiedFiles: [],
      missingFiles: [],
      unsafeFiles: [],
      ownedUnits: [],
      desktopResources: [],
      permissionIssues,
      warnings,
      nextSteps,
    };
  }

  return {
    prefix: installPaths.prefixDir,
    status: 'uninstalled',
    managedRemoval: false,
    adoptionRequired: false,
    runtimeOwned: false,
    manifestPath: installPaths.manifestPath,
    manifestValid: false,
    ownedFiles: [],
    modifiedFiles: [],
    missingFiles: [],
    unsafeFiles: [],
    ownedUnits: [],
    desktopResources: [],
    permissionIssues,
    warnings,
    nextSteps: [],
  };
}
