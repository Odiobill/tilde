import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  appendNoteContent,
  hashMemoryContent,
  MemoryDiskChangedError,
  MemoryTooLargeError,
  type MemoryStore,
} from '@tilde/linux';
import {
  MAX_MEMORY_BYTES,
  MAX_MEMORY_HISTORY_BYTES,
  MAX_MEMORY_HISTORY_COUNT,
  type MemoryRevisionDetail,
  type MemoryRevisionMeta,
  type MemorySnapshot,
  type NoteOrigin,
  type Revision,
} from '@tilde/protocol';
import type { WorkspaceStore } from './workspace.js';

export class MemoryRevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision: Revision;
  readonly currentContent: string;
  readonly proposedContent: string;
  readonly origin?: NoteOrigin;
  readonly observedAt?: string;

  constructor(params: {
    message: string;
    currentRevision: Revision;
    currentContent: string;
    proposedContent: string;
    origin?: NoteOrigin;
    observedAt?: string;
  }) {
    super(`REVISION_CONFLICT: ${params.message}`);
    this.name = 'MemoryRevisionConflictError';
    this.currentRevision = params.currentRevision;
    this.currentContent = params.currentContent;
    this.proposedContent = params.proposedContent;
    if (params.origin !== undefined) {
      this.origin = params.origin;
    }
    if (params.observedAt !== undefined) {
      this.observedAt = params.observedAt;
    }
  }
}

export class MemoryRevisionNotFoundError extends Error {
  readonly code = 'MEMORY_REVISION_NOT_FOUND';
  readonly revision: Revision;

  constructor(revision: Revision) {
    super(`MEMORY_REVISION_NOT_FOUND: Memory revision "${revision}" was not found in retained history`);
    this.name = 'MemoryRevisionNotFoundError';
    this.revision = revision;
  }
}

export interface WriteNotesOptions {
  sourceConversationId?: string;
  restoredFromRevision?: Revision;
}

export interface AppendNotesResult {
  content: string;
  revision: Revision;
  previousRevision?: Revision;
  changed: boolean;
}

export interface MemoryJournalOptions {
  workspace: WorkspaceStore;
  memory: MemoryStore;
  maxBytes?: number;
  maxHistoryCount?: number;
  maxHistoryBytes?: number;
  /** Emitted with metadata only (never note text) after every committed revision. */
  onMemoryUpdated?: (meta: MemoryRevisionMeta) => void;
  /** Test-only hook invoked after pre-staging in SQLite and before atomic file write. */
  onAfterStageBeforeWrite?: () => void | Promise<void>;
  /** Test-only hook invoked after atomic file write and before SQLite finalization. */
  onAfterWriteBeforeFinalize?: () => void | Promise<void>;
}

export interface MemoryJournal {
  readNotes(): Promise<MemorySnapshot>;
  writeNotes(
    content: string,
    expected: Revision,
    origin: NoteOrigin,
    options?: WriteNotesOptions,
  ): Promise<Revision>;
  appendNotes(
    note: string,
    origin: NoteOrigin,
    options?: WriteNotesOptions,
  ): Promise<AppendNotesResult>;
  undoNotes(target: Revision, expected: Revision): Promise<Revision>;
  undoNotesWithContent(
    target: Revision,
    expected: Revision,
  ): Promise<{ revision: Revision; content: string }>;
  clearNotes(expected: Revision, origin?: NoteOrigin): Promise<Revision>;
  clearHistory(): Promise<{ removed: number }>;
  listHistory(): Promise<MemoryRevisionMeta[]>;
  getRevision(revision: Revision): Promise<MemoryRevisionDetail | undefined>;
  recover(): Promise<MemorySnapshot>;
}

interface RawJournalStateRow {
  id: number;
  rev_seq: number;
  current_revision: string | null;
  current_sha256: string | null;
  current_byte_length: number;
  current_observed_at: string | null;
  current_origin: string | null;
  staged_operation_id: string | null;
  staged_previous_revision: string | null;
  staged_previous_sha256: string | null;
  staged_proposed_revision: string | null;
  staged_proposed_sha256: string | null;
  staged_proposed_content: string | null;
  staged_origin: string | null;
  staged_source_conversation_id: string | null;
  staged_restored_from_revision: string | null;
  staged_at: string | null;
}

interface RawRevisionRow {
  seq: number;
  revision: string;
  previous_revision: string | null;
  observed_at: string;
  origin: string;
  source_conversation_id: string | null;
  restored_from_revision: string | null;
  byte_length: number;
  sha256: string;
  content: string;
}

const VALID_ORIGINS = new Set<NoteOrigin>(['user', 'assistant', 'external', 'import']);

function asNoteOrigin(value: string | null | undefined, fallback: NoteOrigin = 'external'): NoteOrigin {
  if (typeof value === 'string' && VALID_ORIGINS.has(value as NoteOrigin)) {
    return value as NoteOrigin;
  }
  return fallback;
}

function makeRevisionId(seq: number, sha256: string): Revision {
  const nonce = crypto.randomBytes(4).toString('hex');
  return `mem:${seq}:${sha256.slice(0, 12)}:${nonce}`;
}

function rowToMeta(row: RawRevisionRow, currentRevision: string | null): MemoryRevisionMeta {
  return {
    revision: row.revision,
    ...(row.previous_revision !== null ? { previousRevision: row.previous_revision } : {}),
    observedAt: row.observed_at,
    origin: asNoteOrigin(row.origin),
    ...(row.source_conversation_id !== null
      ? { sourceConversationId: row.source_conversation_id }
      : {}),
    ...(row.restored_from_revision !== null
      ? { restoredFromRevision: row.restored_from_revision }
      : {}),
    byteLength: row.byte_length,
    sha256: row.sha256,
    isCurrent: currentRevision === row.revision,
  };
}

/**
 * Serialized, crash-recoverable journal for readable `memory.md` notes backed by
 * `WorkspaceStore` (SQLite) and `MemoryStore` atomic replacement.
 *
 * External-editor race limit: POSIX `rename(2)` does not provide compare-and-swap against
 * unsynchronized external editors. Pre-staging metadata, re-verifying the disk SHA-256 right
 * before atomic rename, and reconciling on every read/write/restart catches competing edits
 * without corrupting disk; an edit racing concurrently with the rename syscall itself is
 * observed as an `external` revision on the next operation while prior revisions stay intact.
 */
export function createMemoryJournal(options: MemoryJournalOptions): MemoryJournal {
  const maxBytes = options.maxBytes ?? Math.min(options.memory.maxBytes, MAX_MEMORY_BYTES);
  const maxHistoryCount = options.maxHistoryCount ?? MAX_MEMORY_HISTORY_COUNT;
  const maxHistoryBytes = options.maxHistoryBytes ?? MAX_MEMORY_HISTORY_BYTES;

  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  function readState(db: DatabaseSync): RawJournalStateRow | undefined {
    return db
      .prepare(
        `SELECT id, rev_seq, current_revision, current_sha256, current_byte_length,
                current_observed_at, current_origin, staged_operation_id,
                staged_previous_revision, staged_previous_sha256, staged_proposed_revision,
                staged_proposed_sha256, staged_proposed_content, staged_origin,
                staged_source_conversation_id, staged_restored_from_revision, staged_at
         FROM memory_journal_state
         WHERE id = 1`,
      )
      .get() as RawJournalStateRow | undefined;
  }

  function pruneHistoryTx(db: DatabaseSync): void {
    const rows = db
      .prepare('SELECT seq, byte_length FROM memory_revisions ORDER BY seq DESC')
      .all() as Array<{ seq: number; byte_length: number }>;

    let keptCount = 0;
    let keptBytes = 0;
    let stopRetaining = false;
    const toDelete: number[] = [];

    for (const row of rows) {
      if (!stopRetaining && keptCount < maxHistoryCount && keptBytes + row.byte_length <= maxHistoryBytes) {
        keptCount += 1;
        keptBytes += row.byte_length;
      } else {
        stopRetaining = true;
        toDelete.push(row.seq);
      }
    }

    if (toDelete.length > 0) {
      const delStmt = db.prepare('DELETE FROM memory_revisions WHERE seq = ?');
      for (const seq of toDelete) {
        delStmt.run(seq);
      }
    }
  }

  function insertRevisionAndSetCurrentTx(
    db: DatabaseSync,
    params: {
      nextSeq: number;
      revision: Revision;
      previousRevision?: Revision;
      observedAt: string;
      origin: NoteOrigin;
      sourceConversationId?: string;
      restoredFromRevision?: Revision;
      content: string;
      sha256: string;
      byteLength: number;
      recordInHistory: boolean;
    },
  ): MemoryRevisionMeta {
    if (params.recordInHistory && params.byteLength <= maxHistoryBytes) {
      db.prepare(
        `INSERT INTO memory_revisions (
          revision, previous_revision, observed_at, origin,
          source_conversation_id, restored_from_revision,
          byte_length, sha256, content
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        params.revision,
        params.previousRevision ?? null,
        params.observedAt,
        params.origin,
        params.sourceConversationId ?? null,
        params.restoredFromRevision ?? null,
        params.byteLength,
        params.sha256,
        params.content,
      );
      pruneHistoryTx(db);
    }

    db.prepare(
      `INSERT INTO memory_journal_state (
        id, rev_seq, current_revision, current_sha256, current_byte_length,
        current_observed_at, current_origin,
        staged_operation_id, staged_previous_revision, staged_previous_sha256,
        staged_proposed_revision, staged_proposed_sha256, staged_proposed_content,
        staged_origin, staged_source_conversation_id, staged_restored_from_revision, staged_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
      ON CONFLICT(id) DO UPDATE SET
        rev_seq = excluded.rev_seq,
        current_revision = excluded.current_revision,
        current_sha256 = excluded.current_sha256,
        current_byte_length = excluded.current_byte_length,
        current_observed_at = excluded.current_observed_at,
        current_origin = excluded.current_origin,
        staged_operation_id = NULL,
        staged_previous_revision = NULL,
        staged_previous_sha256 = NULL,
        staged_proposed_revision = NULL,
        staged_proposed_sha256 = NULL,
        staged_proposed_content = NULL,
        staged_origin = NULL,
        staged_source_conversation_id = NULL,
        staged_restored_from_revision = NULL,
        staged_at = NULL`,
    ).run(
      params.nextSeq,
      params.revision,
      params.sha256,
      params.byteLength,
      params.observedAt,
      params.origin,
    );

    return {
      revision: params.revision,
      ...(params.previousRevision !== undefined ? { previousRevision: params.previousRevision } : {}),
      observedAt: params.observedAt,
      origin: params.origin,
      ...(params.sourceConversationId !== undefined
        ? { sourceConversationId: params.sourceConversationId }
        : {}),
      ...(params.restoredFromRevision !== undefined
        ? { restoredFromRevision: params.restoredFromRevision }
        : {}),
      byteLength: params.byteLength,
      sha256: params.sha256,
      isCurrent: true,
    };
  }

  function clearStagedTx(db: DatabaseSync): void {
    db.prepare(
      `UPDATE memory_journal_state SET
        staged_operation_id = NULL,
        staged_previous_revision = NULL,
        staged_previous_sha256 = NULL,
        staged_proposed_revision = NULL,
        staged_proposed_sha256 = NULL,
        staged_proposed_content = NULL,
        staged_origin = NULL,
        staged_source_conversation_id = NULL,
        staged_restored_from_revision = NULL,
        staged_at = NULL
       WHERE id = 1`,
    ).run();
  }

  function emitNotice(meta: MemoryRevisionMeta | undefined): void {
    if (!meta || !options.onMemoryUpdated) {
      return;
    }
    try {
      options.onMemoryUpdated(meta);
    } catch {
      // Never let a notice subscriber break a committed journal update.
    }
  }

  /**
   * Reconciles any incomplete staged write from a previous crash AND detects external
   * edits to `memory.md`. Always runs inside the serialized queue before reads/writes.
   */
  async function reconcileLocked(): Promise<{
    snapshot: MemorySnapshot;
    sha256: string;
    revSeq: number;
  }> {
    const disk = await options.memory.readSnapshot();
    const now = new Date().toISOString();

    let noticeToEmit: MemoryRevisionMeta | undefined;

    const result = options.workspace.transaction((db) => {
      const state = readState(db);

      // 1. First-time initialization of journal state.
      if (!state || !state.current_revision || !state.current_sha256) {
        const nextSeq = (state?.rev_seq ?? 0) + 1;
        const origin: NoteOrigin = 'import';
        const rev = makeRevisionId(nextSeq, disk.sha256);
        const recordInHistory = disk.exists && disk.byteLength > 0;
        insertRevisionAndSetCurrentTx(db, {
          nextSeq,
          revision: rev,
          observedAt: now,
          origin,
          content: disk.content,
          sha256: disk.sha256,
          byteLength: disk.byteLength,
          recordInHistory,
        });
        return {
          snapshot: {
            content: disk.content,
            revision: rev,
            observedAt: now,
            origin,
            byteLength: disk.byteLength,
          },
          sha256: disk.sha256,
          revSeq: nextSeq,
        };
      }

      // 2. Crash recovery for an unfinished staged replacement (old / new / third).
      if (state.staged_operation_id !== null) {
        if (
          state.staged_proposed_sha256 !== null &&
          state.staged_proposed_revision !== null &&
          state.staged_proposed_content !== null &&
          disk.sha256 === state.staged_proposed_sha256
        ) {
          // Case NEW: atomic rename succeeded before crash; finalize the staged revision.
          const nextSeq = state.rev_seq + 1;
          const origin = asNoteOrigin(state.staged_origin, 'user');
          const observedAt = state.staged_at ?? now;
          const meta = insertRevisionAndSetCurrentTx(db, {
            nextSeq,
            revision: state.staged_proposed_revision,
            ...(state.staged_previous_revision !== null
              ? { previousRevision: state.staged_previous_revision }
              : {}),
            observedAt,
            origin,
            ...(state.staged_source_conversation_id !== null
              ? { sourceConversationId: state.staged_source_conversation_id }
              : {}),
            ...(state.staged_restored_from_revision !== null
              ? { restoredFromRevision: state.staged_restored_from_revision }
              : {}),
            content: state.staged_proposed_content,
            sha256: disk.sha256,
            byteLength: disk.byteLength,
            recordInHistory: true,
          });
          noticeToEmit = meta;
          return {
            snapshot: {
              content: disk.content,
              revision: meta.revision,
              observedAt: meta.observedAt,
              origin: meta.origin,
              byteLength: disk.byteLength,
            },
            sha256: disk.sha256,
            revSeq: nextSeq,
          };
        }

        if (
          state.staged_previous_sha256 !== null &&
          disk.sha256 === state.staged_previous_sha256
        ) {
          // Case OLD: crash happened before atomic rename; discard staged metadata and keep old.
          clearStagedTx(db);
          return {
            snapshot: {
              content: disk.content,
              revision: state.current_revision,
              observedAt: state.current_observed_at ?? now,
              origin: asNoteOrigin(state.current_origin, 'user'),
              byteLength: disk.byteLength,
            },
            sha256: disk.sha256,
            revSeq: state.rev_seq,
          };
        }

        // Case THIRD: external editor wrote a third version during/after crash.
        // Clear staged fields and record the observed disk content as an external revision.
        const nextSeq = state.rev_seq + 1;
        const extRev = makeRevisionId(nextSeq, disk.sha256);
        const meta = insertRevisionAndSetCurrentTx(db, {
          nextSeq,
          revision: extRev,
          previousRevision: state.current_revision,
          observedAt: now,
          origin: 'external',
          content: disk.content,
          sha256: disk.sha256,
          byteLength: disk.byteLength,
          recordInHistory: true,
        });
        noticeToEmit = meta;
        return {
          snapshot: {
            content: disk.content,
            revision: extRev,
            observedAt: now,
            origin: 'external' as NoteOrigin,
            byteLength: disk.byteLength,
          },
          sha256: disk.sha256,
          revSeq: nextSeq,
        };
      }

      // 3. Normal operation: check whether an external editor changed memory.md on disk.
      if (disk.sha256 !== state.current_sha256) {
        const nextSeq = state.rev_seq + 1;
        const extRev = makeRevisionId(nextSeq, disk.sha256);
        const meta = insertRevisionAndSetCurrentTx(db, {
          nextSeq,
          revision: extRev,
          previousRevision: state.current_revision,
          observedAt: now,
          origin: 'external',
          content: disk.content,
          sha256: disk.sha256,
          byteLength: disk.byteLength,
          recordInHistory: true,
        });
        noticeToEmit = meta;
        return {
          snapshot: {
            content: disk.content,
            revision: extRev,
            observedAt: now,
            origin: 'external' as NoteOrigin,
            byteLength: disk.byteLength,
          },
          sha256: disk.sha256,
          revSeq: nextSeq,
        };
      }

      return {
        snapshot: {
          content: disk.content,
          revision: state.current_revision,
          observedAt: state.current_observed_at ?? now,
          origin: asNoteOrigin(state.current_origin, 'user'),
          byteLength: disk.byteLength,
        },
        sha256: disk.sha256,
        revSeq: state.rev_seq,
      };
    });

    emitNotice(noticeToEmit);
    return result;
  }

  async function commitWriteLocked(params: {
    content: string;
    expectedRevision: Revision;
    origin: NoteOrigin;
    sourceConversationId?: string;
    restoredFromRevision?: Revision;
  }): Promise<MemoryRevisionMeta> {
    const current = await reconcileLocked();
    if (current.snapshot.revision !== params.expectedRevision) {
      throw new MemoryRevisionConflictError({
        message: `Expected memory revision "${params.expectedRevision}", but current revision is "${current.snapshot.revision}"`,
        currentRevision: current.snapshot.revision,
        currentContent: current.snapshot.content,
        proposedContent: params.content,
        origin: current.snapshot.origin,
        observedAt: current.snapshot.observedAt,
      });
    }

    const nextBytes = Buffer.byteLength(params.content, 'utf8');
    if (nextBytes > maxBytes) {
      throw new MemoryTooLargeError(nextBytes, maxBytes);
    }

    const nextSha = hashMemoryContent(params.content);
    const nextSeq = current.revSeq + 1;
    const nextRevision = makeRevisionId(nextSeq, nextSha);
    const opId = crypto.randomUUID();
    const stagedAt = new Date().toISOString();

    // Step 1: Pre-stage revision metadata in SQLite before touching memory.md.
    options.workspace.transaction((db) => {
      db.prepare(
        `UPDATE memory_journal_state SET
          staged_operation_id = ?,
          staged_previous_revision = ?,
          staged_previous_sha256 = ?,
          staged_proposed_revision = ?,
          staged_proposed_sha256 = ?,
          staged_proposed_content = ?,
          staged_origin = ?,
          staged_source_conversation_id = ?,
          staged_restored_from_revision = ?,
          staged_at = ?
         WHERE id = 1`,
      ).run(
        opId,
        current.snapshot.revision,
        current.sha256,
        nextRevision,
        nextSha,
        params.content,
        params.origin,
        params.sourceConversationId ?? null,
        params.restoredFromRevision ?? null,
        stagedAt,
      );
    });

    if (options.onAfterStageBeforeWrite) {
      await options.onAfterStageBeforeWrite();
    }

    // Step 2: Re-check disk hash and replace memory.md atomically.
    try {
      await options.memory.writeAtomicChecked(params.content, {
        expectedSha256: current.sha256,
      });
    } catch (err) {
      if (err instanceof MemoryDiskChangedError) {
        // An external editor won the race before rename!
        // Clear staged state, record the winning external revision, and raise REVISION_CONFLICT.
        const extObservedAt = new Date().toISOString();
        const extBytes = Buffer.byteLength(err.actualContent, 'utf8');
        const extMeta = options.workspace.transaction((db) => {
          const st = readState(db);
          const extSeq = (st?.rev_seq ?? current.revSeq) + 1;
          const extRev = makeRevisionId(extSeq, err.actualSha256);
          return insertRevisionAndSetCurrentTx(db, {
            nextSeq: extSeq,
            revision: extRev,
            previousRevision: current.snapshot.revision,
            observedAt: extObservedAt,
            origin: 'external',
            content: err.actualContent,
            sha256: err.actualSha256,
            byteLength: extBytes,
            recordInHistory: true,
          });
        });
        emitNotice(extMeta);
        throw new MemoryRevisionConflictError({
          message: 'memory.md was modified externally before replacement could complete',
          currentRevision: extMeta.revision,
          currentContent: err.actualContent,
          proposedContent: params.content,
          origin: 'external',
          observedAt: extObservedAt,
        });
      }

      // Non-conflict error before rename (e.g. disk full or permission error): clear staged row.
      options.workspace.transaction((db) => {
        clearStagedTx(db);
      });
      throw err;
    }

    if (options.onAfterWriteBeforeFinalize) {
      await options.onAfterWriteBeforeFinalize();
    }

    // Step 3: Finalize the committed revision in SQLite and prune bounded history.
    const finalizedAt = new Date().toISOString();
    const meta = options.workspace.transaction((db) => {
      return insertRevisionAndSetCurrentTx(db, {
        nextSeq,
        revision: nextRevision,
        previousRevision: current.snapshot.revision,
        observedAt: finalizedAt,
        origin: params.origin,
        ...(params.sourceConversationId !== undefined
          ? { sourceConversationId: params.sourceConversationId }
          : {}),
        ...(params.restoredFromRevision !== undefined
          ? { restoredFromRevision: params.restoredFromRevision }
          : {}),
        content: params.content,
        sha256: nextSha,
        byteLength: nextBytes,
        recordInHistory: true,
      });
    });

    emitNotice(meta);
    return meta;
  }

  return {
    recover(): Promise<MemorySnapshot> {
      return enqueue(async () => (await reconcileLocked()).snapshot);
    },

    readNotes(): Promise<MemorySnapshot> {
      return enqueue(async () => (await reconcileLocked()).snapshot);
    },

    writeNotes(
      content: string,
      expected: Revision,
      origin: NoteOrigin,
      writeOpts?: WriteNotesOptions,
    ): Promise<Revision> {
      return enqueue(async () => {
        const meta = await commitWriteLocked({
          content,
          expectedRevision: expected,
          origin,
          ...(writeOpts?.sourceConversationId !== undefined
            ? { sourceConversationId: writeOpts.sourceConversationId }
            : {}),
          ...(writeOpts?.restoredFromRevision !== undefined
            ? { restoredFromRevision: writeOpts.restoredFromRevision }
            : {}),
        });
        return meta.revision;
      });
    },

    appendNotes(
      note: string,
      origin: NoteOrigin,
      writeOpts?: WriteNotesOptions,
    ): Promise<AppendNotesResult> {
      return enqueue(async () => {
        const current = await reconcileLocked();
        const nextContent = appendNoteContent(current.snapshot.content, note);
        if (nextContent === current.snapshot.content) {
          return {
            content: current.snapshot.content,
            revision: current.snapshot.revision,
            changed: false,
          };
        }
        const meta = await commitWriteLocked({
          content: nextContent,
          expectedRevision: current.snapshot.revision,
          origin,
          ...(writeOpts?.sourceConversationId !== undefined
            ? { sourceConversationId: writeOpts.sourceConversationId }
            : {}),
        });
        return {
          content: nextContent,
          revision: meta.revision,
          previousRevision: current.snapshot.revision,
          changed: true,
        };
      });
    },

    undoNotesWithContent(
      target: Revision,
      expected: Revision,
    ): Promise<{ revision: Revision; content: string }> {
      return enqueue(async () => {
        const current = await reconcileLocked();
        const targetRow = options.workspace.transaction((db) => {
          return db
            .prepare(
              `SELECT seq, revision, previous_revision, observed_at, origin,
                      source_conversation_id, restored_from_revision,
                      byte_length, sha256, content
               FROM memory_revisions
               WHERE revision = ?`,
            )
            .get(target) as RawRevisionRow | undefined;
        });

        if (!targetRow) {
          throw new MemoryRevisionNotFoundError(target);
        }

        if (current.snapshot.revision !== expected) {
          throw new MemoryRevisionConflictError({
            message: `Expected memory revision "${expected}", but current revision is "${current.snapshot.revision}"`,
            currentRevision: current.snapshot.revision,
            currentContent: current.snapshot.content,
            proposedContent: targetRow.content,
            origin: current.snapshot.origin,
            observedAt: current.snapshot.observedAt,
          });
        }

        const meta = await commitWriteLocked({
          content: targetRow.content,
          expectedRevision: expected,
          origin: 'user',
          restoredFromRevision: target,
        });
        return { revision: meta.revision, content: targetRow.content };
      });
    },

    async undoNotes(target: Revision, expected: Revision): Promise<Revision> {
      return (await this.undoNotesWithContent(target, expected)).revision;
    },

    clearNotes(expected: Revision, origin: NoteOrigin = 'user'): Promise<Revision> {
      return enqueue(async () => {
        const meta = await commitWriteLocked({
          content: '',
          expectedRevision: expected,
          origin,
        });
        return meta.revision;
      });
    },

    clearHistory(): Promise<{ removed: number }> {
      return enqueue(async () => {
        await reconcileLocked();
        const removed = options.workspace.transaction((db) => {
          const result = db.prepare('DELETE FROM memory_revisions').run();
          return Number(result.changes);
        });
        return { removed };
      });
    },

    listHistory(): Promise<MemoryRevisionMeta[]> {
      return enqueue(async () => {
        const current = await reconcileLocked();
        return options.workspace.transaction((db) => {
          const rows = db
            .prepare(
              `SELECT seq, revision, previous_revision, observed_at, origin,
                      source_conversation_id, restored_from_revision,
                      byte_length, sha256, content
               FROM memory_revisions
               ORDER BY seq DESC`,
            )
            .all() as unknown as RawRevisionRow[];
          return rows.map((row) => rowToMeta(row, current.snapshot.revision));
        });
      });
    },

    getRevision(revision: Revision): Promise<MemoryRevisionDetail | undefined> {
      return enqueue(async () => {
        const current = await reconcileLocked();
        return options.workspace.transaction((db) => {
          const row = db
            .prepare(
              `SELECT seq, revision, previous_revision, observed_at, origin,
                      source_conversation_id, restored_from_revision,
                      byte_length, sha256, content
               FROM memory_revisions
               WHERE revision = ?`,
            )
            .get(revision) as RawRevisionRow | undefined;
          if (!row) {
            return undefined;
          }
          return {
            meta: rowToMeta(row, current.snapshot.revision),
            content: row.content,
          };
        });
      });
    },
  };
}
