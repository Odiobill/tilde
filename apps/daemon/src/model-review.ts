import crypto from 'node:crypto';
import type {
  Destination,
  ModelSwitchDisclosureCategory,
  Revision,
} from '@tilde/protocol';

export const MODEL_REVIEW_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_REVIEWS_PER_CONNECTION = 32;

export interface PendingModelSwitchReview {
  token: string;
  connectionId: string;
  conversationId: string;
  expectedRevision: Revision;
  historyRevision: Revision;
  from: Destination;
  to: Destination;
  categories: ModelSwitchDisclosureCategory[];
  createdAtMs: number;
  expiresAtMs: number;
  expiresAt: string;
}

export interface IssueModelReviewInput {
  connectionId: string;
  conversationId: string;
  expectedRevision: Revision;
  historyRevision: Revision;
  from: Destination;
  to: Destination;
  categories: ModelSwitchDisclosureCategory[];
}

export interface ModelReviewStore {
  issue(input: IssueModelReviewInput): PendingModelSwitchReview;
  consume(token: string, connectionId: string): PendingModelSwitchReview | undefined;
  destroyForConnection(connectionId: string): number;
  size(): number;
}

/**
 * In-memory, single-use, 2-minute connection-bound review token store for `models.previewSwitch`
 * and `models.commitSwitch`. Tokens are destroyed on disconnect and never persisted or logged.
 */
export function createModelReviewStore(options?: {
  ttlMs?: number;
  now?: () => number;
}): ModelReviewStore {
  const ttlMs = options?.ttlMs ?? MODEL_REVIEW_TTL_MS;
  const nowFn = options?.now ?? (() => Date.now());
  const byToken = new Map<string, PendingModelSwitchReview>();
  const byConn = new Map<string, Set<string>>();

  function removeToken(token: string): void {
    const existing = byToken.get(token);
    if (!existing) {
      return;
    }
    byToken.delete(token);
    const set = byConn.get(existing.connectionId);
    if (set) {
      set.delete(token);
      if (set.size === 0) {
        byConn.delete(existing.connectionId);
      }
    }
  }

  function pruneExpired(nowMs: number): void {
    for (const [token, review] of byToken) {
      if (nowMs >= review.expiresAtMs) {
        removeToken(token);
      }
    }
  }

  return {
    issue(input: IssueModelReviewInput): PendingModelSwitchReview {
      const nowMs = nowFn();
      pruneExpired(nowMs);

      let connTokens = byConn.get(input.connectionId);
      if (!connTokens) {
        connTokens = new Set<string>();
        byConn.set(input.connectionId, connTokens);
      }
      while (connTokens.size >= MAX_PENDING_REVIEWS_PER_CONNECTION) {
        const oldest = connTokens.values().next().value;
        if (oldest === undefined) break;
        removeToken(oldest);
      }

      const token = crypto.randomBytes(24).toString('base64url');
      const expiresAtMs = nowMs + ttlMs;
      const record: PendingModelSwitchReview = {
        token,
        connectionId: input.connectionId,
        conversationId: input.conversationId,
        expectedRevision: input.expectedRevision,
        historyRevision: input.historyRevision,
        from: { ...input.from },
        to: { ...input.to },
        categories: [...input.categories],
        createdAtMs: nowMs,
        expiresAtMs,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
      byToken.set(token, record);
      connTokens.add(token);
      return record;
    },

    consume(token: string, connectionId: string): PendingModelSwitchReview | undefined {
      const nowMs = nowFn();
      pruneExpired(nowMs);
      const record = byToken.get(token);
      if (!record) {
        return undefined;
      }
      // Reject wrong connection without burning the owning connection's token or leaking existence.
      if (record.connectionId !== connectionId) {
        return undefined;
      }
      removeToken(token);
      if (nowMs >= record.expiresAtMs) {
        return undefined;
      }
      return record;
    },

    destroyForConnection(connectionId: string): number {
      const set = byConn.get(connectionId);
      if (!set) {
        return 0;
      }
      let removed = 0;
      for (const token of Array.from(set)) {
        if (byToken.delete(token)) {
          removed += 1;
        }
      }
      byConn.delete(connectionId);
      return removed;
    },

    size(): number {
      pruneExpired(nowFn());
      return byToken.size;
    },
  };
}
