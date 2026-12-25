import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RuntimePaths } from '@tilde/protocol';
import {
  hasRestoreJournal,
  hasWebRestorePending,
  validateWebPolicy,
  type WebPolicy,
} from '@tilde/web';
import { findExecutable, probeSystemdUser, safeRunSystemctl } from './system.js';

const UNIT = 'tilde-web.service';
export const SERVICE_HINT = 'Install tilde-web.service with systemd --user or run tilde web --foreground under another supervisor.';

export interface WebAccessCompatibilityReport {
  mode: WebPolicy['mode'] | 'invalid';
  bind?: string;
  port?: number;
  origin?: string;
  restoreClaimPending: boolean;
  restoreJournalPending: boolean;
  compatible: boolean;
  error?: string;
}

export function resolveWebUnitPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configHome =
    env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : env.HOME && path.isAbsolute(env.HOME)
        ? path.join(env.HOME, '.config')
        : undefined;
  return configHome ? path.join(configHome, 'systemd', 'user', UNIT) : undefined;
}

async function existsPrivateRegularFile(filePath: string, expectedUid: number): Promise<'missing' | 'ok' | 'unsafe'> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== expectedUid || (stat.mode & 0o077) !== 0) {
      return 'unsafe';
    }
    return 'ok';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'missing';
    }
    return 'unsafe';
  }
}

/**
 * Inspects saved web access compatibility in read-only mode without starting any service
 * or reading secrets/verifiers/sessions.
 */
export async function inspectWebAccessCompatibility(
  paths: RuntimePaths,
  expectedUid: number = typeof process.getuid === 'function' ? process.getuid() : 0,
): Promise<WebAccessCompatibilityReport> {
  const restoreJournalPending = hasRestoreJournal(paths);
  const restoreClaimPending = hasWebRestorePending(paths);

  if (restoreJournalPending) {
    return {
      mode: 'invalid',
      restoreClaimPending,
      restoreJournalPending: true,
      compatible: false,
      error: 'An interrupted restore journal is pending recovery.',
    };
  }
  if (restoreClaimPending) {
    return {
      mode: 'invalid',
      restoreClaimPending: true,
      restoreJournalPending: false,
      compatible: false,
      error: 'Web access requires explicit host reconfiguration and owner claim after restore.',
    };
  }

  const [dbStatus, markerStatus] = await Promise.all([
    existsPrivateRegularFile(paths.webAccessPath, expectedUid),
    existsPrivateRegularFile(paths.webAccessMarkerPath, expectedUid),
  ]);

  if (dbStatus === 'missing' && markerStatus === 'missing') {
    return {
      mode: 'local',
      bind: '127.0.0.1',
      port: 0,
      restoreClaimPending: false,
      restoreJournalPending: false,
      compatible: true,
    };
  }

  if (dbStatus === 'unsafe' || markerStatus === 'unsafe') {
    return {
      mode: 'invalid',
      restoreClaimPending: false,
      restoreJournalPending: false,
      compatible: false,
      error: 'Web access database or marker failed ownership/permission checks.',
    };
  }

  if (dbStatus !== markerStatus) {
    return {
      mode: 'invalid',
      restoreClaimPending: false,
      restoreJournalPending: false,
      compatible: false,
      error: 'Web access database and marker are unpaired.',
    };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(paths.webAccessPath, { readOnly: true });
    const row = db.prepare('SELECT json FROM access WHERE id = 1').get() as
      | { json?: unknown }
      | undefined;
    if (!row || typeof row.json !== 'string') {
      throw new Error('Missing saved web access policy row');
    }
    const parsed = JSON.parse(row.json) as { policy?: unknown };
    const policy = validateWebPolicy(parsed.policy);
    return {
      mode: policy.mode,
      bind: policy.bind,
      port: policy.port,
      ...(policy.origin ? { origin: policy.origin } : {}),
      restoreClaimPending: false,
      restoreJournalPending: false,
      compatible: true,
    };
  } catch (err) {
    return {
      mode: 'invalid',
      restoreClaimPending: false,
      restoreJournalPending: false,
      compatible: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db?.close();
  }
}

export async function probeWebService(env: NodeJS.ProcessEnv) {
  const probe = await probeSystemdUser(env, { unit: UNIT });
  return {
    available: probe.available,
    installed: probe.unitInstalled,
    enabled: probe.unitEnabled,
    active: probe.unitActive,
  };
}

export async function manageWebService(env: NodeJS.ProcessEnv, action: 'start' | 'stop' | 'enable' | 'disable') {
  const bin = await findExecutable('systemctl', env);
  if (!bin) throw new Error(SERVICE_HINT);
  const now = action === 'enable' || action === 'disable';
  const result = await safeRunSystemctl(bin, now ? [action, '--now', UNIT] : [action, UNIT], env, 15000);
  if (result.code !== 0) {
    throw new Error(`Failed to ${action} ${UNIT}. Check systemctl --user status ${UNIT}.`);
  }
}

export async function webServiceOwns(env: NodeJS.ProcessEnv, pid: number): Promise<boolean> {
  const bin = await findExecutable('systemctl', env);
  if (!bin) return false;
  const result = await safeRunSystemctl(bin, ['show', '--property=MainPID', '--value', UNIT], env);
  return result.code === 0 && result.stdout.trim() === String(pid);
}
