export const CURRENT_WORKSPACE_SCHEMA = 2;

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
