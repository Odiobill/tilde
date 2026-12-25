import { probeWebService, SERVICE_HINT, webServiceOwns } from '../web-service.js';
import { inspectExistingBridge } from './web.js';
import os from 'node:os';
import type { MachineProfile } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import type { DaemonStatus } from '../autostart.js';
import { DaemonRpcError } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import { findExecutable, probeSystemdUser, runCommand } from '../system.js';

export interface DoctorReport {
  node: { version: string; ok: boolean };
  daemon: DaemonStatus & { error?: string };
  systemd: {
    available: boolean;
    unitInstalled: boolean;
    unitActive: boolean;
    unitEnabled: boolean;
    linger?: boolean;
  };
  web: Awaited<ReturnType<typeof probeWebService>> & { running: boolean; bootReady: boolean };
  auth: {
    piAuthPath: string;
    piAuthFound: boolean;
    error?: string;
    configuredProviders: string[];
    defaultProvider?: string;
    defaultModel?: string;
  };
  privilege: {
    sudo?: string;
    setsid?: string;
    pkexec?: string;
    tty: boolean;
  };
  memory?: {
    path: string;
    revision?: string;
    byteLength?: number;
    profileConflicts?: number;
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

/**
 * Collects Node, daemon, systemd, auth, privilege, and refreshed machine profile diagnostics.
 */
export async function collectDoctorReport(ctx: CliContext): Promise<DoctorReport> {
  const nodeVersion = process.versions.node;
  const node = {
    version: nodeVersion,
    ok: isNodeVersionSupported(nodeVersion),
  };

  const [systemdProbe, sudo, setsid, pkexec, service, gateway] = await Promise.all([
    probeSystemdUser(ctx.env),
    findExecutable('sudo', ctx.env),
    findExecutable('setsid', ctx.env),
    findExecutable('pkexec', ctx.env),
    probeWebService(ctx.env),
    inspectExistingBridge(ctx.paths).catch(() => undefined),
  ]);

  const linger = systemdProbe.available ? await probeLinger(ctx.env) : undefined;
  const web = {
    ...service,
    running: !!gateway,
    bootReady: !!(gateway && service.available && service.installed && service.active && service.enabled && linger &&
      await webServiceOwns(ctx.env, gateway.pid)),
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

  let daemon: DoctorReport['daemon'] = {
    running: false,
    socketPath: ctx.paths.socketPath,
  };
  let auth: DoctorReport['auth'] = {
    piAuthPath: ctx.paths.defaultPiAuthPath,
    piAuthFound: false,
    configuredProviders: [],
  };
  let profile: MachineProfile | undefined;
  let memory: DoctorReport['memory'];

  let client;
  try {
    client = await ctx.connect({ autostart: true });
  } catch (err) {
    daemon = {
      running: false,
      socketPath: ctx.paths.socketPath,
      error: errorMessage(err),
    };
    return { node, daemon, systemd, web, auth, privilege };
  }

  try {
    const [healthRes, piAuthRes, providersRes, configRes, profileRes, memoryRes] =
      await Promise.allSettled([
        client.call('health', undefined),
        client.call('auth.detectPi', undefined),
        client.call('auth.listProviders', undefined),
        client.call('config.get', undefined),
        client.call('profile.refresh', undefined),
        client.call('memory.get', undefined),
      ]);

    const manager: DaemonStatus['manager'] = systemd.unitActive ? 'systemd' : 'spawned';
    if (healthRes.status === 'fulfilled') {
      daemon = {
        running: true,
        pid: healthRes.value.pid,
        version: healthRes.value.version,
        manager,
        socketPath: ctx.paths.socketPath,
      };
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

    auth = {
      piAuthPath: piAuth?.path ?? config?.authFile ?? ctx.paths.defaultPiAuthPath,
      piAuthFound: Boolean(piAuth?.found),
      ...(authError !== undefined ? { error: authError } : {}),
      configuredProviders: providers
        .filter((provider) => provider.configured)
        .map((provider) => provider.providerId),
      ...(config?.defaultProvider !== undefined
        ? { defaultProvider: config.defaultProvider }
        : {}),
      ...(config?.defaultModel !== undefined ? { defaultModel: config.defaultModel } : {}),
    };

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
  } finally {
    client.close();
  }

  return {
    node,
    daemon,
    systemd,
    web,
    auth,
    privilege,
    ...(memory !== undefined ? { memory } : {}),
    ...(profile !== undefined ? { profile } : {}),
  };
}

function formatDoctorReport(ctx: CliContext, report: DoctorReport): string {
  const ok = ctx.style.sage('✓');
  const warn = ctx.style.accent('!');
  const lines: string[] = [];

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
  lines.push(`  Gateway ${report.web.running ? 'running' : 'not running'}`);
  if (report.web.available && report.web.installed) {
    lines.push(`  tilde-web.service ${report.web.enabled ? 'enabled' : 'disabled'}, ${report.web.active ? 'active' : 'inactive'}`);
    lines.push(`  Startup before login: ${report.web.bootReady ? 'ready' : 'not verified'}`);
    if (!report.systemd.linger) lines.push('  Startup before login requires user lingering (loginctl enable-linger).');
    if (report.web.enabled && !report.web.running) lines.push('  Check the saved address and port with systemctl --user status tilde-web.service.');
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
    lines.push(
      `  ${ok} Configured providers: ${report.auth.configuredProviders.join(', ')}`,
    );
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

  lines.push('');
  lines.push(ctx.style.bold('Privileges'));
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
    report.auth.configuredProviders.length > 0 &&
    Boolean(report.auth.defaultProvider);
  return healthy ? ExitCode.Ok : ExitCode.Error;
}
