import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendScheduleDiagnostic,
  assertValidBindingId,
  quoteCronLauncher,
  readInstallation,
  type ScheduleDiagnosticCode,
} from '@tilde/linux';
import {
  connectDaemon,
  ensurePrivateDir,
  resolvePrefixFromLauncher,
  resolveRuntimePaths,
  resolveScheduleInstallPaths,
  type DaemonClient,
} from '@tilde/protocol';
import { ExitCode } from './context.js';

export interface ScheduleRuntimeMetadata {
  version: 1;
  uid: number;
  installationId: string;
  launcherPath: string;
  prefixDir: string;
  homeDir: string;
  xdgDataHome?: string;
  xdgConfigHome?: string;
  xdgRuntimeDir?: string;
  dataDir: string;
  configDir: string;
  socketDir: string;
  socketPath: string;
  updatedAt: string;
}

export interface WriteScheduleRuntimeMetadataOptions {
  prefixDir: string;
  uid?: number;
  installationId: string;
  launcherPath: string;
  env?: NodeJS.ProcessEnv;
}

export interface RunBindingOptions {
  prefixDir?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  connectSocket?: (socketPath: string) => Promise<DaemonClient>;
  /** Never invoked by runBinding; exists strictly for tests to assert zero daemon spawns. */
  spawnDaemon?: () => Promise<void>;
  /** Never invoked by runBinding; exists strictly for tests to assert silent output. */
  writeStdout?: (chunk: string) => void;
  writeStderr?: (chunk: string) => void;
  now?: () => Date;
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function resolveDefaultPrefixFromSelf(): string {
  const selfPath = fileURLToPath(import.meta.url);
  return resolvePrefixFromLauncher(selfPath);
}

async function assertOwnedPrivateFile(filePath: string, expectedUid: number): Promise<void> {
  const dirStats = await fs.lstat(path.dirname(filePath));
  if (
    dirStats.isSymbolicLink() ||
    !dirStats.isDirectory() ||
    dirStats.uid !== expectedUid ||
    (dirStats.mode & 0o077) !== 0
  ) {
    throw new Error('METADATA_INVALID: Private runtime directory ownership or mode check failed');
  }
  const fileStats = await fs.lstat(filePath);
  if (
    fileStats.isSymbolicLink() ||
    !fileStats.isFile() ||
    fileStats.uid !== expectedUid ||
    (fileStats.mode & 0o077) !== 0
  ) {
    throw new Error('METADATA_INVALID: Private runtime metadata file ownership or mode check failed');
  }
}

function parseRuntimeMetadata(raw: string): ScheduleRuntimeMetadata {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (
    parsed.version !== 1 ||
    typeof parsed.uid !== 'number' ||
    !Number.isInteger(parsed.uid) ||
    parsed.uid <= 0 ||
    typeof parsed.installationId !== 'string' ||
    parsed.installationId.trim().length === 0 ||
    typeof parsed.launcherPath !== 'string' ||
    !path.posix.isAbsolute(parsed.launcherPath) ||
    typeof parsed.prefixDir !== 'string' ||
    !path.posix.isAbsolute(parsed.prefixDir) ||
    typeof parsed.homeDir !== 'string' ||
    !path.posix.isAbsolute(parsed.homeDir) ||
    typeof parsed.dataDir !== 'string' ||
    !path.posix.isAbsolute(parsed.dataDir) ||
    typeof parsed.configDir !== 'string' ||
    !path.posix.isAbsolute(parsed.configDir) ||
    typeof parsed.socketDir !== 'string' ||
    !path.posix.isAbsolute(parsed.socketDir) ||
    typeof parsed.socketPath !== 'string' ||
    !path.posix.isAbsolute(parsed.socketPath) ||
    typeof parsed.updatedAt !== 'string'
  ) {
    throw new Error('METADATA_INVALID: Schedule runtime metadata is missing required fields');
  }

  return {
    version: 1,
    uid: parsed.uid,
    installationId: parsed.installationId,
    launcherPath: parsed.launcherPath,
    prefixDir: parsed.prefixDir,
    homeDir: parsed.homeDir,
    ...(typeof parsed.xdgDataHome === 'string' && path.posix.isAbsolute(parsed.xdgDataHome)
      ? { xdgDataHome: parsed.xdgDataHome }
      : {}),
    ...(typeof parsed.xdgConfigHome === 'string' && path.posix.isAbsolute(parsed.xdgConfigHome)
      ? { xdgConfigHome: parsed.xdgConfigHome }
      : {}),
    ...(typeof parsed.xdgRuntimeDir === 'string' && path.posix.isAbsolute(parsed.xdgRuntimeDir)
      ? { xdgRuntimeDir: parsed.xdgRuntimeDir }
      : {}),
    dataDir: parsed.dataDir,
    configDir: parsed.configDir,
    socketDir: parsed.socketDir,
    socketPath: parsed.socketPath,
    updatedAt: parsed.updatedAt,
  };
}

/**
 * Persists validated host UID, installation ID, launcher path, XDG roots, and socket
 * identity inside the private installation prefix directory (`0700` dir, `0600` file).
 */
export async function writeScheduleRuntimeMetadata(
  options: WriteScheduleRuntimeMetadataOptions,
): Promise<ScheduleRuntimeMetadata> {
  const uid = options.uid ?? currentUid();
  if (uid <= 0) {
    throw new Error('ROOT_FORBIDDEN: Cannot persist schedule runtime metadata for root');
  }
  quoteCronLauncher(options.launcherPath);

  const env = options.env ?? process.env;
  const homeDir =
    env.HOME && path.isAbsolute(env.HOME) ? path.normalize(env.HOME) : os.homedir();
  const xdgDataHome =
    env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? path.normalize(env.XDG_DATA_HOME)
      : undefined;
  const xdgConfigHome =
    env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? path.normalize(env.XDG_CONFIG_HOME)
      : undefined;
  const xdgRuntimeDir =
    env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)
      ? path.normalize(env.XDG_RUNTIME_DIR)
      : undefined;

  const resolved = resolveRuntimePaths(
    {
      HOME: homeDir,
      ...(xdgDataHome ? { XDG_DATA_HOME: xdgDataHome } : {}),
      ...(xdgConfigHome ? { XDG_CONFIG_HOME: xdgConfigHome } : {}),
      ...(xdgRuntimeDir ? { XDG_RUNTIME_DIR: xdgRuntimeDir } : {}),
    },
    uid,
  );
  const installPaths = resolveScheduleInstallPaths(options.prefixDir);
  await ensurePrivateDir(installPaths.privateStateDir, uid);

  const metadata: ScheduleRuntimeMetadata = {
    version: 1,
    uid,
    installationId: options.installationId,
    launcherPath: path.posix.normalize(options.launcherPath),
    prefixDir: installPaths.prefixDir,
    homeDir,
    ...(xdgDataHome ? { xdgDataHome } : {}),
    ...(xdgConfigHome ? { xdgConfigHome } : {}),
    ...(xdgRuntimeDir ? { xdgRuntimeDir } : {}),
    dataDir: resolved.dataDir,
    configDir: resolved.configDir,
    socketDir: resolved.socketDir,
    socketPath: resolved.socketPath,
    updatedAt: new Date().toISOString(),
  };

  const payload = `${JSON.stringify(metadata, null, 2)}\n`;
  const tmpPath = path.join(
    installPaths.privateStateDir,
    `.runtime.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, installPaths.runtimeMetaPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  return metadata;
}

export async function readScheduleRuntimeMetadata(
  prefixDir: string,
  expectedUid: number = currentUid(),
): Promise<ScheduleRuntimeMetadata> {
  const installPaths = resolveScheduleInstallPaths(prefixDir);
  await assertOwnedPrivateFile(installPaths.runtimeMetaPath, expectedUid);
  const raw = await fs.readFile(installPaths.runtimeMetaPath, 'utf8');
  const meta = parseRuntimeMetadata(raw);
  if (meta.uid !== expectedUid) {
    throw new Error('UID_MISMATCH: Runtime metadata UID does not match current user');
  }
  if (meta.prefixDir !== installPaths.prefixDir) {
    throw new Error('METADATA_INVALID: Runtime metadata prefix mismatch');
  }
  const recomputed = resolveRuntimePaths(
    {
      HOME: meta.homeDir,
      ...(meta.xdgDataHome ? { XDG_DATA_HOME: meta.xdgDataHome } : {}),
      ...(meta.xdgConfigHome ? { XDG_CONFIG_HOME: meta.xdgConfigHome } : {}),
      ...(meta.xdgRuntimeDir ? { XDG_RUNTIME_DIR: meta.xdgRuntimeDir } : {}),
    },
    meta.uid,
  );
  if (
    recomputed.socketPath !== meta.socketPath ||
    recomputed.dataDir !== meta.dataDir ||
    recomputed.configDir !== meta.configDir
  ) {
    throw new Error('METADATA_INVALID: Persisted runtime paths do not match protocol derivation');
  }
  return meta;
}

/**
 * Resolves the verified installation identity shared between cron runtime metadata
 * and the installation manifest v1 when either is present for `prefixDir`.
 */
export async function resolveVerifiedInstallationId(
  prefixDir: string,
  expectedUid: number = currentUid(),
): Promise<{
  installationId?: string;
  source?: 'manifest' | 'schedule-runtime';
  mismatch?: { manifestId: string; runtimeId: string };
}> {
  let manifestId: string | undefined;
  let runtimeId: string | undefined;

  try {
    const manifest = await readInstallation(prefixDir, { expectedUid });
    manifestId = manifest.installationId;
  } catch {
    // Manifest may not exist on legacy or development checkouts.
  }

  try {
    const meta = await readScheduleRuntimeMetadata(prefixDir, expectedUid);
    runtimeId = meta.installationId;
  } catch {
    // Schedule runtime metadata exists only once schedules are initialized.
  }

  if (manifestId && runtimeId && manifestId !== runtimeId) {
    return {
      installationId: manifestId,
      source: 'manifest',
      mismatch: { manifestId, runtimeId },
    };
  }
  if (manifestId) {
    return { installationId: manifestId, source: 'manifest' };
  }
  if (runtimeId) {
    return { installationId: runtimeId, source: 'schedule-runtime' };
  }
  return {};
}

async function assertSafeSocketDir(socketDir: string, expectedUid: number): Promise<void> {
  const stats = await fs.lstat(socketDir);
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    stats.uid !== expectedUid ||
    (stats.mode & 0o077) !== 0
  ) {
    throw new Error('SOCKET_UNSAFE: Runtime socket directory failed ownership/permission verification');
  }
}

/**
 * Silent, non-interactive cron trigger entry point.
 * Resolves the intended installation and running daemon strictly from private
 * prefix metadata without trusting cron cwd, PATH, or shell variables.
 * Never spawns or autostarts a daemon, and emits zero bytes to stdout/stderr.
 */
export async function runBinding(
  bindingId: string,
  options?: RunBindingOptions,
): Promise<number> {
  const uid = options?.uid ?? currentUid();
  const prefixDir = options?.prefixDir ?? resolveDefaultPrefixFromSelf();
  const installPaths = resolveScheduleInstallPaths(prefixDir);
  const nowIso = (): string => (options?.now ? options.now() : new Date()).toISOString();

  const recordDiagnostic = async (
    code: ScheduleDiagnosticCode,
    category: string,
  ): Promise<void> => {
    try {
      if (uid > 0) {
        await appendScheduleDiagnostic(
          installPaths.diagnosticsPath,
          { bindingId, code, category, observedAt: nowIso() },
          uid,
        );
      }
    } catch {
      // Never print diagnostics errors to stdout/stderr during cron invocation.
    }
  };

  if (uid <= 0) {
    return ExitCode.Error;
  }

  try {
    assertValidBindingId(bindingId);
  } catch {
    await recordDiagnostic('INVALID_BINDING', 'invalid_binding_id');
    return ExitCode.Usage;
  }

  let meta: ScheduleRuntimeMetadata;
  try {
    meta = await readScheduleRuntimeMetadata(prefixDir, uid);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const msg = err instanceof Error ? err.message : '';
    if (code === 'ENOENT') {
      await recordDiagnostic('METADATA_MISSING', 'runtime_metadata_missing');
    } else if (msg.startsWith('UID_MISMATCH')) {
      await recordDiagnostic('UID_MISMATCH', 'uid_mismatch');
    } else {
      await recordDiagnostic('METADATA_INVALID', 'runtime_metadata_invalid');
    }
    return ExitCode.DaemonUnavailable;
  }

  try {
    await assertSafeSocketDir(meta.socketDir, uid);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      await recordDiagnostic('DAEMON_OFFLINE', 'socket_dir_missing');
    } else {
      await recordDiagnostic('SOCKET_UNSAFE', 'socket_dir_unsafe');
    }
    return ExitCode.DaemonUnavailable;
  }

  const connectFn = options?.connectSocket ?? ((socketPath: string) => connectDaemon(socketPath));
  let client: DaemonClient | undefined;
  try {
    // Explicitly never autostart: connect directly to the persisted Unix socket.
    client = await connectFn(meta.socketPath);
  } catch {
    await recordDiagnostic('DAEMON_OFFLINE', 'daemon_unreachable');
    return ExitCode.DaemonUnavailable;
  }

  try {
    const health = await client.call('health', undefined);
    if (!health?.ok) {
      await recordDiagnostic('DAEMON_OFFLINE', 'daemon_unhealthy');
      return ExitCode.DaemonUnavailable;
    }
    if (!health.installationId || health.installationId !== meta.installationId) {
      await recordDiagnostic('INSTALLATION_MISMATCH', 'installation_id_mismatch');
      return ExitCode.Error;
    }

    const triggerResult = await client.call('schedules.trigger', { bindingId });
    if (triggerResult.status === 'admitted') {
      return ExitCode.Ok;
    }
    await recordDiagnostic('TRIGGER_REFUSED', triggerResult.code ?? 'refused');
    return ExitCode.Error;
  } catch {
    await recordDiagnostic('TRIGGER_ERROR', 'rpc_error');
    return ExitCode.Error;
  } finally {
    client.close();
  }
}
