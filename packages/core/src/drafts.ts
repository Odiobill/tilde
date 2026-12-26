import {
  MAX_DRAFT_BYTES,
  type Draft,
  type DraftGetResult,
  type Revision,
} from '@tilde/protocol';
import type { WorkspaceStore } from './workspace.js';

export class DraftConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision: Revision;
  readonly editedAt?: string;
  readonly contextRevision?: Revision;

  constructor(
    message: string,
    currentRevision: Revision,
    editedAt?: string,
    contextRevision?: Revision,
  ) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'DraftConflictError';
    this.currentRevision = currentRevision;
    if (editedAt !== undefined) {
      this.editedAt = editedAt;
    }
    if (contextRevision !== undefined) {
      this.contextRevision = contextRevision;
    }
  }
}

export class InvalidDraftError extends Error {
  readonly code = 'INVALID_DRAFT';

  constructor(message: string) {
    super(`INVALID_DRAFT: ${message}`);
    this.name = 'InvalidDraftError';
  }
}

export function initialDraftRevision(conversationId: string): Revision {
  return `draft:${conversationId}:0`;
}

export function validateDraftText(text: string): void {
  if (text.includes('\0')) {
    throw new InvalidDraftError('Draft text cannot contain NUL bytes');
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_DRAFT_BYTES) {
    throw new InvalidDraftError(
      `Draft text exceeds the ${MAX_DRAFT_BYTES} byte UTF-8 limit (got ${bytes} bytes)`,
    );
  }
}

interface RawDraftRow {
  conversation_id: string;
  text: string | null;
  context_revision: string | null;
  rev_seq: number;
  revision: string;
  tombstone: number;
  edited_at: string;
}

export interface DraftStore {
  get(conversationId: string): DraftGetResult;
  save(params: {
    conversationId: string;
    expectedRevision: Revision;
    text: string;
    contextRevision: Revision;
  }): Draft;
  discard(params: {
    conversationId: string;
    expectedRevision: Revision;
  }): { revision: Revision; editedAt: string };
  acknowledgeDraft(conversationId: string, submittedRevision: Revision): boolean;
  acknowledgeDraftWithMeta(conversationId: string, submittedRevision: Revision, content?: string): {
    cleared: boolean;
    revision?: Revision;
    editedAt?: string;
  };
}

/**
 * Private per-conversation revisioned draft store backed by `WorkspaceStore`.
 * Uses optimistic compare-and-set with a distinct missing initial revision (`draft:<id>:0`)
 * and tombstone revisions (`draft:<id>:tombstone:<seq>`) on discard or send acknowledgement.
 */
export function createDraftStore(workspace: WorkspaceStore): DraftStore {
  const selectRow = (
    db: Parameters<WorkspaceStore['transaction']>[0] extends (d: infer D) => unknown ? D : never,
    conversationId: string,
  ): RawDraftRow | undefined => {
    return db
      .prepare(
        `SELECT conversation_id, text, context_revision, rev_seq, revision, tombstone, edited_at
         FROM conversation_drafts
         WHERE conversation_id = ?`,
      )
      .get(conversationId) as RawDraftRow | undefined;
  };

  return {
    get(conversationId: string): DraftGetResult {
      const row = workspace.transaction((db) => selectRow(db, conversationId));
      if (!row) {
        return {
          draft: null,
          revision: initialDraftRevision(conversationId),
        };
      }
      if (row.tombstone === 1 || row.text === null) {
        return {
          draft: null,
          revision: row.revision,
        };
      }
      return {
        draft: {
          conversationId: row.conversation_id,
          text: row.text,
          revision: row.revision,
          contextRevision: row.context_revision ?? '',
          editedAt: row.edited_at,
        },
        revision: row.revision,
      };
    },

    save(params: {
      conversationId: string;
      expectedRevision: Revision;
      text: string;
      contextRevision: Revision;
    }): Draft {
      validateDraftText(params.text);
      const now = new Date().toISOString();

      return workspace.transaction((db) => {
        const existing = selectRow(db, params.conversationId);
        const currentRevision = existing?.revision ?? initialDraftRevision(params.conversationId);
        if (currentRevision !== params.expectedRevision) {
          throw new DraftConflictError(
            `Draft revision mismatch for conversation "${params.conversationId}"`,
            currentRevision,
            existing?.edited_at,
            existing?.context_revision ?? undefined,
          );
        }

        const nextSeq = (existing?.rev_seq ?? 0) + 1;
        const nextRevision = `draft:${params.conversationId}:${nextSeq}`;
        db.prepare(
          `INSERT OR REPLACE INTO conversation_drafts (
            conversation_id, text, context_revision, rev_seq, revision, tombstone, edited_at
          ) VALUES (?, ?, ?, ?, ?, 0, ?)`,
        ).run(
          params.conversationId,
          params.text,
          params.contextRevision,
          nextSeq,
          nextRevision,
          now,
        );

        return {
          conversationId: params.conversationId,
          text: params.text,
          revision: nextRevision,
          contextRevision: params.contextRevision,
          editedAt: now,
        };
      });
    },

    discard(params: {
      conversationId: string;
      expectedRevision: Revision;
    }): { revision: Revision; editedAt: string } {
      const now = new Date().toISOString();

      return workspace.transaction((db) => {
        const existing = selectRow(db, params.conversationId);
        const currentRevision = existing?.revision ?? initialDraftRevision(params.conversationId);
        if (currentRevision !== params.expectedRevision) {
          throw new DraftConflictError(
            `Draft revision mismatch for conversation "${params.conversationId}"`,
            currentRevision,
            existing?.edited_at,
            existing?.context_revision ?? undefined,
          );
        }

        const nextSeq = (existing?.rev_seq ?? 0) + 1;
        const tombstoneRevision = `draft:${params.conversationId}:tombstone:${nextSeq}`;
        db.prepare(
          `INSERT OR REPLACE INTO conversation_drafts (
            conversation_id, text, context_revision, rev_seq, revision, tombstone, edited_at
          ) VALUES (?, NULL, ?, ?, ?, 1, ?)`,
        ).run(
          params.conversationId,
          existing?.context_revision ?? null,
          nextSeq,
          tombstoneRevision,
          now,
        );

        return { revision: tombstoneRevision, editedAt: now };
      });
    },

    acknowledgeDraft(conversationId: string, submittedRevision: Revision): boolean {
      const res = this.acknowledgeDraftWithMeta(conversationId, submittedRevision);
      return res.cleared;
    },

    acknowledgeDraftWithMeta(
      conversationId: string,
      submittedRevision: Revision,
      content?: string,
    ): { cleared: boolean; revision?: Revision; editedAt?: string } {
      const now = new Date().toISOString();
      return workspace.transaction((db) => {
        const existing = selectRow(db, conversationId);
        if (!existing || existing.tombstone === 1 || existing.revision !== submittedRevision ||
            (content !== undefined && existing.text?.trim() !== content.trim())) {
          return { cleared: false };
        }
        const nextSeq = existing.rev_seq + 1;
        const tombstoneRevision = `draft:${conversationId}:tombstone:${nextSeq}`;
        db.prepare(
          `UPDATE conversation_drafts
           SET text = NULL, rev_seq = ?, revision = ?, tombstone = 1, edited_at = ?
           WHERE conversation_id = ?`,
        ).run(nextSeq, tombstoneRevision, now, conversationId);
        return { cleared: true, revision: tombstoneRevision, editedAt: now };
      });
    },
  };
}
