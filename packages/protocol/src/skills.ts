import type { Destination } from './context.js';
import type { Revision } from './workspace.js';

export const MAX_SKILL_MAIN_BYTES = 65_536;
export const MAX_SKILL_REFERENCES_BYTES = 262_144;
export const MAX_SKILL_FILES = 64;
export const MAX_SKILL_DEPTH = 4;
export const MAX_SKILL_NAME_LENGTH = 64;
export const MAX_SKILL_DESCRIPTION_LENGTH = 1_024;
export const MAX_SKILL_CATALOG_BYTES = 16_384;
export const MAX_SKILL_LOADS_PER_TURN = 8;

export interface SkillRef {
  id: string;
  digest: string;
}

export type SkillState =
  | 'disabled'
  | 'enabled'
  | 'review-required'
  | 'invalid'
  | 'conflict'
  | 'missing';

export type SkillSourceKind = 'tilde' | 'external';

export interface SkillWarning {
  code: string;
  message: string;
  path?: string;
}

export interface SkillError {
  code: string;
  message: string;
  path?: string;
}

export interface SkillReferenceSummary {
  path: string;
  bytes: number;
  digest: string;
}

export interface SkillView extends SkillRef {
  name: string;
  description: string;
  source: string;
  sourceKind: SkillSourceKind;
  state: SkillState;
  enabled: boolean;
  revision: Revision;
  approvedDigest?: string;
  references: SkillReferenceSummary[];
  warnings: SkillWarning[];
  errors: SkillError[];
  updatedAt?: string;
}

export interface SkillReferenceFile extends SkillReferenceSummary {
  content: string;
}

export interface SkillBundle {
  ref: SkillRef;
  name: string;
  description: string;
  source: string;
  sourceKind: SkillSourceKind;
  rawMarkdown: string;
  body: string;
  frontmatter: Record<string, string>;
  references: SkillReferenceFile[];
  warnings: SkillWarning[];
}

export type SkillInvalidationReason = 'disabled' | 'changed' | 'conflict' | 'invalid' | 'missing';

export interface SkillRootSummary {
  id: string;
  label: string;
  kind: SkillSourceKind;
  addedAt?: string;
}

export interface SkillsListParams {
  cursor?: string;
  limit?: number;
  includeInvalid?: boolean;
}

export interface SkillsListResult {
  items: SkillView[];
  nextCursor?: string;
  total: number;
  roots: SkillRootSummary[];
  warnings?: SkillWarning[];
}

export interface SkillsShowParams {
  id: string;
}

export interface SkillsShowResult {
  view: SkillView;
  instructions?: string;
  references: SkillReferenceFile[];
}

export interface SkillsValidateParams {
  id?: string;
}

export interface SkillsValidateResult {
  items: SkillView[];
  validCount: number;
  invalidCount: number;
  conflictCount: number;
  reviewRequiredCount: number;
  warnings?: SkillWarning[];
}

export interface SkillsSetEnabledParams {
  ref: SkillRef;
  enabled: boolean;
  expectedRevision: Revision;
}

export interface SkillsAddRootParams {
  path: string;
}

export interface SkillsAddRootResult {
  id: string;
  label: string;
  kind: 'external';
  addedAt: string;
}

export interface SkillOffer {
  submissionId: string;
  conversationId: string;
  sourceTitle: string;
  reason: string;
  evidenceIds: string[];
  matchingSkill?: {
    id: string;
    name: string;
    state: SkillState;
  };
  status: 'offered' | 'dismissed' | 'saved';
  createdAt: string;
}

export interface SkillsOffersResult {
  suggestionsEnabled: boolean;
  offers: SkillOffer[];
}

export interface SkillsDismissParams {
  submissionId: string;
}

export interface SkillsDismissResult {
  ok: true;
  dismissed: boolean;
}

export interface SkillsSetSuggestionsParams {
  enabled: boolean;
}

export interface SkillsSetSuggestionsResult {
  suggestionsEnabled: boolean;
}

export interface SkillProvenance {
  sourceConversationId: string;
  sourceSubmissionId: string;
  evidenceIds: string[];
  draftedAt: string;
}

export interface SkillsDraftParams {
  submissionId: string;
  evidenceIds: string[];
  contextRevision: Revision;
  consent?: boolean;
  /** Required for model generation, scoped to the connection that opened the preview. */
  reviewId?: string;
}

export interface SkillDraft {
  contextRevision: Revision;
  evidenceTitle: string;
  reviewId: string;
  submissionId: string;
  conversationId: string;
  destination: Destination;
  usageNotice: string;
  sanitizedEvidence: Array<{ id: string; summary: string }>;
  name: string;
  description: string;
  assumptions: string;
  instructions: string;
  checks: string;
  text: string;
  expectedDigest: string;
  isReplacement?: boolean;
  existingDigest?: string;
  diff?: string;
  provenance: SkillProvenance;
  valid: boolean;
  errors: SkillError[];
  warnings: SkillWarning[];
  requiresConsent: boolean;
  modelInvoked: boolean;
  expiresAt: string;
}

export interface SkillsPreviewSaveParams {
  reviewId: string;
  text: string;
}

export interface SkillsPreviewSaveResult {
  reviewId: string;
  expectedDigest: string;
  name: string;
  valid: boolean;
  errors: SkillError[];
  warnings: SkillWarning[];
  isReplacement: boolean;
  existingDigest?: string;
  diff?: string;
}

export interface SkillsSaveParams {
  reviewId: string;
  expectedDigest: string;
  text: string;
  enable: boolean;
}

export interface SkillsDiscardParams {
  reviewId: string;
}

export interface SkillsDiscardResult {
  ok: true;
  discarded: boolean;
}

export interface SkillsConfirmSuccessParams {
  conversationId: string;
  submissionId: string;
}
