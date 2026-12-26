import crypto from 'node:crypto';
import type { Revision, SkillRef } from '@tilde/protocol';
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
  readonly currentRevision?: Revision;

  constructor(message: string, currentRevision?: Revision) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'ContextRevisionConflictError';
    if (currentRevision !== undefined) {
      this.currentRevision = currentRevision;
    }
  }
}

export interface SubmissionLookupResult {
  state: 'accepted' | 'unknown' | 'absent';
  submissionId?: string;
}

export interface RequestFingerprintInput {
  draftRevision?: Revision;
  content: string;
  providerId?: string;
  modelId?: string;
  contextRevision?: Revision;
  skill?: SkillRef;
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
        // Keep pre-existing non-draft fingerprints stable. A retry may never
        // nominate a different draft for the original submission to clear.
        ...(input.draftRevision !== undefined ? { draftRevision: input.draftRevision } : {}),
        providerId: input.providerId ?? null,
        modelId: input.modelId ?? null,
        contextRevision: input.contextRevision ?? null,
        skill: input.skill ? { id: input.skill.id, digest: input.skill.digest } : null,
      }),
    )
    .digest('hex');
}

export interface SubmissionDispatchContextRecord {
  conversationId: string;
  submissionId: string;
  contextRevision: Revision;
  providerId?: string;
  modelId?: string;
  endpointId?: string;
  memoryEnabled: boolean;
  skillsEnabled: boolean;
  selectedSkill?: SkillRef;
  createdAt: string;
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
  recordDispatchContext(record: Omit<SubmissionDispatchContextRecord, 'createdAt'>): void;
  getDispatchContext(
    conversationId: string,
    submissionId: string,
  ): SubmissionDispatchContextRecord | undefined;
  getLatestDispatchContext(conversationId: string): SubmissionDispatchContextRecord | undefined;
  clearDispatchContext(conversationId: string, submissionId: string): void;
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

    recordDispatchContext(record: Omit<SubmissionDispatchContextRecord, 'createdAt'>): void {
      const now = new Date().toISOString();
      workspace.transaction((db) => {
        db.prepare(
          `INSERT INTO submission_dispatch_context (
            conversation_id, submission_id, context_revision,
            provider_id, model_id, endpoint_id,
            memory_enabled, skills_enabled,
            selected_skill_id, selected_skill_digest, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(conversation_id, submission_id) DO UPDATE SET
            context_revision = excluded.context_revision,
            provider_id = excluded.provider_id,
            model_id = excluded.model_id,
            endpoint_id = excluded.endpoint_id,
            memory_enabled = excluded.memory_enabled,
            skills_enabled = excluded.skills_enabled,
            selected_skill_id = excluded.selected_skill_id,
            selected_skill_digest = excluded.selected_skill_digest`,
        ).run(
          record.conversationId,
          record.submissionId,
          record.contextRevision,
          record.providerId ?? null,
          record.modelId ?? null,
          record.endpointId ?? null,
          record.memoryEnabled ? 1 : 0,
          record.skillsEnabled ? 1 : 0,
          record.selectedSkill?.id ?? null,
          record.selectedSkill?.digest ?? null,
          now,
        );
      });
    },

    getDispatchContext(
      conversationId: string,
      submissionId: string,
    ): SubmissionDispatchContextRecord | undefined {
      return workspace.transaction((db) => {
        const row = db
          .prepare(
            `SELECT conversation_id, submission_id, context_revision,
                    provider_id, model_id, endpoint_id,
                    memory_enabled, skills_enabled,
                    selected_skill_id, selected_skill_digest, created_at
             FROM submission_dispatch_context
             WHERE conversation_id = ? AND submission_id = ?`,
          )
          .get(conversationId, submissionId) as
          | {
              conversation_id: string;
              submission_id: string;
              context_revision: string;
              provider_id: string | null;
              model_id: string | null;
              endpoint_id: string | null;
              memory_enabled: number;
              skills_enabled: number;
              selected_skill_id: string | null;
              selected_skill_digest: string | null;
              created_at: string;
            }
          | undefined;
        if (!row) return undefined;
        return {
          conversationId: row.conversation_id,
          submissionId: row.submission_id,
          contextRevision: row.context_revision,
          ...(row.provider_id !== null ? { providerId: row.provider_id } : {}),
          ...(row.model_id !== null ? { modelId: row.model_id } : {}),
          ...(row.endpoint_id !== null ? { endpointId: row.endpoint_id } : {}),
          memoryEnabled: row.memory_enabled !== 0,
          skillsEnabled: row.skills_enabled !== 0,
          ...(row.selected_skill_id !== null && row.selected_skill_digest !== null
            ? { selectedSkill: { id: row.selected_skill_id, digest: row.selected_skill_digest } }
            : {}),
          createdAt: row.created_at,
        };
      });
    },

    getLatestDispatchContext(
      conversationId: string,
    ): SubmissionDispatchContextRecord | undefined {
      return workspace.transaction((db) => {
        const row = db
          .prepare(
            `SELECT conversation_id, submission_id, context_revision,
                    provider_id, model_id, endpoint_id,
                    memory_enabled, skills_enabled,
                    selected_skill_id, selected_skill_digest, created_at
             FROM submission_dispatch_context
             WHERE conversation_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(conversationId) as
          | {
              conversation_id: string;
              submission_id: string;
              context_revision: string;
              provider_id: string | null;
              model_id: string | null;
              endpoint_id: string | null;
              memory_enabled: number;
              skills_enabled: number;
              selected_skill_id: string | null;
              selected_skill_digest: string | null;
              created_at: string;
            }
          | undefined;
        if (!row) return undefined;
        return {
          conversationId: row.conversation_id,
          submissionId: row.submission_id,
          contextRevision: row.context_revision,
          ...(row.provider_id !== null ? { providerId: row.provider_id } : {}),
          ...(row.model_id !== null ? { modelId: row.model_id } : {}),
          ...(row.endpoint_id !== null ? { endpointId: row.endpoint_id } : {}),
          memoryEnabled: row.memory_enabled !== 0,
          skillsEnabled: row.skills_enabled !== 0,
          ...(row.selected_skill_id !== null && row.selected_skill_digest !== null
            ? { selectedSkill: { id: row.selected_skill_id, digest: row.selected_skill_digest } }
            : {}),
          createdAt: row.created_at,
        };
      });
    },

    clearDispatchContext(conversationId: string, submissionId: string): void {
      workspace.transaction((db) => {
        db.prepare(
          'DELETE FROM submission_dispatch_context WHERE conversation_id = ? AND submission_id = ?',
        ).run(conversationId, submissionId);
      });
    },
  };
}
