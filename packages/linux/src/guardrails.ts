import path from 'node:path';

export type GuardrailVerdict =
  | { allowed: true }
  | { allowed: false; code: 'GUARDRAIL_REQUIRES_PLAN'; reason: string };

const WRAPPER_COMMANDS = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'time',
  'nice',
  'nohup',
]);

const CRITICAL_SYSTEM_DIRS = new Set([
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var',
]);

const RAW_BLOCK_DEVICE_RE =
  /^\/dev\/(sd[a-z]+[0-9]*|hd[a-z]+[0-9]*|vd[a-z]+[0-9]*|xvd[a-z]+[0-9]*|nvme[0-9]+n[0-9]+(?:p[0-9]+)?|mmcblk[0-9]+(?:p[0-9]+)?|loop[0-9]+(?:p[0-9]+)?|md[0-9]+(?:p[0-9]+)?|dm-[0-9]+|mapper\/[^/\s]+|disk\/by-[^/\s]+\/[^/\s]+|sr[0-9]+|nbd[0-9]+(?:p[0-9]+)?)$/;

const PARTITION_EDITORS = new Set([
  'wipefs',
  'sfdisk',
  'fdisk',
  'parted',
  'gdisk',
  'sgdisk',
  'cfdisk',
]);

const PARTITION_READ_ONLY_ARGS = new Set(['-l', '--list', 'print', '-p']);
const PARTITION_MUTATING_ARGS = new Set([
  '-a',
  '--all',
  '-Z',
  '--zap',
  '--zap-all',
  '-o',
  '--clear',
  '-d',
  '--delete',
  'mklabel',
  'mktable',
  'mkpart',
  'rm',
  'resizepart',
  '--wipe',
  '-w',
]);
const PARTITION_MUTATING_SHORT_CHARS = /[aZodw]/;

const BLOCK_WIPERS = new Set(['mke2fs', 'mkswap', 'blkdiscard', 'shred']);

function deny(action: string): GuardrailVerdict {
  return {
    allowed: false,
    code: 'GUARDRAIL_REQUIRES_PLAN',
    reason: `${action} Call propose_plan to request explicit user approval first.`,
  };
}

function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let prevWasUnescapedRedirect = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      prevWasUnescapedRedirect = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      prevWasUnescapedRedirect = false;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      prevWasUnescapedRedirect = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      prevWasUnescapedRedirect = false;
      continue;
    }

    const next = command[i + 1];
    if (
      (ch === '&' && next === '&') ||
      (ch === '|' && next === '|') ||
      (ch === '|' && next === '&')
    ) {
      if (current.trim().length > 0) segments.push(current);
      current = '';
      i += 1;
      prevWasUnescapedRedirect = false;
      continue;
    }
    if (ch === '&') {
      if (prevWasUnescapedRedirect || next === '>') {
        current += ch;
        prevWasUnescapedRedirect = false;
        continue;
      }
      if (current.trim().length > 0) segments.push(current);
      current = '';
      prevWasUnescapedRedirect = false;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '(' || ch === ')') {
      if (current.trim().length > 0) segments.push(current);
      current = '';
      prevWasUnescapedRedirect = false;
      continue;
    }
    current += ch;
    prevWasUnescapedRedirect = ch === '>' || ch === '<';
  }

  if (current.trim().length > 0) {
    segments.push(current);
  }
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      inToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function stripTrailingSlashes(p: string): string {
  if (p.length <= 1) return p;
  return p.replace(/\/+$/, '') || '/';
}

function normalizeHomeDir(homeDir: string): string {
  if (!homeDir) return '';
  return stripTrailingSlashes(path.posix.normalize(homeDir));
}

function normalizeTargetPath(rawTarget: string, normHome: string): string {
  let target = rawTarget.trim();
  if (!target) return '';

  if (normHome) {
    if (target === '~') {
      target = normHome;
    } else if (target.startsWith('~/')) {
      target = `${normHome}${target.slice(1)}`;
    } else if (target === '$HOME' || target === '${HOME}') {
      target = normHome;
    } else if (target.startsWith('$HOME/')) {
      target = `${normHome}${target.slice(5)}`;
    } else if (target.startsWith('${HOME}/')) {
      target = `${normHome}${target.slice(7)}`;
    }
  }

  const normalized = path.posix.normalize(target);
  return stripTrailingSlashes(normalized);
}

function isRawBlockDevice(rawTarget: string): boolean {
  if (!rawTarget.startsWith('/dev/')) return false;
  const normalized = stripTrailingSlashes(path.posix.normalize(rawTarget));
  return RAW_BLOCK_DEVICE_RE.test(normalized);
}

function unwrapCommandTokens(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    // Skip inline VAR=VAL assignments before command
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const base = path.posix.basename(tok);
    if (!WRAPPER_COMMANDS.has(base)) {
      break;
    }
    idx += 1;
    // Skip flags passed to wrapper commands (e.g. sudo -u root, nice -n 10)
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      const flag = tokens[idx];
      idx += 1;
      if (
        (base === 'sudo' && (flag === '-u' || flag === '-g' || flag === '-C' || flag === '-h')) ||
        (base === 'doas' && flag === '-u') ||
        (base === 'env' && flag === '-u') ||
        (base === 'nice' && flag === '-n')
      ) {
        idx += 1;
      }
    }
  }
  return tokens.slice(idx);
}

function isCatastrophicRmTarget(normalizedTarget: string, normHome: string): string | null {
  if (normalizedTarget === '/' || normalizedTarget === '/*') {
    return `Refusing recursive deletion of root path "${normalizedTarget}".`;
  }
  if (normHome && (normalizedTarget === normHome || normalizedTarget === `${normHome}/*`)) {
    return `Refusing recursive deletion of home directory "${normalizedTarget}".`;
  }
  if (
    (normHome &&
      (normalizedTarget === `${normHome}/.ssh` ||
        normalizedTarget === `${normHome}/.ssh/*` ||
        normalizedTarget === `${normHome}/.gnupg` ||
        normalizedTarget === `${normHome}/.gnupg/*`)) ||
    /^\/home\/[^/]+\/\.(ssh|gnupg)(?:\/\*)?$/.test(normalizedTarget)
  ) {
    return `Refusing recursive deletion of key directory "${normalizedTarget}".`;
  }

  for (const sysDir of CRITICAL_SYSTEM_DIRS) {
    if (normalizedTarget === sysDir || normalizedTarget === `${sysDir}/*`) {
      return `Refusing recursive deletion of system directory "${normalizedTarget}".`;
    }
  }

  return null;
}

function checkSegmentRedirections(tokens: string[]): GuardrailVerdict | null {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^(?:[012&]?>>?)$/.test(tok)) {
      const target = tokens[i + 1];
      if (target && isRawBlockDevice(target)) {
        return deny(`Refusing raw block-device redirection to "${target}".`);
      }
      continue;
    }
    const inlineMatch = tok.match(/^(?:[012&]?>>?)(.+)$/);
    if (inlineMatch && isRawBlockDevice(inlineMatch[1])) {
      return deny(`Refusing raw block-device redirection to "${inlineMatch[1]}".`);
    }
  }
  return null;
}

function checkRmCommand(args: string[], normHome: string): GuardrailVerdict | null {
  let recursive = false;
  let afterDoubleDash = false;
  const targets: string[] = [];

  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      if (arg === '--recursive') {
        recursive = true;
      } else if (!arg.startsWith('--') && /[rR]/.test(arg.slice(1))) {
        recursive = true;
      }
      continue;
    }
    targets.push(arg);
  }

  if (!recursive) {
    for (const target of targets) {
      if (isRawBlockDevice(target)) {
        return deny(`Refusing rm targeting raw block device "${target}".`);
      }
    }
    return null;
  }

  for (const target of targets) {
    const normalized = normalizeTargetPath(target, normHome);
    const reason = isCatastrophicRmTarget(normalized, normHome);
    if (reason) {
      return deny(reason);
    }
    if (isRawBlockDevice(normalized)) {
      return deny(`Refusing recursive rm targeting raw block device "${target}".`);
    }
  }
  return null;
}

function isPartitionReadOnly(args: string[]): boolean {
  let sawReadOnly = false;
  for (const arg of args) {
    if (arg === '--') {
      break;
    }
    if (
      PARTITION_MUTATING_ARGS.has(arg) ||
      arg.startsWith('--wipe=') ||
      arg.startsWith('--delete=')
    ) {
      return false;
    }
    if (
      arg.startsWith('-') &&
      !arg.startsWith('--') &&
      arg.length > 1 &&
      PARTITION_MUTATING_SHORT_CHARS.test(arg.slice(1))
    ) {
      return false;
    }
    if (PARTITION_READ_ONLY_ARGS.has(arg)) {
      sawReadOnly = true;
    }
  }
  return sawReadOnly;
}

function checkBlockDeviceCommand(cmdName: string, args: string[]): GuardrailVerdict | null {
  if (cmdName === 'dd') {
    for (const arg of args) {
      if (arg.startsWith('of=')) {
        const dest = arg.slice(3);
        if (isRawBlockDevice(dest)) {
          return deny(`Refusing dd write to raw block device "${dest}".`);
        }
      }
    }
    return null;
  }

  if (cmdName === 'mkfs' || cmdName.startsWith('mkfs.') || BLOCK_WIPERS.has(cmdName)) {
    for (const arg of args) {
      if (!arg.startsWith('-') && isRawBlockDevice(arg)) {
        return deny(
          `Refusing destructive command "${cmdName}" targeting raw block device "${arg}".`,
        );
      }
    }
    return null;
  }

  if (PARTITION_EDITORS.has(cmdName)) {
    if (!isPartitionReadOnly(args)) {
      for (const arg of args) {
        if (!arg.startsWith('-') && isRawBlockDevice(arg)) {
          return deny(
            `Refusing partition/wipe command "${cmdName}" targeting raw block device "${arg}".`,
          );
        }
      }
    }
    return null;
  }

  if (cmdName === 'tee') {
    for (const arg of args) {
      if (!arg.startsWith('-') && isRawBlockDevice(arg)) {
        return deny(`Refusing tee write to raw block device "${arg}".`);
      }
    }
  }

  return null;
}

/**
 * Evaluates a shell command against catastrophic-target guardrails.
 * Rejects commands targeting root, home, SSH/GPG key directories, or raw block devices
 * unless approved through an explicit plan.
 */
export function checkCommandGuardrails(command: string, homeDir: string): GuardrailVerdict {
  const normHome = normalizeHomeDir(homeDir);
  const segments = splitCommandSegments(command);

  for (const segment of segments) {
    const rawTokens = tokenizeSegment(segment);
    if (rawTokens.length === 0) continue;

    const redirectVerdict = checkSegmentRedirections(rawTokens);
    if (redirectVerdict) return redirectVerdict;

    const tokens = unwrapCommandTokens(rawTokens);
    if (tokens.length === 0) continue;

    const cmdName = path.posix.basename(tokens[0]);
    const args = tokens.slice(1);

    if (cmdName === 'rm') {
      const rmVerdict = checkRmCommand(args, normHome);
      if (rmVerdict) return rmVerdict;
    }

    const blockVerdict = checkBlockDeviceCommand(cmdName, args);
    if (blockVerdict) return blockVerdict;
  }

  return { allowed: true };
}
