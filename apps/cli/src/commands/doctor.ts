import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCrontabPolicy,
  createSystemCrontabRunner,
  detectDesktopSession,
  inspectInstallation,
  parseTildeCronMarkers,
  readUserCrontab,
  UserCronError,
  type InstallationReport,
} from '@tilde/linux';
import {
  CURRENT_WORKSPACE_SCHEMA,
  resolveInstallationPaths,
  resolvePrefixFromLauncher,
  type MachineProfile,
  type SchedulesListResult,
  type WorkspaceManifest,
} from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import type { DaemonStatus } from '../autostart.js';
import { DaemonRpcError } from '../client.js';
import { CLI_VERSION, ExitCode, type CliContext } from '../context.js';
import { resolveVerifiedInstallationId } from '../schedule-runtime.js';
import { findExecutable, probeSystemdUser, runCommand } from '../system.js';
import {
  inspectWebAccessCompatibility,
  probeWebService,
  SERVICE_HINT,
  webServiceOwns,
  type WebAccessCompatibilityReport,
} from '../web-service.js';
import { inspectExistingBridge } from './web.js';

export interface DoctorReport {
  versions: {
    cli: string;
    daemon?: string;
    web?: string;
    protocolCompatible: boolean;
    warnings: string[];
  };
  schemas: {
    expectedWorkspaceSchema: number;
    daemonWorkspaceSchema?: number;
    manifestSchema?: number;
    manifestPhase?: string;
    compatible: boolean;
    issue?: string;
  };
  installation: {
    prefix: string;
    status: InstallationReport['status'];
    installationId?: string;
    version?: string;
    runtimeOwned: boolean;
    managedRemoval: boolean;
    adoptionRequired: boolean;
    modifiedFiles: string[];
    missingFiles: string[];
    unsafeFiles: string[];
    permissionIssues: string[];
    packageManagerHint?: string;
    identityMismatch?: boolean;
    warnings: string[];
    nextSteps: string[];
  };
  node: { version: string; ok: boolean };
  daemon: DaemonStatus & { error?: string; installationId?: string };
  systemd: {
    available: boolean;
    unitInstalled: boolean;
    unitActive: boolean;
    unitEnabled: boolean;
    linger?: boolean;
  };
  web: Awaited<ReturnType<typeof probeWebService>> & {
    running: boolean;
    bootReady: boolean;
    version?: string;
    accessMode: WebAccessCompatibilityReport['mode'];
    publicOrigin?: string;
    restoreClaimPending: boolean;
    accessCompatible: boolean;
    accessError?: string;
  };
  auth: {
    piAuthPath: string;
    piAuthFound: boolean;
    error?: string;
    configuredProviders: string[];
    defaultProvider?: string;
    defaultModel?: string;
  };
  profiles?: {
    count: number;
    availableCount: number;
    unavailableIds: string[];
  };
  privilege: {
    sudo?: string;
    setsid?: string;
    pkexec?: string;
    tty: boolean;
  };
  desktop: {
    graphicalSession: boolean;
    sessionType: string;
    desktop?: string;
    opener?: string;
    notifySend?: string;
    desktopEntryInstalled: boolean;
    desktopEntryPath?: string;
  };
  memory?: {
    path: string;
    revision?: string;
    byteLength?: number;
    profileConflicts?: number;
  };
  schedules?: {
    cronAvailable: boolean;
    cronError?: string;
    hostZone?: string;
    armedCount: number;
    issues: Array<{
      kind: 'orphaned' | 'missing' | 'edited' | 'duplicate' | 'unverified';
      bindingId?: string;
      scheduleId?: string;
      detail: string;
    }>;
    note: string;
  };
  profile?: MachineProfile;
}

const MIN_NODE_VERSION = [22, 19, 0] as const;

function isNodeVersionSupported(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const [reqMajor, reqMinor, reqPatch] = MIN_NODE_VERSION;
  if (major !== reqMajor) {
    return major > reqMajor;
  }
  if (minor !== reqMinor) {
    return minor > reqMinor;
  }
  return patch >= reqPatch;
}

function isMethodNotFoundError(err: unknown): boolean {
  return (
    err instanceof DaemonRpcError &&
    (err.rpcCode === -32601 || err.code === 'METHOD_NOT_FOUND')
  );
}

function safeUsername(): string | undefined {
  try {
    return os.userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readWebPackageVersion(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve('@tilde/web/package.json');
    const pkg = require(pkgPath) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim().length > 0
      ? pkg.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveDoctorPrefix(env: NodeJS.ProcessEnv, explicitPrefix?: string): string {
  if (explicitPrefix && path.isAbsolute(explicitPrefix)) {
    return path.posix.normalize(explicitPrefix);
  }
  if (env.TILDE_INSTALL_PREFIX && path.isAbsolute(env.TILDE_INSTALL_PREFIX)) {
    return path.posix.normalize(env.TILDE_INSTALL_PREFIX);
  }
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.includes('/lib/tilde/')) {
    return resolvePrefixFromLauncher(selfPath);
  }
  if (env.HOME && path.isAbsolute(env.HOME)) {
    return path.posix.join(path.posix.normalize(env.HOME), '.local');
  }
  return resolvePrefixFromLauncher(selfPath);
}

async function readWorkspaceManifestFile(
  manifestPath: string,
): Promise<{ schema?: number; phase?: string; error?: string }> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceManifest>;
    if (typeof parsed.expectedSchema === 'number' && Number.isInteger(parsed.expectedSchema)) {
      return {
        schema: parsed.expectedSchema,
        ...(typeof parsed.phase === 'string' ? { phase: parsed.phase } : {}),
      };
    }
    return { error: 'Workspace manifest is missing expectedSchema' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {};
    }
    return { error: errorMessage(err) };
  }
}

async function probeLinger(env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
  const loginctl = await findExecutable('loginctl', env);
  const user = env.USER?.trim() || env.LOGNAME?.trim() || safeUsername();
  if (!loginctl || !user) {
    return undefined;
  }
  try {
    const res = await runCommand(
      loginctl,
      ['show-user', user, '-p', 'Linger', '--value'],
      { env, timeoutMs: 2000 },
    );
    if (res.code !== 0) {
      return undefined;
    }
    const value = res.stdout.trim().toLowerCase();
    if (value === 'yes') {
      return true;
    }
    if (value === 'no') {
      return false;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isInteractiveTty(ctx: CliContext): boolean {
  const stdinIsTty = Boolean('isTTY' in ctx.stdin && ctx.stdin.isTTY);
  return stdinIsTty && Boolean(ctx.stdout.isTTY);
}

export interface CollectDoctorOptions {
  prefix?: string;
}

/**
 * Collects Node, installation ownership, version/schema compatibility, daemon,
 * systemd, web access, auth/profiles, privilege, desktop, cron, and profile diagnostics
 * without starting any stopped services or exposing credentials.
 */
export async function collectDoctorReport(
  ctx: CliContext,
  options?: CollectDoctorOptions,
): Promise<DoctorReport> {
  const nodeVersion = process.versions.node;
  const node = {
    version: nodeVersion,
    ok: isNodeVersionSupported(nodeVersion),
  };

  const prefix = resolveDoctorPrefix(ctx.env, options?.prefix);
  const installPaths = resolveInstallationPaths(prefix);
  const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;

  const [
    systemdProbe,
    sudo,
    setsid,
    pkexec,
    xdgOpen,
    notifySend,
    service,
    gateway,
    webAccess,
    installReport,
    verifiedIdentity,
    workspaceManifestInfo,
    desktopEntryPresent,
  ] = await Promise.all([
    probeSystemdUser(ctx.env),
    findExecutable('sudo', ctx.env),
    findExecutable('setsid', ctx.env),
    findExecutable('pkexec', ctx.env),
    findExecutable('xdg-open', ctx.env),
    findExecutable('notify-send', ctx.env),
    probeWebService(ctx.env),
    inspectExistingBridge(ctx.paths).catch(() => undefined),
    inspectWebAccessCompatibility(ctx.paths, uid),
    inspectInstallation(prefix, { expectedUid: uid, paths: ctx.paths, env: ctx.env }),
    resolveVerifiedInstallationId(prefix, uid),
    readWorkspaceManifestFile(ctx.paths.workspaceManifestPath),
    fs
      .lstat(installPaths.desktopEntryPath)
      .then((st) => st.isFile() && !st.isSymbolicLink())
      .catch(() => false),
  ]);

  const linger = systemdProbe.available ? await probeLinger(ctx.env) : undefined;
  const webVersion = readWebPackageVersion();
  const web: DoctorReport['web'] = {
    ...service,
    running: !!gateway,
    bootReady: !!(
      gateway &&
      service.available &&
      service.installed &&
      service.active &&
      service.enabled &&
      linger &&
      (await webServiceOwns(ctx.env, gateway.pid))
    ),
    ...(webVersion ? { version: webVersion } : {}),
    accessMode: webAccess.mode,
    ...(webAccess.origin ? { publicOrigin: webAccess.origin } : {}),
    restoreClaimPending: webAccess.restoreClaimPending,
    accessCompatible: webAccess.compatible,
    ...(webAccess.error ? { accessError: webAccess.error } : {}),
  };
  const systemd: DoctorReport['systemd'] = {
    ...systemdProbe,
    ...(linger !== undefined ? { linger } : {}),
  };

  const privilege: DoctorReport['privilege'] = {
    ...(sudo !== undefined ? { sudo } : {}),
    ...(setsid !== undefined ? { setsid } : {}),
    ...(pkexec !== undefined ? { pkexec } : {}),
    tty: isInteractiveTty(ctx),
  };

  const sessionInfo = detectDesktopSession(ctx.env);
  const graphicalSession =
    sessionInfo.sessionType === 'wayland' ||
    sessionInfo.sessionType === 'x11' ||
    Boolean(ctx.env.DISPLAY || ctx.env.WAYLAND_DISPLAY);
  const desktop: DoctorReport['desktop'] = {
    graphicalSession,
    sessionType: sessionInfo.sessionType,
    ...(sessionInfo.desktop ? { desktop: sessionInfo.desktop } : {}),
    ...(xdgOpen ? { opener: xdgOpen } : {}),
    ...(notifySend ? { notifySend } : {}),
    desktopEntryInstalled: desktopEntryPresent,
    ...(desktopEntryPresent ? { desktopEntryPath: installPaths.desktopEntryPath } : {}),
  };

  const installationWarnings = [...installReport.warnings];
  if (verifiedIdentity.mismatch) {
    installationWarnings.push(
      'Installation manifest ID and cron runtime identity differ; re-run installation or schedule verification.',
    );
  }
  const installation: DoctorReport['installation'] = {
    prefix: installReport.prefix,
    status: installReport.status,
    ...(installReport.installationId ? { installationId: installReport.installationId } : {}),
    ...(installReport.version ? { version: installReport.version } : {}),
    runtimeOwned: installReport.runtimeOwned,
    managedRemoval: installReport.managedRemoval,
    adoptionRequired: installReport.adoptionRequired,
    modifiedFiles: installReport.modifiedFiles,
    missingFiles: installReport.missingFiles,
    unsafeFiles: installReport.unsafeFiles,
    permissionIssues: installReport.permissionIssues,
    ...(installReport.packageManagerHint ? { packageManagerHint: installReport.packageManagerHint } : {}),
    ...(verifiedIdentity.mismatch ? { identityMismatch: true } : {}),
    warnings: installationWarnings,
    nextSteps: installReport.nextSteps,
  };

  const schemas: DoctorReport['schemas'] = {
    expectedWorkspaceSchema: CURRENT_WORKSPACE_SCHEMA,
    ...(workspaceManifestInfo.schema !== undefined
      ? { manifestSchema: workspaceManifestInfo.schema }
      : {}),
    ...(workspaceManifestInfo.phase ? { manifestPhase: workspaceManifestInfo.phase } : {}),
    compatible:
      workspaceManifestInfo.error === undefined &&
      (workspaceManifestInfo.schema === undefined ||
        workspaceManifestInfo.schema <= CURRENT_WORKSPACE_SCHEMA) &&
      (workspaceManifestInfo.phase === undefined || workspaceManifestInfo.phase === 'ready'),
    ...(workspaceManifestInfo.error
      ? { issue: workspaceManifestInfo.error }
      : workspaceManifestInfo.schema !== undefined &&
          workspaceManifestInfo.schema > CURRENT_WORKSPACE_SCHEMA
        ? {
            issue: `Workspace schema v${workspaceManifestInfo.schema} is newer than supported v${CURRENT_WORKSPACE_SCHEMA}`,
          }
        : workspaceManifestInfo.phase && workspaceManifestInfo.phase !== 'ready'
          ? { issue: `Workspace migration phase is "${workspaceManifestInfo.phase}"` }
          : {}),
  };

  const versions: DoctorReport['versions'] = {
    cli: CLI_VERSION,
    ...(webVersion ? { web: webVersion } : {}),
    protocolCompatible: true,
    warnings: [],
  };

  let daemon: DoctorReport['daemon'] = {
    running: false,
    socketPath: ctx.paths.socketPath,
  };
  let auth: DoctorReport['auth'] = {
    piAuthPath: ctx.paths.defaultPiAuthPath,
    piAuthFound: false,
    configuredProviders: [],
  };
  let profiles: DoctorReport['profiles'];
  let profile: MachineProfile | undefined;
  let memory: DoctorReport['memory'];
  let schedules: DoctorReport['schedules'];

  let client;
  try {
    // Doctor is strictly diagnostic: never start a stopped daemon or gateway.
    client = await ctx.connect({ autostart: false });
  } catch (err) {
    daemon = {
      running: false,
      socketPath: ctx.paths.socketPath,
      error: errorMessage(err),
    };
    schedules = await inspectUserCronSchedules(ctx.env, undefined);
    return {
      versions,
      schemas,
      installation,
      node,
      daemon,
      systemd,
      web,
      auth,
      privilege,
      desktop,
      ...(schedules !== undefined ? { schedules } : {}),
    };
  }

  try {
    const [
      healthRes,
      workspaceRes,
      piAuthRes,
      providersRes,
      configRes,
      profilesRes,
      profileRes,
      memoryRes,
      schedulesRes,
    ] = await Promise.allSettled([
      client.call('health', undefined),
      client.call('workspace.status', undefined),
      client.call('auth.detectPi', undefined),
      client.call('auth.listProviders', undefined),
      client.call('config.get', undefined),
      client.call('models.profiles', undefined),
      client.call('profile.refresh', undefined),
      client.call('memory.get', undefined),
      client.call('schedules.list', undefined),
    ]);

    const manager: DaemonStatus['manager'] = systemd.unitActive ? 'systemd' : 'spawned';
    if (healthRes.status === 'fulfilled') {
      daemon = {
        running: true,
        pid: healthRes.value.pid,
        version: healthRes.value.version,
        manager,
        socketPath: ctx.paths.socketPath,
        ...(healthRes.value.installationId
          ? { installationId: healthRes.value.installationId }
          : {}),
      };
      versions.daemon = healthRes.value.version;
      if (healthRes.value.version !== CLI_VERSION) {
        versions.warnings.push(
          `CLI (${CLI_VERSION}) and running daemon (${healthRes.value.version}) versions differ; restart or upgrade tilde-agentd.`,
        );
      }
      if (
        installation.installationId &&
        healthRes.value.installationId &&
        installation.installationId !== healthRes.value.installationId
      ) {
        installation.identityMismatch = true;
        installation.warnings.push(
          'Running daemon installationId differs from the manifest at this prefix.',
        );
      }
    } else if (isMethodNotFoundError(healthRes.reason)) {
      daemon = {
        running: true,
        manager,
        socketPath: ctx.paths.socketPath,
      };
    } else {
      daemon = {
        running: false,
        socketPath: ctx.paths.socketPath,
        error: errorMessage(healthRes.reason),
      };
    }

    if (workspaceRes.status === 'fulfilled') {
      schemas.daemonWorkspaceSchema = workspaceRes.value.schema;
      if (workspaceRes.value.schema > CURRENT_WORKSPACE_SCHEMA) {
        schemas.compatible = false;
        schemas.issue = `Daemon workspace schema v${workspaceRes.value.schema} is newer than CLI expected v${CURRENT_WORKSPACE_SCHEMA}`;
        versions.protocolCompatible = false;
      }
    } else if (daemon.running && isMethodNotFoundError(workspaceRes.reason)) {
      versions.warnings.push(
        'Running daemon does not report workspace.status (likely a 0.2.x daemon; 0.3 workspace controls unavailable until upgraded).',
      );
    }

    const piAuth = piAuthRes.status === 'fulfilled' ? piAuthRes.value : undefined;
    const providers = providersRes.status === 'fulfilled' ? providersRes.value : [];
    const config = configRes.status === 'fulfilled' ? configRes.value : undefined;
    const authError =
      piAuth?.error ??
      (piAuthRes.status === 'rejected'
        ? errorMessage(piAuthRes.reason)
        : providersRes.status === 'rejected'
          ? errorMessage(providersRes.reason)
          : configRes.status === 'rejected'
            ? errorMessage(configRes.reason)
            : undefined);

    const configuredProviders = providers
      .filter((provider) => provider.configured)
      .map((provider) => provider.providerId);

    auth = {
      piAuthPath: piAuth?.path ?? config?.authFile ?? ctx.paths.defaultPiAuthPath,
      piAuthFound: Boolean(piAuth?.found),
      ...(authError !== undefined ? { error: authError } : {}),
      configuredProviders,
      ...(config?.defaultProvider !== undefined
        ? { defaultProvider: config.defaultProvider }
        : {}),
      ...(config?.defaultModel !== undefined ? { defaultModel: config.defaultModel } : {}),
    };

    if (profilesRes.status === 'fulfilled' && Array.isArray(profilesRes.value)) {
      const configuredSet = new Set(configuredProviders);
      const unavailableIds = profilesRes.value
        .filter((p) => !configuredSet.has(p.providerId))
        .map((p) => p.id);
      profiles = {
        count: profilesRes.value.length,
        availableCount: profilesRes.value.length - unavailableIds.length,
        unavailableIds,
      };
    }

    if (profileRes.status === 'fulfilled') {
      profile = profileRes.value;
    }
    if (memoryRes.status === 'fulfilled') {
      const m = memoryRes.value;
      memory = {
        path: ctx.paths.memoryPath,
        ...(m.revision !== undefined ? { revision: m.revision } : {}),
        byteLength: m.byteLength ?? Buffer.byteLength(m.content, 'utf8'),
        ...(m.profileConflicts !== undefined
          ? { profileConflicts: m.profileConflicts.length }
          : {}),
      };
    }
    const schedulesData: SchedulesListResult | undefined =
      schedulesRes.status === 'fulfilled' ? schedulesRes.value : undefined;
    schedules = await inspectUserCronSchedules(ctx.env, schedulesData);
  } finally {
    client.close();
  }

  return {
    versions,
    schemas,
    installation,
    node,
    daemon,
    systemd,
    web,
    auth,
    ...(profiles !== undefined ? { profiles } : {}),
    privilege,
    desktop,
    ...(memory !== undefined ? { memory } : {}),
    ...(schedules !== undefined ? { schedules } : {}),
    ...(profile !== undefined ? { profile } : {}),
  };
}

async function inspectUserCronSchedules(
  env: NodeJS.ProcessEnv,
  schedulesData: SchedulesListResult | undefined,
): Promise<NonNullable<DoctorReport['schedules']>> {
  const issues: NonNullable<DoctorReport['schedules']>['issues'] = [];
  const armedItems = (schedulesData?.items ?? []).filter(
    (item) => item.schedule.status === 'armed' && item.activeBinding,
  );
  const note =
    'User cron is optional; missing cron disables scheduled reports only and does not affect interactive use. An installed crontab entry is distinct from proof that the cron daemon is running.';

  let crontabText: string;
  try {
    crontabText = await readUserCrontab(createSystemCrontabRunner(env));
  } catch (err) {
    if (err instanceof UserCronError && (err.code === 'CRON_MISSING' || err.code === 'CRON_DENIED')) {
      for (const item of armedItems) {
        issues.push({
          kind: 'unverified',
          scheduleId: item.schedule.id,
          bindingId: item.activeBinding!.id,
          detail: `Armed schedule ${item.schedule.id} cannot be verified because user crontab is unavailable`,
        });
      }
      return {
        cronAvailable: false,
        cronError: err.message,
        ...(schedulesData?.hostZone ? { hostZone: schedulesData.hostZone } : {}),
        armedCount: armedItems.length,
        issues,
        note,
      };
    }
    return {
      cronAvailable: false,
      cronError: errorMessage(err),
      ...(schedulesData?.hostZone ? { hostZone: schedulesData.hostZone } : {}),
      armedCount: armedItems.length,
      issues,
      note,
    };
  }

  try {
    checkCrontabPolicy(crontabText);
  } catch (err) {
    issues.push({
      kind: 'unverified',
      detail: errorMessage(err),
    });
  }

  const parsed = parseTildeCronMarkers(crontabText);
  const armedByBindingId = new Map(
    armedItems.map((item) => [item.activeBinding!.id, item]),
  );

  const markerCounts = new Map<string, number>();
  for (const m of parsed.markers) {
    markerCounts.set(m.bindingId, (markerCounts.get(m.bindingId) ?? 0) + 1);
  }
  for (const [bindingId, count] of markerCounts.entries()) {
    if (count > 1) {
      issues.push({
        kind: 'duplicate',
        bindingId,
        detail: `Duplicate crontab marker for binding ${bindingId} (${count} occurrences)`,
      });
    }
  }
  for (const unmarked of parsed.unmarkedScheduleRuns) {
    issues.push({
      kind: 'duplicate',
      bindingId: unmarked.bindingId,
      detail: `Unmarked crontab command references binding ${unmarked.bindingId} on line ${unmarked.lineNumber}`,
    });
  }

  if (!schedulesData) {
    for (const m of parsed.markers) {
      issues.push({
        kind: 'unverified',
        bindingId: m.bindingId,
        detail: `Crontab marker for binding ${m.bindingId} could not be verified because daemon schedules.list is unavailable`,
      });
    }
    return {
      cronAvailable: true,
      armedCount: 0,
      issues,
      note,
    };
  }

  for (const m of parsed.markers) {
    const matched = armedByBindingId.get(m.bindingId);
    if (!matched) {
      issues.push({
        kind: 'orphaned',
        bindingId: m.bindingId,
        detail: `Crontab marker for binding ${m.bindingId} has no matching armed schedule`,
      });
      continue;
    }
    const expectedLine = matched.activeBinding?.cronLine;
    if (expectedLine && m.commandLine !== expectedLine) {
      issues.push({
        kind: 'edited',
        scheduleId: matched.schedule.id,
        bindingId: m.bindingId,
        detail: `Crontab command for schedule ${matched.schedule.id} differs from the reviewed binding`,
      });
    }
  }

  for (const [bindingId, item] of armedByBindingId.entries()) {
    if (!markerCounts.has(bindingId)) {
      issues.push({
        kind: 'missing',
        scheduleId: item.schedule.id,
        bindingId,
        detail: `Armed schedule ${item.schedule.id} is missing its crontab entry for binding ${bindingId}`,
      });
    }
  }

  return {
    cronAvailable: true,
    ...(schedulesData?.hostZone ? { hostZone: schedulesData.hostZone } : {}),
    armedCount: armedItems.length,
    issues,
    note,
  };
}

function formatDoctorReport(ctx: CliContext, report: DoctorReport): string {
  const ok = ctx.style.sage('✓');
  const warn = ctx.style.accent('!');
  const lines: string[] = [];

  lines.push(ctx.style.bold('Installation & compatibility'));
  lines.push(
    `  ${report.installation.status === 'managed' ? ok : warn} Prefix: ${report.installation.prefix} (${report.installation.status})`,
  );
  lines.push(
    `  ${ok} Versions: CLI v${report.versions.cli}${report.versions.daemon ? ` · daemon v${report.versions.daemon}` : ''}${report.versions.web ? ` · web v${report.versions.web}` : ''}`,
  );
  lines.push(
    `  ${report.schemas.compatible ? ok : warn} Workspace schema: expected v${report.schemas.expectedWorkspaceSchema}${report.schemas.daemonWorkspaceSchema !== undefined ? ` · daemon v${report.schemas.daemonWorkspaceSchema}` : ''}${report.schemas.manifestSchema !== undefined ? ` · manifest v${report.schemas.manifestSchema}` : ''}`,
  );
  lines.push(
    `  ${ok} Runtime ownership: ${report.installation.runtimeOwned ? 'portable (Tilde-owned)' : 'system / shared'} · managed removal: ${report.installation.managedRemoval ? 'ready' : 'not enabled'}`,
  );
  for (const w of [...report.versions.warnings, ...report.installation.warnings, ...report.installation.permissionIssues]) {
    lines.push(`  ${warn} ${w}`);
  }
  if (report.schemas.issue) {
    lines.push(`  ${warn} ${report.schemas.issue}`);
  }
  for (const step of report.installation.nextSteps) {
    lines.push(`  ${ctx.style.muted('Next:')} ${step}`);
  }

  lines.push('');
  lines.push(ctx.style.bold('Daemon'));
  if (report.node.ok) {
    lines.push(`  ${ok} Node.js ${report.node.version}`);
  } else {
    lines.push(`  ${warn} Node.js ${report.node.version} (requires >= 22.19.0)`);
  }

  if (report.daemon.running) {
    const details: string[] = [];
    if (report.daemon.pid !== undefined) {
      details.push(`pid ${report.daemon.pid}`);
    }
    if (report.daemon.version !== undefined) {
      details.push(`v${report.daemon.version}`);
    }
    details.push(report.daemon.manager === 'systemd' ? 'systemd' : 'on demand');
    lines.push(`  ${ok} Running (${details.join(', ')})`);
    lines.push(`    ${ctx.style.muted('socket:')} ${report.daemon.socketPath}`);
  } else {
    const suffix = report.daemon.error ? `: ${report.daemon.error}` : '';
    lines.push(`  ${warn} Not running${suffix}`);
    lines.push(`    ${ctx.style.muted('socket:')} ${report.daemon.socketPath}`);
  }

  if (report.systemd.available) {
    const unitState = report.systemd.unitInstalled
      ? `unit installed, ${report.systemd.unitActive ? 'active' : 'inactive'}, ${report.systemd.unitEnabled ? 'enabled' : 'disabled'}`
      : 'unit not installed';
    lines.push(`  ${ok} systemd --user available (${unitState})`);
    if (!report.systemd.linger) {
      lines.push(
        `  ${warn} Background tasks stop at logout unless you run: loginctl enable-linger`,
      );
    }
  } else {
    lines.push(`  ${warn} systemd --user not available (using on-demand daemon)`);
  }

  lines.push('');
  lines.push(ctx.style.bold('Web gateway'));
  lines.push(
    `  Gateway ${report.web.running ? 'running' : 'not running'} · access mode: ${report.web.accessMode}${report.web.publicOrigin ? ` (${report.web.publicOrigin})` : ''}`,
  );
  if (!report.web.accessCompatible && report.web.accessError) {
    lines.push(`  ${warn} ${report.web.accessError}`);
  }
  if (report.web.available && report.web.installed) {
    lines.push(
      `  tilde-web.service ${report.web.enabled ? 'enabled' : 'disabled'}, ${report.web.active ? 'active' : 'inactive'}`,
    );
    lines.push(`  Startup before login: ${report.web.bootReady ? 'ready' : 'not verified'}`);
    if (!report.systemd.linger)
      lines.push('  Startup before login requires user lingering (loginctl enable-linger).');
    if (report.web.enabled && !report.web.running)
      lines.push('  Check the saved address and port with systemctl --user status tilde-web.service.');
  } else {
    lines.push(`  ${SERVICE_HINT}`);
  }

  lines.push('');
  lines.push(ctx.style.bold('Model access'));
  if (report.auth.piAuthFound) {
    lines.push(`  ${ok} Pi auth found (${report.auth.piAuthPath})`);
  } else {
    lines.push(`  ${warn} Pi auth not found (${report.auth.piAuthPath})`);
  }
  if (report.auth.error) {
    lines.push(`  ${warn} ${report.auth.error}`);
  }
  if (report.auth.configuredProviders.length > 0) {
    lines.push(`  ${ok} Configured providers: ${report.auth.configuredProviders.join(', ')}`);
  } else {
    lines.push(`  ${warn} No providers configured — run: tilde setup`);
  }
  if (report.auth.defaultProvider) {
    const defaultLabel = report.auth.defaultModel
      ? `${report.auth.defaultProvider} / ${report.auth.defaultModel}`
      : report.auth.defaultProvider;
    lines.push(`  ${ok} Default model: ${defaultLabel}`);
  } else {
    lines.push(`  ${warn} Default provider not set — run: tilde setup`);
  }
  if (report.profiles) {
    lines.push(
      `  ${report.profiles.unavailableIds.length === 0 ? ok : warn} Saved profiles: ${report.profiles.availableCount}/${report.profiles.count} available`,
    );
  }

  lines.push('');
  lines.push(ctx.style.bold('Privileges & desktop'));
  for (const [name, resolved] of [
    ['sudo', report.privilege.sudo],
    ['setsid', report.privilege.setsid],
    ['pkexec', report.privilege.pkexec],
  ] as const) {
    if (resolved) {
      lines.push(`  ${ok} ${name}: ${resolved}`);
    } else {
      lines.push(`  ${warn} ${name}: not found`);
    }
  }
  if (report.privilege.tty) {
    lines.push(`  ${ok} Interactive TTY available`);
  } else {
    lines.push(`  ${warn} No interactive TTY`);
  }
  lines.push(
    `  ${report.desktop.graphicalSession ? ok : ctx.style.muted('·')} Desktop session: ${report.desktop.sessionType}${report.desktop.desktop ? ` (${report.desktop.desktop})` : ''} · opener: ${report.desktop.opener ?? 'not found'} · desktop entry: ${report.desktop.desktopEntryInstalled ? 'installed' : 'not installed'}`,
  );

  lines.push('');
  lines.push(ctx.style.bold('Machine & context'));
  if (report.profile) {
    const p = report.profile;
    lines.push(`  ${ctx.style.ink(p.distro.prettyName)} · kernel ${p.kernel} · ${p.arch}`);
    const sessionLabel = p.session.desktop
      ? `${p.session.sessionType} (${p.session.desktop})`
      : p.session.sessionType;
    lines.push(`  Host: ${p.hostname} · init: ${p.initSystem} · session: ${sessionLabel}`);
    lines.push(`  CPU: ${p.cpuModel} · RAM: ${p.memoryGb} GB · collected ${p.collectedAt}`);
    if (p.packageManagers.length > 0) {
      lines.push(`  Packages: ${p.packageManagers.join(', ')}`);
    }
  } else {
    lines.push(`  ${warn} Machine profile unavailable`);
  }
  if (report.memory) {
    const revLabel = report.memory.revision ? ` (${report.memory.revision})` : '';
    lines.push(
      `  ${ok} Living memory: ${report.memory.path}${revLabel} · ${report.memory.byteLength ?? 0} B`,
    );
    if ((report.memory.profileConflicts ?? 0) > 0) {
      lines.push(
        `  ${warn} ${report.memory.profileConflicts} possible note conflict(s) with refreshed profile — run: tilde memory print`,
      );
    }
    lines.push(
      `  ${ctx.style.muted('Context note: disabling shared memory in a chat omits memory.md and memory tools for future turns without sandboxing user tools or retracting earlier messages; backups may retain old notes.')}`,
    );
  }

  if (report.schedules) {
    lines.push('');
    lines.push(ctx.style.bold('Scheduled reports (optional user cron)'));
    if (report.schedules.cronAvailable) {
      lines.push(
        `  ${ok} User crontab accessible · armed schedules: ${report.schedules.armedCount}${report.schedules.hostZone ? ` · host zone: ${report.schedules.hostZone}` : ''}`,
      );
    } else {
      lines.push(
        `  ${warn} User crontab unavailable (${report.schedules.cronError ?? 'missing'}) — interactive features remain unaffected`,
      );
    }
    for (const issue of report.schedules.issues) {
      lines.push(`  ${warn} [${issue.kind}] ${issue.detail}`);
    }
    lines.push(`  ${ctx.style.muted(report.schedules.note)}`);
  }

  return lines.join('\n');
}

/**
 * Runs `tilde doctor [--json]`.
 */
export async function runDoctor(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'doctor' }>,
): Promise<number> {
  const report = await collectDoctorReport(ctx);
  if (cmd.json) {
    ctx.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    ctx.stdout.write(`${formatDoctorReport(ctx, report)}\n`);
  }

  const healthy =
    report.daemon.running &&
    report.schemas.compatible &&
    report.web.accessCompatible &&
    report.auth.configuredProviders.length > 0 &&
    Boolean(report.auth.defaultProvider);
  return healthy ? ExitCode.Ok : ExitCode.Error;
}
