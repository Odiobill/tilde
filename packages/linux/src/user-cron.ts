import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Binding, Schedule } from '@tilde/protocol';

export type UserCronErrorCode =
  | 'UNSAFE_LAUNCHER'
  | 'INVALID_BINDING'
  | 'ROOT_CRON_FORBIDDEN'
  | 'CRON_MISSING'
  | 'CRON_DENIED'
  | 'CRON_LIST_FAILED'
  | 'CRON_EDITOR_FAILED'
  | 'UNSUPPORTED_CRON_OVERRIDE'
  | 'MARKER_MISSING'
  | 'DUPLICATE_MARKER'
  | 'DUPLICATE_COMMAND'
  | 'ENTRY_MISMATCH'
  | 'UNRELATED_LINES_MODIFIED';

export class UserCronError extends Error {
  constructor(
    readonly code: UserCronErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'UserCronError';
  }
}

export interface CrontabListResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  errnoCode?: string;
}

export interface CrontabEditResult {
  exitCode: number;
  errnoCode?: string;
}

export interface CrontabRunner {
  list(): Promise<CrontabListResult>;
  edit(): Promise<CrontabEditResult>;
}

export interface ParsedCronMarkerEntry {
  bindingId: string;
  markerLineNumber: number;
  commandLine?: string;
  commandLineNumber?: number;
}

const BINDING_ID_RE = /^[a-f0-9]{16,64}$/;
const ALLOWED_CRON_SHELLS = new Set([
  '/bin/sh',
  '/usr/bin/sh',
  '/bin/bash',
  '/usr/bin/bash',
  '/bin/dash',
  '/usr/bin/dash',
]);
const MARKER_PREFIX = '# tilde schedule ';

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1;
}

export function assertValidBindingId(bindingId: string): string {
  if (typeof bindingId !== 'string' || !BINDING_ID_RE.test(bindingId)) {
    throw new UserCronError(
      'INVALID_BINDING',
      'Binding ID must be a lowercase hex identifier (16–64 hex characters)',
    );
  }
  return bindingId;
}

/**
 * Validates and POSIX-single-quotes an absolute launcher path for safe inclusion in a user crontab line.
 * Rejects relative paths, path traversal, newlines, percent signs (cron stdin separator), and control characters.
 */
export function quoteCronLauncher(launcher: string): string {
  if (
    typeof launcher !== 'string' ||
    launcher.length === 0 ||
    !path.posix.isAbsolute(launcher)
  ) {
    throw new UserCronError('UNSAFE_LAUNCHER', 'Launcher path must be a non-empty absolute path');
  }
  if (/[\x00-\x1f\x7f%]/.test(launcher)) {
    throw new UserCronError(
      'UNSAFE_LAUNCHER',
      'Launcher path must not contain control characters, newlines, or percent (%) signs',
    );
  }
  const normalized = path.posix.normalize(launcher);
  if (normalized !== launcher || (normalized.length > 1 && normalized.endsWith('/'))) {
    throw new UserCronError(
      'UNSAFE_LAUNCHER',
      `Launcher path must be canonical without traversal or trailing slash: ${launcher}`,
    );
  }
  return `'${launcher.replace(/'/g, "'\\''")}'`;
}

export async function validateLauncherExecutable(
  launcher: string,
  expectedUid: number = currentUid(),
): Promise<string> {
  quoteCronLauncher(launcher);
  let resolved: string;
  try {
    resolved = await fs.realpath(launcher);
  } catch {
    throw new UserCronError('UNSAFE_LAUNCHER', `Launcher path does not exist: ${launcher}`);
  }
  quoteCronLauncher(resolved);

  const stats = await fs.stat(resolved);
  if (!stats.isFile()) {
    throw new UserCronError('UNSAFE_LAUNCHER', `Launcher path is not a regular file: ${resolved}`);
  }
  if (stats.uid !== expectedUid && stats.uid !== 0) {
    throw new UserCronError(
      'UNSAFE_LAUNCHER',
      `Launcher file owner UID ${stats.uid} is neither current user (${expectedUid}) nor root`,
    );
  }
  if ((stats.mode & 0o022) !== 0) {
    throw new UserCronError(
      'UNSAFE_LAUNCHER',
      `Launcher file has unsafe group/other write permissions: ${resolved}`,
    );
  }
  if ((stats.mode & 0o111) === 0) {
    throw new UserCronError('UNSAFE_LAUNCHER', `Launcher file is not executable: ${resolved}`);
  }
  return launcher;
}

export function renderCronMarker(bindingId: string): string {
  const validId = assertValidBindingId(bindingId);
  return `${MARKER_PREFIX}${validId}`;
}

export function formatCronWeekdays(weekdays: readonly number[]): string {
  if (!Array.isArray(weekdays) || weekdays.length === 0 || weekdays.length > 7) {
    throw new UserCronError('INVALID_BINDING', 'Schedule weekdays must be non-empty (0–6)');
  }
  const seen = new Set<number>();
  const sorted: number[] = [];
  for (const d of weekdays) {
    if (!Number.isInteger(d) || d < 0 || d > 6 || seen.has(d)) {
      throw new UserCronError('INVALID_BINDING', `Invalid or duplicate weekday: ${String(d)}`);
    }
    seen.add(d);
    sorted.push(d);
  }
  sorted.sort((a, b) => a - b);
  return sorted.length === 7 ? '*' : sorted.join(',');
}

export function renderCronLine(
  schedule: Pick<Schedule, 'hour' | 'minute' | 'weekdays'>,
  binding: Pick<Binding, 'id'>,
  launcher: string,
): string {
  if (
    !Number.isInteger(schedule.hour) ||
    schedule.hour < 0 ||
    schedule.hour > 23 ||
    !Number.isInteger(schedule.minute) ||
    schedule.minute < 0 ||
    schedule.minute > 59
  ) {
    throw new UserCronError('INVALID_BINDING', 'Schedule hour/minute out of range');
  }
  const bindingId = assertValidBindingId(binding.id);
  const quotedLauncher = quoteCronLauncher(launcher);
  const dow = formatCronWeekdays(schedule.weekdays);
  return `${schedule.minute} ${schedule.hour} * * ${dow} ${quotedLauncher} schedule run ${bindingId}`;
}

export function renderCron(
  schedule: Pick<Schedule, 'hour' | 'minute' | 'weekdays'>,
  binding: Pick<Binding, 'id'>,
  launcher: string,
): string {
  return `${renderCronMarker(binding.id)}\n${renderCronLine(schedule, binding, launcher)}`;
}

/**
 * Checks that a user crontab does not declare unsupported time-zone (`TZ`, `CRON_TZ`)
 * or shell (`SHELL`) overrides that would alter schedule semantics or quoting.
 */
export function checkCrontabPolicy(crontabText: string): void {
  const lines = crontabText.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!envMatch) {
      continue;
    }
    const key = envMatch[1]!;
    let value = envMatch[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (key === 'TZ' || key === 'CRON_TZ') {
      throw new UserCronError(
        'UNSUPPORTED_CRON_OVERRIDE',
        `Unsupported crontab time-zone override "${key}" found; Tilde schedules require the verified host time zone`,
      );
    }
    if (key === 'SHELL' && !ALLOWED_CRON_SHELLS.has(value)) {
      throw new UserCronError(
        'UNSUPPORTED_CRON_OVERRIDE',
        `Unsupported crontab SHELL override "${value}"; expected POSIX sh (/bin/sh)`,
      );
    }
  }
}

export function parseTildeCronMarkers(crontabText: string): {
  markers: ParsedCronMarkerEntry[];
  unmarkedScheduleRuns: Array<{ bindingId: string; lineNumber: number; line: string }>;
} {
  const lines = crontabText.replace(/\r\n/g, '\n').split('\n');
  const markers: ParsedCronMarkerEntry[] = [];
  const markedCommandLineNumbers = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith(MARKER_PREFIX)) {
      const bindingId = line.slice(MARKER_PREFIX.length).trim();
      let commandLine: string | undefined;
      let commandLineNumber: number | undefined;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidate = lines[j]!;
        if (candidate.trim().length === 0) {
          continue;
        }
        if (!candidate.trim().startsWith('#')) {
          commandLine = candidate;
          commandLineNumber = j + 1;
          // Only treat this line as accounted for by this marker if it invokes the SAME bindingId.
          const cmdMatch = /\bschedule\s+run\s+([a-f0-9]{16,64})\b/.exec(candidate);
          if (cmdMatch && cmdMatch[1] === bindingId) {
            markedCommandLineNumbers.add(j + 1);
          }
        }
        break;
      }
      markers.push({
        bindingId,
        markerLineNumber: i + 1,
        ...(commandLine !== undefined ? { commandLine } : {}),
        ...(commandLineNumber !== undefined ? { commandLineNumber } : {}),
      });
    }
  }

  const unmarkedScheduleRuns: Array<{ bindingId: string; lineNumber: number; line: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    if (markedCommandLineNumbers.has(lineNum)) {
      continue;
    }
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const match = /\bschedule\s+run\s+([a-f0-9]{16,64})\b/.exec(trimmed);
    if (match) {
      unmarkedScheduleRuns.push({
        bindingId: match[1]!,
        lineNumber: lineNum,
        line: lines[i]!,
      });
    }
  }

  return { markers, unmarkedScheduleRuns };
}

export function assertCronEntryMatches(
  crontabText: string,
  schedule: Pick<Schedule, 'hour' | 'minute' | 'weekdays'>,
  binding: Pick<Binding, 'id'>,
  launcher: string,
): void {
  checkCrontabPolicy(crontabText);
  const bindingId = assertValidBindingId(binding.id);
  const expectedLine = renderCronLine(schedule, binding, launcher);
  const { markers, unmarkedScheduleRuns } = parseTildeCronMarkers(crontabText);

  const matchingMarkers = markers.filter((m) => m.bindingId === bindingId);
  if (matchingMarkers.length === 0) {
    throw new UserCronError(
      'MARKER_MISSING',
      `Expected marker "# tilde schedule ${bindingId}" not found in user crontab`,
    );
  }
  if (matchingMarkers.length > 1) {
    throw new UserCronError(
      'DUPLICATE_MARKER',
      `Duplicate marker "# tilde schedule ${bindingId}" found (${matchingMarkers.length} occurrences)`,
    );
  }

  const unmarkedForBinding = unmarkedScheduleRuns.filter((u) => u.bindingId === bindingId);
  if (unmarkedForBinding.length > 0) {
    throw new UserCronError(
      'DUPLICATE_COMMAND',
      `Found unmarked crontab command referencing binding ${bindingId}`,
    );
  }

  const entry = matchingMarkers[0]!;
  if (entry.commandLine !== expectedLine) {
    throw new UserCronError(
      'ENTRY_MISMATCH',
      `Crontab entry for binding ${bindingId} does not match the reviewed command`,
    );
  }
}

export function verifyUnrelatedCrontabPreserved(
  before: string,
  after: string,
  insertedBlock: string,
): void {
  const normBefore = before.replace(/\r\n/g, '\n');
  const normAfter = after.replace(/\r\n/g, '\n');
  const normBlock = insertedBlock.replace(/\r\n/g, '\n');

  const firstIdx = normAfter.indexOf(normBlock);
  if (firstIdx < 0) {
    throw new UserCronError('ENTRY_MISMATCH', 'Inserted block not found verbatim in crontab');
  }
  if (normAfter.indexOf(normBlock, firstIdx + normBlock.length) >= 0) {
    throw new UserCronError('DUPLICATE_MARKER', 'Inserted block appears more than once in crontab');
  }

  const prefix = normAfter.slice(0, firstIdx);
  const suffix = normAfter.slice(firstIdx + normBlock.length);

  // Strip the single trailing newline belonging to the inserted block if present.
  const suffixWithoutBlockNewline = suffix.startsWith('\n') ? suffix.slice(1) : suffix;
  const reconstructedA = `${prefix}${suffixWithoutBlockNewline}`;
  // Also allow the case where `before` lacked a trailing newline and the editor added one before the inserted block,
  // or the operator inserted a single blank separator line right before the Tilde block.
  const reconstructedB =
    prefix.endsWith('\n') && !normBefore.endsWith('\n') && suffixWithoutBlockNewline === ''
      ? prefix.slice(0, -1)
      : undefined;
  const reconstructedWithSingleBlankSep =
    normBefore.length > 0 && prefix.endsWith('\n\n')
      ? `${prefix.slice(0, -1)}${suffixWithoutBlockNewline}`
      : undefined;

  if (
    reconstructedA !== normBefore &&
    reconstructedB !== normBefore &&
    reconstructedWithSingleBlankSep !== normBefore
  ) {
    throw new UserCronError(
      'UNRELATED_LINES_MODIFIED',
      'Unrelated crontab lines were modified during edit; refusing to arm',
    );
  }
}

export function crontabReferencesBinding(crontabText: string, bindingId: string): boolean {
  const validId = assertValidBindingId(bindingId);
  const { markers, unmarkedScheduleRuns } = parseTildeCronMarkers(crontabText);
  if (markers.some((m) => m.bindingId === validId)) {
    return true;
  }
  if (unmarkedScheduleRuns.some((u) => u.bindingId === validId)) {
    return true;
  }
  const activeLines = crontabText.replace(/\r\n/g, '\n').split('\n');
  for (const line of activeLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (new RegExp(`\\bschedule\\s+run\\s+${validId}\\b`).test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function verifyCronEntryRemoved(
  before: string,
  after: string,
  removedBlock: string,
  bindingId?: string,
): void {
  verifyCronEntriesRemoved(before, after, [{ block: removedBlock, bindingId }]);
}

/**
 * Verifies that one or more reviewed Tilde crontab entries were removed in a single
 * `crontab -e` edit without modifying any unrelated user lines.
 */
export function verifyCronEntriesRemoved(
  before: string,
  after: string,
  entries: ReadonlyArray<{ block: string; bindingId?: string }>,
): void {
  const normBefore = before.replace(/\r\n/g, '\n');
  const normAfter = after.replace(/\r\n/g, '\n');
  let expected = normBefore;

  for (const entry of entries) {
    const normBlock = entry.block.replace(/\r\n/g, '\n');
    if (normAfter.includes(normBlock)) {
      throw new UserCronError('ENTRY_MISMATCH', 'Target crontab entry is still present');
    }
    const derivedBindingId =
      entry.bindingId ??
      (/^#\s*tilde schedule\s+([a-f0-9]{16,64})\b/m.exec(normBlock)?.[1] ?? undefined);
    if (derivedBindingId && crontabReferencesBinding(normAfter, derivedBindingId)) {
      throw new UserCronError(
        'ENTRY_MISMATCH',
        `Crontab still contains a marker or command referencing binding ${derivedBindingId}`,
      );
    }

    const idx = expected.indexOf(normBlock);
    if (idx >= 0) {
      const prefix = expected.slice(0, idx);
      const suffix = expected.slice(idx + normBlock.length);
      const suffixWithoutNewline = suffix.startsWith('\n') ? suffix.slice(1) : suffix;
      expected = `${prefix}${suffixWithoutNewline}`;
    }
  }

  if (normAfter !== expected && normAfter.trimEnd() !== expected.trimEnd()) {
    throw new UserCronError(
      'UNRELATED_LINES_MODIFIED',
      'Unrelated crontab lines were modified during removal',
    );
  }
}

function classifyCrontabListOutput(res: CrontabListResult): string {
  if (res.errnoCode === 'ENOENT') {
    throw new UserCronError(
      'CRON_MISSING',
      'User crontab command is not installed or unavailable on this host',
    );
  }
  if (res.exitCode === 0) {
    return res.stdout;
  }
  const combined = `${res.stderr}\n${res.stdout}`.toLowerCase();
  if (combined.includes('no crontab for')) {
    return '';
  }
  if (
    res.errnoCode === 'EACCES' ||
    combined.includes('not allowed to use this program') ||
    combined.includes('permission denied')
  ) {
    throw new UserCronError(
      'CRON_DENIED',
      'Current user is not allowed to use crontab on this host',
    );
  }
  throw new UserCronError(
    'CRON_LIST_FAILED',
    `crontab -l failed (exit ${res.exitCode}): ${res.stderr.trim() || 'unknown error'}`,
  );
}

/**
 * Creates a system `crontab` runner that ONLY invokes `crontab -l` (read-only)
 * and interactive `crontab -e` (TTY editor). Never pipes a rewritten table
 * (`crontab -` / `crontab <file>`) and never targets root (`-u`).
 */
export function createSystemCrontabRunner(env: NodeJS.ProcessEnv = process.env): CrontabRunner {
  return {
    async list(): Promise<CrontabListResult> {
      return await new Promise<CrontabListResult>((resolve) => {
        const child = spawn('crontab', ['-l'], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => outChunks.push(c));
        child.stderr.on('data', (c: Buffer) => errChunks.push(c));
        child.once('error', (err: NodeJS.ErrnoException) => {
          resolve({
            exitCode: 127,
            stdout: '',
            stderr: err.message,
            ...(err.code ? { errnoCode: err.code } : {}),
          });
        });
        child.once('close', (code) => {
          resolve({
            exitCode: code ?? 1,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
          });
        });
      });
    },

    async edit(): Promise<CrontabEditResult> {
      return await new Promise<CrontabEditResult>((resolve) => {
        const child = spawn('crontab', ['-e'], {
          env,
          stdio: 'inherit',
        });
        child.once('error', (err: NodeJS.ErrnoException) => {
          resolve({
            exitCode: 127,
            ...(err.code ? { errnoCode: err.code } : {}),
          });
        });
        child.once('close', (code) => {
          resolve({ exitCode: code ?? 1 });
        });
      });
    },
  };
}

export async function readUserCrontab(runner: CrontabRunner): Promise<string> {
  const res = await runner.list();
  return classifyCrontabListOutput(res);
}

export interface GuideCrontabInstallOptions {
  schedule: Pick<Schedule, 'hour' | 'minute' | 'weekdays'>;
  binding: Pick<Binding, 'id'>;
  launcherPath: string;
  runner: CrontabRunner;
  uid?: number;
  onBeforeEdit?: (block: string) => void | Promise<void>;
  onArm: (afterCrontab: string) => Promise<void>;
}

/**
 * Guides the host operator through `crontab -e`, compares `crontab -l` before and after
 * preserving every unrelated byte, verifies the exact unique marker and command line,
 * and invokes `onArm` only after every invariant holds.
 */
export async function guideCrontabInstall(
  options: GuideCrontabInstallOptions,
): Promise<{ before: string; after: string; block: string }> {
  const uid = options.uid ?? currentUid();
  if (uid === 0) {
    throw new UserCronError(
      'ROOT_CRON_FORBIDDEN',
      'Refusing to manage root crontab; Tilde schedules operate only on a non-root user crontab',
    );
  }

  const block = renderCron(options.schedule, options.binding, options.launcherPath);
  const before = await readUserCrontab(options.runner);
  checkCrontabPolicy(before);

  if (options.onBeforeEdit) {
    await options.onBeforeEdit(block);
  }

  const editResult = await options.runner.edit();
  if (editResult.errnoCode === 'ENOENT') {
    throw new UserCronError(
      'CRON_MISSING',
      'User crontab command is not installed or unavailable on this host',
    );
  }
  if (editResult.exitCode !== 0) {
    throw new UserCronError(
      'CRON_EDITOR_FAILED',
      `crontab -e exited with code ${editResult.exitCode}; schedule remains disarmed`,
    );
  }

  const after = await readUserCrontab(options.runner);
  assertCronEntryMatches(after, options.schedule, options.binding, options.launcherPath);
  verifyUnrelatedCrontabPreserved(before, after, block);

  await options.onArm(after);
  return { before, after, block };
}
