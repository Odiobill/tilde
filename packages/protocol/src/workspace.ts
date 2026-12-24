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
