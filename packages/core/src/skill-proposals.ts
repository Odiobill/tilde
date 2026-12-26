import type { SkillOffer, SkillState, SkillView, TaskRow } from '@tilde/protocol';
import type { SkillRegistry } from './skill-registry.js';
import { isEligibleForSkillOffer } from './task-evidence.js';
import type { WorkspaceStore } from './workspace.js';

export interface OfferSkillOptions {
  evidenceIds?: readonly string[];
  scheduled?: boolean;
  summaryHint?: string;
}

export interface CreateSkillProposalStoreOptions {
  workspace: WorkspaceStore;
  registry: SkillRegistry;
  onOfferCreated?: (offer: SkillOffer) => void;
}

export interface SkillProposalStore {
  isSuggestionsEnabled(): boolean;
  setSuggestionsEnabled(enabled: boolean): { suggestionsEnabled: boolean };
  offerSkill(
    task: TaskRow,
    confirmed: boolean,
    options?: OfferSkillOptions,
  ): Promise<SkillOffer | null>;
  dismiss(submissionId: string): { ok: true; dismissed: boolean };
  markSaved(submissionId: string): void;
  listActiveOffers(): SkillOffer[];
  getOffer(submissionId: string): SkillOffer | undefined;
}

interface RawOfferRow {
  submission_id: string;
  conversation_id: string;
  title: string;
  reason: string;
  evidence_ids_json: string;
  matching_skill_id: string | null;
  matching_skill_name: string | null;
  matching_skill_state: string | null;
  status: 'offered' | 'dismissed' | 'saved';
  created_at: string;
  updated_at: string;
}

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  return new Set(words);
}

function findMatchingExistingSkill(
  skills: readonly SkillView[],
  queryText: string,
): { id: string; name: string; state: SkillState } | undefined {
  const queryTokens = tokenize(queryText);
  if (queryTokens.size === 0) {
    return undefined;
  }
  let best: { skill: SkillView; score: number } | undefined;
  for (const skill of skills) {
    if (skill.state === 'invalid' || skill.state === 'missing') {
      continue;
    }
    const nameTokens = tokenize(skill.name);
    const descTokens = tokenize(skill.description);
    let overlap = 0;
    for (const tok of nameTokens) {
      if (queryTokens.has(tok)) {
        overlap += 2;
      }
    }
    for (const tok of descTokens) {
      if (queryTokens.has(tok)) {
        overlap += 1;
      }
    }
    if (overlap >= 2 && (!best || overlap > best.score)) {
      best = { skill, score: overlap };
    }
  }
  if (!best) {
    return undefined;
  }
  return {
    id: best.skill.id,
    name: best.skill.name,
    state: best.skill.state,
  };
}

function rowToOffer(row: RawOfferRow): SkillOffer {
  let evidenceIds: string[] = [];
  try {
    const parsed = JSON.parse(row.evidence_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      evidenceIds = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    evidenceIds = [];
  }
  return {
    submissionId: row.submission_id,
    conversationId: row.conversation_id,
    sourceTitle: row.title,
    reason: row.reason,
    evidenceIds,
    ...(row.matching_skill_id && row.matching_skill_name
      ? {
          matchingSkill: {
            id: row.matching_skill_id,
            name: row.matching_skill_name,
            state: (row.matching_skill_state as SkillState | null) ?? 'disabled',
          },
        }
      : {}),
    status: row.status,
    createdAt: row.created_at,
  };
}

export function createSkillProposalStore(
  options: CreateSkillProposalStoreOptions,
): SkillProposalStore {
  const { workspace, registry } = options;

  const isSuggestionsEnabled = (): boolean => {
    return workspace.transaction((db) => {
      const row = db
        .prepare('SELECT suggestions_enabled FROM skill_preferences WHERE id = 1')
        .get() as { suggestions_enabled?: number } | undefined;
      return row ? row.suggestions_enabled !== 0 : true;
    });
  };

  return {
    isSuggestionsEnabled,

    setSuggestionsEnabled(enabled: boolean): { suggestionsEnabled: boolean } {
      const now = new Date().toISOString();
      workspace.transaction((db) => {
        db.prepare(
          `INSERT INTO skill_preferences (id, suggestions_enabled, updated_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             suggestions_enabled = excluded.suggestions_enabled,
             updated_at = excluded.updated_at`,
        ).run(enabled ? 1 : 0, now);
      });
      return { suggestionsEnabled: enabled };
    },

    async offerSkill(
      task: TaskRow,
      confirmed: boolean,
      offerOptions?: OfferSkillOptions,
    ): Promise<SkillOffer | null> {
      if (!task.submissionId) {
        return null;
      }
      if (!confirmed && !isSuggestionsEnabled()) {
        return null;
      }
      const evidenceIds = [...new Set(offerOptions?.evidenceIds ?? [])].filter(
        (id) => id.trim().length > 0,
      );
      if (
        !isEligibleForSkillOffer(task, {
          verifiedEvidenceIds: evidenceIds,
          confirmed,
          scheduled: offerOptions?.scheduled,
        })
      ) {
        return null;
      }

      // Check uniqueness by source submission BEFORE doing any work.
      const existing = workspace.transaction(
        (db) =>
          db
            .prepare('SELECT conversation_id FROM skill_offers WHERE submission_id = ?')
            .get(task.submissionId!) as { conversation_id?: string } | undefined,
      );
      if (existing && (!confirmed || existing.conversation_id)) {
        return null;
      }

      // Prefer matching existing skill first without calling any model or writing any files.
      const listed = await registry.listAll();
      const queryText = [task.title, offerOptions?.summaryHint ?? ''].join(' ').trim();
      const matchingSkill = findMatchingExistingSkill(
        listed.items.filter((v) => v.state !== 'invalid' && v.state !== 'missing'),
        queryText,
      );

      const reason = matchingSkill
        ? `Matches existing skill "${matchingSkill.name}". Reuse it or review a new draft from this verified check.`
        : confirmed
          ? 'Owner confirmed this completed check is worth reusing as a local skill.'
          : 'Verified diagnostic check succeeded. Save as a reusable local skill?';

      const now = new Date().toISOString();
      const inserted = workspace.transaction((db) => {
        const res = db
          .prepare(
            `INSERT OR IGNORE INTO skill_offers (
              submission_id, conversation_id, title, reason, evidence_ids_json,
              matching_skill_id, matching_skill_name, matching_skill_state,
              status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(submission_id) DO UPDATE SET
              conversation_id = excluded.conversation_id,
              title = excluded.title, reason = excluded.reason,
              evidence_ids_json = excluded.evidence_ids_json,
              matching_skill_id = excluded.matching_skill_id,
              matching_skill_name = excluded.matching_skill_name,
              matching_skill_state = excluded.matching_skill_state,
              updated_at = excluded.updated_at
            WHERE skill_offers.conversation_id = '' AND excluded.status = 'dismissed'`,
          )
          .run(
            task.submissionId!,
            task.conversationId,
            task.title || 'Completed check',
            reason,
            JSON.stringify(evidenceIds),
            matchingSkill?.id ?? null,
            matchingSkill?.name ?? null,
            matchingSkill?.state ?? null,
            // Manual drafting does not re-enable or broadcast a dismissed suggestion.
            confirmed ? 'dismissed' : 'offered',
            now,
            now,
          );
        return Number(res.changes ?? 0) > 0;
      });

      if (!inserted) {
        return null;
      }

      const offer: SkillOffer = {
        submissionId: task.submissionId,
        conversationId: task.conversationId,
        sourceTitle: task.title || 'Completed check',
        reason,
        evidenceIds,
        ...(matchingSkill ? { matchingSkill } : {}),
        status: confirmed ? 'dismissed' : 'offered',
        createdAt: now,
      };
      if (!confirmed) options.onOfferCreated?.(offer);
      return offer;
    },

    dismiss(submissionId: string): { ok: true; dismissed: boolean } {
      const now = new Date().toISOString();
      const changed = workspace.transaction((db) => {
        const existing = db
          .prepare('SELECT status FROM skill_offers WHERE submission_id = ?')
          .get(submissionId) as { status?: string } | undefined;
        if (existing) {
          if (existing.status === 'dismissed') {
            return false;
          }
          db.prepare(
            `UPDATE skill_offers SET status = 'dismissed', updated_at = ? WHERE submission_id = ?`,
          ).run(now, submissionId);
          return true;
        }
        // Record a dismissed tombstone so repeat delivery cannot emit an offer later.
        db.prepare(
          `INSERT INTO skill_offers (
            submission_id, conversation_id, title, reason, evidence_ids_json,
            status, created_at, updated_at
          ) VALUES (?, '', '', '', '[]', 'dismissed', ?, ?)`,
        ).run(submissionId, now, now);
        return true;
      });
      return { ok: true, dismissed: changed };
    },

    markSaved(submissionId: string): void {
      const now = new Date().toISOString();
      workspace.transaction((db) => {
        const existing = db
          .prepare('SELECT submission_id FROM skill_offers WHERE submission_id = ?')
          .get(submissionId) as { submission_id?: string } | undefined;
        if (existing) {
          db.prepare(
            `UPDATE skill_offers SET status = 'saved', updated_at = ? WHERE submission_id = ?`,
          ).run(now, submissionId);
        } else {
          db.prepare(
            `INSERT INTO skill_offers (
              submission_id, conversation_id, title, reason, evidence_ids_json,
              status, created_at, updated_at
            ) VALUES (?, '', '', '', '[]', 'saved', ?, ?)`,
          ).run(submissionId, now, now);
        }
      });
    },

    listActiveOffers(): SkillOffer[] {
      const rows = workspace.transaction(
        (db) =>
          db
            .prepare(
              `SELECT submission_id, conversation_id, title, reason, evidence_ids_json,
                      matching_skill_id, matching_skill_name, matching_skill_state,
                      status, created_at, updated_at
               FROM skill_offers
               WHERE status = 'offered'
               ORDER BY created_at DESC, submission_id DESC
               LIMIT 50`,
            )
            .all() as unknown as RawOfferRow[],
      );
      return rows.map(rowToOffer);
    },

    getOffer(submissionId: string): SkillOffer | undefined {
      const row = workspace.transaction(
        (db) =>
          db
            .prepare(
              `SELECT submission_id, conversation_id, title, reason, evidence_ids_json,
                      matching_skill_id, matching_skill_name, matching_skill_state,
                      status, created_at, updated_at
               FROM skill_offers
               WHERE submission_id = ?`,
            )
            .get(submissionId) as RawOfferRow | undefined,
      );
      return row ? rowToOffer(row) : undefined;
    },
  };
}
