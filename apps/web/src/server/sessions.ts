import { createHash, randomBytes } from 'node:crypto';
import type { AccessStore } from './access-store.js';
import type { WebPolicy } from './access-policy.js';

const HOUR = 3600000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export interface DeviceSession {
  id: string;
  created: number;
  expires: number;
  label: string;
  lastUsed: number;
}
interface SessionRecord extends DeviceSession {
  digest: string;
  revision: number;
}

function name(policy: WebPolicy, setup: boolean) {
  return policy.mode === 'proxy' ? (setup ? '__Host-tilde-setup' : '__Host-tilde') : (setup ? 'tilde-http-setup' : 'tilde-http');
}
function readCookie(policy: WebPolicy, header: string | undefined, setup: boolean) {
  if (!header || policy.mode === 'local') return;
  const key = name(policy, setup);
  const values = header.split(';').map(part => part.trim()).filter(part => part.split('=')[0]?.trim() === key);
  if (values.length !== 1) return;
  const value = values[0]!.slice(values[0]!.indexOf('=') + 1);
  return tokenPattern.test(value) ? value : undefined;
}
function cookie(policy: WebPolicy, setup: boolean, value: string, seconds?: number) {
  return `${name(policy, setup)}=${value}; HttpOnly; SameSite=Strict; Path=/${policy.mode === 'proxy' ? '; Secure' : ''}${seconds === undefined ? '' : `; Max-Age=${seconds}`}`;
}
export function readSetupCookie(policy: WebPolicy, header: string | undefined) { return readCookie(policy, header, true); }
export function setupCookie(policy: WebPolicy, grant: string) {
  if (!tokenPattern.test(grant)) throw new Error('Invalid setup grant');
  return cookie(policy, true, grant);
}
export function clearSetupCookie(policy: WebPolicy) { return cookie(policy, true, '', 0); }
export function clearSessionCookie(policy: WebPolicy) { return cookie(policy, false, '', 0); }
function digest(value: string) { return createHash('sha256').update(value).digest('hex'); }
function publicDevice({ id, created, expires, label, lastUsed }: SessionRecord): DeviceSession { return { id, created, expires, label, lastUsed }; }

export function createSessions(store: AccessStore, policy: WebPolicy, clock: () => number = Date.now) {
  const memory = new Map<string, SessionRecord>();
  const listeners = new Set<(ids: readonly string[]) => void>();
  let known = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function notify(ids: string[]) {
    if (ids.length) for (const listener of listeners) listener(ids);
  }
  function schedule(delay: number) {
    timer = setTimeout(expire, delay);
    timer.unref();
  }
  function expire() {
    try {
      withRecords(() => undefined);
    } catch {
      // Storage is temporarily unavailable. Close sockets whose authorization
      // cannot be established and retry without terminating the gateway.
      const removed = [...known];
      known.clear();
      schedule(1000);
      notify(removed);
    }
  }
  function withRecords<T>(fn: (records: SessionRecord[], revision: number, valid: boolean) => T): T {
    let active: SessionRecord[] = [];
    const result = store.withSessions((db, revision, claimed, saved) => {
      const valid = claimed && policy.mode !== 'local' && JSON.stringify(saved) === JSON.stringify(policy);
      const records = policy.mode === 'proxy' ? db.prepare('SELECT * FROM sessions').all() as unknown as SessionRecord[] : [...memory.values()].map(record => ({ ...record }));
      active = records.filter(record => valid && record.revision === revision && record.expires > clock());
      const result = fn(active, revision, valid);
      if (policy.mode === 'proxy') {
        // Reconcile only records managed by the currently active policy.
        if (valid) {
          const activeIds = new Set(active.map(record => record.id));
          const remove = db.prepare('DELETE FROM sessions WHERE id = ?');
          for (const record of records) if (!activeIds.has(record.id)) remove.run(record.id);
          const upsert = db.prepare('INSERT INTO sessions(id,digest,revision,created,expires,label,lastUsed) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET lastUsed=excluded.lastUsed');
          for (const record of active) upsert.run(record.id, record.digest, record.revision, record.created, record.expires, record.label, record.lastUsed);
        }
      }
      return result;
    });
    if (policy.mode !== 'proxy') {
      memory.clear();
      for (const record of active) memory.set(record.id, record);
    }
    const next = new Set(active.map(record => record.id));
    const removed = [...known].filter(id => !next.has(id));
    known = next;
    clearTimeout(timer);
    const expiry = active.reduce((earliest, record) => Math.min(earliest, record.expires), Infinity);
    if (active.length) {
      schedule(Math.max(1, Math.min(2147483647, expiry - clock())));
    }
    // Notify after the transaction commits; listeners may call resolve synchronously.
    notify(removed);
    return result;
  }
  const unsubscribe = store.onInvalidated(() => {
    const removed = [...known];
    known.clear();
    memory.clear();
    clearTimeout(timer);
    notify(removed);
  });
  withRecords(() => undefined);
  return {
    issue(ownerRevision: number, remember: boolean, label: string) {
      return withRecords((records, revision, valid) => {
        if (!valid || revision !== ownerRevision || (remember && policy.mode !== 'proxy')) throw new Error('Session issuance denied');
        const token = randomBytes(32).toString('base64url');
        const created = clock();
        const expires = created + (remember ? 720 : 12) * HOUR;
        const record = { id: randomBytes(16).toString('hex'), digest: digest(token), revision, created, expires, label: label.replace(/[\p{C}]/gu, '').trim().slice(0, 120) || 'Unknown device', lastUsed: created };
        records.push(record);
        return { session: publicDevice(record), cookie: cookie(policy, false, token, remember ? Math.floor((expires - clock()) / 1000) : undefined) };
      });
    },
    resolve(header: string | undefined) {
      const token = readCookie(policy, header, false);
      return withRecords(records => {
        const hash = token && digest(token);
        const record = hash && records.find(item => item.digest === hash);
        if (!record) return;
        record.lastUsed = clock();
        return publicDevice(record);
      });
    },
    list() { return withRecords(records => records.map(publicDevice)); },
    revoke(id: string) { withRecords(records => { const index = records.findIndex(record => record.id === id); if (index >= 0) records.splice(index, 1); }); },
    revokeOthers(id: string) { withRecords(records => { for (let i = records.length - 1; i >= 0; i--) if (records[i]!.id !== id) records.splice(i, 1); }); },
    onInvalidated(listener: (ids: readonly string[]) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    close() { unsubscribe(); clearTimeout(timer); memory.clear(); listeners.clear(); },
  };
}
export type Sessions = ReturnType<typeof createSessions>;
