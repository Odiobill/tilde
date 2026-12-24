import type {
  ActivityItem,
  ConversationSummary,
  ElevationMode,
  PlanDecision,
  PlanOutcomeCertainty,
  PlanStatus,
  PlanWriterState,
} from './types.js';
import type { Revision, Stamp } from './workspace.js';

export const DEFAULT_MESSAGES_PAGE_LIMIT = 50;
export const DEFAULT_CONVERSATIONS_PAGE_LIMIT = 40;
export const DEFAULT_PLANS_PAGE_LIMIT = 40;
export const MAX_PAGE_LIMIT = 100;
export const MAX_PAGE_ENVELOPE_BYTES = 512 * 1024;
export const MAX_CONTENT_CHUNK_BYTES = 64 * 1024;

export interface Window<T> {
  items: T[];
  earlier?: string;
  later?: string;
  revision: Revision;
  stamp: Stamp;
  indexing?: boolean;
}

export interface ContentRef {
  ref: string;
  totalBytes: number;
  revision: Revision;
}

export interface ContentReadParams {
  conversationId: string;
  ref: string;
  offset: number;
  limit?: number;
}

export interface ContentReadResult {
  text: string;
  nextOffset: number;
  eof: boolean;
  revision: Revision;
}

export interface ActivityRow extends ActivityItem {
  outputRef?: ContentRef;
}

export interface MessageRow {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  contentRef?: ContentRef;
  createdAt: string;
  revision: Revision;
  activities?: ActivityRow[];
  planId?: string;
}

export type PlanStepRow =
  | {
      kind: 'shell';
      command: string;
      commandRef?: ContentRef;
      cwd?: string;
    }
  | {
      kind: 'write_file';
      path: string;
      content: string;
      contentRef?: ContentRef;
    }
  | {
      kind: 'edit_file';
      path: string;
      oldText: string;
      oldTextRef?: ContentRef;
      newText: string;
      newTextRef?: ContentRef;
    };

export interface PlanRow {
  planId: string;
  conversationId: string;
  summary: string;
  warning?: string;
  requiresRoot: boolean;
  steps: PlanStepRow[];
  stepsRef?: ContentRef;
  totalSteps?: number;
  status: PlanStatus;
  revision: Revision;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  completedAt?: string;
  decision?: PlanDecision;
  elevationMode?: ElevationMode;
  pid?: number;
  exitCode?: number | null;
  outputTail?: string;
  outputRef?: ContentRef;
  error?: string;
  outcomeState?: PlanOutcomeCertainty;
  writerState?: PlanWriterState;
  lateExitCode?: number | null;
  lateResolvedAt?: string;
}

export interface MessagesPageParams {
  conversationId: string;
  cursor?: string;
  anchor?: string;
  limit?: number;
}

export interface PlansPageParams {
  conversationId: string;
  status?: PlanStatus;
  cursor?: string;
  limit?: number;
}

export type ConversationPageFilter =
  | 'all'
  | 'active'
  | 'attention'
  | 'pinned'
  | 'archived'
  | 'recent';

export interface ConversationsPageParams {
  filter?: ConversationPageFilter;
  query?: string;
  cursor?: string;
  limit?: number;
}

export type TaskPageFilter = 'all' | 'active' | 'attention' | 'recent';

export type TaskAttentionState =
  | 'queued'
  | 'running'
  | 'approval_needed'
  | 'auth_needed'
  | 'cancelling'
  | 'interrupted'
  | 'outcome_unknown'
  | 'completed'
  | 'completed_with_warnings'
  | 'failed'
  | 'cancelled';

export type TaskActionKind =
  | 'open'
  | 'inspect_plan'
  | 'authenticate'
  | 'review_evidence'
  | 'acknowledge'
  | 'stop_conversation'
  | 'view_report'
  | 'view_activity';

export interface TaskActionDescriptor {
  action: TaskActionKind;
  label: string;
  enabled: boolean;
  disabledReason?: string;
}

export interface TaskRow {
  taskKey: string;
  conversationId: string;
  submissionId?: string;
  title: string;
  state: TaskAttentionState;
  needsAttention: boolean;
  activePlanId?: string;
  planIds: string[];
  outcomeState?: PlanOutcomeCertainty;
  writerState?: PlanWriterState;
  outcome?: PlanOutcomeCertainty;
  commandExit?: number | null;
  queuedCount?: number;
  acknowledgedAt?: string;
  revision?: Revision;
  reason?: string;
  actions?: TaskActionDescriptor[];
  startedAt?: string;
  updatedAt: string;
  completedAt?: string;
  latestEvent?: string;
}

export interface TasksPageParams {
  filter?: TaskPageFilter;
  cursor?: string;
  limit?: number;
}

export interface ConversationRow extends ConversationSummary {
  revision: Revision;
  pinnedAt?: string;
  archivedAt?: string;
}

export type ConversationSummaryPage = Window<ConversationRow>;
export type TaskRowPage = Window<TaskRow>;

export type ExportFormat = 'markdown' | 'json';

export interface ExportsPageParams {
  conversationId: string;
  format: ExportFormat;
  includeTools: boolean;
  cursor?: string;
}

export interface ExportsPageResult {
  text: string;
  next?: string;
  revision: Revision;
}
