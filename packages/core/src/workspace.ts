import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CURRENT_WORKSPACE_SCHEMA,
  MaintenanceError,
  UnsafePrivateDirError,
  type RuntimePaths,
  type WorkspaceCheckpoint,
  type WorkspaceManifest,
  type WorkspaceMigrationPhase,
  type WorkspaceStatusInfo,
} from '@tilde/protocol';

export const WORKSPACE_SCHEMA_VERSION = CURRENT_WORKSPACE_SCHEMA;

export type WorkspaceErrorCode =
  | 'WORKSPACE_MISSING'
  | 'WORKSPACE_INCOMPLETE'
  | 'WORKSPACE_CORRUPT'
  | 'UNSUPPORTED_WORKSPACE_SCHEMA'
  | 'WORKSPACE_SCHEMA_MISMATCH'
  | 'LEGACY_PREFLIGHT_REQUIRED';

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export interface OpenWorkspaceOptions {
  /** Required when first migrating a populated 0.2.x installation that already has `state.sqlite`. */
  legacyPreflightVerified?: boolean;
  /** Optional maintenance operation ID when opened under an active maintenance lease owned by this process. */
  maintenanceOperationId?: string;
  /** Test-only injection hook invoked after DB creation and before committing `phase: 'ready'` to the manifest. */
  onBeforeManifestCommit?: () => void;
}

export interface WorkspaceStore {
  readonly schema: number;
  readonly dbPath: string;
  readonly manifestPath: string;
  readonly operationId: string;
  readonly phase: WorkspaceMigrationPhase;
  readonly closed: boolean;
  status(): WorkspaceStatusInfo;
  transaction<T>(fn: (db: DatabaseSync) => T): T;
  getRevision(key: string): string | undefined;
  setRevision(key: string, revision: string): void;
  getCheckpoint(name: string): WorkspaceCheckpoint | undefined;
  setCheckpoint(checkpoint: WorkspaceCheckpoint): void;
  recordOperation(operationId: string, kind: string, detail?: string): boolean;
  close(): void;
}

const VALID_PHASES = new Set<WorkspaceMigrationPhase>(['creating', 'migrating', 'ready']);
const VALID_CHECKPOINT_STATUS = new Set(['idle', 'in_progress', 'complete']);

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

function assertPrivateDirSync(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  const uid = currentUid();
  let created = false;
  try {
    fs.mkdirSync(resolved, { mode: 0o700 });
    created = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
      try {
        fs.mkdirSync(resolved, { mode: 0o700 });
        created = true;
      } catch (retryErr) {
        if ((retryErr as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw retryErr;
        }
      }
    } else if (code !== 'EEXIST') {
      throw err;
    }
  }

  let stats = fs.lstatSync(resolved);
  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked directory path: ${resolved}`);
  }
  if (!stats.isDirectory()) {
    throw new UnsafePrivateDirError(`Path exists and is not a directory: ${resolved}`);
  }
  if (stats.uid !== uid) {
    throw new UnsafePrivateDirError(
      `Directory owner UID ${stats.uid} does not match expected UID ${uid}: ${resolved}`,
    );
  }
  if (!created && (stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(
      `Existing directory has unsafe permissions (${(stats.mode & 0o777).toString(8).padStart(4, '0')}): ${resolved}`,
      'permissions',
    );
  }
  if ((stats.mode & 0o777) !== 0o700) {
    fs.chmodSync(resolved, 0o700);
    stats = fs.lstatSync(resolved);
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(`Directory retains unsafe permissions: ${resolved}`);
  }
}

function inspectPrivateFileSync(
  filePath: string,
  label: string,
  requireStrictMode: boolean = true,
): boolean {
  const stats = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stats) {
    return false;
  }
  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked ${label}: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new UnsafePrivateDirError(`${label} is not a regular file: ${filePath}`);
  }
  if (stats.uid !== currentUid()) {
    throw new UnsafePrivateDirError(
      `${label} owner UID ${stats.uid} does not match expected UID ${currentUid()}: ${filePath}`,
    );
  }
  if (requireStrictMode && (stats.mode & 0o077) !== 0) {
    throw new UnsafePrivateDirError(
      `${label} has unsafe permissions (${(stats.mode & 0o777).toString(8).padStart(4, '0')}): ${filePath}`,
      'permissions',
    );
  }
  return true;
}

function readSelfStarttimeSync(): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return undefined;
    const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
    if (fields[0] === 'Z') return undefined;
    return fields[19] || undefined;
  } catch {
    return undefined;
  }
}

function assertNotMaintenanceFencedSync(
  paths: RuntimePaths,
  expectedOperationId?: string,
): void {
  const exists = inspectPrivateFileSync(paths.maintenancePath, 'maintenance lock');
  if (!exists) {
    return;
  }
  let parsed: { operationId?: unknown; pid?: unknown; starttime?: unknown; phase?: unknown } | undefined;
  try {
    parsed = JSON.parse(fs.readFileSync(paths.maintenancePath, 'utf8')) as {
      operationId?: unknown;
      pid?: unknown;
      starttime?: unknown;
      phase?: unknown;
    };
  } catch {
    throw new MaintenanceError('Workspace blocked by corrupted maintenance marker', {
      stale: true,
    });
  }
  if (
    expectedOperationId &&
    parsed?.operationId === expectedOperationId &&
    parsed.pid === process.pid
  ) {
    const selfStart = readSelfStarttimeSync();
    if (selfStart && parsed.starttime === selfStart) {
      return;
    }
  }
  throw new MaintenanceError(
    `Workspace cannot be opened while maintenance lock is present at ${paths.maintenancePath}`,
    {
      operationId: typeof parsed?.operationId === 'string' ? parsed.operationId : undefined,
      pid: typeof parsed?.pid === 'number' ? parsed.pid : undefined,
      stale: false,
    },
  );
}

function fsyncDirBestEffortSync(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Ignore on filesystems that do not support directory fsync.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function writeManifestAtomicallySync(manifestPath: string, manifest: WorkspaceManifest): void {
  const dir = path.dirname(manifestPath);
  const tmpPath = path.join(dir, `.workspace-manifest.tmp-${process.pid}-${randomUUID()}`);
  const payload = `${JSON.stringify(manifest, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, manifestPath);
    fsyncDirBestEffortSync(dir);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore.
    }
    throw err;
  }
}

function parseManifest(raw: string): WorkspaceManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError('WORKSPACE_CORRUPT', 'Workspace manifest is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WorkspaceError('WORKSPACE_CORRUPT', 'Workspace manifest must be a JSON object');
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.version !== 1 ||
    typeof rec.expectedSchema !== 'number' ||
    !Number.isInteger(rec.expectedSchema) ||
    rec.expectedSchema < 1 ||
    typeof rec.phase !== 'string' ||
    !VALID_PHASES.has(rec.phase as WorkspaceMigrationPhase) ||
    typeof rec.operationId !== 'string' ||
    rec.operationId.length === 0 ||
    typeof rec.createdAt !== 'string' ||
    typeof rec.updatedAt !== 'string'
  ) {
    throw new WorkspaceError('WORKSPACE_CORRUPT', 'Workspace manifest is missing required fields');
  }
  return {
    version: 1,
    expectedSchema: rec.expectedSchema,
    phase: rec.phase as WorkspaceMigrationPhase,
    operationId: rec.operationId,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    ...(typeof rec.legacyPreflightVerified === 'boolean'
      ? { legacyPreflightVerified: rec.legacyPreflightVerified }
      : {}),
  };
}

interface MigrationDefinition {
  version: number;
  name: string;
  apply(db: DatabaseSync): void;
}

const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: 'initial_workspace_schema',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE schema_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT;

        CREATE TABLE migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          applied_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE operations (
          operation_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE revisions (
          key TEXT PRIMARY KEY,
          revision TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE backfill_checkpoints (
          name TEXT PRIMARY KEY,
          cursor TEXT,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE conversation_projections (
          conversation_id TEXT PRIMARY KEY,
          numeric_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          provider_id TEXT,
          model_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_message_preview TEXT,
          pinned_at TEXT,
          archived_at TEXT,
          needs_attention INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 0,
          revision TEXT NOT NULL
        ) STRICT;

        CREATE INDEX idx_conv_proj_order
          ON conversation_projections (updated_at DESC, numeric_id DESC);

        CREATE TABLE task_projections (
          task_key TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          submission_id TEXT,
          title TEXT NOT NULL,
          state TEXT NOT NULL,
          needs_attention INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 0,
          active_plan_id TEXT,
          plan_ids_json TEXT NOT NULL,
          outcome_state TEXT,
          writer_state TEXT,
          started_at TEXT,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          latest_event TEXT
        ) STRICT;

        CREATE INDEX idx_task_proj_order
          ON task_projections (updated_at DESC, task_key DESC);

        CREATE TABLE submission_requests (
          conversation_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          state TEXT NOT NULL,
          submission_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (conversation_id, request_id)
        ) STRICT;

        CREATE TABLE conversation_context (
          conversation_id TEXT PRIMARY KEY,
          provider_id TEXT,
          model_id TEXT,
          context_revision TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 2,
    name: 'conversation_preferences_and_search',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE conversation_preferences (
          conversation_id TEXT PRIMARY KEY,
          explicit_title TEXT,
          pending_title TEXT,
          pinned_at TEXT,
          archived_at TEXT,
          rev_seq INTEGER NOT NULL DEFAULT 0,
          revision TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        ALTER TABLE conversation_projections ADD COLUMN search_text TEXT;
      `);
    },
  },
  {
    version: 3,
    name: 'conversation_drafts',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE conversation_drafts (
          conversation_id TEXT PRIMARY KEY,
          text TEXT,
          context_revision TEXT,
          rev_seq INTEGER NOT NULL DEFAULT 0,
          revision TEXT NOT NULL,
          tombstone INTEGER NOT NULL DEFAULT 0,
          edited_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 4,
    name: 'task_acknowledgements_and_evidence',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE task_acknowledgements (
          task_key TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          submission_id TEXT NOT NULL,
          acknowledged_at TEXT NOT NULL,
          rev_seq INTEGER NOT NULL DEFAULT 1,
          revision TEXT NOT NULL
        ) STRICT;

        ALTER TABLE task_projections ADD COLUMN detail_json TEXT;
      `);
    },
  },
  {
    version: 5,
    name: 'memory_revision_journal',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE memory_revisions (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          revision TEXT NOT NULL UNIQUE,
          previous_revision TEXT,
          observed_at TEXT NOT NULL,
          origin TEXT NOT NULL,
          source_conversation_id TEXT,
          restored_from_revision TEXT,
          byte_length INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          content TEXT NOT NULL
        ) STRICT;

        CREATE TABLE memory_journal_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          rev_seq INTEGER NOT NULL DEFAULT 0,
          current_revision TEXT,
          current_sha256 TEXT,
          current_byte_length INTEGER NOT NULL DEFAULT 0,
          current_observed_at TEXT,
          current_origin TEXT,
          staged_operation_id TEXT,
          staged_previous_revision TEXT,
          staged_previous_sha256 TEXT,
          staged_proposed_revision TEXT,
          staged_proposed_sha256 TEXT,
          staged_proposed_content TEXT,
          staged_origin TEXT,
          staged_source_conversation_id TEXT,
          staged_restored_from_revision TEXT,
          staged_at TEXT
        ) STRICT;
      `);
    },
  },
  {
    version: 6,
    name: 'conversation_context_policy',
    apply(db: DatabaseSync): void {
      db.exec(`
        ALTER TABLE conversation_context ADD COLUMN endpoint_id TEXT;
        ALTER TABLE conversation_context ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE conversation_context ADD COLUMN skills_enabled INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE conversation_context ADD COLUMN rev_seq INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE conversation_context ADD COLUMN destination_verified INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 7,
    name: 'model_profiles_and_favorites',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE model_profiles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          effort TEXT,
          memory_default INTEGER,
          rev_seq INTEGER NOT NULL DEFAULT 1,
          revision TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE model_favorites (
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          sort_order INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (provider_id, model_id)
        ) STRICT;
      `);
    },
  },
  {
    version: 8,
    name: 'submission_dispatch_context',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE submission_dispatch_context (
          conversation_id TEXT NOT NULL,
          submission_id TEXT NOT NULL,
          context_revision TEXT NOT NULL,
          provider_id TEXT,
          model_id TEXT,
          endpoint_id TEXT,
          memory_enabled INTEGER NOT NULL DEFAULT 1,
          skills_enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          PRIMARY KEY (conversation_id, submission_id)
        ) STRICT;

        CREATE INDEX idx_dispatch_ctx_conv
          ON submission_dispatch_context (conversation_id, created_at DESC);
      `);
    },
  },
  {
    version: 9,
    name: 'local_skills_registry',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE skill_roots (
          id TEXT PRIMARY KEY,
          root_path TEXT NOT NULL UNIQUE,
          added_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE skill_approvals (
          skill_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          source TEXT NOT NULL,
          source_kind TEXT NOT NULL,
          approved_digest TEXT,
          enabled INTEGER NOT NULL DEFAULT 0,
          review_required INTEGER NOT NULL DEFAULT 0,
          rev_seq INTEGER NOT NULL DEFAULT 1,
          revision TEXT NOT NULL,
          provenance_json TEXT,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 10,
    name: 'submission_skill_binding',
    apply(db: DatabaseSync): void {
      db.exec(`
        ALTER TABLE submission_dispatch_context ADD COLUMN selected_skill_id TEXT;
        ALTER TABLE submission_dispatch_context ADD COLUMN selected_skill_digest TEXT;
      `);
    },
  },
  {
    version: 11,
    name: 'skill_offers_and_preferences',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE skill_offers (
          submission_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          title TEXT NOT NULL,
          reason TEXT NOT NULL,
          evidence_ids_json TEXT NOT NULL,
          matching_skill_id TEXT,
          matching_skill_name TEXT,
          matching_skill_state TEXT,
          status TEXT NOT NULL DEFAULT 'offered',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE skill_preferences (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          suggestions_enabled INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 12,
    name: 'scheduled_reports',
    apply(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE schedules (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'disabled',
          zone TEXT NOT NULL,
          hour INTEGER NOT NULL,
          minute INTEGER NOT NULL,
          weekdays_json TEXT NOT NULL,
          report_kind TEXT NOT NULL DEFAULT 'disk_headroom',
          mount_id TEXT NOT NULL,
          backup_bytes TEXT NOT NULL,
          interpretation_json TEXT,
          rev_seq INTEGER NOT NULL DEFAULT 1,
          revision TEXT NOT NULL,
          pause_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE schedule_bindings (
          id TEXT PRIMARY KEY,
          schedule_id TEXT NOT NULL,
          revision TEXT NOT NULL,
          installation_id TEXT NOT NULL,
          launcher_path TEXT,
          cron_line TEXT,
          state TEXT NOT NULL DEFAULT 'prepared',
          created_at TEXT NOT NULL,
          armed_at TEXT,
          disarmed_at TEXT
        ) STRICT;

        CREATE INDEX idx_schedule_bindings_schedule
          ON schedule_bindings (schedule_id, state);

        CREATE TABLE schedule_occurrences (
          schedule_id TEXT NOT NULL,
          intended_date TEXT NOT NULL,
          occurrence_key TEXT NOT NULL UNIQUE,
          run_id TEXT NOT NULL UNIQUE,
          request_id TEXT NOT NULL UNIQUE,
          binding_id TEXT,
          schedule_revision TEXT NOT NULL,
          zone TEXT NOT NULL,
          status TEXT NOT NULL,
          refusal_code TEXT,
          refusal_reason TEXT,
          dispatch_intent_at TEXT,
          model_dispatched INTEGER NOT NULL DEFAULT 0,
          report_json TEXT,
          started_at TEXT,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          PRIMARY KEY (schedule_id, intended_date)
        ) STRICT;

        CREATE INDEX idx_schedule_occurrences_status
          ON schedule_occurrences (schedule_id, status, updated_at DESC);

        CREATE TABLE schedule_attempts (
          id TEXT PRIMARY KEY,
          schedule_id TEXT,
          binding_id TEXT,
          intended_date TEXT,
          observed_at TEXT NOT NULL,
          outcome TEXT NOT NULL,
          code TEXT,
          summary TEXT NOT NULL,
          linked_run_id TEXT
        ) STRICT;

        CREATE INDEX idx_schedule_attempts_schedule
          ON schedule_attempts (schedule_id, observed_at DESC);
      `);
    },
  },
];

function readDbSchemaVersion(db: DatabaseSync): number {
  const row = db
    .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`)
    .get() as { value?: unknown } | undefined;
  if (!row || typeof row.value !== 'string' || !/^\d+$/.test(row.value)) {
    throw new WorkspaceError('WORKSPACE_CORRUPT', 'workspace.sqlite missing valid schema_version');
  }
  const version = Number.parseInt(row.value, 10);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new WorkspaceError('WORKSPACE_CORRUPT', `Invalid workspace schema_version: ${row.value}`);
  }
  return version;
}

function runTransaction<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) {
      db.exec('ROLLBACK');
    }
    throw err;
  }
}

/**
 * Inspects the workspace config manifest without opening or mutating any database.
 */
export function readWorkspaceManifest(paths: RuntimePaths): WorkspaceManifest | undefined {
  if (!inspectPrivateFileSync(paths.workspaceManifestPath, 'workspace manifest')) {
    return undefined;
  }
  const raw = fs.readFileSync(paths.workspaceManifestPath, 'utf8');
  return parseManifest(raw);
}

/** Inspect a committed workspace without acquiring writer rights or running migrations. */
export function verifyReadyWorkspace(paths: RuntimePaths): WorkspaceStatusInfo {
  const manifest = readWorkspaceManifest(paths);
  if (!manifest || manifest.phase !== 'ready' || !inspectPrivateFileSync(paths.workspaceDbPath, 'workspace database')) {
    throw new WorkspaceError('WORKSPACE_INCOMPLETE', 'Workspace migration has not committed');
  }
  const db = new DatabaseSync(paths.workspaceDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF;');
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
      throw new WorkspaceError('WORKSPACE_CORRUPT', 'Workspace failed integrity check');
    }
    const schema = readDbSchemaVersion(db);
    if (schema !== WORKSPACE_SCHEMA_VERSION || schema !== manifest.expectedSchema) {
      throw new WorkspaceError('WORKSPACE_SCHEMA_MISMATCH', 'Installed daemon requires a matching workspace schema');
    }
    return { schema, phase: manifest.phase, operationId: manifest.operationId };
  } finally {
    db.close();
  }
}

/**
 * Opens or initializes the versioned Tilde-owned `workspace.sqlite` paired with its config manifest.
 * Fails closed on unsupported newer formats, missing post-migration files, interrupted creation,
 * or unverified populated legacy roots without performing any writes.
 */
export function openWorkspace(
  paths: RuntimePaths,
  options?: OpenWorkspaceOptions,
): WorkspaceStore {
  assertNotMaintenanceFencedSync(paths, options?.maintenanceOperationId);
  assertPrivateDirSync(paths.dataDir);
  assertPrivateDirSync(paths.configDir);

  const manifestExists = inspectPrivateFileSync(paths.workspaceManifestPath, 'workspace manifest');
  const dbExists = inspectPrivateFileSync(paths.workspaceDbPath, 'workspace database');
  // state.sqlite is created by Pi Durable inside the 0700 dataDir with process umask.
  const stateExists = inspectPrivateFileSync(paths.stateDbPath, 'state database', false);
  const preflightMarkerPath = path.join(paths.configDir, 'legacy-preflight-verified.json');
  const preflightMarkerExists = inspectPrivateFileSync(preflightMarkerPath, 'legacy preflight marker');
  const preflightVerified = Boolean(options?.legacyPreflightVerified || preflightMarkerExists);

  let manifest: WorkspaceManifest | undefined;
  if (manifestExists) {
    manifest = parseManifest(fs.readFileSync(paths.workspaceManifestPath, 'utf8'));
    if (manifest.expectedSchema > WORKSPACE_SCHEMA_VERSION) {
      throw new WorkspaceError(
        'UNSUPPORTED_WORKSPACE_SCHEMA',
        `Workspace requires schema v${manifest.expectedSchema}, but this Tilde supports up to v${WORKSPACE_SCHEMA_VERSION}`,
      );
    }
    if (manifest.phase !== 'ready') {
      throw new WorkspaceError(
        'WORKSPACE_INCOMPLETE',
        `Previous workspace operation ${manifest.operationId} did not finish (phase "${manifest.phase}"); restore or recover explicitly before opening`,
      );
    }
    if (!dbExists) {
      throw new WorkspaceError(
        'WORKSPACE_MISSING',
        `Workspace database is missing at ${paths.workspaceDbPath} after completed migration (expected schema v${manifest.expectedSchema})`,
      );
    }
  } else if (dbExists) {
    throw new WorkspaceError(
      'WORKSPACE_INCOMPLETE',
      `Workspace database exists at ${paths.workspaceDbPath} without a committed manifest at ${paths.workspaceManifestPath}`,
    );
  } else if (stateExists && !preflightVerified) {
    throw new WorkspaceError(
      'LEGACY_PREFLIGHT_REQUIRED',
      `Populated 0.2.x installation detected at ${paths.stateDbPath}; complete verified preflight backup before migrating to workspace schema v${WORKSPACE_SCHEMA_VERSION}`,
    );
  }

  let db: DatabaseSync;
  let activeManifest: WorkspaceManifest;

  if (!manifest) {
    // Fresh workspace creation (or verified legacy migration).
    assertPrivateDirSync(paths.dataDir);
    assertPrivateDirSync(paths.configDir);

    const now = new Date().toISOString();
    const operationId = randomUUID();
    const creatingManifest: WorkspaceManifest = {
      version: 1,
      expectedSchema: WORKSPACE_SCHEMA_VERSION,
      phase: 'creating',
      operationId,
      createdAt: now,
      updatedAt: now,
      ...(preflightVerified ? { legacyPreflightVerified: true } : {}),
    };
    writeManifestAtomicallySync(paths.workspaceManifestPath, creatingManifest);

    fs.writeFileSync(paths.workspaceDbPath, '', { flag: 'wx', mode: 0o600 });
    db = new DatabaseSync(paths.workspaceDbPath);
    try {
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;',
      );
      runTransaction(db, (txDb) => {
        for (const migration of MIGRATIONS) {
          migration.apply(txDb);
          txDb
            .prepare(
              'INSERT INTO migrations (version, name, operation_id, applied_at) VALUES (?, ?, ?, ?)',
            )
            .run(migration.version, migration.name, operationId, now);
        }
        txDb
          .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
          .run('schema_version', String(WORKSPACE_SCHEMA_VERSION));
        txDb
          .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
          .run('created_at', now);
        txDb
          .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
          .run('updated_at', now);
        txDb
          .prepare(
            'INSERT INTO operations (operation_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(operationId, 'workspace.create', `schema=${WORKSPACE_SCHEMA_VERSION}`, now);
      });
      const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
      if (check?.quick_check !== 'ok') {
        throw new WorkspaceError('WORKSPACE_CORRUPT', 'workspace.sqlite failed quick_check after creation');
      }
      options?.onBeforeManifestCommit?.();
      activeManifest = {
        ...creatingManifest,
        phase: 'ready',
        updatedAt: new Date().toISOString(),
      };
      writeManifestAtomicallySync(paths.workspaceManifestPath, activeManifest);
      if (preflightMarkerExists) {
        try {
          fs.unlinkSync(preflightMarkerPath);
        } catch {
          // Best-effort cleanup once workspace manifest is committed.
        }
      }
    } catch (err) {
      db.close();
      throw err;
    }
  } else {
    // Open existing verified workspace.sqlite.
    db = new DatabaseSync(paths.workspaceDbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;');
      const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
      if (check?.quick_check !== 'ok') {
        throw new WorkspaceError('WORKSPACE_CORRUPT', 'workspace.sqlite failed integrity quick_check');
      }
      const dbSchema = readDbSchemaVersion(db);
      if (dbSchema > WORKSPACE_SCHEMA_VERSION) {
        throw new WorkspaceError(
          'UNSUPPORTED_WORKSPACE_SCHEMA',
          `workspace.sqlite is at schema v${dbSchema}, newer than supported v${WORKSPACE_SCHEMA_VERSION}`,
        );
      }
      if (dbSchema !== manifest.expectedSchema) {
        throw new WorkspaceError(
          'WORKSPACE_SCHEMA_MISMATCH',
          `workspace.sqlite is at schema v${dbSchema} but manifest expects v${manifest.expectedSchema}`,
        );
      }
      activeManifest = manifest;

      if (dbSchema < WORKSPACE_SCHEMA_VERSION) {
        const opId = randomUUID();
        const migratingManifest: WorkspaceManifest = {
          ...manifest,
          expectedSchema: WORKSPACE_SCHEMA_VERSION,
          phase: 'migrating',
          operationId: opId,
          updatedAt: new Date().toISOString(),
        };
        writeManifestAtomicallySync(paths.workspaceManifestPath, migratingManifest);
        const appliedAt = new Date().toISOString();
        runTransaction(db, (txDb) => {
          for (const migration of MIGRATIONS) {
            if (migration.version <= dbSchema) continue;
            migration.apply(txDb);
            txDb
              .prepare(
                'INSERT INTO migrations (version, name, operation_id, applied_at) VALUES (?, ?, ?, ?)',
              )
              .run(migration.version, migration.name, opId, appliedAt);
          }
          txDb
            .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
            .run('schema_version', String(WORKSPACE_SCHEMA_VERSION));
          txDb
            .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
            .run('updated_at', appliedAt);
        });
        options?.onBeforeManifestCommit?.();
        activeManifest = {
          ...migratingManifest,
          phase: 'ready',
          updatedAt: new Date().toISOString(),
        };
        writeManifestAtomicallySync(paths.workspaceManifestPath, activeManifest);
      }
    } catch (err) {
      db.close();
      throw err;
    }
  }

  let closed = false;

  const assertOpen = (): void => {
    if (closed) {
      throw new Error('WorkspaceStore is closed');
    }
  };

  return {
    get schema(): number {
      return activeManifest.expectedSchema;
    },
    dbPath: paths.workspaceDbPath,
    manifestPath: paths.workspaceManifestPath,
    get operationId(): string {
      return activeManifest.operationId;
    },
    get phase(): WorkspaceMigrationPhase {
      return activeManifest.phase;
    },
    get closed(): boolean {
      return closed;
    },
    status(): WorkspaceStatusInfo {
      return {
        schema: activeManifest.expectedSchema,
        phase: activeManifest.phase,
        operationId: activeManifest.operationId,
      };
    },
    transaction<T>(fn: (txDb: DatabaseSync) => T): T {
      assertOpen();
      return runTransaction(db, fn);
    },
    getRevision(key: string): string | undefined {
      assertOpen();
      const row = db
        .prepare('SELECT revision FROM revisions WHERE key = ?')
        .get(key) as { revision?: unknown } | undefined;
      return typeof row?.revision === 'string' ? row.revision : undefined;
    },
    setRevision(key: string, revision: string): void {
      assertOpen();
      runTransaction(db, (txDb) => {
        txDb
          .prepare('INSERT OR REPLACE INTO revisions (key, revision, updated_at) VALUES (?, ?, ?)')
          .run(key, revision, new Date().toISOString());
      });
    },
    getCheckpoint(name: string): WorkspaceCheckpoint | undefined {
      assertOpen();
      const row = db
        .prepare('SELECT name, cursor, status, updated_at FROM backfill_checkpoints WHERE name = ?')
        .get(name) as
        | { name?: unknown; cursor?: unknown; status?: unknown; updated_at?: unknown }
        | undefined;
      if (!row || typeof row.name !== 'string' || typeof row.status !== 'string') {
        return undefined;
      }
      if (!VALID_CHECKPOINT_STATUS.has(row.status)) {
        return undefined;
      }
      return {
        name: row.name,
        ...(typeof row.cursor === 'string' ? { cursor: row.cursor } : {}),
        status: row.status as WorkspaceCheckpoint['status'],
        ...(typeof row.updated_at === 'string' ? { updatedAt: row.updated_at } : {}),
      };
    },
    setCheckpoint(checkpoint: WorkspaceCheckpoint): void {
      assertOpen();
      runTransaction(db, (txDb) => {
        txDb
          .prepare(
            'INSERT OR REPLACE INTO backfill_checkpoints (name, cursor, status, updated_at) VALUES (?, ?, ?, ?)',
          )
          .run(
            checkpoint.name,
            checkpoint.cursor ?? null,
            checkpoint.status,
            checkpoint.updatedAt ?? new Date().toISOString(),
          );
      });
    },
    recordOperation(operationId: string, kind: string, detail?: string): boolean {
      assertOpen();
      return runTransaction(db, (txDb) => {
        const result = txDb
          .prepare(
            'INSERT OR IGNORE INTO operations (operation_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(operationId, kind, detail ?? null, new Date().toISOString());
        return result.changes > 0;
      });
    },
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Best-effort WAL checkpoint on close.
      }
      db.close();
    },
  };
}
