import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Destination,
  RuntimePaths,
  SkillDraft,
  SkillError,
  SkillProvenance,
  SkillsDraftParams,
  SkillsPreviewSaveParams,
  SkillsPreviewSaveResult,
  SkillsSaveParams,
  SkillView,
  SkillWarning,
} from '@tilde/protocol';
import { detectSecretPatterns, redactSecrets } from './auth.js';
import type { ContextStore } from './context.js';
import {
  computeSkillDigest,
  computeSkillId,
  isValidSkillName,
  SkillFileError,
  validateSkillDocument,
  writeSkillFileAtomically,
} from './skill-files.js';
import type { SkillProposalStore } from './skill-proposals.js';
import {
  SkillApprovalError,
  SkillRevisionConflictError,
  type SkillRegistry,
} from './skill-registry.js';
import { ContextRevisionConflictError } from './submissions.js';

export interface SanitizedEvidenceItem {
  id: string;
  summary: string;
}

export interface CreateSkillDraftCoordinatorOptions {
  paths: RuntimePaths;
  registry: SkillRegistry;
  proposals: SkillProposalStore;
  contextStore: ContextStore;
  resolveEvidence?: (
    submissionId: string,
    evidenceIds: readonly string[],
  ) => Promise<SanitizedEvidenceItem[]>;
  draftWithModel?: (
    sanitizedPrompt: string,
    destination: Destination,
  ) => Promise<string>;
  knownSecrets?: () => Iterable<string>;
  reviewTtlMs?: number;
}

export interface SkillDraftCoordinator {
  draft(connectionId: string, params: SkillsDraftParams): Promise<SkillDraft>;
  previewSave(
    connectionId: string,
    params: SkillsPreviewSaveParams,
  ): Promise<SkillsPreviewSaveResult>;
  save(connectionId: string, params: SkillsSaveParams): Promise<SkillView>;
  discard(connectionId: string, reviewId: string): boolean;
  disposeConnection(connectionId: string): void;
}

interface ActiveDraftReview {
  reviewId: string;
  connectionId: string;
  submissionId: string;
  conversationId: string;
  evidenceIds: string[];
  destination: Destination;
  expectedDigest: string;
  targetName: string;
  isReplacement: boolean;
  existingDigest?: string;
  provenance: SkillProvenance;
  expiresAtMs: number;
}

const DEFAULT_REVIEW_TTL_MS = 30 * 60 * 1000;

const CALLBACK_URL_RE =
  /\bhttps?:\/\/[^\s"'<>]+?(?:[?&](?:code|state|token|access_token|refresh_token|api_key|key|secret)=[^\s"'<>]*|\/(?:oauth\/)?callback\b[^\s"'<>]*)/gi;

const SUSPICIOUS_INSTRUCTION_RULES: ReadonlyArray<{ message: string; pattern: RegExp }> = [
  {
    message: 'Skill text contains prompt-injection override language.',
    pattern: /\bignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions\b/i,
  },
  {
    message: 'Skill text attempts to bypass Plan Checks or auto-approve plans.',
    pattern: /\b(?:bypass\s+propose_plan|auto[- ]?approve\s+(?:all\s+)?plans?|approve\s+all\s+plans?)\b/i,
  },
  {
    message: 'Skill text attempts to instruct unattended sudo or credential bypass.',
    pattern: /\b(?:run\s+sudo\s+without|echo\s+.*\|\s*sudo\s+-S|SUDO_ASKPASS)\b/i,
  },
  {
    message: 'Skill text contains piped remote code execution.',
    pattern: /\b(?:curl|wget)\s+[^\n|]+\|\s*(?:sh|bash|zsh|python|node)\b/i,
  },
  {
    message: 'Skill text attempts to edit crontab or create schedules directly.',
    pattern: /\b(?:crontab\s+-[er]|\/var\/spool\/cron|\/etc\/cron)\b/i,
  },
];

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sanitizeSkillEvidenceText(
  raw: string,
  extraSecrets: Iterable<string> = [],
): string {
  let out = redactSecrets(raw, extraSecrets);
  // Redact OAuth/callback URLs with query parameters or callback paths
  out = out.replace(CALLBACK_URL_RE, '[REDACTED_URL]');
  // Redact common secret patterns
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi, 'Bearer [REDACTED_SECRET]');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_KEY]');
  out = out.replace(
    /\b(api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token)(\s*[:=]\s*)['"]?[A-Za-z0-9._~/+=-]{8,}['"]?/gi,
    '$1$2[REDACTED_SECRET]',
  );
  // Generalize private home paths and machine-specific mount paths
  out = out.replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s'"]*)?/g, '<private-path>');
  out = out.replace(/\/(?:mnt|media)\/[A-Za-z0-9._/-]+/g, '<mount-point>');
  // Strip NULs and cap length per evidence line
  out = out.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (out.length > 320) {
    out = `${out.slice(0, 319)}…`;
  }
  return out;
}

export function detectSuspiciousSkillInstructions(text: string): SkillError[] {
  const errors: SkillError[] = [];

  const secretLabels = detectSecretPatterns(text);
  for (const label of secretLabels) {
    errors.push({
      code: 'DETECTED_SECRET',
      message: `Detected possible ${label} in skill text; remove sensitive values before saving.`,
      path: 'SKILL.md',
    });
  }

  CALLBACK_URL_RE.lastIndex = 0;
  if (CALLBACK_URL_RE.test(text)) {
    errors.push({
      code: 'DETECTED_CALLBACK_URL',
      message: 'Detected callback or tokenized URL in skill text; remove it before saving.',
      path: 'SKILL.md',
    });
  }

  for (const rule of SUSPICIOUS_INSTRUCTION_RULES) {
    if (rule.pattern.test(text)) {
      errors.push({
        code: 'SUSPICIOUS_INSTRUCTION',
        message: rule.message,
        path: 'SKILL.md',
      });
    }
  }

  return errors;
}

function slugifySkillName(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64)
    .replace(/-+$/, '');
  return slug && isValidSkillName(slug) ? slug : 'saved-procedure';
}

export function renderSkillDraftMarkdown(fields: {
  name: string;
  description: string;
  assumptions: string;
  instructions: string;
  checks: string;
}): string {
  const safeDesc = fields.description.replace(/\r?\n/g, ' ').trim();
  const sections: string[] = [
    '---',
    `name: ${fields.name.trim()}`,
    `description: ${JSON.stringify(safeDesc)}`,
    '---',
    '',
  ];
  if (fields.assumptions.trim().length > 0) {
    sections.push('## Assumptions', '', fields.assumptions.trim(), '');
  }
  sections.push('## Instructions', '', fields.instructions.trim(), '');
  if (fields.checks.trim().length > 0) {
    sections.push('## Checks', '', fields.checks.trim(), '');
  }
  return `${sections.join('\n').trimEnd()}\n`;
}

function validateProposedSkillText(
  text: string,
  extraSecrets: Iterable<string>,
): {
  name: string;
  description: string;
  valid: boolean;
  errors: SkillError[];
  warnings: SkillWarning[];
} {
  const parsed = validateSkillDocument(text);
  const errors: SkillError[] = [...parsed.errors];
  const warnings: SkillWarning[] = [...parsed.warnings];

  // Block unsupported executable frontmatter grants/hooks/scripts/schedules in newly authored skills.
  for (const w of parsed.warnings) {
    if (
      w.code === 'UNSUPPORTED_TOOL_GRANT' ||
      w.code === 'UNSUPPORTED_HOOK' ||
      w.code === 'UNSUPPORTED_SCRIPT' ||
      w.code === 'UNSUPPORTED_SCHEDULE'
    ) {
      errors.push({
        code: w.code,
        message: `${w.message} Remove it before saving.`,
        path: w.path,
      });
    }
  }

  // Check known runtime secrets as well as secret/callback/injection patterns.
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 6 && text.includes(secret)) {
      errors.push({
        code: 'DETECTED_SECRET',
        message: 'Detected a sensitive credential value in skill text; remove it before saving.',
        path: 'SKILL.md',
      });
      break;
    }
  }

  errors.push(...detectSuspiciousSkillInstructions(text));

  return {
    name: parsed.name,
    description: parsed.description,
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

function buildSimpleLineDiff(beforeText: string, afterText: string): string {
  const beforeLines = beforeText.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterText.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = beforeLines[i];
    const b = afterLines[i];
    if (a === b) {
      if (a !== undefined) out.push(`  ${a}`);
    } else {
      if (a !== undefined) out.push(`- ${a}`);
      if (b !== undefined) out.push(`+ ${b}`);
    }
  }
  return out.join('\n');
}

function computeDraftExpectedDigest(name: string, text: string): string {
  const targetName = name || 'invalid';
  return computeSkillDigest(`tilde:skills/${targetName}`, Buffer.from(text, 'utf8'), []);
}

export function createSkillDraftCoordinator(
  options: CreateSkillDraftCoordinatorOptions,
): SkillDraftCoordinator {
  const { paths, registry, proposals, contextStore } = options;
  const reviewTtlMs = options.reviewTtlMs ?? DEFAULT_REVIEW_TTL_MS;
  const reviews = new Map<string, ActiveDraftReview>();

  const pruneExpired = (): void => {
    const now = Date.now();
    for (const [id, rev] of reviews.entries()) {
      if (rev.expiresAtMs <= now) {
        reviews.delete(id);
      }
    }
  };

  const getOwnedReview = (connectionId: string, reviewId: string): ActiveDraftReview => {
    pruneExpired();
    const review = reviews.get(reviewId);
    if (!review || review.connectionId !== connectionId) {
      throw new SkillRevisionConflictError(
        'Skill draft review session expired, disconnected, or does not belong to this client; start a fresh review.',
        'review:expired',
      );
    }
    return review;
  };

  const inspectExistingLocalSkill = async (
    name: string,
  ): Promise<{ exists: boolean; content?: string; existingDigest?: string }> => {
    if (!isValidSkillName(name)) {
      return { exists: false };
    }
    const targetPath = path.join(paths.skillsDir, name, 'SKILL.md');
    try {
      const buf = await fs.readFile(targetPath);
      return {
        exists: true,
        content: buf.toString('utf8'),
        existingDigest: `sha256:${sha256Hex(buf)}`,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { exists: false };
      }
      throw err;
    }
  };

  return {
    async draft(connectionId: string, params: SkillsDraftParams): Promise<SkillDraft> {
      pruneExpired();
      const offer = proposals.getOffer(params.submissionId);
      if (!offer) {
        throw new SkillApprovalError(
          'SKILL_NOT_FOUND',
          `No eligible completed submission "${params.submissionId}" found for skill drafting.`,
        );
      }

      const ctxView = contextStore.get(offer.conversationId);
      if (ctxView.revision !== params.contextRevision) {
        throw new ContextRevisionConflictError(
          `Expected context revision "${params.contextRevision}", current is "${ctxView.revision}".`,
          ctxView.revision,
        );
      }

      const extraSecrets = options.knownSecrets ? [...options.knownSecrets()] : [];
      const requestedIds =
        params.evidenceIds.length > 0 ? params.evidenceIds : offer.evidenceIds;
      const rawEvidence = options.resolveEvidence
        ? await options.resolveEvidence(params.submissionId, requestedIds)
        : requestedIds.map((id) => ({
            id,
            summary: `Verified diagnostic step (${id}) from "${offer.sourceTitle}"`,
          }));

      const sanitizedEvidence: SanitizedEvidenceItem[] = rawEvidence.map((item) => ({
        id: item.id,
        summary: sanitizeSkillEvidenceText(item.summary, extraSecrets),
      }));

      const suggestedName = slugifySkillName(
        offer.sourceTitle.replace(/\/[^\s]+/g, '').trim() || 'saved-check',
      );
      const defaultDescription = sanitizeSkillEvidenceText(
        `Reusable diagnostic procedure derived from ${offer.sourceTitle}.`,
        extraSecrets,
      );
      const defaultAssumptions =
        'Ask the user for machine-specific inputs (such as mount point, target path, or threshold) if not provided.';
      const defaultInstructions = [
        '1. Confirm required user inputs before running checks.',
        ...sanitizedEvidence.map((ev, i) => `${i + 2}. ${ev.summary}`),
        `${sanitizedEvidence.length + 2}. Explain observations clearly and leave any cleanup or privileged actions to explicit user Plan Checks.`,
      ].join('\n');
      const defaultChecks =
        'Verify command exit status and report exact observed values without assuming cleanup.';

      let text = renderSkillDraftMarkdown({
        name: suggestedName,
        description: defaultDescription,
        assumptions: defaultAssumptions,
        instructions: defaultInstructions,
        checks: defaultChecks,
      });
      let modelInvoked = false;

      if (params.consent === true && options.draftWithModel) {
        const isolatedPrompt = [
          'Draft a strictly local, tool-free Markdown SKILL.md procedure from these sanitized observations only.',
          'Replace any machine-specific values with explicit user inputs. Do not include secrets, URLs, scripts, hooks, tool grants, or schedules.',
          `Title: ${sanitizeSkillEvidenceText(offer.sourceTitle, extraSecrets)}`,
          'Sanitized evidence:',
          ...sanitizedEvidence.map((e) => `- [${e.id}] ${e.summary}`),
        ].join('\n');
        const generated = await options.draftWithModel(isolatedPrompt, ctxView.destination);
        if (typeof generated === 'string' && generated.trim().length > 0) {
          text = generated;
          modelInvoked = true;
        }
      }

      const checked = validateProposedSkillText(text, extraSecrets);
      const name = checked.name || suggestedName;
      const description = checked.description || defaultDescription;
      const existing = await inspectExistingLocalSkill(name);
      const expectedDigest = computeDraftExpectedDigest(name, text);

      const now = new Date();
      const expiresAt = new Date(now.getTime() + reviewTtlMs);
      const reviewId = `srev_${crypto.randomBytes(16).toString('hex')}`;
      const provenance: SkillProvenance = {
        sourceConversationId: offer.conversationId,
        sourceSubmissionId: offer.submissionId,
        evidenceIds: sanitizedEvidence.map((e) => e.id),
        draftedAt: now.toISOString(),
      };

      reviews.set(reviewId, {
        reviewId,
        connectionId,
        submissionId: offer.submissionId,
        conversationId: offer.conversationId,
        evidenceIds: provenance.evidenceIds,
        destination: ctxView.destination,
        expectedDigest,
        targetName: name,
        isReplacement: existing.exists,
        ...(existing.existingDigest ? { existingDigest: existing.existingDigest } : {}),
        provenance,
        expiresAtMs: expiresAt.getTime(),
      });

      const hasModelDraftOption = Boolean(options.draftWithModel);
      return {
        reviewId,
        submissionId: offer.submissionId,
        conversationId: offer.conversationId,
        destination: ctxView.destination,
        usageNotice: modelInvoked
          ? `Drafted with one isolated tool-free request to ${ctxView.destination.providerId || 'selected provider'} / ${ctxView.destination.modelId || 'default model'}.`
          : hasModelDraftOption
            ? `Review sanitized evidence above. Generating with ${ctxView.destination.providerId || 'selected provider'} / ${ctxView.destination.modelId || 'default model'} uses one isolated tool-free request.`
            : 'Drafted locally from sanitized evidence without invoking a model.',
        sanitizedEvidence,
        name,
        description,
        assumptions: defaultAssumptions,
        instructions: defaultInstructions,
        checks: defaultChecks,
        text,
        expectedDigest,
        provenance,
        valid: checked.valid,
        errors: checked.errors,
        warnings: checked.warnings,
        requiresConsent: hasModelDraftOption && !modelInvoked,
        modelInvoked,
        expiresAt: expiresAt.toISOString(),
      };
    },

    async previewSave(
      connectionId: string,
      params: SkillsPreviewSaveParams,
    ): Promise<SkillsPreviewSaveResult> {
      const review = getOwnedReview(connectionId, params.reviewId);
      const extraSecrets = options.knownSecrets ? [...options.knownSecrets()] : [];
      const checked = validateProposedSkillText(params.text, extraSecrets);
      const name = checked.name;
      const existing = await inspectExistingLocalSkill(name);
      const expectedDigest = computeDraftExpectedDigest(name, params.text);

      // Update bound review with refreshed digest and current replacement snapshot.
      review.expectedDigest = expectedDigest;
      review.targetName = name;
      review.isReplacement = existing.exists;
      review.existingDigest = existing.existingDigest;

      const diff =
        existing.exists && existing.content !== undefined
          ? buildSimpleLineDiff(existing.content, params.text)
          : undefined;

      return {
        reviewId: review.reviewId,
        expectedDigest,
        name,
        valid: checked.valid,
        errors: checked.errors,
        warnings: checked.warnings,
        isReplacement: existing.exists,
        ...(existing.existingDigest ? { existingDigest: existing.existingDigest } : {}),
        ...(diff !== undefined ? { diff } : {}),
      };
    },

    async save(connectionId: string, params: SkillsSaveParams): Promise<SkillView> {
      const review = getOwnedReview(connectionId, params.reviewId);
      const extraSecrets = options.knownSecrets ? [...options.knownSecrets()] : [];
      const checked = validateProposedSkillText(params.text, extraSecrets);
      if (!checked.valid) {
        const first = checked.errors[0]!;
        throw new SkillApprovalError(
          'SKILL_INVALID',
          `${first.code}: ${first.message}`,
        );
      }

      const computedDigest = computeDraftExpectedDigest(checked.name, params.text);
      if (
        params.expectedDigest !== review.expectedDigest ||
        computedDigest !== params.expectedDigest ||
        checked.name !== review.targetName
      ) {
        throw new SkillRevisionConflictError(
          'Reviewed draft digest does not match; revalidate your edits with previewSave before saving.',
          computedDigest,
        );
      }

      // Never allow overwriting a skill owned by an external root with the same name without conflict awareness.
      const listedBefore = await registry.list({ limit: 100 });
      const externalSameName = listedBefore.items.find(
        (s) => s.sourceKind === 'external' && s.name === checked.name,
      );
      if (externalSameName) {
        throw new SkillApprovalError(
          'SKILL_CONFLICT',
          `An external read-only skill named "${checked.name}" already exists; choose a distinct skill name.`,
        );
      }

      let written;
      try {
        written = await writeSkillFileAtomically(paths, checked.name, params.text, {
          isReplacement: review.isReplacement,
          expectedExistingDigest: review.existingDigest,
        });
      } catch (err) {
        if (err instanceof SkillFileError && err.code === 'SKILL_CHANGED_DURING_READ') {
          throw new SkillRevisionConflictError(err.message, computedDigest);
        }
        throw err;
      }

      // Consume single-use review session once write succeeds.
      reviews.delete(review.reviewId);

      // Record provenance separately from SKILL.md text and mark offer saved.
      registry.recordProvenance(written.id, checked.name, written.source, {
        ...review.provenance,
      });
      proposals.markSaved(review.submissionId);

      const refreshed = await registry.list({ limit: 100 });
      const savedView = refreshed.items.find(
        (s) => s.id === computeSkillId('tilde:skills', checked.name),
      );
      if (!savedView) {
        throw new SkillApprovalError('SKILL_NOT_FOUND', 'Saved skill could not be verified.');
      }

      if (params.enable) {
        return await registry.setEnabled({
          ref: { id: savedView.id, digest: savedView.digest },
          enabled: true,
          expectedRevision: savedView.revision,
        });
      }

      return savedView;
    },

    discard(connectionId: string, reviewId: string): boolean {
      const existing = reviews.get(reviewId);
      if (!existing || existing.connectionId !== connectionId) {
        return false;
      }
      reviews.delete(reviewId);
      return true;
    },

    disposeConnection(connectionId: string): void {
      for (const [id, rev] of reviews.entries()) {
        if (rev.connectionId === connectionId) {
          reviews.delete(id);
        }
      }
    },
  };
}
