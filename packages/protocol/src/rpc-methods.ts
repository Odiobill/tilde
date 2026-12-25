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
import type {
  ContentReadParams,
  ContentReadResult,
  ConversationRow,
  ConversationsPageParams,
  ExportsPageParams,
  ExportsPageResult,
  MessageRow,
  MessagesPageParams,
  PlanRow,
  PlansPageParams,
  TaskRow,
  TasksPageParams,
  Window,
} from './pages.js';
import type {
  ContextGetParams,
  ContextUpdateParams,
  ContextView,
  MemoryClearHistoryResult,
  MemoryGetResult,
  MemoryHistoryParams,
  MemoryHistoryResult,
  MemoryRevisionDetail,
  MemoryRevisionParams,
  MemorySetParams,
  MemorySetResult,
  MemoryUndoParams,
  MemoryUndoResult,
  ModelFavorite,
  ModelFavoriteParams,
  ModelProfile,
  ModelProfileSaveParams,
  ModelSwitchCommitParams,
  ModelSwitchPreviewParams,
  ModelSwitchPreviewResult,
} from './context.js';
import type {
  SkillDraft,
  SkillOffer,
  SkillRef,
  SkillView,
  SkillsAddRootParams,
  SkillsAddRootResult,
  SkillsConfirmSuccessParams,
  SkillsDiscardParams,
  SkillsDiscardResult,
  SkillsDismissParams,
  SkillsDismissResult,
  SkillsDraftParams,
  SkillsListParams,
  SkillsListResult,
  SkillsOffersResult,
  SkillsPreviewSaveParams,
  SkillsPreviewSaveResult,
  SkillsSaveParams,
  SkillsSetEnabledParams,
  SkillsSetSuggestionsParams,
  SkillsSetSuggestionsResult,
  SkillsShowParams,
  SkillsShowResult,
  SkillsValidateParams,
  SkillsValidateResult,
} from './skills.js';
import type {
  Binding,
  Schedule,
  SchedulesArmParams,
  SchedulesListResult,
  SchedulesPauseParams,
  SchedulesPrepareParams,
  SchedulesPrepareResult,
  SchedulesProposeParams,
  SchedulesRemoveParams,
  SchedulesRemoveResult,
  SchedulesShowParams,
  SchedulesShowResult,
  SchedulesTriggerParams,
  SchedulesTriggerResult,
} from './schedules.js';
import type {
  ConversationCancelResult,
  ConversationUpdateParams,
  Draft,
  DraftDiscardParams,
  DraftGetParams,
  DraftGetResult,
  DraftSaveParams,
  Revision,
  RpcExposure,
  Stamp,
  TaskAcknowledgeParams,
  WorkspaceStatusInfo,
} from './workspace.js';

export interface TildeRpcMethods {
  health: {
    params: undefined;
    result: {
      ok: true;
      pid: number;
      version: string;
      epoch?: string;
      installationId?: string;
      capabilities?: string[];
    };
  };
  'workspace.status': {
    params: undefined;
    result: WorkspaceStatusInfo;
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
    result: MemoryGetResult;
  };
  'memory.set': {
    params: MemorySetParams;
    result: MemorySetResult;
  };
  'memory.history': {
    params: MemoryHistoryParams | undefined;
    result: MemoryHistoryResult;
  };
  'memory.revision': {
    params: MemoryRevisionParams;
    result: MemoryRevisionDetail;
  };
  'memory.undo': {
    params: MemoryUndoParams;
    result: MemoryUndoResult;
  };
  'memory.clearHistory': {
    params: undefined;
    result: MemoryClearHistoryResult;
  };
  'context.get': {
    params: ContextGetParams;
    result: ContextView;
  };
  'context.update': {
    params: ContextUpdateParams;
    result: ContextView;
  };
  'models.previewSwitch': {
    params: ModelSwitchPreviewParams;
    result: ModelSwitchPreviewResult;
  };
  'models.commitSwitch': {
    params: ModelSwitchCommitParams;
    result: ContextView;
  };
  'models.profiles': {
    params: Record<string, never> | undefined;
    result: ModelProfile[];
  };
  'models.saveProfile': {
    params: ModelProfileSaveParams;
    result: ModelProfile;
  };
  'models.favorites': {
    params: Record<string, never> | undefined;
    result: ModelFavorite[];
  };
  'models.favorite': {
    params: ModelFavoriteParams;
    result: { ok: true };
  };
  'conversations.list': {
    params: undefined;
    result: ConversationSummary[];
  };
  'conversations.page': {
    params: ConversationsPageParams | undefined;
    result: Window<ConversationRow>;
  };
  'conversations.update': {
    params: ConversationUpdateParams;
    result: ConversationRow;
  };
  'drafts.get': {
    params: DraftGetParams;
    result: DraftGetResult;
  };
  'drafts.save': {
    params: DraftSaveParams;
    result: Draft;
  };
  'drafts.discard': {
    params: DraftDiscardParams;
    result: { ok: true };
  };
  'conversations.create': {
    params:
      | { title?: string; providerId?: string; modelId?: string; profileId?: string }
      | undefined;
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
  'messages.page': {
    params: MessagesPageParams;
    result: Window<MessageRow>;
  };
  'plans.page': {
    params: PlansPageParams;
    result: Window<PlanRow>;
  };
  'content.read': {
    params: ContentReadParams;
    result: ContentReadResult;
  };
  'conversations.send': {
    params: {
      conversationId: string;
      content: string;
      providerId?: string;
      modelId?: string;
      requestId?: string;
      contextRevision?: Revision;
      draftRevision?: Revision;
      skill?: SkillRef;
    };
    result: { submissionId: string };
  };
  'submissions.lookup': {
    params: {
      conversationId: string;
      requestId: string;
    };
    result: {
      state: 'accepted' | 'unknown' | 'absent';
      submissionId?: string;
    };
  };
  'conversations.cancel': {
    params: { conversationId: string };
    result: ConversationCancelResult;
  };
  'plans.decide': {
    params: {
      planId: string;
      decision: PlanDecision;
      elevationMode?: ElevationMode;
      expectedRevision?: Revision;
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
  'tasks.page': {
    params: TasksPageParams | undefined;
    result: Window<TaskRow>;
  };
  'tasks.acknowledge': {
    params: TaskAcknowledgeParams;
    result: TaskRow;
  };
  'exports.page': {
    params: ExportsPageParams;
    result: ExportsPageResult;
  };
  'skills.list': {
    params: SkillsListParams | undefined;
    result: SkillsListResult;
  };
  'skills.show': {
    params: SkillsShowParams;
    result: SkillsShowResult;
  };
  'skills.validate': {
    params: SkillsValidateParams | undefined;
    result: SkillsValidateResult;
  };
  'skills.setEnabled': {
    params: SkillsSetEnabledParams;
    result: SkillView;
  };
  'skills.addRoot': {
    params: SkillsAddRootParams;
    result: SkillsAddRootResult;
  };
  'skills.offers': {
    params: undefined;
    result: SkillsOffersResult;
  };
  'skills.dismiss': {
    params: SkillsDismissParams;
    result: SkillsDismissResult;
  };
  'skills.setSuggestions': {
    params: SkillsSetSuggestionsParams;
    result: SkillsSetSuggestionsResult;
  };
  'skills.draft': {
    params: SkillsDraftParams;
    result: SkillDraft;
  };
  'skills.previewSave': {
    params: SkillsPreviewSaveParams;
    result: SkillsPreviewSaveResult;
  };
  'skills.save': {
    params: SkillsSaveParams;
    result: SkillView;
  };
  'skills.discard': {
    params: SkillsDiscardParams;
    result: SkillsDiscardResult;
  };
  'skills.confirmSuccess': {
    params: SkillsConfirmSuccessParams;
    result: SkillOffer;
  };
  'schedules.propose': {
    params: SchedulesProposeParams;
    result: Schedule;
  };
  'schedules.prepare': {
    params: SchedulesPrepareParams;
    result: SchedulesPrepareResult;
  };
  'schedules.arm': {
    params: SchedulesArmParams;
    result: Schedule;
  };
  'schedules.trigger': {
    params: SchedulesTriggerParams;
    result: SchedulesTriggerResult;
  };
  'schedules.list': {
    params: undefined;
    result: SchedulesListResult;
  };
  'schedules.show': {
    params: SchedulesShowParams;
    result: SchedulesShowResult;
  };
  'schedules.pause': {
    params: SchedulesPauseParams;
    result: Schedule;
  };
  'schedules.remove': {
    params: SchedulesRemoveParams;
    result: SchedulesRemoveResult;
  };
  'events.subscribe': {
    params: { conversationId?: string; since?: Stamp } | undefined;
    result: {
      ok: true;
      subscribed: true;
      stamp?: Stamp;
      resyncRequired?: boolean;
      resyncReason?: 'gap' | 'overflow' | 'epoch';
    };
  };
}

export type TildeRpcMethod = keyof TildeRpcMethods;

export const RPC_METHOD_EXPOSURE: Readonly<Record<TildeRpcMethod, RpcExposure>> = Object.freeze({
  health: 'browser',
  'workspace.status': 'socket_only',
  'profile.get': 'browser',
  'profile.refresh': 'browser',
  'config.get': 'browser',
  'config.update': 'browser',
  'auth.detectPi': 'browser',
  'auth.listProviders': 'browser',
  'auth.checkProvider': 'browser',
  'auth.setApiKey': 'browser',
  'auth.removeCredential': 'browser',
  'auth.startOAuth': 'browser',
  'auth.submitOAuthCode': 'browser',
  'auth.cancelOAuth': 'browser',
  'auth.probeLocal': 'browser',
  'memory.get': 'browser',
  'memory.set': 'browser',
  'memory.history': 'browser',
  'memory.revision': 'browser',
  'memory.undo': 'browser',
  'memory.clearHistory': 'browser',
  'context.get': 'browser',
  'context.update': 'browser',
  'models.previewSwitch': 'browser',
  'models.commitSwitch': 'browser',
  'models.profiles': 'browser',
  'models.saveProfile': 'browser',
  'models.favorites': 'browser',
  'models.favorite': 'browser',
  'conversations.list': 'browser',
  'conversations.page': 'browser',
  'conversations.update': 'browser',
  'drafts.get': 'browser',
  'drafts.save': 'browser',
  'drafts.discard': 'browser',
  'conversations.create': 'browser',
  'conversations.get': 'browser',
  'messages.page': 'browser',
  'plans.page': 'browser',
  'content.read': 'browser',
  'conversations.send': 'browser',
  'submissions.lookup': 'browser',
  'conversations.cancel': 'browser',
  'plans.decide': 'browser',
  'plans.notifyElevationStarted': 'browser',
  'plans.list': 'browser',
  'tasks.list': 'browser',
  'tasks.page': 'browser',
  'tasks.acknowledge': 'browser',
  'exports.page': 'browser',
  'skills.list': 'browser',
  'skills.show': 'browser',
  'skills.validate': 'browser',
  'skills.setEnabled': 'browser',
  'skills.addRoot': 'socket_only',
  'skills.offers': 'browser',
  'skills.dismiss': 'browser',
  'skills.setSuggestions': 'browser',
  'skills.draft': 'browser',
  'skills.previewSave': 'browser',
  'skills.save': 'browser',
  'skills.discard': 'browser',
  'skills.confirmSuccess': 'browser',
  'schedules.propose': 'browser',
  'schedules.prepare': 'socket_only',
  'schedules.arm': 'socket_only',
  'schedules.trigger': 'socket_only',
  'schedules.list': 'browser',
  'schedules.show': 'browser',
  'schedules.pause': 'browser',
  'schedules.remove': 'socket_only',
  'events.subscribe': 'browser',
});

export function isBrowserAllowedRpcMethod(method: string): method is TildeRpcMethod {
  return (
    Object.hasOwn(RPC_METHOD_EXPOSURE, method) &&
    RPC_METHOD_EXPOSURE[method as TildeRpcMethod] === 'browser'
  );
}
