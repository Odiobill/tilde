import type { ConversationUpdatePatch, Revision } from '@tilde/protocol';
import type { WorkspaceStore } from './workspace.js';

const MAX_TITLE_CHARS = 200;

export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision: Revision;
  readonly updatedAt?: string;

  constructor(message: string, currentRevision: Revision, updatedAt?: string) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'RevisionConflictError';
    this.currentRevision = currentRevision;
    if (updatedAt !== undefined) {
      this.updatedAt = updatedAt;
    }
  }
}

export class InvalidPreferenceError extends Error {
  readonly code = 'INVALID_PREFERENCE';

  constructor(message: string) {
    super(`INVALID_PREFERENCE: ${message}`);
    this.name = 'InvalidPreferenceError';
  }
}

export class ConversationArchivedError extends Error {
  readonly code = 'CONVERSATION_ARCHIVED';

  constructor(conversationId: string) {
    super(
      `CONVERSATION_ARCHIVED: conversation "${conversationId}" is archived; unarchive it before sending`,
    );
    this.name = 'ConversationArchivedError';
  }
}

export class ConversationHasOpenWorkError extends Error {
  readonly code = 'CONVERSATION_HAS_OPEN_WORK';

  constructor(conversationId: string, reason: string) {
    super(
      `CONVERSATION_HAS_OPEN_WORK: conversation "${conversationId}" cannot be archived while ${reason}`,
    );
    this.name = 'ConversationHasOpenWorkError';
  }
}

export interface ConversationPreferencesRecord {
  conversationId: string;
  explicitTitle?: string;
  pendingTitle?: string;
  pinnedAt?: string;
  archivedAt?: string;
  revision: Revision;
  updatedAt?: string;
}

export interface PreferencesStore {
  get(conversationId: string): ConversationPreferencesRecord;
  hasExplicitTitle(conversationId: string): boolean;
  isArchived(conversationId: string): boolean;
  listPendingRenames(): Array<{ conversationId: string; pendingTitle: string }>;
  recordInitialExplicitTitle(conversationId: string, title: string): ConversationPreferencesRecord;
  applyUpdate(
    conversationId: string,
    expectedRevision: Revision,
    patch: ConversationUpdatePatch,
  ): ConversationPreferencesRecord;
  clearPendingTitle(conversationId: string, committedTitle: string): void;
}

export function initialPreferenceRevision(conversationId: string): Revision {
  return `pref:${conversationId}:0`;
}

export function validateAndTrimTitle(rawTitle: string): string {
  if (rawTitle.includes('\0')) {
    throw new InvalidPreferenceError('Conversation title cannot contain NUL bytes');
  }
  const trimmed = rawTitle.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) {
    throw new InvalidPreferenceError('Conversation title cannot be empty');
  }
  if (trimmed.length > MAX_TITLE_CHARS) {
    throw new InvalidPreferenceError(
      `Conversation title cannot exceed ${MAX_TITLE_CHARS} characters`,
    );
  }
  return trimmed;
}

interface RawPreferenceRow {
  conversation_id: string;
  explicit_title: string | null;
  pending_title: string | null;
  pinned_at: string | null;
  archived_at: string | null;
  rev_seq: number;
  revision: string;
  updated_at: string;
}

function rowToRecord(row: RawPreferenceRow): ConversationPreferencesRecord {
  return {
    conversationId: row.conversation_id,
    ...(row.explicit_title !== null ? { explicitTitle: row.explicit_title } : {}),
    ...(row.pending_title !== null ? { pendingTitle: row.pending_title } : {}),
    ...(row.pinned_at !== null ? { pinnedAt: row.pinned_at } : {}),
    ...(row.archived_at !== null ? { archivedAt: row.archived_at } : {}),
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

/**
 * Durable per-conversation preferences (explicit rename + crash-recovery intent, pin, archive)
 * backed by `WorkspaceStore` so derived projection rebuilds never lose user choices.
 */
export function createPreferencesStore(workspace: WorkspaceStore): PreferencesStore {
  const selectRow = (
    db: Parameters<WorkspaceStore['transaction']>[0] extends (d: infer D) => unknown ? D : never,
    conversationId: string,
  ): RawPreferenceRow | undefined => {
    return db
      .prepare(
        `SELECT conversation_id, explicit_title, pending_title, pinned_at, archived_at,
                rev_seq, revision, updated_at
         FROM conversation_preferences
         WHERE conversation_id = ?`,
      )
      .get(conversationId) as RawPreferenceRow | undefined;
  };

  return {
    get(conversationId: string): ConversationPreferencesRecord {
      const row = workspace.transaction((db) => selectRow(db, conversationId));
      if (!row) {
        return {
          conversationId,
          revision: initialPreferenceRevision(conversationId),
        };
      }
      return rowToRecord(row);
    },

    hasExplicitTitle(conversationId: string): boolean {
      const row = workspace.transaction((db) => selectRow(db, conversationId));
      return Boolean(row && (row.explicit_title !== null || row.pending_title !== null));
    },

    isArchived(conversationId: string): boolean {
      const row = workspace.transaction((db) => selectRow(db, conversationId));
      return Boolean(row && row.archived_at !== null);
    },

    listPendingRenames(): Array<{ conversationId: string; pendingTitle: string }> {
      return workspace.transaction((db) => {
        const rows = db
          .prepare(
            `SELECT conversation_id, pending_title
             FROM conversation_preferences
             WHERE pending_title IS NOT NULL`,
          )
          .all() as Array<{ conversation_id: string; pending_title: string }>;
        return rows.map((r) => ({
          conversationId: r.conversation_id,
          pendingTitle: r.pending_title,
        }));
      });
    },

    recordInitialExplicitTitle(
      conversationId: string,
      title: string,
    ): ConversationPreferencesRecord {
      const trimmed = validateAndTrimTitle(title);
      const now = new Date().toISOString();
      return workspace.transaction((db) => {
        const existing = selectRow(db, conversationId);
        if (existing) {
          return rowToRecord(existing);
        }
        const revision = initialPreferenceRevision(conversationId);
        db.prepare(
          `INSERT INTO conversation_preferences (
            conversation_id, explicit_title, pending_title, pinned_at, archived_at,
            rev_seq, revision, updated_at
          ) VALUES (?, ?, NULL, NULL, NULL, 0, ?, ?)`,
        ).run(conversationId, trimmed, revision, now);
        return {
          conversationId,
          explicitTitle: trimmed,
          revision,
          updatedAt: now,
        };
      });
    },

    applyUpdate(
      conversationId: string,
      expectedRevision: Revision,
      patch: ConversationUpdatePatch,
    ): ConversationPreferencesRecord {
      const hasTitle = patch.title !== undefined;
      const hasPinned = patch.pinned !== undefined;
      const hasArchived = patch.archived !== undefined;
      if (!hasTitle && !hasPinned && !hasArchived) {
        throw new InvalidPreferenceError(
          'conversations.update patch must specify at least one of title, pinned, or archived',
        );
      }

      const trimmedTitle = hasTitle ? validateAndTrimTitle(patch.title!) : undefined;
      const now = new Date().toISOString();

      return workspace.transaction((db) => {
        const existing = selectRow(db, conversationId);
        const currentRevision = existing?.revision ?? initialPreferenceRevision(conversationId);
        if (currentRevision !== expectedRevision) {
          throw new RevisionConflictError(
            `Expected revision "${expectedRevision}" does not match current "${currentRevision}"`,
            currentRevision,
            existing?.updated_at,
          );
        }

        const nextSeq = (existing?.rev_seq ?? 0) + 1;
        const nextRevision = `pref:${conversationId}:${nextSeq}`;
        const nextExplicitTitle =
          trimmedTitle !== undefined ? trimmedTitle : (existing?.explicit_title ?? null);
        const nextPendingTitle =
          trimmedTitle !== undefined ? trimmedTitle : (existing?.pending_title ?? null);
        const nextPinnedAt =
          patch.pinned === true
            ? now
            : patch.pinned === false
              ? null
              : (existing?.pinned_at ?? null);
        const nextArchivedAt =
          patch.archived === true
            ? now
            : patch.archived === false
              ? null
              : (existing?.archived_at ?? null);

        db.prepare(
          `INSERT OR REPLACE INTO conversation_preferences (
            conversation_id, explicit_title, pending_title, pinned_at, archived_at,
            rev_seq, revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          conversationId,
          nextExplicitTitle,
          nextPendingTitle,
          nextPinnedAt,
          nextArchivedAt,
          nextSeq,
          nextRevision,
          now,
        );

        return {
          conversationId,
          ...(nextExplicitTitle !== null ? { explicitTitle: nextExplicitTitle } : {}),
          ...(nextPendingTitle !== null ? { pendingTitle: nextPendingTitle } : {}),
          ...(nextPinnedAt !== null ? { pinnedAt: nextPinnedAt } : {}),
          ...(nextArchivedAt !== null ? { archivedAt: nextArchivedAt } : {}),
          revision: nextRevision,
          updatedAt: now,
        };
      });
    },

    clearPendingTitle(conversationId: string, committedTitle: string): void {
      workspace.transaction((db) => {
        db.prepare(
          `UPDATE conversation_preferences
           SET pending_title = NULL
           WHERE conversation_id = ? AND pending_title = ?`,
        ).run(conversationId, committedTitle);
      });
    },
  };
}
