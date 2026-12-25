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
