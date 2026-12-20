import type {
  ConversationMessage,
  ConversationSummary,
  CustomProviderConfig,
  ElevationMode,
  LocalModelCandidate,
  MachineProfile,
  OAuthStartResult,
  PiAuthStatus,
  PlanCheckPayload,
  PlanDecision,
  ProviderAuthStatus,
  ProviderCheck,
  TaskSummary,
  TildeConfig,
} from './types.js';

export interface TildeRpcMethods {
  health: {
    params: undefined;
    result: { ok: true; pid: number; version: string };
  };
  'profile.get': {
    params: { refresh?: boolean } | undefined;
    result: MachineProfile;
  };
  'profile.refresh': {
    params: undefined;
    result: MachineProfile;
  };
  'config.get': {
    params: undefined;
    result: TildeConfig;
  };
  'config.update': {
    params: {
      defaultProvider?: string | null;
      defaultModel?: string | null;
      authFile?: string | null;
      customProviders?: CustomProviderConfig[] | null;
      elevationMode?: ElevationMode | null;
    };
    result: TildeConfig;
  };
  'auth.detectPi': {
    params: undefined;
    result: PiAuthStatus;
  };
  'auth.listProviders': {
    params: undefined;
    result: ProviderAuthStatus[];
  };
  'auth.checkProvider': {
    params: { providerId: string };
    result: ProviderCheck;
  };
  'auth.setApiKey': {
    params: { providerId: string; apiKey: string };
    result: { ok: true };
  };
  'auth.removeCredential': {
    params: { providerId: string };
    result: { ok: true };
  };
  'auth.startOAuth': {
    params: { providerId: string };
    result: OAuthStartResult;
  };
  'auth.submitOAuthCode': {
    params: { sessionId: string; code: string };
    result: { accepted: boolean };
  };
  'auth.cancelOAuth': {
    params: { sessionId: string };
    result: { cancelled: boolean };
  };
  'auth.probeLocal': {
    params:
      | {
          endpoints?: Array<{ name: string; baseUrl: string }>;
          timeoutMs?: number;
        }
      | undefined;
    result: LocalModelCandidate[];
  };
  'memory.get': {
    params: undefined;
    result: { content: string };
  };
  'memory.set': {
    params: { content: string };
    result: { ok: true };
  };
  'conversations.list': {
    params: undefined;
    result: ConversationSummary[];
  };
  'conversations.create': {
    params: { title?: string; providerId?: string; modelId?: string } | undefined;
    result: ConversationSummary;
  };
  'conversations.get': {
    params: { conversationId: string };
    result: {
      summary: ConversationSummary;
      messages: ConversationMessage[];
      pendingPlans: PlanCheckPayload[];
    };
  };
  'conversations.send': {
    params: {
      conversationId: string;
      content: string;
      providerId?: string;
      modelId?: string;
    };
    result: { submissionId: string };
  };
  'conversations.cancel': {
    params: { conversationId: string };
    result: { ok: true };
  };
  'plans.decide': {
    params: {
      planId: string;
      decision: PlanDecision;
      elevationMode?: ElevationMode;
    };
    result: PlanCheckPayload;
  };
  'plans.notifyElevationStarted': {
    params: { planId: string; pid?: number };
    result: { ok: true };
  };
  'plans.list': {
    params: { conversationId?: string } | undefined;
    result: PlanCheckPayload[];
  };
  'tasks.list': {
    params: undefined;
    result: TaskSummary[];
  };
  'events.subscribe': {
    params: { conversationId?: string } | undefined;
    result: { ok: true; subscribed: true };
  };
}

export type TildeRpcMethod = keyof TildeRpcMethods;
