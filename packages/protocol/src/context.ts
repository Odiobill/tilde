import type { Revision } from './workspace.js';

export const MAX_MEMORY_BYTES = 131_072;
export const MAX_MEMORY_HISTORY_COUNT = 20;
export const MAX_MEMORY_HISTORY_BYTES = 2 * 1024 * 1024;

export type NoteOrigin = 'user' | 'assistant' | 'external' | 'import';

export interface MemoryRevisionMeta {
  revision: Revision;
  previousRevision?: Revision;
  observedAt: string;
  origin: NoteOrigin;
  sourceConversationId?: string;
  restoredFromRevision?: Revision;
  byteLength: number;
  sha256: string;
  isCurrent: boolean;
}

export interface MemorySnapshot {
  content: string;
  revision: Revision;
  observedAt: string;
  origin: NoteOrigin;
  byteLength: number;
}

export interface MemoryRevisionDetail {
  meta: MemoryRevisionMeta;
  content: string;
}

export interface MemoryProfileConflict {
  field: 'distro' | 'session' | 'audio' | 'shell' | 'packageManager';
  noteExcerpt: string;
  noteObservedAt?: string;
  profileValue: string;
  profileCollectedAt: string;
}

export interface MemoryGetResult {
  content: string;
  revision: Revision;
  observedAt?: string;
  origin?: NoteOrigin;
  byteLength?: number;
  profileConflicts?: MemoryProfileConflict[];
}

export interface MemorySetParams {
  content: string;
  expectedRevision: Revision;
}

export interface MemorySetResult {
  ok: true;
  revision: Revision;
}

export interface MemoryHistoryParams {
  limit?: number;
}

export interface MemoryHistoryResult {
  revisions: MemoryRevisionMeta[];
  currentRevision: Revision;
  maxRevisions: number;
  maxBytes: number;
}

export interface MemoryRevisionParams {
  revision: Revision;
}

export interface MemoryUndoParams {
  targetRevision: Revision;
  expectedRevision: Revision;
}

export interface MemoryUndoResult {
  ok: true;
  revision: Revision;
  content: string;
}

export interface MemoryClearHistoryResult {
  ok: true;
  removed: number;
}

export interface Destination {
  providerId: string;
  modelId: string;
  endpointId: string;
}

export interface ContextView {
  conversationId: string;
  revision: Revision;
  destination: Destination;
  memory: boolean;
  skills: boolean;
}

export interface ContextGetParams {
  conversationId: string;
}

export interface ContextUpdateParams {
  conversationId: string;
  expectedRevision: Revision;
  memory?: boolean;
  skills?: boolean;
}

export type ModelSwitchDisclosureCategory =
  | 'messages'
  | 'tool_results'
  | 'machine_profile'
  | 'shared_memory'
  | 'skills';

export interface ModelSwitchPreviewParams {
  conversationId: string;
  expectedRevision: Revision;
  destination: {
    providerId: string;
    modelId: string;
    endpointId?: string;
  };
}

export interface ModelSwitchPreviewResult {
  from: Destination;
  to: Destination;
  categories: ModelSwitchDisclosureCategory[];
  historyRevision: Revision;
  token: string;
  expiresAt: string;
  messageCount: number;
  memoryEnabled: boolean;
  skillsEnabled: boolean;
  priorRoutingUnknown?: boolean;
}

export interface ModelSwitchCommitParams {
  token: string;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface ModelProfile {
  id: string;
  name: string;
  providerId: string;
  modelId: string;
  effort?: ReasoningEffort;
  memoryDefault?: boolean;
  revision: Revision;
  updatedAt: string;
  unavailable?: boolean;
  unavailableReason?: string;
}

export interface ModelProfileInput {
  id: string;
  name: string;
  providerId: string;
  modelId: string;
  effort?: ReasoningEffort | null;
  memoryDefault?: boolean | null;
}

export interface ModelProfileSaveParams {
  profile: ModelProfileInput;
  expectedRevision: Revision;
}

export interface ModelFavorite {
  providerId: string;
  modelId: string;
  sortOrder: number;
  createdAt: string;
}

export interface ModelFavoriteParams {
  providerId: string;
  modelId: string;
  enabled: boolean;
}
