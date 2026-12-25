export const CURRENT_WORKSPACE_SCHEMA = 11;
export const MAX_DRAFT_BYTES = 1024 * 1024;

export type Revision = string;

export interface Stamp {
  epoch: string;
  sequence: number;
}

export type WorkspaceMigrationPhase = 'creating' | 'migrating' | 'ready';

export interface WorkspaceManifest {
  version: 1;
  expectedSchema: number;
  phase: WorkspaceMigrationPhase;
  operationId: string;
  createdAt: string;
  updatedAt: string;
  legacyPreflightVerified?: boolean;
}

export interface WorkspaceCheckpoint {
  name: string;
  cursor?: string;
  status: 'idle' | 'in_progress' | 'complete';
  updatedAt?: string;
}

export interface WorkspaceStatusInfo {
  schema: number;
  phase: WorkspaceMigrationPhase;
  operationId: string;
}

export type RpcExposure = 'browser' | 'socket_only';

export interface ConversationUpdatePatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface ConversationUpdateParams {
  conversationId: string;
  expectedRevision: Revision;
  patch: ConversationUpdatePatch;
}

export interface Draft {
  conversationId: string;
  text: string;
  revision: Revision;
  contextRevision: Revision;
  editedAt: string;
}

export interface DraftGetParams {
  conversationId: string;
}

export interface DraftGetResult {
  draft: Draft | null;
  revision: Revision;
}

export interface DraftSaveParams {
  conversationId: string;
  expectedRevision: Revision;
  text: string;
  contextRevision: Revision;
}

export interface DraftDiscardParams {
  conversationId: string;
  expectedRevision: Revision;
}

export interface TaskAcknowledgeParams {
  conversationId: string;
  submissionId: string;
  expectedRevision: Revision;
}

export interface ConversationCancelResult {
  ok: true;
  withdrawnQueued?: number;
  detachedRunningPlans?: string[];
  cancelling?: boolean;
}
