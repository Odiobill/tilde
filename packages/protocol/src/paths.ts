import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface RuntimePaths {
  dataDir: string;
  stateDbPath: string;
  workspaceDbPath: string;
  memoryPath: string;
  runsDir: string;
  configDir: string;
  configPath: string;
  skillsDir: string;
  workspaceManifestPath: string;
  defaultPiAuthPath: string;
  socketDir: string;
  socketPath: string;
  webStatePath: string;
  webAccessPath: string;
  webAccessMarkerPath: string;
  webLockPath: string;
  maintenancePath: string;
}

export interface ScheduleInstallPaths {
  prefixDir: string;
  privateStateDir: string;
  runtimeMetaPath: string;
  diagnosticsPath: string;
}

export interface InstallationPaths extends ScheduleInstallPaths {
  libDir: string;
  portableNodeDir: string;
  binDir: string;
  tildeBin: string;
  agentdBin: string;
  manifestPath: string;
  stagingDir: string;
  upgradeJournalPath: string;
  rollbackDir: string;
  desktopEntryPath: string;
  desktopIconPath: string;
}

/**
 * Resolves the private per-installation directory (`<prefix>/lib/tilde-runtime`)
 * used to persist verified host runtime identity and redacted cron trigger diagnostics
 * outside `lib/tilde` so in-place upgrades preserve it.
 */
export function resolveScheduleInstallPaths(prefixDir: string): ScheduleInstallPaths {
  const normalized = path.posix.normalize(path.resolve(prefixDir));
  const libDir = normalized === '/' ? '/lib' : path.posix.join(normalized, 'lib');
  const privateStateDir = path.posix.join(libDir, 'tilde-runtime');
  return {
    prefixDir: normalized,
    privateStateDir,
    runtimeMetaPath: path.posix.join(privateStateDir, 'runtime.json'),
    diagnosticsPath: path.posix.join(privateStateDir, 'diagnostics.ndjson'),
  };
}

/**
 * Resolves all managed installation paths under a given installation prefix.
 */
export function resolveInstallationPaths(prefixDir: string): InstallationPaths {
  const base = resolveScheduleInstallPaths(prefixDir);
  const joinPrefix = (...parts: string[]): string =>
    base.prefixDir === '/'
      ? path.posix.join('/', ...parts)
      : path.posix.join(base.prefixDir, ...parts);
  const binDir = joinPrefix('bin');
  return {
    ...base,
    libDir: joinPrefix('lib', 'tilde'),
    portableNodeDir: joinPrefix('lib', 'tilde-node'),
    binDir,
    tildeBin: path.posix.join(binDir, 'tilde'),
    agentdBin: path.posix.join(binDir, 'tilde-agentd'),
    manifestPath: path.posix.join(base.privateStateDir, 'installation.json'),
    stagingDir: path.posix.join(base.privateStateDir, 'staging'),
    upgradeJournalPath: path.posix.join(base.privateStateDir, 'upgrade-journal.json'),
    rollbackDir: path.posix.join(base.privateStateDir, 'rollback'),
    desktopEntryPath: joinPrefix('share', 'applications', 'tilde.desktop'),
    desktopIconPath: joinPrefix('share', 'icons', 'hicolor', 'scalable', 'apps', 'tilde.svg'),
  };
}

/**
 * Derives the installation prefix from an installed launcher path (`<prefix>/bin/tilde`)
 * or compiled CLI entrypoint (`<prefix>/lib/tilde/apps/cli/dist/main.js`).
 */
export function resolvePrefixFromLauncher(launcherPath: string): string {
  const normalized = path.posix.normalize(path.resolve(launcherPath));
  const parent = path.posix.dirname(normalized);
  if (path.posix.basename(parent) === 'bin') {
    return path.posix.dirname(parent);
  }
  const marker = '/lib/tilde/';
  const idx = normalized.lastIndexOf(marker);
  if (idx > 0) {
    return normalized.slice(0, idx);
  }
  if (idx === 0) {
    return '/';
  }
  return parent;
}

export class UnsafePrivateDirError extends Error {
  readonly code = 'UNSAFE_PRIVATE_DIR';

  constructor(message: string, readonly reason?: 'permissions') {
    super(`UNSAFE_PRIVATE_DIR: ${message}`);
    this.name = 'UnsafePrivateDirError';
  }
}

function defaultUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function resolveXdgDir(value: string | undefined, fallback: string): string {
  if (value && path.isAbsolute(value)) {
    return path.join(value, 'tilde');
  }
  return fallback;
}

/**
 * Resolves Tilde's XDG data, config, Pi-compatible auth, and runtime socket paths.
 * Falls back to `/tmp/tilde-<uid>` when `XDG_RUNTIME_DIR` is unset or non-absolute.
 */
export function resolveRuntimePaths(
  env: NodeJS.ProcessEnv = process.env,
  uid: number = defaultUid(),
): RuntimePaths {
  const homeDir = env.HOME && path.isAbsolute(env.HOME) ? path.normalize(env.HOME) : os.homedir();

  const dataDir = resolveXdgDir(
    env.XDG_DATA_HOME,
    path.join(homeDir, '.local', 'share', 'tilde'),
  );
  const configDir = resolveXdgDir(
    env.XDG_CONFIG_HOME,
    path.join(homeDir, '.config', 'tilde'),
  );
  const socketDir = resolveXdgDir(
    env.XDG_RUNTIME_DIR,
    path.join('/tmp', `tilde-${uid}`),
  );

  return {
    dataDir,
    stateDbPath: path.join(dataDir, 'state.sqlite'),
    workspaceDbPath: path.join(dataDir, 'workspace.sqlite'),
    memoryPath: path.join(dataDir, 'memory.md'),
    runsDir: path.join(dataDir, 'runs'),
    configDir,
    configPath: path.join(configDir, 'config.json'),
    skillsDir: path.join(configDir, 'skills'),
    workspaceManifestPath: path.join(configDir, 'workspace-manifest.json'),
    defaultPiAuthPath: path.join(homeDir, '.pi', 'agent', 'auth.json'),
    socketDir,
    socketPath: path.join(socketDir, 'agentd.sock'),
    webStatePath: path.join(socketDir, 'web.json'),
    webAccessPath: path.join(dataDir, 'web-access.sqlite'),
    webAccessMarkerPath: path.join(configDir, 'web-access.json'),
    webLockPath: path.join(socketDir, 'web.lock'),
    maintenancePath: path.join(dataDir, 'maintenance.lock'),
  };
}

function assertSafeDirStats(dirPath: string, stats: Stats, expectedUid: number): void {
  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked directory path: ${dirPath}`);
  }
  if (!stats.isDirectory()) {
    throw new UnsafePrivateDirError(`Path exists and is not a directory: ${dirPath}`);
  }
  if (stats.uid !== expectedUid) {
    throw new UnsafePrivateDirError(
      `Directory owner UID ${stats.uid} does not match expected UID ${expectedUid}: ${dirPath}`,
    );
  }
}

async function createDirAtomically(dirPath: string): Promise<boolean> {
  try {
    await fs.mkdir(dirPath, { mode: 0o700 });
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      return false;
    }
    if (code === 'ENOENT') {
      const parent = path.dirname(dirPath);
      if (parent !== dirPath) {
        await fs.mkdir(parent, { recursive: true, mode: 0o700 });
      }
      try {
        await fs.mkdir(dirPath, { mode: 0o700 });
        return true;
      } catch (retryErr) {
        if ((retryErr as NodeJS.ErrnoException).code === 'EEXIST') {
          return false;
        }
        throw retryErr;
      }
    }
    throw err;
  }
}

/**
 * Ensures `dirPath` exists as a non-symlink `0700` directory owned by `expectedUid`.
 * Refuses pre-existing directories that have group/other permissions (`mode & 0o077 !== 0`).
 */
export async function ensurePrivateDir(
  dirPath: string,
  expectedUid: number = defaultUid(),
): Promise<void> {
  const resolvedPath = path.resolve(dirPath);
  const createdByUs = await createDirAtomically(resolvedPath);
  let stats = await fs.lstat(resolvedPath);

  assertSafeDirStats(resolvedPath, stats, expectedUid);

  if (!createdByUs && (stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(
      `Existing directory has unsafe permissions (${(stats.mode & 0o777).toString(8).padStart(4, '0')}): ${resolvedPath}`,
      'permissions',
    );
  }

  if ((stats.mode & 0o777) !== 0o700) {
    await fs.chmod(resolvedPath, 0o700);
    stats = await fs.lstat(resolvedPath);
    assertSafeDirStats(resolvedPath, stats, expectedUid);
  }

  if ((stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(
      `Directory retains unsafe permissions (${(stats.mode & 0o777).toString(8).padStart(4, '0')}): ${resolvedPath}`,
    );
  }
}
