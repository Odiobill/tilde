import crypto from 'node:crypto';
import type { Revision } from '@tilde/protocol';
import type { WorkspaceStore } from './workspace.js';

export class RequestConflictError extends Error {
  readonly code = 'REQUEST_CONFLICT';

  constructor(message: string) {
    super(`REQUEST_CONFLICT: ${message}`);
    this.name = 'RequestConflictError';
  }
}

export class RequestUncertainError extends Error {
  readonly code = 'REQUEST_UNCERTAIN';

  constructor(message: string) {
    super(`REQUEST_UNCERTAIN: ${message}`);
    this.name = 'RequestUncertainError';
  }
}

export class ContextRevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';

  constructor(message: string) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'ContextRevisionConflictError';
  }
}

export interface SubmissionLookupResult {
  state: 'accepted' | 'unknown' | 'absent';
  submissionId?: string;
}

export interface RequestFingerprintInput {
  content: string;
  providerId?: string;
  modelId?: string;
  contextRevision?: Revision;
}

export interface SubmissionRequestRecord {
  conversationId: string;
  requestId: string;
  fingerprint: string;
  state: 'reserved' | 'accepted';
  submissionId?: string;
}

export function computeRequestFingerprint(input: RequestFingerprintInput): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        content: input.content,
        providerId: input.providerId ?? null,
        modelId: input.modelId ?? null,
        contextRevision: input.contextRevision ?? null,
      }),
    )
    .digest('hex');
}

export interface SubmissionCoordinator {
  serialize<T>(conversationId: string, fn: () => Promise<T>): Promise<T>;
  ensureSelectionRevision(
    conversationId: string,
    providerId: string | undefined,
    modelId: string | undefined,
  ): Revision;
  getSelectionRevision(conversationId: string): Revision | undefined;
  getRecord(conversationId: string, requestId: string): SubmissionRequestRecord | undefined;
  reserve(conversationId: string, requestId: string, fingerprint: string): void;
  markAccepted(
    conversationId: string,
    requestId: string,
    fingerprint: string,
    submissionId: string,
  ): void;
}

/**
 * Coordinates per-conversation admission serialization, durable `(conversationId, requestId)`
 * reservation/reconciliation, and stable selection revisions in `WorkspaceStore`.
 */
export function createSubmissionCoordinator(workspace: WorkspaceStore): SubmissionCoordinator {
  const queues = new Map<string, Promise<unknown>>();

  const getRecord = (
    conversationId: string,
    requestId: string,
  ): SubmissionRequestRecord | undefined => {
    return workspace.transaction((db) => {
      const row = db
        .prepare(
          `SELECT conversation_id, request_id, fingerprint, state, submission_id
           FROM submission_requests
           WHERE conversation_id = ? AND request_id = ?`,
        )
        .get(conversationId, requestId) as
        | {
            conversation_id: string;
            request_id: string;
            fingerprint: string;
            state: 'reserved' | 'accepted';
            submission_id: string | null;
          }
        | undefined;
      if (!row) {
        return undefined;
      }
      return {
        conversationId: row.conversation_id,
        requestId: row.request_id,
        fingerprint: row.fingerprint,
        state: row.state,
        ...(row.submission_id !== null ? { submissionId: row.submission_id } : {}),
      };
    });
  };

  return {
    async serialize<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
      const prev = queues.get(conversationId) ?? Promise.resolve();
      const run = prev.then(fn, fn);
      const tail = run.catch(() => undefined);
      queues.set(conversationId, tail);
      void tail.finally(() => {
        if (queues.get(conversationId) === tail) {
          queues.delete(conversationId);
        }
      });
      return await run;
    },

    getSelectionRevision(conversationId: string): Revision | undefined {
      return workspace.transaction((db) => {
        const row = db
          .prepare('SELECT context_revision FROM conversation_context WHERE conversation_id = ?')
          .get(conversationId) as { context_revision?: unknown } | undefined;
        return typeof row?.context_revision === 'string' ? row.context_revision : undefined;
      });
    },

    ensureSelectionRevision(
      conversationId: string,
      providerId: string | undefined,
      modelId: string | undefined,
    ): Revision {
      const pVal = providerId ?? null;
      const mVal = modelId ?? null;
      return workspace.transaction((db) => {
        const existing = db
          .prepare(
            'SELECT provider_id, model_id, context_revision FROM conversation_context WHERE conversation_id = ?',
          )
          .get(conversationId) as
          | { provider_id: string | null; model_id: string | null; context_revision: string }
          | undefined;

        if (existing && existing.provider_id === pVal && existing.model_id === mVal) {
          return existing.context_revision;
        }

        const nextRevision: Revision = `ctx:${crypto.randomUUID().slice(0, 16)}`;
        db.prepare(
          `INSERT INTO conversation_context (
            conversation_id, provider_id, model_id, context_revision, updated_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET
            provider_id = excluded.provider_id,
            model_id = excluded.model_id,
            context_revision = excluded.context_revision,
            updated_at = excluded.updated_at`,
        ).run(conversationId, pVal, mVal, nextRevision, new Date().toISOString());
        return nextRevision;
      });
    },

    getRecord,

    reserve(conversationId: string, requestId: string, fingerprint: string): void {
      const now = new Date().toISOString();
      workspace.transaction((db) => {
        const existing = db
          .prepare(
            'SELECT fingerprint, state, submission_id FROM submission_requests WHERE conversation_id = ? AND request_id = ?',
          )
          .get(conversationId, requestId) as
          | { fingerprint: string; state: string; submission_id: string | null }
          | undefined;

        if (existing) {
          if (existing.fingerprint !== fingerprint) {
            throw new RequestConflictError(
              `Request ID "${requestId}" was already used with different content or destination`,
            );
          }
          if (existing.state === 'reserved') {
            throw new RequestUncertainError(
              `Request ID "${requestId}" was previously reserved without confirmed acknowledgement; inspect conversation before retrying with a new request ID`,
            );
          }
          return;
        }

        db.prepare(
          `INSERT INTO submission_requests (
            conversation_id, request_id, fingerprint, state, submission_id, created_at, updated_at
          ) VALUES (?, ?, ?, 'reserved', NULL, ?, ?)`,
        ).run(conversationId, requestId, fingerprint, now, now);
      });
    },

    markAccepted(
      conversationId: string,
      requestId: string,
      fingerprint: string,
      submissionId: string,
    ): void {
      const now = new Date().toISOString();
      workspace.transaction((db) => {
        db.prepare(
          `INSERT INTO submission_requests (
            conversation_id, request_id, fingerprint, state, submission_id, created_at, updated_at
          ) VALUES (?, ?, ?, 'accepted', ?, ?, ?)
          ON CONFLICT(conversation_id, request_id) DO UPDATE SET
            state = 'accepted',
            submission_id = excluded.submission_id,
            updated_at = excluded.updated_at`,
        ).run(conversationId, requestId, fingerprint, submissionId, now, now);
      });
    },
  };
}
