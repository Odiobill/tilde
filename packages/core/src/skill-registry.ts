import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Revision,
  RuntimePaths,
  SkillBundle,
  SkillInvalidationReason,
  SkillRef,
  SkillRootSummary,
  SkillView,
  SkillWarning,
  SkillsAddRootResult,
  SkillsListParams,
  SkillsListResult,
  SkillsSetEnabledParams,
  SkillsShowResult,
  SkillsValidateResult,
} from '@tilde/protocol';
import {
  readSkill,
  readSkillForInspection,
  scanSkillsWithWarnings,
  SkillFileError,
  validateExternalRootPath,
} from './skill-files.js';
import type { WorkspaceStore } from './workspace.js';

export class SkillRevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision: Revision;
  readonly updatedAt?: string;

  constructor(message: string, currentRevision: Revision, updatedAt?: string) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'SkillRevisionConflictError';
    this.currentRevision = currentRevision;
    if (updatedAt !== undefined) {
      this.updatedAt = updatedAt;
    }
  }
}

export type SkillApprovalErrorCode =
  | 'SKILL_NOT_FOUND'
  | 'SKILL_NOT_APPROVED'
  | 'SKILL_REVIEW_REQUIRED'
  | 'SKILL_INVALID'
  | 'SKILL_CONFLICT';

export class SkillApprovalError extends Error {
  constructor(
    readonly code: SkillApprovalErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SkillApprovalError';
  }
}

export interface CreateSkillRegistryOptions {
  workspace: WorkspaceStore;
  paths: RuntimePaths;
  onCatalogChanged?: () => void;
  onSkillInvalidated?: (skillId: string, reason: SkillInvalidationReason) => void;
}

export interface SkillRegistry {
  list(params?: SkillsListParams): Promise<SkillsListResult>;
  listAll(): Promise<{
    items: SkillView[];
    roots: SkillRootSummary[];
    warnings: SkillWarning[];
  }>;
  show(id: string): Promise<SkillsShowResult>;
  validate(id?: string): Promise<SkillsValidateResult>;
  setEnabled(params: SkillsSetEnabledParams): Promise<SkillView>;
  addRoot(rootPath: string): Promise<SkillsAddRootResult>;
  requireApproved(ref: SkillRef): Promise<SkillBundle>;
  listEnabledViews(): Promise<SkillView[]>;
  getExternalRoots(): string[];
  recordProvenance(
    skillId: string,
    name: string,
    source: string,
    provenance: Record<string, unknown>,
  ): void;
  getProvenance(skillId: string): Record<string, unknown> | undefined;
  onInvalidated(listener: (skillId: string, reason: SkillInvalidationReason) => void): () => void;
}

interface RawApprovalRow {
  skill_id: string;
  name: string;
  source: string;
  source_kind: string;
  approved_digest: string | null;
  enabled: number;
  review_required: number;
  rev_seq: number;
  revision: string;
  provenance_json: string | null;
  updated_at: string;
}

interface RawRootRow {
  id: string;
  root_path: string;
  added_at: string;
}

const DEFAULT_LIST_LIMIT = 40;
const MAX_LIST_LIMIT = 100;

export function initialSkillRevision(skillId: string): Revision {
  return `skill:${skillId}:0`;
}

function nextSkillRevision(skillId: string, seq: number): Revision {
  const nonce = crypto.randomBytes(4).toString('hex');
  return `skill:${skillId}:${seq}:${nonce}`;
}

function formatExternalRootLabel(rootPath: string): string {
  const hash = crypto.createHash('sha256').update(rootPath).digest('hex').slice(0, 8);
  const base = path.basename(rootPath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'root';
  return `external:${base}-${hash}`;
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) {
    return 0;
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      o?: unknown;
    };
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) {
      return parsed.o;
    }
  } catch {
    // Fall through to throw
  }
  throw new Error('STALE_CURSOR: Invalid skill catalog cursor');
}

export function createSkillRegistry(options: CreateSkillRegistryOptions): SkillRegistry {
  const { workspace, paths } = options;
  const invalidationListeners = new Set<
    (skillId: string, reason: SkillInvalidationReason) => void
  >();
  if (options.onSkillInvalidated) {
    invalidationListeners.add(options.onSkillInvalidated);
  }

  const notifyInvalidated = (skillId: string, reason: SkillInvalidationReason): void => {
    for (const listener of invalidationListeners) {
      try {
        listener(skillId, reason);
      } catch {
        // Isolate subscriber failures.
      }
    }
  };

  const notifyCatalogChanged = (): void => {
    try {
      options.onCatalogChanged?.();
    } catch {
      // Isolate callback failures.
    }
  };

  const readRootRows = (): RawRootRow[] => {
    return workspace.transaction(
      (db) =>
        db
          .prepare('SELECT id, root_path, added_at FROM skill_roots ORDER BY added_at ASC, id ASC')
          .all() as unknown as RawRootRow[],
    );
  };

  const readApprovalMap = (): Map<string, RawApprovalRow> => {
    const rows = workspace.transaction(
      (db) =>
        db
          .prepare(
            `SELECT skill_id, name, source, source_kind, approved_digest, enabled,
                    review_required, rev_seq, revision, provenance_json, updated_at
             FROM skill_approvals`,
          )
          .all() as unknown as RawApprovalRow[],
    );
    const map = new Map<string, RawApprovalRow>();
    for (const row of rows) {
      map.set(row.skill_id, row);
    }
    return map;
  };

  const invalidateApprovalRow = (
    row: RawApprovalRow,
    reason: SkillInvalidationReason,
    markReviewRequired: boolean,
  ): RawApprovalRow => {
    const now = new Date().toISOString();
    const nextSeq = (row.rev_seq ?? 0) + 1;
    const nextRev = nextSkillRevision(row.skill_id, nextSeq);
    const nextReviewRequired = markReviewRequired ? 1 : row.review_required;

    workspace.transaction((db) => {
      db.prepare(
        `UPDATE skill_approvals
         SET enabled = 0, review_required = ?, rev_seq = ?, revision = ?, updated_at = ?
         WHERE skill_id = ?`,
      ).run(nextReviewRequired, nextSeq, nextRev, now, row.skill_id);
    });

    notifyInvalidated(row.skill_id, reason);
    notifyCatalogChanged();

    return {
      ...row,
      enabled: 0,
      review_required: nextReviewRequired,
      rev_seq: nextSeq,
      revision: nextRev,
      updated_at: now,
    };
  };

  const reconcileAll = async (): Promise<{
    views: SkillView[];
    roots: SkillRootSummary[];
    externalRoots: string[];
    warnings: SkillWarning[];
  }> => {
    const rootRows = readRootRows();
    const externalRoots = rootRows.map((r) => r.root_path);
    const { items: scanned, warnings } = await scanSkillsWithWarnings(paths, externalRoots);
    const approvalMap = readApprovalMap();
    const seenIds = new Set<string>();
    const views: SkillView[] = [];

    for (const item of scanned) {
      seenIds.add(item.id);
      let row = approvalMap.get(item.id);

      if (!row) {
        views.push({
          ...item,
          enabled: false,
          revision: initialSkillRevision(item.id),
        });
        continue;
      }

      const wasEnabled = row.enabled !== 0;

      if (item.state === 'invalid' || item.state === 'conflict') {
        if (wasEnabled) {
          row = invalidateApprovalRow(
            row,
            item.state === 'conflict' ? 'conflict' : 'invalid',
            true,
          );
        }
        views.push({
          ...item,
          enabled: false,
          revision: row.revision,
          ...(row.approved_digest ? { approvedDigest: row.approved_digest } : {}),
          updatedAt: row.updated_at,
        });
        continue;
      }

      // Scanned item is structurally valid ('disabled' from scanSkills).
      if (wasEnabled) {
        if (row.approved_digest === item.digest) {
          views.push({
            ...item,
            state: 'enabled',
            enabled: true,
            revision: row.revision,
            approvedDigest: row.approved_digest,
            updatedAt: row.updated_at,
          });
        } else {
          // Digest drifted (main file, reference, or source changed) -> auto-disable and require review!
          row = invalidateApprovalRow(row, 'changed', true);
          views.push({
            ...item,
            state: 'review-required',
            enabled: false,
            revision: row.revision,
            ...(row.approved_digest ? { approvedDigest: row.approved_digest } : {}),
            updatedAt: row.updated_at,
          });
        }
        continue;
      }

      // Currently disabled in DB
      const needsReview =
        row.review_required !== 0 ||
        (row.approved_digest !== null && row.approved_digest !== item.digest);
      views.push({
        ...item,
        state: needsReview ? 'review-required' : 'disabled',
        enabled: false,
        revision: row.revision,
        ...(row.approved_digest ? { approvedDigest: row.approved_digest } : {}),
        updatedAt: row.updated_at,
      });
    }

    // Surface disappeared skills that were previously approved or awaiting review.
    for (const row of approvalMap.values()) {
      if (seenIds.has(row.skill_id)) {
        continue;
      }
      let current = row;
      if (current.enabled !== 0) {
        current = invalidateApprovalRow(current, 'missing', true);
      }
      if (current.review_required !== 0 || current.approved_digest !== null) {
        views.push({
          id: current.skill_id,
          digest: current.approved_digest ?? 'missing',
          name: current.name,
          description: '',
          source: current.source,
          sourceKind: current.source_kind === 'external' ? 'external' : 'tilde',
          state: 'missing',
          enabled: false,
          revision: current.revision,
          ...(current.approved_digest ? { approvedDigest: current.approved_digest } : {}),
          references: [],
          warnings: [],
          errors: [
            {
              code: 'SKILL_MISSING',
              message: `Skill "${current.name}" is no longer present on disk.`,
              path: current.source,
            },
          ],
          updatedAt: current.updated_at,
        });
      }
    }

    views.sort((a, b) => {
      const cmp = a.name.localeCompare(b.name);
      if (cmp !== 0) return cmp;
      return a.source.localeCompare(b.source);
    });

    const roots: SkillRootSummary[] = [
      { id: 'tilde', label: 'tilde', kind: 'tilde' },
      ...rootRows.map((r) => ({
        id: r.id,
        label: formatExternalRootLabel(r.root_path),
        kind: 'external' as const,
        addedAt: r.added_at,
      })),
    ];

    return { views, roots, externalRoots, warnings };
  };

  return {
    getExternalRoots(): string[] {
      return readRootRows().map((r) => r.root_path);
    },

    onInvalidated(
      listener: (skillId: string, reason: SkillInvalidationReason) => void,
    ): () => void {
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },

    async listAll(): Promise<{
      items: SkillView[];
      roots: SkillRootSummary[];
      warnings: SkillWarning[];
    }> {
      const { views, roots, warnings } = await reconcileAll();
      return { items: views, roots, warnings };
    },

    async list(params?: SkillsListParams): Promise<SkillsListResult> {
      const { views, roots, warnings } = await reconcileAll();
      const filtered =
        params?.includeInvalid === false
          ? views.filter((v) => v.state !== 'invalid' && v.state !== 'missing')
          : views;
      const offset = decodeCursor(params?.cursor);
      const limit = Math.min(
        MAX_LIST_LIMIT,
        Math.max(1, params?.limit ?? DEFAULT_LIST_LIMIT),
      );
      const pageItems = filtered.slice(offset, offset + limit);
      const nextOffset = offset + pageItems.length;
      return {
        items: pageItems,
        ...(nextOffset < filtered.length ? { nextCursor: encodeCursor(nextOffset) } : {}),
        total: filtered.length,
        roots,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },

    async show(id: string): Promise<SkillsShowResult> {
      const { views, externalRoots } = await reconcileAll();
      const view = views.find((v) => v.id === id);
      if (!view) {
        throw new SkillApprovalError('SKILL_NOT_FOUND', `Skill ${id} was not found.`);
      }
      if (view.state === 'missing') {
        return { view, references: [] };
      }
      try {
        const inspected = await readSkillForInspection(id, paths, externalRoots);
        return {
          view,
          ...(inspected.bundle ? { instructions: inspected.bundle.rawMarkdown } : {}),
          references: inspected.bundle?.references ?? [],
        };
      } catch {
        return { view, references: [] };
      }
    },

    async validate(id?: string): Promise<SkillsValidateResult> {
      const { views, warnings } = await reconcileAll();
      const items = id ? views.filter((v) => v.id === id || v.name === id) : views;
      let validCount = 0;
      let invalidCount = 0;
      let conflictCount = 0;
      let reviewRequiredCount = 0;
      for (const item of items) {
        if (item.state === 'invalid' || item.state === 'missing') {
          invalidCount += 1;
        } else if (item.state === 'conflict') {
          conflictCount += 1;
        } else if (item.state === 'review-required') {
          reviewRequiredCount += 1;
          validCount += 1;
        } else {
          validCount += 1;
        }
      }
      return {
        items,
        validCount,
        invalidCount,
        conflictCount,
        reviewRequiredCount,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },

    async setEnabled(params: SkillsSetEnabledParams): Promise<SkillView> {
      const { ref, enabled, expectedRevision } = params;
      if (!ref || typeof ref.id !== 'string' || typeof ref.digest !== 'string') {
        throw new SkillApprovalError('SKILL_INVALID', 'Skill ref requires id and digest.');
      }
      const { views, externalRoots } = await reconcileAll();
      const currentView = views.find((v) => v.id === ref.id);
      if (!currentView) {
        throw new SkillApprovalError('SKILL_NOT_FOUND', `Skill ${ref.id} was not found.`);
      }
      if (currentView.revision !== expectedRevision) {
        throw new SkillRevisionConflictError(
          `Expected skill revision "${expectedRevision}", but current revision is "${currentView.revision}"`,
          currentView.revision,
          currentView.updatedAt,
        );
      }

      if (enabled) {
        if (currentView.state === 'conflict') {
          throw new SkillApprovalError(
            'SKILL_CONFLICT',
            `Skill "${currentView.name}" has a duplicate name conflict and cannot be enabled.`,
          );
        }
        if (currentView.state === 'invalid' || currentView.state === 'missing') {
          throw new SkillApprovalError(
            'SKILL_INVALID',
            `Skill "${currentView.name}" failed validation and cannot be enabled.`,
          );
        }
        // Verify exact on-disk digest before enabling.
        let bundle: SkillBundle;
        try {
          bundle = await readSkill(ref, paths, externalRoots);
        } catch (err) {
          if (err instanceof SkillFileError && err.code === 'SKILL_DIGEST_MISMATCH') {
            throw new SkillApprovalError(
              'SKILL_REVIEW_REQUIRED',
              `Skill "${currentView.name}" changed on disk; review the updated revision before enabling.`,
            );
          }
          throw new SkillApprovalError(
            'SKILL_INVALID',
            err instanceof Error ? err.message : String(err),
          );
        }

        const now = new Date().toISOString();
        let nextRev = '';
        workspace.transaction((db) => {
          const existing = db
            .prepare('SELECT rev_seq, revision, updated_at FROM skill_approvals WHERE skill_id = ?')
            .get(ref.id) as { rev_seq: number; revision: string; updated_at: string } | undefined;
          const curRev = existing?.revision ?? initialSkillRevision(ref.id);
          if (curRev !== expectedRevision) {
            throw new SkillRevisionConflictError(
              `Expected skill revision "${expectedRevision}", but current revision is "${curRev}"`,
              curRev,
              existing?.updated_at,
            );
          }
          const nextSeq = (existing?.rev_seq ?? 0) + 1;
          nextRev = nextSkillRevision(ref.id, nextSeq);
          db.prepare(
            `INSERT INTO skill_approvals (
              skill_id, name, source, source_kind, approved_digest,
              enabled, review_required, rev_seq, revision, updated_at
            ) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
            ON CONFLICT(skill_id) DO UPDATE SET
              name = excluded.name,
              source = excluded.source,
              source_kind = excluded.source_kind,
              approved_digest = excluded.approved_digest,
              enabled = 1,
              review_required = 0,
              rev_seq = excluded.rev_seq,
              revision = excluded.revision,
              updated_at = excluded.updated_at`,
          ).run(
            ref.id,
            bundle.name,
            bundle.source,
            bundle.sourceKind,
            bundle.ref.digest,
            nextSeq,
            nextRev,
            now,
          );
        });

        notifyCatalogChanged();

        return {
          ...currentView,
          digest: bundle.ref.digest,
          approvedDigest: bundle.ref.digest,
          state: 'enabled',
          enabled: true,
          revision: nextRev,
          updatedAt: now,
        };
      }

      // Disabling skill
      const now = new Date().toISOString();
      let nextRev = '';
      workspace.transaction((db) => {
        const existing = db
          .prepare('SELECT rev_seq, revision, updated_at FROM skill_approvals WHERE skill_id = ?')
          .get(ref.id) as { rev_seq: number; revision: string; updated_at: string } | undefined;
        const curRev = existing?.revision ?? initialSkillRevision(ref.id);
        if (curRev !== expectedRevision) {
          throw new SkillRevisionConflictError(
            `Expected skill revision "${expectedRevision}", but current revision is "${curRev}"`,
            curRev,
            existing?.updated_at,
          );
        }
        const nextSeq = (existing?.rev_seq ?? 0) + 1;
        nextRev = nextSkillRevision(ref.id, nextSeq);
        db.prepare(
          `INSERT INTO skill_approvals (
            skill_id, name, source, source_kind, approved_digest,
            enabled, review_required, rev_seq, revision, updated_at
          ) VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, ?)
          ON CONFLICT(skill_id) DO UPDATE SET
            enabled = 0,
            rev_seq = excluded.rev_seq,
            revision = excluded.revision,
            updated_at = excluded.updated_at`,
        ).run(
          ref.id,
          currentView.name,
          currentView.source,
          currentView.sourceKind,
          nextSeq,
          nextRev,
          now,
        );
      });

      notifyInvalidated(ref.id, 'disabled');
      notifyCatalogChanged();

      return {
        ...currentView,
        state:
          currentView.state === 'invalid' ||
          currentView.state === 'conflict' ||
          currentView.state === 'missing'
            ? currentView.state
            : 'disabled',
        enabled: false,
        revision: nextRev,
        updatedAt: now,
      };
    },

    async addRoot(rootPath: string): Promise<SkillsAddRootResult> {
      const validated = await validateExternalRootPath(rootPath);
      const canonical = await fs.realpath(validated);
      const id = `root_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
      const now = new Date().toISOString();
      const label = formatExternalRootLabel(canonical);

      const addedAt = workspace.transaction((db) => {
        const existing = db
          .prepare('SELECT added_at FROM skill_roots WHERE root_path = ?')
          .get(canonical) as { added_at?: string } | undefined;
        if (existing?.added_at) {
          return existing.added_at;
        }
        db.prepare(
          'INSERT INTO skill_roots (id, root_path, added_at) VALUES (?, ?, ?)',
        ).run(id, canonical, now);
        return now;
      });

      // Reconcile immediately so any name collision with previously enabled skills invalidates them.
      await reconcileAll();
      notifyCatalogChanged();

      return {
        id,
        label,
        kind: 'external',
        addedAt,
      };
    },

    async requireApproved(ref: SkillRef): Promise<SkillBundle> {
      if (!ref || typeof ref.id !== 'string' || typeof ref.digest !== 'string') {
        throw new SkillApprovalError('SKILL_NOT_APPROVED', 'Invalid skill reference.');
      }
      const approvalMap = readApprovalMap();
      const row = approvalMap.get(ref.id);
      if (!row || row.enabled === 0 || row.approved_digest !== ref.digest) {
        throw new SkillApprovalError(
          row?.review_required ? 'SKILL_REVIEW_REQUIRED' : 'SKILL_NOT_APPROVED',
          `Skill ${ref.id} revision ${ref.digest} is not currently approved and enabled.`,
        );
      }

      const externalRoots = readRootRows().map((r) => r.root_path);
      try {
        return await readSkill(ref, paths, externalRoots);
      } catch (err) {
        const reason: SkillInvalidationReason =
          err instanceof SkillFileError
            ? err.code === 'SKILL_NOT_FOUND'
              ? 'missing'
              : err.code === 'SKILL_CONFLICT'
                ? 'conflict'
                : err.code === 'SKILL_DIGEST_MISMATCH' ||
                    err.code === 'SKILL_CHANGED_DURING_READ'
                  ? 'changed'
                  : 'invalid'
            : 'changed';
        invalidateApprovalRow(row, reason, true);
        throw new SkillApprovalError(
          'SKILL_REVIEW_REQUIRED',
          `Skill "${row.name}" changed or became invalid on disk; fresh review is required before loading.`,
        );
      }
    },

    async listEnabledViews(): Promise<SkillView[]> {
      const { views } = await reconcileAll();
      return views.filter((v) => v.state === 'enabled' && v.enabled);
    },

    recordProvenance(
      skillId: string,
      name: string,
      source: string,
      provenance: Record<string, unknown>,
    ): void {
      const now = new Date().toISOString();
      const json = JSON.stringify(provenance);
      workspace.transaction((db) => {
        const existing = db
          .prepare('SELECT skill_id FROM skill_approvals WHERE skill_id = ?')
          .get(skillId) as { skill_id?: string } | undefined;
        if (existing) {
          db.prepare(
            'UPDATE skill_approvals SET provenance_json = ?, updated_at = ? WHERE skill_id = ?',
          ).run(json, now, skillId);
        } else {
          db.prepare(
            `INSERT INTO skill_approvals (
              skill_id, name, source, source_kind, approved_digest,
              enabled, review_required, rev_seq, revision, provenance_json, updated_at
            ) VALUES (?, ?, ?, 'tilde', NULL, 0, 0, 0, ?, ?, ?)`,
          ).run(skillId, name, source, initialSkillRevision(skillId), json, now);
        }
      });
    },

    getProvenance(skillId: string): Record<string, unknown> | undefined {
      const row = workspace.transaction(
        (db) =>
          db
            .prepare('SELECT provenance_json FROM skill_approvals WHERE skill_id = ?')
            .get(skillId) as { provenance_json?: string | null } | undefined,
      );
      if (!row?.provenance_json) {
        return undefined;
      }
      try {
        return JSON.parse(row.provenance_json) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    },
  };
}
