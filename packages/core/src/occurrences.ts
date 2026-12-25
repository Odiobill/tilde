import {
  DEFAULT_INTERPRETATION_MAX_INPUT_BYTES,
  DEFAULT_INTERPRETATION_MAX_OUTPUT_TOKENS,
  DEFAULT_INTERPRETATION_TIMEOUT_MS,
  SCHEDULE_LATE_ALLOWANCE_MINUTES,
  type Interpretation,
  type Schedule,
  type ScheduleDefinitionInput,
} from '@tilde/protocol';

export type InvalidScheduleErrorCode =
  | 'INVALID_ZONE'
  | 'ZONE_MISMATCH'
  | 'INVALID_TIME'
  | 'INVALID_WEEKDAYS'
  | 'DUPLICATE_WEEKDAYS'
  | 'INVALID_MOUNT'
  | 'INVALID_BACKUP_BYTES'
  | 'INVALID_INTERPRETATION'
  | 'UNSUPPORTED_FIELD';

export class InvalidScheduleError extends Error {
  constructor(
    readonly code: InvalidScheduleErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'InvalidScheduleError';
  }
}

export interface OccurrenceOptions {
  hostZone?: string;
}

export interface ValidateScheduleOptions {
  hostZone?: string;
}

export interface ValidatedScheduleDefinition {
  zone: string;
  hour: number;
  minute: number;
  weekdays: number[];
  mountId: string;
  backupBytes: string;
  interpretation?: Interpretation;
}

interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
  second: number;
}

const ALLOWED_DEFINITION_KEYS = new Set([
  'zone',
  'hour',
  'minute',
  'weekdays',
  'mountId',
  'backupBytes',
  'interpretation',
]);

const WEEKDAY_SHORT_TO_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(zone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(zone, fmt);
  }
  return fmt;
}

export function canonicalTimeZone(zone: string): string {
  if (typeof zone !== 'string' || zone.length === 0 || zone.trim() !== zone) {
    throw new InvalidScheduleError('INVALID_ZONE', 'Time zone must be a non-empty IANA identifier');
  }
  if (/^[+-]/.test(zone) || /[\r\n\t\0]/.test(zone)) {
    throw new InvalidScheduleError('INVALID_ZONE', `Unsupported time zone identifier: ${zone}`);
  }
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    if (!resolved || /^[+-]/.test(resolved)) {
      throw new InvalidScheduleError('INVALID_ZONE', `Unsupported time zone identifier: ${zone}`);
    }
    return resolved;
  } catch (err) {
    if (err instanceof InvalidScheduleError) {
      throw err;
    }
    throw new InvalidScheduleError('INVALID_ZONE', `Unknown IANA time zone: ${zone}`);
  }
}

export function normalizeTimeZone(zone: string): string {
  canonicalTimeZone(zone);
  return zone;
}

export function sameTimeZone(a: string, b: string): boolean {
  try {
    return canonicalTimeZone(a) === canonicalTimeZone(b);
  } catch {
    return false;
  }
}

export function isValidIanaTimeZone(zone: string): boolean {
  try {
    normalizeTimeZone(zone);
    return true;
  } catch {
    return false;
  }
}

export function resolveHostTimeZone(): string {
  const detected = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
  return normalizeTimeZone(detected);
}

function getLocalParts(instantMs: number, zone: string): LocalDateTimeParts {
  const parts = getFormatter(zone).formatToParts(new Date(instantMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let weekday = -1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number.parseInt(p.value, 10);
    else if (p.type === 'month') month = Number.parseInt(p.value, 10);
    else if (p.type === 'day') day = Number.parseInt(p.value, 10);
    else if (p.type === 'weekday') weekday = WEEKDAY_SHORT_TO_INDEX[p.value] ?? -1;
    else if (p.type === 'hour') hour = Number.parseInt(p.value, 10);
    else if (p.type === 'minute') minute = Number.parseInt(p.value, 10);
    else if (p.type === 'second') second = Number.parseInt(p.value, 10);
  }
  if (hour === 24) {
    hour = 0;
  }
  return { year, month, day, weekday, hour, minute, second };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function formatYmd(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

export function formatLocalDate(instant: Date, zone: string): string {
  const normalized = normalizeTimeZone(zone);
  const p = getLocalParts(instant.getTime(), normalized);
  return formatYmd(p.year, p.month, p.day);
}

export function formatLocalDateTime(instant: Date, zone: string): string {
  const normalized = normalizeTimeZone(zone);
  const p = getLocalParts(instant.getTime(), normalized);
  return `${formatYmd(p.year, p.month, p.day)} ${pad2(p.hour)}:${pad2(p.minute)} (${normalized})`;
}

export function occurrenceKey(scheduleId: string, intendedLocalDate: string): string {
  return `${scheduleId}:${intendedLocalDate}`;
}

export function isValidPositiveByteString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    return false;
  }
  try {
    return BigInt(value) > 0n;
  } catch {
    return false;
  }
}

function validateInterpretation(raw: unknown): Interpretation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new InvalidScheduleError('INVALID_INTERPRETATION', 'Interpretation must be an object');
  }
  const rec = raw as Record<string, unknown>;
  if (rec.consent !== true) {
    throw new InvalidScheduleError(
      'INVALID_INTERPRETATION',
      'Model interpretation requires explicit consent: true',
    );
  }
  const dest = rec.destination as Record<string, unknown> | undefined;
  if (
    typeof dest !== 'object' ||
    dest === null ||
    typeof dest.providerId !== 'string' ||
    dest.providerId.trim().length === 0 ||
    typeof dest.modelId !== 'string' ||
    dest.modelId.trim().length === 0 ||
    typeof dest.endpointId !== 'string' ||
    dest.endpointId.trim().length === 0
  ) {
    throw new InvalidScheduleError(
      'INVALID_INTERPRETATION',
      'Interpretation must pin a complete destination (providerId, modelId, endpointId)',
    );
  }

  let skill: Interpretation['skill'];
  if (rec.skill !== undefined) {
    const sk = rec.skill as Record<string, unknown>;
    if (
      typeof sk !== 'object' ||
      sk === null ||
      typeof sk.id !== 'string' ||
      sk.id.trim().length === 0 ||
      typeof sk.digest !== 'string' ||
      sk.digest.trim().length === 0
    ) {
      throw new InvalidScheduleError(
        'INVALID_INTERPRETATION',
        'Pinned skill must specify non-empty id and digest',
      );
    }
    skill = { id: sk.id, digest: sk.digest };
  }

  if (!Array.isArray(rec.referenceIds)) {
    throw new InvalidScheduleError(
      'INVALID_INTERPRETATION',
      'Interpretation referenceIds must be an array of strings',
    );
  }
  const seenRefs = new Set<string>();
  const referenceIds: string[] = [];
  for (const item of rec.referenceIds) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.includes('\0')) {
      throw new InvalidScheduleError(
        'INVALID_INTERPRETATION',
        'Interpretation referenceIds must contain non-empty relative paths',
      );
    }
    if (seenRefs.has(item)) {
      throw new InvalidScheduleError(
        'INVALID_INTERPRETATION',
        `Duplicate interpretation referenceId: ${item}`,
      );
    }
    seenRefs.add(item);
    referenceIds.push(item);
  }
  if (referenceIds.length > 0 && !skill) {
    throw new InvalidScheduleError(
      'INVALID_INTERPRETATION',
      'Interpretation referenceIds require a pinned skill',
    );
  }

  const budgetsRaw = rec.budgets as Record<string, unknown> | undefined;
  if (typeof budgetsRaw !== 'object' || budgetsRaw === null || Array.isArray(budgetsRaw)) {
    throw new InvalidScheduleError('INVALID_INTERPRETATION', 'Interpretation budgets are required');
  }
  const { maxInputBytes, maxOutputTokens, timeoutMs } = budgetsRaw;
  if (
    typeof maxInputBytes !== 'number' ||
    !Number.isInteger(maxInputBytes) ||
    maxInputBytes <= 0 ||
    maxInputBytes > DEFAULT_INTERPRETATION_MAX_INPUT_BYTES ||
    typeof maxOutputTokens !== 'number' ||
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens <= 0 ||
    maxOutputTokens > DEFAULT_INTERPRETATION_MAX_OUTPUT_TOKENS ||
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > DEFAULT_INTERPRETATION_TIMEOUT_MS
  ) {
    throw new InvalidScheduleError(
      'INVALID_INTERPRETATION',
      `Interpretation budgets must be positive integers within caps (${DEFAULT_INTERPRETATION_MAX_INPUT_BYTES} input bytes, ${DEFAULT_INTERPRETATION_MAX_OUTPUT_TOKENS} output tokens, ${DEFAULT_INTERPRETATION_TIMEOUT_MS}ms timeout)`,
    );
  }

  return {
    destination: {
      providerId: dest.providerId,
      modelId: dest.modelId,
      endpointId: dest.endpointId,
    },
    consent: true,
    ...(skill ? { skill } : {}),
    referenceIds,
    budgets: {
      maxInputBytes,
      maxOutputTokens,
      timeoutMs,
    },
  };
}

export function validateScheduleDefinition(
  input: ScheduleDefinitionInput,
  options?: ValidateScheduleOptions,
): ValidatedScheduleDefinition {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new InvalidScheduleError('UNSUPPORTED_FIELD', 'Schedule definition must be an object');
  }
  const rec = input as unknown as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_DEFINITION_KEYS.has(key)) {
      throw new InvalidScheduleError(
        'UNSUPPORTED_FIELD',
        `Unsupported schedule field "${key}" (arbitrary cron expressions, one-shot times, and per-job overrides are not allowed)`,
      );
    }
  }

  const resolvedHostZone = normalizeTimeZone(options?.hostZone ?? resolveHostTimeZone());
  const zone = input.zone !== undefined ? normalizeTimeZone(input.zone) : resolvedHostZone;
  if (!sameTimeZone(zone, resolvedHostZone)) {
    throw new InvalidScheduleError(
      'ZONE_MISMATCH',
      `Schedule zone "${zone}" does not match host time zone "${resolvedHostZone}" (per-job time zones are not supported)`,
    );
  }

  if (
    typeof input.hour !== 'number' ||
    !Number.isInteger(input.hour) ||
    input.hour < 0 ||
    input.hour > 23 ||
    typeof input.minute !== 'number' ||
    !Number.isInteger(input.minute) ||
    input.minute < 0 ||
    input.minute > 59
  ) {
    throw new InvalidScheduleError(
      'INVALID_TIME',
      'Schedule time must use integer hour 0–23 and minute 0–59',
    );
  }

  if (!Array.isArray(input.weekdays) || input.weekdays.length === 0 || input.weekdays.length > 7) {
    throw new InvalidScheduleError(
      'INVALID_WEEKDAYS',
      'Schedule weekdays must be a non-empty array of integers 0 (Sun) through 6 (Sat)',
    );
  }
  const seen = new Set<number>();
  const weekdays: number[] = [];
  for (const day of input.weekdays) {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) {
      throw new InvalidScheduleError(
        'INVALID_WEEKDAYS',
        `Invalid weekday value: ${String(day)} (expected integer 0–6)`,
      );
    }
    if (seen.has(day)) {
      throw new InvalidScheduleError(
        'DUPLICATE_WEEKDAYS',
        `Duplicate weekday in schedule: ${day}`,
      );
    }
    seen.add(day);
    weekdays.push(day);
  }
  weekdays.sort((a, b) => a - b);

  if (
    typeof input.mountId !== 'string' ||
    input.mountId.length === 0 ||
    input.mountId.trim() !== input.mountId ||
    !input.mountId.startsWith('/') ||
    /[\0\r\n]/.test(input.mountId)
  ) {
    throw new InvalidScheduleError(
      'INVALID_MOUNT',
      'Schedule mountId must be a validated absolute mount path',
    );
  }

  if (!isValidPositiveByteString(input.backupBytes)) {
    throw new InvalidScheduleError(
      'INVALID_BACKUP_BYTES',
      'Schedule backupBytes must be a positive base-10 integer string',
    );
  }

  const interpretation =
    input.interpretation !== undefined ? validateInterpretation(input.interpretation) : undefined;

  return {
    zone,
    hour: input.hour,
    minute: input.minute,
    weekdays,
    mountId: input.mountId,
    backupBytes: input.backupBytes,
    ...(interpretation ? { interpretation } : {}),
  };
}

function assertUsableScheduleForCalendar(
  s: Schedule,
  options?: OccurrenceOptions,
): { zone: string; weekdaySet: Set<number> } | undefined {
  if (!Number.isInteger(s.hour) || s.hour < 0 || s.hour > 23) return undefined;
  if (!Number.isInteger(s.minute) || s.minute < 0 || s.minute > 59) return undefined;
  if (!Array.isArray(s.weekdays) || s.weekdays.length === 0 || s.weekdays.length > 7) {
    return undefined;
  }
  const weekdaySet = new Set<number>();
  for (const d of s.weekdays) {
    if (!Number.isInteger(d) || d < 0 || d > 6 || weekdaySet.has(d)) {
      return undefined;
    }
    weekdaySet.add(d);
  }
  let zone: string;
  try {
    zone = normalizeTimeZone(s.zone);
  } catch {
    return undefined;
  }
  if (options?.hostZone !== undefined) {
    let hostZone: string;
    try {
      hostZone = normalizeTimeZone(options.hostZone);
    } catch {
      return undefined;
    }
    if (!sameTimeZone(zone, hostZone)) {
      return undefined;
    }
  }
  return { zone, weekdaySet };
}

/**
 * Resolves the intended local date (`YYYY-MM-DD`) in `s.zone` if `now` falls within
 * the scheduled host-local minute or the previous 5 minutes (crossing midnight if needed).
 * Returns `undefined` when out of window, on a nonexistent DST gap, or on a host zone mismatch.
 */
export function intendedDate(
  s: Schedule,
  now: Date,
  options?: OccurrenceOptions,
): string | undefined {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return undefined;
  }
  const valid = assertUsableScheduleForCalendar(s, options);
  if (!valid) {
    return undefined;
  }
  const { zone, weekdaySet } = valid;
  const nowMinuteMs = Math.floor(now.getTime() / 60_000) * 60_000;

  for (let offsetMinutes = 0; offsetMinutes <= SCHEDULE_LATE_ALLOWANCE_MINUTES; offsetMinutes += 1) {
    const candidateMs = nowMinuteMs - offsetMinutes * 60_000;
    const parts = getLocalParts(candidateMs, zone);
    if (
      parts.hour === s.hour &&
      parts.minute === s.minute &&
      weekdaySet.has(parts.weekday)
    ) {
      return formatYmd(parts.year, parts.month, parts.day);
    }
  }
  return undefined;
}

function getZoneOffsetMs(instantMs: number, zone: string): number {
  const p = getLocalParts(instantMs, zone);
  const asUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtcMs - Math.floor(instantMs / 1000) * 1000;
}

/**
 * Finds the earliest real UTC instant whose wall-clock time in `zone` equals
 * `(year, month, day, hour, minute, 0)`. Returns `undefined` if that local time
 * falls in a DST spring-forward gap and does not exist.
 */
function resolveEarliestInstantForLocalTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: string,
): number | undefined {
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const probeDeltasHours = [-15, -12, -6, 0, 6, 12, 15];
  const candidateOffsets = new Set<number>();
  for (const dh of probeDeltasHours) {
    candidateOffsets.add(getZoneOffsetMs(naiveUtcMs + dh * 3_600_000, zone));
  }

  const candidateInstants = new Set<number>();
  for (const offset of candidateOffsets) {
    const base = naiveUtcMs - offset;
    candidateInstants.add(base);
    candidateInstants.add(base - 3_600_000);
    candidateInstants.add(base - 1_800_000);
    candidateInstants.add(base + 1_800_000);
    candidateInstants.add(base + 3_600_000);
  }

  const matches: number[] = [];
  for (const ms of candidateInstants) {
    const p = getLocalParts(ms, zone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === 0
    ) {
      matches.push(ms);
    }
  }

  if (matches.length === 0) {
    return undefined;
  }
  matches.sort((a, b) => a - b);
  return matches[0];
}

/**
 * Computes the next expected occurrence instant strictly after `now` using the
 * exact same host-zone calendar rules (skipping nonexistent DST gaps and using
 * the earliest instant for repeated autumn fold hours).
 */
export function nextExpected(
  s: Schedule,
  now: Date,
  options?: OccurrenceOptions,
): Date | undefined {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return undefined;
  }
  const valid = assertUsableScheduleForCalendar(s, options);
  if (!valid) {
    return undefined;
  }
  const { zone, weekdaySet } = valid;
  const nowMs = now.getTime();
  const startParts = getLocalParts(nowMs, zone);
  const baseCalendarDateUtc = Date.UTC(startParts.year, startParts.month - 1, startParts.day);

  // Scan up to 400 civil days to skip any nonexistent DST gap cleanly.
  for (let dayOffset = 0; dayOffset <= 400; dayOffset += 1) {
    const civilDate = new Date(baseCalendarDateUtc + dayOffset * 86_400_000);
    const year = civilDate.getUTCFullYear();
    const month = civilDate.getUTCMonth() + 1;
    const day = civilDate.getUTCDate();
    const weekday = civilDate.getUTCDay();
    if (!weekdaySet.has(weekday)) {
      continue;
    }
    const instantMs = resolveEarliestInstantForLocalTime(
      year,
      month,
      day,
      s.hour,
      s.minute,
      zone,
    );
    if (instantMs !== undefined && instantMs > nowMs) {
      return new Date(instantMs);
    }
  }
  return undefined;
}

export function describeCadence(s: Pick<Schedule, 'hour' | 'minute' | 'weekdays'>): string {
  const timeStr = `${pad2(s.hour)}:${pad2(s.minute)}`;
  const sorted = [...new Set(s.weekdays)].sort((a, b) => a - b);
  if (sorted.length === 7) {
    return `Daily at ${timeStr}`;
  }
  if (sorted.length === 1) {
    return `Every ${WEEKDAY_NAMES[sorted[0]]} at ${timeStr}`;
  }
  return `Every ${sorted.map((d) => WEEKDAY_NAMES[d]).join(', ')} at ${timeStr}`;
}

/**
 * Finds the most recent host-zone scheduled date (`YYYY-MM-DD`) whose full late-allowance
 * window has elapsed at `now` and whose scheduled instant is at or after `minInstantMs`.
 * Works accurately in all IANA zones, including non-hour offsets and DST transitions.
 */
export function findMostRecentElapsedScheduledDate(
  s: Schedule,
  now: Date,
  minInstantMs = 0,
): string | undefined {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return undefined;
  }
  const valid = assertUsableScheduleForCalendar(s, { hostZone: s.zone });
  if (!valid) {
    return undefined;
  }
  const { zone, weekdaySet } = valid;
  const nowMinuteMs = Math.floor(now.getTime() / 60_000) * 60_000;
  const cutoffMs = nowMinuteMs - (SCHEDULE_LATE_ALLOWANCE_MINUTES + 1) * 60_000;
  const startParts = getLocalParts(now.getTime(), zone);
  const baseCivilDateUtc = Date.UTC(startParts.year, startParts.month - 1, startParts.day);

  for (let dayBack = 0; dayBack <= 14; dayBack += 1) {
    const civilDate = new Date(baseCivilDateUtc - dayBack * 86_400_000);
    const year = civilDate.getUTCFullYear();
    const month = civilDate.getUTCMonth() + 1;
    const day = civilDate.getUTCDate();
    const weekday = civilDate.getUTCDay();
    if (!weekdaySet.has(weekday)) {
      continue;
    }
    const instantMs = resolveEarliestInstantForLocalTime(
      year,
      month,
      day,
      s.hour,
      s.minute,
      zone,
    );
    if (instantMs === undefined) {
      continue;
    }
    if (instantMs > cutoffMs) {
      continue;
    }
    if (minInstantMs > 0 && instantMs < minInstantMs) {
      return undefined;
    }
    return formatYmd(year, month, day);
  }
  return undefined;
}
