import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, type RuntimePaths } from '@tilde/protocol';
import { resolveWebPolicy, validateWebPolicy, type WebPolicy } from './access-policy.js';
import { digest, matches, newCode, makeVerifier, verify, type Verifier } from './owner.js';

interface State {
  policy: WebPolicy;
  revision: number;
  lastNetwork?: 'proxy' | 'direct';
  owner?: Verifier;
  // Keep the previous network credential solely for checking reuse. A pending
  // reset keeps its own verifier in case the transport changes mid-recovery.
  forbidden?: Verifier;
  retired?: Verifier;
  recovering: boolean;
  ticket?: { kind: 'code' | 'grant'; hash: string; until: number };
  attempts: number[];
}

function privateFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o600) {
    throw new Error('Unsafe web access file');
  }
  return true;
}

function invalidate(db: DatabaseSync, state: State): void {
  db.exec('DELETE FROM sessions');
  state.revision++;
  state.attempts = [];
  delete state.ticket;
}

function reserve(state: State, now: number): void {
  state.attempts = state.attempts.filter(at => at > now - 60_000);
  if (state.attempts.length >= 5) throw new Error('Too many attempts, try again later');
  state.attempts.push(now);
}

function denied(): never {
  throw new Error('Invalid or expired credentials');
}

export interface OpenAccessStoreOptions {
  /** Allow opening the store while explicitly reconfiguring web policy after a restore. */
  allowRestoreReconfigure?: boolean;
}

export function hasRestoreJournal(paths: RuntimePaths): boolean {
  return Boolean(lstatSync(path.join(paths.configDir, 'restore-journal.json'), { throwIfNoEntry: false }));
}

export function hasWebRestorePending(paths: RuntimePaths): boolean {
  return Boolean(lstatSync(path.join(paths.configDir, 'web-restore-pending.json'), { throwIfNoEntry: false }));
}

export function clearWebRestorePendingFile(paths: RuntimePaths): void {
  try {
    unlinkSync(path.join(paths.configDir, 'web-restore-pending.json'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

export function assertWebRestoreReady(
  paths: RuntimePaths,
  options?: OpenAccessStoreOptions,
): void {
  if (hasRestoreJournal(paths)) {
    throw new Error(
      'RESTORE_INTERRUPTED: An interrupted restore is pending recovery. Refusing to serve web traffic.',
    );
  }
  if (!options?.allowRestoreReconfigure && hasWebRestorePending(paths)) {
    throw new Error(
      'WEB_RESTORE_CLAIM_REQUIRED: Web access was cleared by restore. Reconfigure explicitly with --public-url, --bind --allow-insecure-http, or --local and claim ownership before starting.',
    );
  }
}

export async function openAccessStore(
  paths: RuntimePaths,
  clock: () => number = Date.now,
  options?: OpenAccessStoreOptions,
) {
  assertWebRestoreReady(paths, options);
  const { webAccessPath: file, webAccessMarkerPath: marker } = paths;
  await ensurePrivateDir(paths.dataDir);
  await ensurePrivateDir(paths.configDir);
  const existing = privateFile(file);
  const sides = ['-journal', '-wal', '-shm'].map(suffix => privateFile(file + suffix));
  if (existing !== privateFile(marker) || (!existing && sides.some(Boolean))) {
    throw new Error('Incomplete web access state');
  }
  const id = existing ? readFileSync(marker, 'utf8') : JSON.stringify(randomBytes(32).toString('hex'));
  if (!/^"[0-9a-f]{64}"$/.test(id)) throw new Error('Invalid web access marker');
  if (!existing) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(file);
  const listeners = new Set<() => void>();
  let closed = false;

  function save(state: State) {
    const json = JSON.stringify(state);
    db.prepare('INSERT OR REPLACE INTO access VALUES(1,?,?)').run(json, digest(id + json));
  }

  function read(): State {
    const row = db.prepare('SELECT json, checksum FROM access WHERE id=1').get();
    if (!row || typeof row.json !== 'string' || digest(id + row.json) !== row.checksum) {
      throw new Error('Corrupt web access state');
    }
    const state: State = JSON.parse(row.json);
    state.policy = validateWebPolicy(state.policy);
    return state;
  }

  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF');
    if (!existing) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE access(id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL, checksum TEXT NOT NULL) STRICT;
        CREATE TABLE sessions(id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL,
          created INTEGER NOT NULL, expires INTEGER NOT NULL, label TEXT NOT NULL, lastUsed INTEGER NOT NULL) STRICT;`);
      save({ policy: resolveWebPolicy({}), revision: 1, recovering: false, attempts: [] });
      db.exec('COMMIT');
      writeFileSync(marker, id, { flag: 'wx', mode: 0o600, flush: true });
    }
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error();
    db.prepare('SELECT id,digest,revision,created,expires,label,lastUsed FROM sessions LIMIT 0').all();
    read();
  } catch {
    db.close();
    throw new Error('Invalid web access database');
  }

  function transaction<T>(fn: (state: State) => T): T {
    db.exec('BEGIN IMMEDIATE');
    let result: T;
    let changed = false;
    try {
      const state = read();
      const before = JSON.stringify(state);
      const revision = state.revision;
      result = fn(state);
      changed = revision !== state.revision;
      if (JSON.stringify(state) !== before) save(state);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    if (changed) for (const listener of listeners) listener();
    return result;
  }

  // Commit the attempt before checking credentials or starting asynchronous work.
  function attempt() {
    return transaction(state => {
      reserve(state, clock());
      return state;
    });
  }

  async function verifyOwner(password: string): Promise<number> {
    const state = attempt();
    if (!state.owner || state.policy.mode === 'local' || !await verify(password, state.owner)) denied();
    return transaction(current => {
      if (current.revision !== state.revision) denied();
      current.attempts = [];
      return current.revision;
    });
  }

  async function replace(state: State, password: string, grant?: string) {
    if (state.forbidden && await verify(password, state.forbidden)) {
      throw new Error('Choose a different password for this connection');
    }
    const verifier = await makeVerifier(password);
    return transaction(current => {
      if (current.revision !== state.revision) denied();
      if (grant !== undefined && !validGrant(current, grant)) denied();
      invalidate(db, current);
      current.owner = verifier;
      delete current.retired;
      current.recovering = false;
      return current.revision;
    });
  }

  function validGrant(state: State, grant: string) {
    return state.ticket?.kind === 'grant' && state.ticket.until > clock() && matches(grant, state.ticket.hash);
  }

  return {
    get policy() { return read().policy; },
    get revision() { return read().revision; },
    get claimed() { return !!read().owner; },
    get recovering() { return read().recovering; },
    onInvalidated(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    withSessions<T>(fn: (db: DatabaseSync, revision: number, claimed: boolean, policy: WebPolicy) => T) {
      return transaction(state => fn(db, state.revision, !!state.owner, state.policy));
    },
    setPolicy(input: WebPolicy) {
      const policy = validateWebPolicy(input);
      transaction(state => {
        if (JSON.stringify(state.policy) === JSON.stringify(policy)) return;
        invalidate(db, state);
        if (policy.mode !== 'local') {
          if (state.lastNetwork && state.lastNetwork !== policy.mode) {
            state.forbidden = state.owner ?? state.retired ?? state.forbidden;
            delete state.retired;
            delete state.owner;
            state.recovering = false;
          }
          state.lastNetwork = policy.mode;
        }
        state.policy = policy;
      });
    },
    issueCode(purpose: 'claim' | 'reset') {
      return transaction(state => {
        const reset = !!state.owner || state.recovering;
        if (state.policy.mode === 'local' || purpose !== (reset ? 'reset' : 'claim')) denied();
        invalidate(db, state);
        state.recovering = reset;
        if (state.owner) state.retired = state.owner;
        delete state.owner;
        const code = newCode();
        state.ticket = { kind: 'code', hash: digest(code), until: clock() + 900_000 };
        return code;
      });
    },
    exchangeCode(code: string) {
      const grant = transaction(state => {
        reserve(state, clock());
        const ticket = state.ticket;
        if (ticket?.kind !== 'code' || ticket.until <= clock() ||
            !matches(code.trim().toUpperCase().replace(/^(.{4})(.{4})(.{4})$/, '$1-$2-$3'), ticket.hash)) return;
        const token = randomBytes(32).toString('base64url');
        state.ticket = { kind: 'grant', hash: digest(token), until: clock() + 300_000 };
        state.attempts = [];
        return token;
      });
      return grant ?? denied();
    },
    async createOwner(grant: string, password: string) {
      const state = attempt();
      if (!validGrant(state, grant)) denied();
      return replace(state, password, grant);
    },
    verifyOwner,
    async changePassword(current: string, next: string) {
      const revision = await verifyOwner(current);
      const state = read();
      if (state.revision !== revision) denied();
      return replace(state, next);
    },
    close() {
      if (!closed) db.close();
      closed = true;
      listeners.clear();
    },
  };
}

export type AccessStore = Awaited<ReturnType<typeof openAccessStore>>;
