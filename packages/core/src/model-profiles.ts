import type {
  ModelFavorite,
  ModelFavoriteParams,
  ModelProfile,
  ModelProfileInput,
  ModelProfileSaveParams,
  ReasoningEffort,
  Revision,
} from '@tilde/protocol';
import type { WorkspaceStore } from './workspace.js';

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ALLOWED_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh']);
const MAX_PROFILE_NAME_CHARS = 80;

export class ModelProfileConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision: Revision;
  readonly updatedAt?: string;

  constructor(message: string, currentRevision: Revision, updatedAt?: string) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'ModelProfileConflictError';
    this.currentRevision = currentRevision;
    if (updatedAt !== undefined) {
      this.updatedAt = updatedAt;
    }
  }
}

export class InvalidModelProfileError extends Error {
  readonly code = 'INVALID_MODEL_PROFILE';

  constructor(message: string) {
    super(`INVALID_MODEL_PROFILE: ${message}`);
    this.name = 'InvalidModelProfileError';
  }
}

export function initialModelProfileRevision(id: string): Revision {
  return `profile:${id}:0`;
}

export interface UsageSummaryDisplay {
  usageText: string;
  costText: string;
}

/**
 * Formats optional token usage and estimated cost strictly per spec section 6.3:
 * never fabricates zero costs when pricing or token counts are unavailable.
 */
export function formatUsageAvailability(usage?: {
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
  rateSource?: string;
  rateDate?: string;
}): UsageSummaryDisplay {
  if (
    !usage ||
    (usage.inputTokens === undefined && usage.outputTokens === undefined)
  ) {
    return { usageText: 'Unavailable', costText: 'Unavailable' };
  }
  const parts: string[] = [];
  if (typeof usage.inputTokens === 'number') {
    parts.push(`${usage.inputTokens} in`);
  }
  if (typeof usage.outputTokens === 'number') {
    parts.push(`${usage.outputTokens} out`);
  }
  const usageText = parts.length > 0 ? parts.join(' / ') : 'Unavailable';
  const costText =
    typeof usage.estimatedCostUsd === 'number' &&
    Number.isFinite(usage.estimatedCostUsd) &&
    usage.rateSource &&
    usage.rateDate
      ? `USD ${usage.estimatedCostUsd.toFixed(4)} (${usage.rateSource}, ${usage.rateDate})`
      : 'Unavailable';
  return { usageText, costText };
}

interface RawProfileRow {
  id: string;
  name: string;
  provider_id: string;
  model_id: string;
  effort: string | null;
  memory_default: number | null;
  rev_seq: number;
  revision: string;
  created_at: string;
  updated_at: string;
}

interface RawFavoriteRow {
  provider_id: string;
  model_id: string;
  sort_order: number;
  created_at: string;
}

function rowToProfile(row: RawProfileRow): ModelProfile {
  return {
    id: row.id,
    name: row.name,
    providerId: row.provider_id,
    modelId: row.model_id,
    ...(row.effort !== null && ALLOWED_EFFORTS.has(row.effort as ReasoningEffort)
      ? { effort: row.effort as ReasoningEffort }
      : {}),
    ...(row.memory_default !== null ? { memoryDefault: row.memory_default !== 0 } : {}),
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

function validateProfileInput(profile: ModelProfileInput): {
  id: string;
  name: string;
  providerId: string;
  modelId: string;
  effort: ReasoningEffort | null;
  memoryDefault: boolean | null;
} {
  const id = profile.id.trim();
  if (!PROFILE_ID_RE.test(id) || FORBIDDEN_IDS.has(id)) {
    throw new InvalidModelProfileError(
      `Invalid model profile id "${profile.id}": expected 1-64 alphanumeric/._- characters`,
    );
  }
  const name = profile.name.trim();
  if (
    name.length === 0 ||
    name.length > MAX_PROFILE_NAME_CHARS ||
    // Reject ASCII control characters (including NUL, CR, LF, ESC/ANSI) and DEL.
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(name)
  ) {
    throw new InvalidModelProfileError(
      `Model profile name must be 1-${MAX_PROFILE_NAME_CHARS} printable single-line characters`,
    );
  }
  const providerId = profile.providerId.trim();
  if (providerId.length === 0 || FORBIDDEN_IDS.has(providerId)) {
    throw new InvalidModelProfileError('Model profile requires a valid providerId');
  }
  const modelId = profile.modelId.trim();
  if (modelId.length === 0) {
    throw new InvalidModelProfileError('Model profile requires a non-empty modelId');
  }
  let effort: ReasoningEffort | null = null;
  if (profile.effort !== undefined && profile.effort !== null) {
    if (!ALLOWED_EFFORTS.has(profile.effort)) {
      throw new InvalidModelProfileError(
        `Invalid reasoning effort "${String(profile.effort)}"`,
      );
    }
    effort = profile.effort;
  }
  const memoryDefault =
    profile.memoryDefault === undefined || profile.memoryDefault === null
      ? null
      : Boolean(profile.memoryDefault);

  return { id, name, providerId, modelId, effort, memoryDefault };
}

export interface ModelProfileStore {
  listProfiles(): ModelProfile[];
  getProfile(id: string): ModelProfile | undefined;
  saveProfile(params: ModelProfileSaveParams): ModelProfile;
  listFavorites(): ModelFavorite[];
  setFavorite(params: ModelFavoriteParams): { ok: true };
}

/**
 * Stores reusable named model profiles and independent model favorites in `WorkspaceStore`.
 * References providers by ID only and never copies or stores credentials.
 */
export function createModelProfileStore(workspace: WorkspaceStore): ModelProfileStore {
  return {
    listProfiles(): ModelProfile[] {
      return workspace.transaction((db) => {
        const rows = db
          .prepare(
            `SELECT id, name, provider_id, model_id, effort, memory_default,
                    rev_seq, revision, created_at, updated_at
             FROM model_profiles
             ORDER BY name COLLATE NOCASE ASC, id ASC`,
          )
          .all() as unknown as RawProfileRow[];
        return rows.map(rowToProfile);
      });
    },

    getProfile(id: string): ModelProfile | undefined {
      return workspace.transaction((db) => {
        const row = db
          .prepare(
            `SELECT id, name, provider_id, model_id, effort, memory_default,
                    rev_seq, revision, created_at, updated_at
             FROM model_profiles
             WHERE id = ?`,
          )
          .get(id) as RawProfileRow | undefined;
        return row ? rowToProfile(row) : undefined;
      });
    },

    saveProfile(params: ModelProfileSaveParams): ModelProfile {
      const clean = validateProfileInput(params.profile);
      const now = new Date().toISOString();

      return workspace.transaction((db) => {
        const existing = db
          .prepare(
            `SELECT id, name, provider_id, model_id, effort, memory_default,
                    rev_seq, revision, created_at, updated_at
             FROM model_profiles
             WHERE id = ?`,
          )
          .get(clean.id) as RawProfileRow | undefined;

        const currentRevision = existing?.revision ?? initialModelProfileRevision(clean.id);
        if (currentRevision !== params.expectedRevision) {
          throw new ModelProfileConflictError(
            `Expected profile revision "${params.expectedRevision}", but current revision is "${currentRevision}"`,
            currentRevision,
            existing?.updated_at,
          );
        }

        const nextSeq = (existing?.rev_seq ?? 0) + 1;
        const nextRev: Revision = `profile:${clean.id}:${nextSeq}`;
        const createdAt = existing?.created_at ?? now;
        const memoryDefaultInt =
          clean.memoryDefault === null ? null : clean.memoryDefault ? 1 : 0;

        db.prepare(
          `INSERT INTO model_profiles (
            id, name, provider_id, model_id, effort, memory_default,
            rev_seq, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            provider_id = excluded.provider_id,
            model_id = excluded.model_id,
            effort = excluded.effort,
            memory_default = excluded.memory_default,
            rev_seq = excluded.rev_seq,
            revision = excluded.revision,
            updated_at = excluded.updated_at`,
        ).run(
          clean.id,
          clean.name,
          clean.providerId,
          clean.modelId,
          clean.effort,
          memoryDefaultInt,
          nextSeq,
          nextRev,
          createdAt,
          now,
        );

        const saved = db
          .prepare(
            `SELECT id, name, provider_id, model_id, effort, memory_default,
                    rev_seq, revision, created_at, updated_at
             FROM model_profiles
             WHERE id = ?`,
          )
          .get(clean.id) as unknown as RawProfileRow;
        return rowToProfile(saved);
      });
    },

    listFavorites(): ModelFavorite[] {
      return workspace.transaction((db) => {
        const rows = db
          .prepare(
            `SELECT provider_id, model_id, sort_order, created_at
             FROM model_favorites
             ORDER BY sort_order ASC, created_at ASC`,
          )
          .all() as unknown as RawFavoriteRow[];
        return rows.map((row) => ({
          providerId: row.provider_id,
          modelId: row.model_id,
          sortOrder: row.sort_order,
          createdAt: row.created_at,
        }));
      });
    },

    setFavorite(params: ModelFavoriteParams): { ok: true } {
      const providerId = params.providerId.trim();
      const modelId = params.modelId.trim();
      if (providerId.length === 0 || FORBIDDEN_IDS.has(providerId) || modelId.length === 0) {
        throw new InvalidModelProfileError('Favorite requires non-empty providerId and modelId');
      }

      workspace.transaction((db) => {
        if (!params.enabled) {
          db.prepare(
            'DELETE FROM model_favorites WHERE provider_id = ? AND model_id = ?',
          ).run(providerId, modelId);
          return;
        }

        const existing = db
          .prepare(
            'SELECT sort_order FROM model_favorites WHERE provider_id = ? AND model_id = ?',
          )
          .get(providerId, modelId) as { sort_order?: number } | undefined;
        if (existing) {
          return;
        }

        const maxRow = db
          .prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM model_favorites')
          .get() as { max_order: number };
        const nextOrder = (maxRow?.max_order ?? 0) + 1;
        db.prepare(
          `INSERT INTO model_favorites (provider_id, model_id, sort_order, created_at)
           VALUES (?, ?, ?, ?)`,
        ).run(providerId, modelId, nextOrder, new Date().toISOString());
      });

      return { ok: true };
    },
  };
}
