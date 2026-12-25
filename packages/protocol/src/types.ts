import type { ContextView, NoteOrigin } from './context.js';
import type { Revision, Stamp } from './workspace.js';

export interface DistroInfo {
  id: string;
  name: string;
  version: string;
  prettyName: string;
}

export interface DesktopSessionInfo {
  sessionType: 'wayland' | 'x11' | 'headless';
  desktop: string;
}

export interface MachineProfile {
  hostname: string;
  distro: DistroInfo;
  kernel: string;
  arch: string;
  initSystem: 'systemd' | 'openrc' | 'runit' | 'container' | 'unknown';
  systemdUserActive?: boolean;
  packageManagers: string[];
  session: DesktopSessionInfo;
  shell: string;
  user?: string;
  homeDir?: string;
  cpuModel: string;
  cpuCores?: number;
  memoryGb: number;
  rootDiskFreeGb?: number;
  homeDiskFreeGb?: number;
  gpus?: string[];
  audioStack?: string;
  networkManager?: string;
  collectedAt: string;
}

export interface PiAuthStatus {
  found: boolean;
  path: string;
  providers: string[];
  error?: string;
}

export interface OAuthStartResult {
  sessionId: string;
  authUrl?: string;
  deviceCode?: string;
  instructions: string;
  acceptsManualCode: boolean;
}

export interface ProviderCheck {
  status: 'verified' | 'unverified' | 'failed';
}

export interface ProviderAuthStatus {
  hasSavedCredential?: boolean;
  supportsApiKey?: boolean;
  providerId: string;
  name: string;
  kind: 'builtin' | 'custom';
  configured: boolean;
  authType?: 'api_key' | 'oauth' | 'env' | 'none';
  supportsOAuth?: boolean;
  baseUrl?: string;
  models?: string[];
  defaultModel?: string;
}

export interface LocalModelCandidate {
  name: string;
  baseUrl: string;
  modelId: string;
  providerId?: string;
}

export type ElevationMode = 'pkexec' | 'tty_sudo' | 'none';

export interface CustomProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  api?: 'openai-completions' | 'openai-responses';
  models: string[];
  keyless?: boolean;
}

export interface TildeConfig {
  defaultProvider?: string;
  defaultModel?: string;
  authFile?: string;
  customProviders?: CustomProviderConfig[];
  elevationMode?: ElevationMode;
}

export type PlanStep =
  | { kind: 'shell'; command: string; cwd?: string }
  | { kind: 'write_file'; path: string; content: string }
  | { kind: 'edit_file'; path: string; oldText: string; newText: string };

export type PlanDecision = 'proceed' | 'skip';

export type PlanStatus =
  | 'pending'
  | 'running'
  | 'awaiting_elevation'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'interrupted';

export type PlanOutcomeCertainty = 'known' | 'unknown' | 'pending';

export type PlanWriterState = 'live' | 'gone' | 'unproven';

export interface PlanLaunchMetadata {
  launchId: string;
  bootId?: string;
  claimId?: string;
  pidStarttime?: string;
  processGroupId?: number;
  launchedAt: string;
  wholeLaunchTracked?: boolean;
  cancelledAt?: string;
  quiescedBootId?: string;
  quiescedAt?: string;
}

export interface PlanCheckPayload {
  planId: string;
  conversationId: string;
  summary: string;
  warning?: string;
  requiresRoot: boolean;
  steps: PlanStep[];
  status: PlanStatus;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  completedAt?: string;
  decision?: PlanDecision;
  elevationMode?: ElevationMode;
  pid?: number;
  exitCode?: number | null;
  outputTail?: string;
  error?: string;
  scriptPath?: string;
  logPath?: string;
  exitPath?: string;
  launch?: PlanLaunchMetadata;
  outcomeState?: PlanOutcomeCertainty;
  writerState?: PlanWriterState;
  lateExitCode?: number | null;
  lateResolvedAt?: string;
}

export interface ElevationHandoff {
  planId: string;
  conversationId: string;
  summary: string;
  scriptPath: string;
  logPath: string;
  exitPath: string;
}

export type ConversationStatus =
  | 'idle'
  | 'running'
  | 'awaiting_plan'
  | 'awaiting_elevation'
  | 'error';

export interface ConversationSummary {
  id: string;
  title: string;
  status: ConversationStatus;
  providerId?: string;
  modelId?: string;
  contextRevision?: Revision;
  revision?: Revision;
  pinnedAt?: string;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
  lastMessagePreview?: string;
}

export interface ActivityItem {
  id: string;
  conversationId: string;
  kind: 'tool' | 'shell' | 'file' | 'codemode' | 'plan';
  name: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  output?: string;
  skillInvocation?: {
    id: string;
    name: string;
    digest: string;
    reference?: string;
  };
  startedAt: string;
  completedAt?: string;
  exitCode?: number | null;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: string;
  activities?: ActivityItem[];
  planId?: string;
}

export interface TaskSummary {
  conversationId: string;
  title: string;
  status: ConversationStatus;
  activePlanId?: string;
  updatedAt: string;
}

export type DaemonEventPayload =
  | {
      type: 'run_started';
      conversationId: string;
      submissionId: string;
      timestamp: string;
    }
  | {
      type: 'text_delta';
      conversationId: string;
      submissionId?: string;
      delta: string;
      timestamp: string;
    }
  | {
      type: 'activity_started';
      conversationId: string;
      activity: ActivityItem;
      timestamp: string;
    }
  | {
      type: 'activity_output';
      conversationId: string;
      activityId: string;
      stream?: 'stdout' | 'stderr';
      chunk: string;
      timestamp: string;
    }
  | {
      type: 'activity_completed';
      conversationId: string;
      activity: ActivityItem;
      timestamp: string;
    }
  | {
      type: 'plan_pending';
      conversationId: string;
      plan: PlanCheckPayload;
      timestamp: string;
    }
  | {
      type: 'plan_updated';
      conversationId: string;
      plan: PlanCheckPayload;
      timestamp: string;
    }
  | {
      type: 'elevation_handoff';
      conversationId: string;
      handoff: ElevationHandoff;
      timestamp: string;
    }
  | {
      type: 'run_completed';
      conversationId: string;
      submissionId?: string;
      message?: ConversationMessage;
      timestamp: string;
    }
  | {
      type: 'run_failed';
      conversationId: string;
      submissionId?: string;
      error: string;
      timestamp: string;
    }
  | {
      type: 'run_cancelled';
      conversationId: string;
      submissionId?: string;
      timestamp: string;
    }
  | {
      type: 'conversation_updated';
      conversation: ConversationSummary;
      timestamp: string;
    }
  | {
      type: 'draft_updated';
      conversationId: string;
      revision: Revision;
      hasDraft: boolean;
      editedAt: string;
      timestamp: string;
    }
  | {
      type: 'memory_updated';
      revision: Revision;
      previousRevision?: Revision;
      origin: NoteOrigin;
      sourceConversationId?: string;
      restoredFromRevision?: Revision;
      byteLength: number;
      observedAt: string;
      timestamp: string;
    }
  | {
      type: 'context_updated';
      conversationId: string;
      context: ContextView;
      timestamp: string;
    }
  | {
      type: 'skill_offer';
      conversationId: string;
      submissionId: string;
      sourceTitle: string;
      reason: string;
      matchingSkillName?: string;
      timestamp: string;
    }
  | {
      type: 'schedule_updated';
      scheduleId: string;
      runId?: string;
      status: string;
      intendedDate?: string;
      timestamp: string;
    };

export type DaemonEvent = DaemonEventPayload & {
  stamp?: Stamp;
  eventId?: string;
};

export type ConnectionEvent =
  | {
      type: 'oauth_completed';
      sessionId: string;
      providerId: string;
      timestamp: string;
    }
  | {
      type: 'oauth_failed';
      sessionId: string;
      providerId: string;
      error: string;
      timestamp: string;
    }
  | {
      type: 'events_resync';
      reason: 'gap' | 'overflow' | 'epoch';
      stamp: Stamp;
      timestamp: string;
    };

export type TildeEvent = DaemonEvent | ConnectionEvent;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest<TParams = unknown> {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: TParams;
}

export interface JsonRpcResponse<TResult = unknown> {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: TResult;
  error?: JsonRpcError;
}

export interface JsonRpcNotification<TParams = unknown> {
  jsonrpc: '2.0';
  method: string;
  params?: TParams;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcResponse
  | JsonRpcNotification;
