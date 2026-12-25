import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir } from '@tilde/protocol';

export const MAX_SCHEDULE_DIAGNOSTIC_ENTRIES = 64;
export const MAX_SCHEDULE_DIAGNOSTIC_BYTES = 65_536;

export type ScheduleDiagnosticCode =
  | 'INVALID_BINDING'
  | 'ROOT_FORBIDDEN'
  | 'METADATA_MISSING'
  | 'METADATA_INVALID'
  | 'UID_MISMATCH'
  | 'SOCKET_UNSAFE'
  | 'DAEMON_OFFLINE'
  | 'INSTALLATION_MISMATCH'
  | 'TRIGGER_REFUSED'
  | 'TRIGGER_ERROR';

export interface ScheduleDiagnosticRecord {
  observedAt: string;
  bindingId: string;
  code: ScheduleDiagnosticCode;
  category: string;
}

const VALID_BINDING_PREFIX_RE = /^[a-f0-9]{1,64}$/;

function defaultUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1;
}

function sanitizeBindingLabel(bindingId: string): string {
  const trimmed = bindingId.trim().toLowerCase();
  if (VALID_BINDING_PREFIX_RE.test(trimmed)) {
    return trimmed.slice(0, 32);
  }
  return 'invalid';
}

function sanitizeCategory(category: string): string {
  // Strictly redacted short token without paths, secrets, or arbitrary stderr text.
  const cleaned = category.replace(/[^a-zA-Z0-9._ -]/g, '').trim().slice(0, 80);
  return cleaned || 'refused';
}

async function inspectPrivateDiagFile(
  filePath: string,
  expectedUid: number,
): Promise<boolean> {
  let stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error('UNSAFE_DIAGNOSTICS_FILE: Diagnostics path is not a regular file');
  }
  if (stats.uid !== expectedUid) {
    throw new Error('UNSAFE_DIAGNOSTICS_FILE: Diagnostics file owner UID mismatch');
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error('UNSAFE_DIAGNOSTICS_FILE: Diagnostics file has unsafe permissions');
  }
  return true;
}

function parseNdjsonRecords(raw: string): ScheduleDiagnosticRecord[] {
  const records: ScheduleDiagnosticRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        typeof parsed.observedAt === 'string' &&
        typeof parsed.bindingId === 'string' &&
        typeof parsed.code === 'string' &&
        typeof parsed.category === 'string'
      ) {
        records.push({
          observedAt: parsed.observedAt,
          bindingId: parsed.bindingId,
          code: parsed.code as ScheduleDiagnosticCode,
          category: parsed.category,
        });
      }
    } catch {
      // Skip malformed line without throwing.
    }
  }
  return records;
}

function trimToCaps(records: ScheduleDiagnosticRecord[]): string {
  const kept = records.slice(-MAX_SCHEDULE_DIAGNOSTIC_ENTRIES);
  while (kept.length > 0) {
    const payload = kept.map((r) => JSON.stringify(r)).join('\n') + '\n';
    if (Buffer.byteLength(payload, 'utf8') <= MAX_SCHEDULE_DIAGNOSTIC_BYTES) {
      return payload;
    }
    kept.shift();
  }
  return '';
}

/**
 * Appends a bounded, redacted private diagnostic record (`0600` file inside `0700` dir)
 * for later daemon reconciliation. Never stores credentials, paths, or raw stderr.
 */
export async function appendScheduleDiagnostic(
  diagnosticsPath: string,
  input: {
    bindingId: string;
    code: ScheduleDiagnosticCode;
    category: string;
    observedAt?: string;
  },
  expectedUid: number = defaultUid(),
): Promise<void> {
  const dir = path.dirname(diagnosticsPath);
  await ensurePrivateDir(dir, expectedUid);

  const exists = await inspectPrivateDiagFile(diagnosticsPath, expectedUid);
  let existing: ScheduleDiagnosticRecord[] = [];
  if (exists) {
    try {
      existing = parseNdjsonRecords(await fs.readFile(diagnosticsPath, 'utf8'));
    } catch {
      existing = [];
    }
  }

  existing.push({
    observedAt: input.observedAt ?? new Date().toISOString(),
    bindingId: sanitizeBindingLabel(input.bindingId),
    code: input.code,
    category: sanitizeCategory(input.category),
  });

  const payload = trimToCaps(existing);
  const tmpPath = path.join(dir, `.diagnostics.tmp-${process.pid}-${crypto.randomUUID()}`);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, diagnosticsPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function readScheduleDiagnostics(
  diagnosticsPath: string,
  expectedUid: number = defaultUid(),
): Promise<ScheduleDiagnosticRecord[]> {
  const exists = await inspectPrivateDiagFile(diagnosticsPath, expectedUid);
  if (!exists) {
    return [];
  }
  const raw = await fs.readFile(diagnosticsPath, 'utf8');
  return parseNdjsonRecords(raw);
}
