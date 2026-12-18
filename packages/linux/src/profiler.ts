import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DesktopSessionInfo, DistroInfo, MachineProfile } from '@tilde/protocol';

const execFileAsync = promisify(execFile);

const PACKAGE_MANAGER_CANDIDATES = [
  'pacman',
  'paru',
  'yay',
  'apt-get',
  'dnf',
  'zypper',
  'apk',
  'flatpak',
  'nix',
  'snap',
] as const;

const DEFAULT_PROBE_TIMEOUT_MS = 400;
const MAX_PROBE_TIMEOUT_MS = 490;
const BYTES_PER_GB = 1024 ** 3;

function unquoteOsReleaseValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\$`])/g, '$1');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses `/etc/os-release` content into normalized distribution metadata.
 */
export function parseOsRelease(raw: string): DistroInfo {
  const fields: Record<string, string> = {};

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const value = unquoteOsReleaseValue(line.slice(eqIndex + 1));
    fields[key] = value;
  }

  const id = fields.ID || 'unknown';
  const name = fields.NAME || fields.PRETTY_NAME || (id !== 'unknown' ? id : 'Linux');
  const version = fields.VERSION_ID ?? '';
  const prettyName = fields.PRETTY_NAME || (version ? `${name} ${version}` : name);

  return { id, name, version, prettyName };
}

/**
 * Detects the active graphical or headless Linux session from environment variables.
 */
export function detectDesktopSession(env: NodeJS.ProcessEnv): DesktopSessionInfo {
  const hyprland = env.HYPRLAND_INSTANCE_SIGNATURE?.trim();
  const sway = env.SWAYSOCK?.trim();
  const waylandDisplay = env.WAYLAND_DISPLAY?.trim();
  const x11Display = env.DISPLAY?.trim();
  const xdgSessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase();
  const xdgCurrentDesktop = env.XDG_CURRENT_DESKTOP?.trim();
  const desktopSession = env.DESKTOP_SESSION?.trim();

  let sessionType: DesktopSessionInfo['sessionType'] = 'headless';
  if (hyprland || sway || waylandDisplay || xdgSessionType === 'wayland') {
    sessionType = 'wayland';
  } else if (x11Display || xdgSessionType === 'x11') {
    sessionType = 'x11';
  }

  if (sessionType === 'headless') {
    return { sessionType: 'headless', desktop: 'headless' };
  }

  let desktop: string;
  if (hyprland) {
    desktop = xdgCurrentDesktop || 'Hyprland';
  } else if (sway) {
    desktop = xdgCurrentDesktop || 'Sway';
  } else {
    desktop = xdgCurrentDesktop || desktopSession || 'unknown';
  }

  return { sessionType, desktop };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableInDir(dir: string, command: string): Promise<boolean> {
  const fullPath = path.join(dir, command);
  try {
    await fs.access(fullPath, fsConstants.X_OK);
    const stats = await fs.stat(fullPath);
    return stats.isFile();
  } catch {
    return false;
  }
}

async function detectPackageManagers(env: NodeJS.ProcessEnv): Promise<string[]> {
  const rawPath = env.PATH ?? '';
  const pathDirs = Array.from(
    new Set(
      rawPath
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  );

  if (pathDirs.length === 0) {
    return [];
  }

  const results = await Promise.all(
    PACKAGE_MANAGER_CANDIDATES.map(async (candidate): Promise<string | null> => {
      for (const dir of pathDirs) {
        if (await isExecutableInDir(dir, candidate)) {
          return candidate;
        }
      }
      return null;
    }),
  );

  return results.filter((item): item is string => item !== null);
}

async function detectInitSystem(env: NodeJS.ProcessEnv): Promise<MachineProfile['initSystem']> {
  const [hasSystemd, hasOpenRc, hasRunit, hasDockerEnv, hasContainerEnv] = await Promise.all([
    pathExists('/run/systemd/system'),
    pathExists('/run/openrc'),
    pathExists('/run/runit'),
    pathExists('/.dockerenv'),
    pathExists('/run/.containerenv'),
  ]);

  if (hasSystemd) {
    return 'systemd';
  }
  if (hasOpenRc) {
    return 'openrc';
  }
  if (hasRunit) {
    return 'runit';
  }
  if (hasDockerEnv || hasContainerEnv || Boolean(env.container?.trim())) {
    return 'container';
  }
  return 'unknown';
}

interface ExecResult {
  stdout: string;
  ok: boolean;
}

async function execBounded(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ExecResult | null> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
    });
    return { stdout, ok: true };
  } catch (err) {
    const maybeStdout = (err as { stdout?: unknown }).stdout;
    if (typeof maybeStdout === 'string' && maybeStdout.length > 0) {
      return { stdout: maybeStdout, ok: false };
    }
    return null;
  }
}

async function detectSystemdUserActive(
  initSystem: MachineProfile['initSystem'],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<boolean | undefined> {
  if (initSystem !== 'systemd') {
    return undefined;
  }
  const result = await execBounded('systemctl', ['--user', 'is-system-running'], env, timeoutMs);
  if (!result) {
    return false;
  }
  const state = result.stdout.trim().toLowerCase();
  return state === 'running' || state === 'degraded' || state === 'starting';
}

async function readDistroInfo(): Promise<DistroInfo> {
  for (const candidate of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      return parseOsRelease(raw);
    } catch {
      // Try next os-release location.
    }
  }
  return { id: 'unknown', name: 'Linux', version: '', prettyName: 'Linux' };
}

async function detectCpuModel(): Promise<{ cpuModel: string; cpuCores?: number }> {
  const cpus = os.cpus();
  const cpuCores = cpus.length > 0 ? cpus.length : undefined;
  const fromOs = cpus[0]?.model?.trim();
  if (fromOs) {
    return { cpuModel: fromOs, cpuCores };
  }

  try {
    const cpuInfo = await fs.readFile('/proc/cpuinfo', 'utf8');
    for (const line of cpuInfo.split(/\r?\n/)) {
      const match = /^(?:model name|Hardware|Processor)\s*:\s*(.+)$/i.exec(line.trim());
      if (match?.[1]) {
        return { cpuModel: match[1].trim(), cpuCores };
      }
    }
  } catch {
    // Ignore /proc/cpuinfo read failure on non-proc environments.
  }

  return { cpuModel: 'unknown', cpuCores };
}

async function readFreeDiskGb(targetPath: string): Promise<number | undefined> {
  try {
    const stats = await fs.statfs(targetPath);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < 0) {
      return undefined;
    }
    return Math.round((freeBytes / BYTES_PER_GB) * 10) / 10;
  } catch {
    return undefined;
  }
}

async function detectGpus(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string[] | undefined> {
  const result = await execBounded('lspci', [], env, timeoutMs);
  if (!result || !result.ok) {
    return undefined;
  }

  const gpus: string[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /\b(?:VGA compatible controller|3D controller|Display controller):\s*(.+)$/i.exec(
      line,
    );
    if (match?.[1]) {
      gpus.push(match[1].trim());
    }
  }
  return gpus.length > 0 ? gpus : undefined;
}

async function detectAudioStack(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  uid: number,
): Promise<string | undefined> {
  const runtimeDir = env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)
    ? env.XDG_RUNTIME_DIR
    : `/run/user/${uid}`;

  if (await pathExists(path.join(runtimeDir, 'pipewire-0'))) {
    return 'pipewire';
  }

  const pactl = await execBounded('pactl', ['info'], env, timeoutMs);
  if (pactl?.ok) {
    if (/pipewire/i.test(pactl.stdout)) {
      return 'pipewire';
    }
    if (/server name:/i.test(pactl.stdout)) {
      return 'pulseaudio';
    }
  }

  if (await pathExists(path.join(runtimeDir, 'pulse', 'native'))) {
    return 'pulseaudio';
  }

  try {
    const cards = await fs.readFile('/proc/asound/cards', 'utf8');
    if (cards.trim().length > 0 && !/no soundcards/i.test(cards)) {
      return 'alsa';
    }
  } catch {
    // No ALSA proc entry available.
  }

  return undefined;
}

async function detectNetworkManager(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | undefined> {
  const [hasNm, hasSystemdNetworkd, hasIwd, hasConnman] = await Promise.all([
    pathExists('/run/NetworkManager'),
    pathExists('/run/systemd/netif/state'),
    pathExists('/run/iwd'),
    pathExists('/run/connman'),
  ]);

  if (hasNm) {
    return 'NetworkManager';
  }
  if (hasSystemdNetworkd) {
    return 'systemd-networkd';
  }
  if (hasIwd) {
    return 'iwd';
  }
  if (hasConnman) {
    return 'connman';
  }

  const nmcli = await execBounded('nmcli', ['-t', '-f', 'RUNNING', 'general'], env, timeoutMs);
  if (nmcli?.ok && nmcli.stdout.trim().toLowerCase() === 'running') {
    return 'NetworkManager';
  }

  return undefined;
}

function safeUserInfo(): os.UserInfo<string> | null {
  try {
    return os.userInfo();
  } catch {
    return null;
  }
}

/**
 * Collects a fast, bounded Linux machine snapshot for prompt injection and diagnostics.
 */
export async function collectMachineProfile(options?: {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<MachineProfile> {
  const env = options?.env ?? process.env;
  const rawTimeout = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(Math.trunc(rawTimeout), 10), MAX_PROBE_TIMEOUT_MS)
    : DEFAULT_PROBE_TIMEOUT_MS;

  const userInfo = safeUserInfo();
  const uid = typeof process.getuid === 'function' ? process.getuid() : (userInfo?.uid ?? 1000);
  const homeDir = env.HOME?.trim() || userInfo?.homedir || os.homedir();
  const user = env.USER?.trim() || env.LOGNAME?.trim() || userInfo?.username || undefined;
  const shell = env.SHELL?.trim() || userInfo?.shell || '/bin/sh';
  const session = detectDesktopSession(env);
  const memoryGb = Math.round((os.totalmem() / BYTES_PER_GB) * 10) / 10;

  const initSystem = await detectInitSystem(env);

  const [
    distro,
    systemdUserActive,
    packageManagers,
    cpu,
    rootDiskFreeGb,
    homeDiskFreeGb,
    gpus,
    audioStack,
    networkManager,
  ] = await Promise.all([
    readDistroInfo(),
    detectSystemdUserActive(initSystem, env, timeoutMs),
    detectPackageManagers(env),
    detectCpuModel(),
    readFreeDiskGb('/'),
    homeDir ? readFreeDiskGb(homeDir) : Promise.resolve(undefined),
    detectGpus(env, timeoutMs),
    detectAudioStack(env, timeoutMs, uid),
    detectNetworkManager(env, timeoutMs),
  ]);

  return {
    hostname: os.hostname(),
    distro,
    kernel: os.release(),
    arch: typeof os.machine === 'function' ? os.machine() : os.arch(),
    initSystem,
    ...(systemdUserActive !== undefined ? { systemdUserActive } : {}),
    packageManagers,
    session,
    shell,
    ...(user ? { user } : {}),
    ...(homeDir ? { homeDir } : {}),
    cpuModel: cpu.cpuModel,
    ...(cpu.cpuCores !== undefined ? { cpuCores: cpu.cpuCores } : {}),
    memoryGb,
    ...(rootDiskFreeGb !== undefined ? { rootDiskFreeGb } : {}),
    ...(homeDiskFreeGb !== undefined ? { homeDiskFreeGb } : {}),
    ...(gpus ? { gpus } : {}),
    ...(audioStack ? { audioStack } : {}),
    ...(networkManager ? { networkManager } : {}),
    collectedAt: new Date().toISOString(),
  };
}

/**
 * Formats a `MachineProfile` as a compact multi-line block for system prompt injection.
 */
export function formatProfileForPrompt(profile: MachineProfile): string {
  const initSummary =
    profile.initSystem === 'systemd' && profile.systemdUserActive !== undefined
      ? `systemd (systemd --user ${profile.systemdUserActive ? 'active' : 'inactive'})`
      : profile.initSystem;

  const lines: string[] = [
    `Host: ${profile.hostname}`,
    `Distro: ${profile.distro.prettyName} (id=${profile.distro.id}${profile.distro.version ? `, version=${profile.distro.version}` : ''})`,
    `Kernel: ${profile.kernel} (${profile.arch})`,
    `Init: ${initSummary}`,
    `Package managers: ${profile.packageManagers.length > 0 ? profile.packageManagers.join(', ') : 'none detected'}`,
    `Session: ${profile.session.desktop} (${profile.session.sessionType})`,
    `Shell: ${profile.shell}`,
  ];

  if (profile.user || profile.homeDir) {
    const userPart = profile.user ?? 'unknown';
    const homePart = profile.homeDir ? ` (${profile.homeDir})` : '';
    lines.push(`User: ${userPart}${homePart}`);
  }

  lines.push(
    `CPU: ${profile.cpuModel}${profile.cpuCores !== undefined ? ` (${profile.cpuCores} cores)` : ''}`,
    `Memory: ${profile.memoryGb} GB`,
  );

  const diskParts: string[] = [];
  if (profile.rootDiskFreeGb !== undefined) {
    diskParts.push(`/ ${profile.rootDiskFreeGb} GB`);
  }
  if (profile.homeDiskFreeGb !== undefined) {
    diskParts.push(`/home ${profile.homeDiskFreeGb} GB`);
  }
  if (diskParts.length > 0) {
    lines.push(`Disk free: ${diskParts.join(', ')}`);
  }

  if (profile.gpus && profile.gpus.length > 0) {
    lines.push(`GPUs: ${profile.gpus.join('; ')}`);
  }
  if (profile.audioStack) {
    lines.push(`Audio: ${profile.audioStack}`);
  }
  if (profile.networkManager) {
    lines.push(`Network: ${profile.networkManager}`);
  }

  return lines.join('\n');
}
