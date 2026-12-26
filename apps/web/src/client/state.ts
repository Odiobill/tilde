import type {
  ActivityItem,
  ContentRef,
  ContextView,
  ConversationMessage,
  ConversationPageFilter,
  ConversationStatus,
  ConversationSummary,
  MachineProfile,
  MemoryProfileConflict,
  ModelFavorite,
  ModelProfile,
  NoteOrigin,
  PlanCheckPayload,
  PlanStatus,
  ProviderAuthStatus,
  TaskSummary,
  TildeConfig,
  TildeEvent,
} from '@tilde/protocol';
import { mergeUniqueMessages } from './pages.js';
import type { SessionView, TransportStatus } from './transport.js';

export type ClientMessage = ConversationMessage & { contentRef?: ContentRef };

export type ThemePreference = 'system' | 'dark' | 'light';

export interface ActiveOAuthState {
  sessionId: string;
  providerId: string;
  status: 'pending' | 'completed' | 'failed';
  error?: string;
}

export interface AppSnapshot {
  config?: TildeConfig;
  profile?: MachineProfile;
  providers?: ProviderAuthStatus[];
  memory?: string;
  memoryRevision?: string;
  memoryObservedAt?: string;
  memoryOrigin?: NoteOrigin;
  memoryProfileConflicts?: MemoryProfileConflict[];
  modelProfiles?: ModelProfile[];
  modelFavorites?: ModelFavorite[];
  conversations?: ConversationSummary[];
  tasks?: TaskSummary[];
  activeConversationId?: string;
  messages?: ConversationMessage[];
  pendingPlans?: PlanCheckPayload[];
}

export interface WebAppState {
  session?: SessionView;
  transportStatus: TransportStatus;
  transportDetail?: string;
  hydrated: boolean;
  railOpen: boolean;
  settingsOpen: boolean;
  onboardingOpen: boolean;
  theme: ThemePreference;
  config?: TildeConfig;
  profile?: MachineProfile;
  providers: ProviderAuthStatus[];
  memory: string;
  memoryRevision?: string;
  memoryObservedAt?: string;
  memoryOrigin?: NoteOrigin;
  memoryProfileConflicts?: MemoryProfileConflict[];
  activeContext?: ContextView;
  modelProfiles: ModelProfile[];
  modelFavorites: ModelFavorite[];
  conversations: ConversationSummary[];
  conversationsFilter: ConversationPageFilter;
  conversationsQuery: string;
  conversationsLater?: string;
  conversationsIndexing: boolean;
  capabilities: string[];
  tasks: TaskSummary[];
  activeConversationId?: string;
  draftPendingSync: boolean;
  draftUncertainSend: boolean;
  messages: ClientMessage[];
  messagesEarlier?: string;
  loadingEarlier: boolean;
  firstVisibleMessageId?: string;
  pendingPlans: PlanCheckPayload[];
  streamingText: string;
  liveActivities: ActivityItem[];
  runError?: string;
  selectedProviderId?: string;
  selectedModelId?: string;
  modelOverride?: boolean;
  oauth?: ActiveOAuthState;
}

export type WebAction =
  | { type: 'transport_status'; status: TransportStatus; detail?: string }
  | { type: 'hydrate'; snapshot: AppSnapshot }
  | {
      type: 'conversation_loaded';
      summary: ConversationSummary;
      messages: ClientMessage[];
      pendingPlans: PlanCheckPayload[];
      earlier?: string;
      anchor?: string;
    }
  | {
      type: 'messages_prepended';
      conversationId: string;
      messages: ClientMessage[];
      earlier?: string;
      anchor?: string;
    }
  | {
      type: 'message_content_expanded';
      conversationId: string;
      messageId: string;
      content: string;
    }
  | {
      type: 'conversations_page_loaded';
      items: ConversationSummary[];
      later?: string;
      append?: boolean;
      indexing?: boolean;
      filter: ConversationPageFilter;
      query: string;
    }
  | { type: 'capabilities_set'; capabilities: string[] }
  | { type: 'loading_earlier_set'; loading: boolean }
  | { type: 'draft_status_set'; pendingSync: boolean; uncertainSend: boolean }
  | { type: 'conversation_selected'; conversationId: string | undefined }
  | { type: 'message_appended'; message: ConversationMessage }
  | { type: 'run_error_set'; conversationId?: string; error: string | undefined }
  | { type: 'config_updated'; config: TildeConfig }
  | { type: 'profile_updated'; profile: MachineProfile }
  | { type: 'providers_updated'; providers: ProviderAuthStatus[] }
  | {
      type: 'memory_updated';
      content: string;
      revision?: string;
      observedAt?: string;
      origin?: NoteOrigin;
      profileConflicts?: MemoryProfileConflict[];
    }
  | { type: 'context_loaded'; context: ContextView | undefined }
  | { type: 'models_meta_updated'; profiles?: ModelProfile[]; favorites?: ModelFavorite[] }
  | { type: 'model_selected'; providerId?: string; modelId?: string }
  | { type: 'rail_set'; open: boolean }
  | { type: 'rail_toggle' }
  | { type: 'settings_set'; open: boolean }
  | { type: 'settings_toggle' }
  | { type: 'onboarding_set'; open: boolean }
  | { type: 'theme_set'; theme: ThemePreference }
  | { type: 'oauth_started'; sessionId: string; providerId: string }
  | { type: 'oauth_cleared' }
  | { type: 'event'; event: TildeEvent };

export interface AppStore {
  getState(): WebAppState;
  dispatch(action: WebAction): WebAppState;
  subscribe(listener: (state: WebAppState, prev: WebAppState, action: WebAction) => void): () => void;
}

function createDefaultState(initial?: Partial<WebAppState>): WebAppState {
  const onboardingOpen =
    initial?.onboardingOpen ?? (initial?.config ? !initial.config.defaultProvider : false);
  return {
    session: initial?.session,
    transportStatus: initial?.transportStatus ?? 'disconnected',
    transportDetail: initial?.transportDetail,
    hydrated: initial?.hydrated ?? false,
    railOpen: initial?.railOpen ?? false,
    settingsOpen: initial?.settingsOpen ?? false,
    onboardingOpen,
    theme: initial?.theme ?? 'system',
    config: initial?.config,
    profile: initial?.profile,
    providers: initial?.providers ? [...initial.providers] : [],
    memory: initial?.memory ?? '',
    memoryRevision: initial?.memoryRevision,
    memoryObservedAt: initial?.memoryObservedAt,
    memoryOrigin: initial?.memoryOrigin,
    memoryProfileConflicts: initial?.memoryProfileConflicts,
    activeContext: initial?.activeContext,
    modelProfiles: initial?.modelProfiles ? [...initial.modelProfiles] : [],
    modelFavorites: initial?.modelFavorites ? [...initial.modelFavorites] : [],
    conversations: initial?.conversations ? [...initial.conversations] : [],
    conversationsFilter: initial?.conversationsFilter ?? 'all',
    conversationsQuery: initial?.conversationsQuery ?? '',
    conversationsLater: initial?.conversationsLater,
    conversationsIndexing: initial?.conversationsIndexing ?? false,
    capabilities: initial?.capabilities ? [...initial.capabilities] : [],
    tasks: initial?.tasks ? [...initial.tasks] : [],
    activeConversationId: initial?.activeConversationId,
    draftPendingSync: initial?.draftPendingSync ?? false,
    draftUncertainSend: initial?.draftUncertainSend ?? false,
    messages: initial?.messages ? [...initial.messages] : [],
    messagesEarlier: initial?.messagesEarlier,
    loadingEarlier: initial?.loadingEarlier ?? false,
    firstVisibleMessageId: initial?.firstVisibleMessageId,
    pendingPlans: initial?.pendingPlans ? [...initial.pendingPlans] : [],
    streamingText: initial?.streamingText ?? '',
    liveActivities: initial?.liveActivities ? [...initial.liveActivities] : [],
    runError: initial?.runError,
    selectedProviderId: initial?.selectedProviderId ?? initial?.config?.defaultProvider,
    selectedModelId: initial?.selectedModelId ?? initial?.config?.defaultModel,
    oauth: initial?.oauth,
  };
}

function conversationBucket(conv: ConversationSummary): number {
  if (conv.status === 'awaiting_plan' || conv.status === 'awaiting_elevation') return 0;
  if (conv.status === 'running') return 1;
  if (conv.pinnedAt) return 2;
  return 3;
}

function sortConversations(items: readonly ConversationSummary[]): ConversationSummary[] {
  return [...items].sort((a, b) => {
    const ba = conversationBucket(a);
    const bb = conversationBucket(b);
    if (ba !== bb) return ba - bb;
    if (ba === 2 && a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
      return b.pinnedAt.localeCompare(a.pinnedAt);
    }
    const upd = b.updatedAt.localeCompare(a.updatedAt);
    if (upd !== 0) return upd;
    return Number(b.id) - Number(a.id);
  });
}

function upsertConversation(
  conversations: readonly ConversationSummary[],
  summary: ConversationSummary,
): ConversationSummary[] {
  const idx = conversations.findIndex((item) => item.id === summary.id);
  const next =
    idx === -1
      ? [...conversations, summary]
      : conversations.map((item, i) => (i === idx ? summary : item));
  return sortConversations(next);
}

function setConversationStatus(
  conversations: readonly ConversationSummary[],
  conversationId: string,
  status: ConversationStatus,
  updatedAt: string,
): ConversationSummary[] {
  const idx = conversations.findIndex((item) => item.id === conversationId);
  if (idx === -1) {
    return conversations as ConversationSummary[];
  }
  return conversations.map((item, i) =>
    i === idx ? { ...item, status, updatedAt } : item,
  );
}

// A submission and its Plan Check have separate task rows. Conversation
// navigation needs a single status, even when the running row arrives first.
function conversationTasks(tasks: readonly TaskSummary[]): TaskSummary[] {
  const priority = { awaiting_plan: 3, awaiting_elevation: 2, running: 1, idle: 0, error: 0 };
  const chats = new Map<string, TaskSummary>();
  for (const task of tasks) {
    const current = chats.get(task.conversationId);
    if (!current || priority[task.status] > priority[current.status]) {
      chats.set(task.conversationId, task);
    }
  }
  return [...chats.values()];
}

function upsertTaskStatus(
  tasks: readonly TaskSummary[],
  conversations: readonly ConversationSummary[],
  conversationId: string,
  status: ConversationStatus,
  updatedAt: string,
  options?: { activePlanId?: string; clearActivePlanId?: boolean; title?: string },
): TaskSummary[] {
  const idx = tasks.findIndex((task) => task.conversationId === conversationId);
  const convTitle =
    options?.title ??
    conversations.find((conv) => conv.id === conversationId)?.title ??
    conversationId;

  if (idx === -1) {
    if (status === 'idle') {
      return tasks as TaskSummary[];
    }
    const created: TaskSummary = {
      conversationId,
      title: convTitle,
      status,
      updatedAt,
      ...(options?.activePlanId !== undefined ? { activePlanId: options.activePlanId } : {}),
    };
    return [...tasks, created];
  }

  return tasks.map((task, i) => {
    if (i !== idx) {
      return task;
    }
    const nextPlanId = options?.clearActivePlanId
      ? undefined
      : options?.activePlanId !== undefined
        ? options.activePlanId
        : status === 'idle'
          ? undefined
          : task.activePlanId;
    const updated: TaskSummary = {
      conversationId: task.conversationId,
      title: options?.title ?? task.title,
      status,
      updatedAt,
      ...(nextPlanId !== undefined ? { activePlanId: nextPlanId } : {}),
    };
    return updated;
  });
}

function upsertActivity(
  activities: readonly ActivityItem[],
  activity: ActivityItem,
): ActivityItem[] {
  const idx = activities.findIndex((item) => item.id === activity.id);
  if (idx === -1) {
    return [...activities, activity];
  }
  return activities.map((item, i) => (i === idx ? activity : item));
}

function upsertPlan(
  plans: readonly PlanCheckPayload[],
  plan: PlanCheckPayload,
): PlanCheckPayload[] {
  const idx = plans.findIndex((item) => item.planId === plan.planId);
  if (idx === -1) {
    return [...plans, plan];
  }
  return plans.map((item, i) => (i === idx ? plan : item));
}

function upsertMessage(
  messages: readonly ConversationMessage[],
  message: ConversationMessage,
): ConversationMessage[] {
  const idx = messages.findIndex((item) => item.id === message.id);
  if (idx === -1) {
    return [...messages, message];
  }
  return messages.map((item, i) => (i === idx ? message : item));
}

function conversationStatusForPlanStatus(planStatus: PlanStatus): ConversationStatus | undefined {
  switch (planStatus) {
    case 'pending':
      return 'awaiting_plan';
    case 'awaiting_elevation':
      return 'awaiting_elevation';
    case 'running':
      return 'running';
    case 'failed':
    case 'interrupted':
      return 'error';
    case 'completed':
    case 'skipped':
      return 'running';
  }
}

function isTerminalPlanStatus(planStatus: PlanStatus): boolean {
  return (
    planStatus === 'completed' ||
    planStatus === 'failed' ||
    planStatus === 'skipped' ||
    planStatus === 'interrupted'
  );
}

function reduceEvent(state: WebAppState, event: TildeEvent): WebAppState {
  switch (event.type) {
    case 'run_started': {
      const isActive = event.conversationId === state.activeConversationId;
      const conversations = setConversationStatus(
        state.conversations,
        event.conversationId,
        'running',
        event.timestamp,
      );
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversationId,
        'running',
        event.timestamp,
      );
      if (!isActive) {
        return { ...state, conversations, tasks };
      }
      return {
        ...state,
        conversations,
        tasks,
        streamingText: '',
        liveActivities: [],
        runError: undefined,
      };
    }

    case 'text_delta': {
      if (event.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        streamingText: state.streamingText + event.delta,
      };
    }

    case 'activity_started': {
      if (event.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        liveActivities: upsertActivity(state.liveActivities, event.activity),
      };
    }

    case 'activity_output': {
      if (event.conversationId !== state.activeConversationId) {
        return state;
      }
      const idx = state.liveActivities.findIndex((item) => item.id === event.activityId);
      if (idx === -1) {
        return state;
      }
      return {
        ...state,
        liveActivities: state.liveActivities.map((item, i) =>
          i === idx ? { ...item, output: (item.output ?? '') + event.chunk } : item,
        ),
      };
    }

    case 'activity_completed': {
      if (event.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        liveActivities: upsertActivity(state.liveActivities, event.activity),
      };
    }

    case 'plan_pending': {
      const convStatus: ConversationStatus =
        event.plan.status === 'awaiting_elevation' ? 'awaiting_elevation' : 'awaiting_plan';
      const conversations = setConversationStatus(
        state.conversations,
        event.conversationId,
        convStatus,
        event.timestamp,
      );
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversationId,
        convStatus,
        event.timestamp,
        { activePlanId: event.plan.planId },
      );
      if (event.conversationId !== state.activeConversationId) {
        return { ...state, conversations, tasks };
      }
      return {
        ...state,
        conversations,
        tasks,
        pendingPlans: upsertPlan(state.pendingPlans, event.plan),
      };
    }

    case 'plan_updated': {
      const convStatus = conversationStatusForPlanStatus(event.plan.status);
      const terminal = isTerminalPlanStatus(event.plan.status);
      const conversations = convStatus
        ? setConversationStatus(state.conversations, event.conversationId, convStatus, event.timestamp)
        : state.conversations;
      const tasks = convStatus
        ? upsertTaskStatus(
            state.tasks,
            conversations,
            event.conversationId,
            convStatus,
            event.timestamp,
            terminal ? { clearActivePlanId: true } : { activePlanId: event.plan.planId },
          )
        : state.tasks;
      if (event.conversationId !== state.activeConversationId) {
        return { ...state, conversations, tasks };
      }
      return {
        ...state,
        conversations,
        tasks,
        pendingPlans: upsertPlan(state.pendingPlans, event.plan),
      };
    }

    case 'elevation_handoff': {
      const conversations = setConversationStatus(
        state.conversations,
        event.conversationId,
        'awaiting_elevation',
        event.timestamp,
      );
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversationId,
        'awaiting_elevation',
        event.timestamp,
        { activePlanId: event.handoff.planId },
      );
      return { ...state, conversations, tasks };
    }

    case 'run_completed': {
      const conversations = setConversationStatus(
        state.conversations,
        event.conversationId,
        'idle',
        event.timestamp,
      );
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversationId,
        'idle',
        event.timestamp,
        { clearActivePlanId: true },
      );
      if (event.conversationId !== state.activeConversationId) {
        return { ...state, conversations, tasks };
      }
      let nextMessages = state.messages;
      if (event.message) {
        const finalizedMessage =
          event.message.activities === undefined && state.liveActivities.length > 0
            ? { ...event.message, activities: state.liveActivities }
            : event.message;
        nextMessages = upsertMessage(state.messages, finalizedMessage);
      }
      return {
        ...state,
        conversations,
        tasks,
        messages: nextMessages,
        streamingText: '',
        liveActivities: [],
        runError: undefined,
      };
    }

    case 'run_failed': {
      const conversations = setConversationStatus(
        state.conversations,
        event.conversationId,
        'error',
        event.timestamp,
      );
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversationId,
        'error',
        event.timestamp,
      );
      if (event.conversationId !== state.activeConversationId) {
        return { ...state, conversations, tasks };
      }
      return {
        ...state,
        conversations,
        tasks,
        runError: event.error,
      };
    }

    case 'run_cancelled': {
      const conversations = setConversationStatus(
        state.conversations,
        event.conversationId,
        'idle',
        event.timestamp,
      );
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversationId,
        'idle',
        event.timestamp,
        { clearActivePlanId: true },
      );
      if (event.conversationId !== state.activeConversationId) {
        return { ...state, conversations, tasks };
      }
      return {
        ...state,
        conversations,
        tasks,
        streamingText: '',
        liveActivities: [],
      };
    }

    case 'conversation_updated': {
      const matchesFilter =
        state.conversationsFilter === 'archived'
          ? Boolean(event.conversation.archivedAt)
          : !event.conversation.archivedAt;
      const conversations = matchesFilter
        ? upsertConversation(state.conversations, event.conversation)
        : state.conversations.filter((c) => c.id !== event.conversation.id);
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        event.conversation.id,
        event.conversation.status,
        event.conversation.updatedAt,
        {
          title: event.conversation.title,
          ...(event.conversation.status === 'idle' ? { clearActivePlanId: true } : {}),
        },
      );
      const { id, providerId, modelId } = event.conversation;
      const selectionConfirmed = providerId === state.selectedProviderId && modelId === state.selectedModelId;
      if (id === state.activeConversationId && providerId && modelId &&
          (!state.modelOverride || selectionConfirmed)) {
        return {
          ...state, conversations, tasks, selectedProviderId: providerId,
          selectedModelId: modelId, modelOverride: false,
        };
      }
      return { ...state, conversations, tasks };
    }

    case 'oauth_completed': {
      return {
        ...state,
        oauth: {
          sessionId: event.sessionId,
          providerId: event.providerId,
          status: 'completed',
        },
      };
    }

    case 'oauth_failed': {
      return {
        ...state,
        oauth: {
          sessionId: event.sessionId,
          providerId: event.providerId,
          status: 'failed',
          error: event.error,
        },
      };
    }

    case 'memory_updated': {
      // Metadata-only event: do NOT advance state.memoryRevision while state.memory still holds old text.
      return state;
    }

    case 'context_updated': {
      if (event.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        activeContext: event.context,
      };
    }

    case 'draft_updated':
    case 'events_resync':
    case 'skill_offer':
    case 'schedule_updated': {
      return state;
    }
  }
}

export function reduceState(state: WebAppState, action: WebAction): WebAppState {
  switch (action.type) {
    case 'transport_status': {
      if (state.transportStatus === action.status && state.transportDetail === action.detail) {
        return state;
      }
      return {
        ...state,
        transportStatus: action.status,
        transportDetail: action.detail,
      };
    }

    case 'hydrate': {
      const snap = action.snapshot;
      const nextConfig = snap.config ?? state.config;
      const provider = (snap.providers ?? state.providers).find(p => p.providerId === nextConfig?.defaultProvider);
      const model = nextConfig?.defaultModel;
      const usable = provider?.configured && model &&
        (!provider.models?.length || provider.models.includes(model));
      const onboardingOpen = snap.config === undefined ? state.onboardingOpen :
        !usable && (!state.hydrated || state.onboardingOpen);
      return {
        ...state,
        hydrated: true,
        config: nextConfig,
        onboardingOpen,
        profile: snap.profile ?? state.profile,
        providers: snap.providers ? [...snap.providers] : state.providers,
        memory: snap.memory ?? state.memory,
        memoryRevision: snap.memoryRevision ?? state.memoryRevision,
        memoryObservedAt: snap.memoryObservedAt ?? state.memoryObservedAt,
        memoryOrigin: snap.memoryOrigin ?? state.memoryOrigin,
        memoryProfileConflicts:
          snap.memoryProfileConflicts !== undefined
            ? snap.memoryProfileConflicts
            : state.memoryProfileConflicts,
        modelProfiles: snap.modelProfiles ? [...snap.modelProfiles] : state.modelProfiles,
        modelFavorites: snap.modelFavorites ? [...snap.modelFavorites] : state.modelFavorites,
        conversations: snap.conversations
          ? sortConversations(snap.conversations)
          : state.conversations,
        tasks: snap.tasks ? conversationTasks(snap.tasks) : state.tasks,
        activeConversationId:
          snap.activeConversationId !== undefined
            ? snap.activeConversationId
            : state.activeConversationId,
        messages: snap.messages ? [...snap.messages] : state.messages,
        pendingPlans: snap.pendingPlans ? [...snap.pendingPlans] : state.pendingPlans,
        streamingText: '',
        liveActivities: [],
        runError: undefined,
        selectedProviderId: state.selectedProviderId ?? nextConfig?.defaultProvider,
        selectedModelId: state.selectedModelId ?? nextConfig?.defaultModel,
      };
    }

    case 'conversation_loaded': {
      const keepOverride = state.modelOverride && action.summary.id === state.activeConversationId &&
        (action.summary.providerId !== state.selectedProviderId || action.summary.modelId !== state.selectedModelId);
      const inCurrentFilter =
        state.conversationsFilter === 'archived'
          ? Boolean(action.summary.archivedAt)
          : !action.summary.archivedAt;
      const conversations = inCurrentFilter
        ? upsertConversation(state.conversations, action.summary)
        : state.conversations.filter((c) => c.id !== action.summary.id);
      const tasks = upsertTaskStatus(
        state.tasks,
        conversations,
        action.summary.id,
        action.summary.status,
        action.summary.updatedAt,
        { title: action.summary.title },
      );
      return {
        ...state,
        conversations,
        tasks,
        activeConversationId: action.summary.id,
        selectedProviderId: keepOverride ? state.selectedProviderId : action.summary.providerId ?? state.config?.defaultProvider,
        selectedModelId: keepOverride ? state.selectedModelId : action.summary.modelId ?? state.config?.defaultModel,
        modelOverride: !!keepOverride,
        messages: [...action.messages],
        messagesEarlier: action.earlier,
        loadingEarlier: false,
        firstVisibleMessageId: action.anchor ?? action.messages[0]?.id,
        pendingPlans: [...action.pendingPlans],
        streamingText: '',
        liveActivities: [],
        runError: undefined,
      };
    }

    case 'messages_prepended': {
      if (action.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        messages: mergeUniqueMessages(action.messages, state.messages),
        messagesEarlier: action.earlier,
        loadingEarlier: false,
        ...(action.anchor !== undefined ? { firstVisibleMessageId: action.anchor } : {}),
      };
    }

    case 'message_content_expanded': {
      if (action.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        messages: state.messages.map((msg) =>
          msg.id === action.messageId
            ? { ...msg, content: action.content, contentRef: undefined }
            : msg,
        ),
      };
    }

    case 'conversations_page_loaded': {
      const merged = action.append
        ? mergeUniqueMessages(state.conversations, action.items)
        : [...action.items];
      return {
        ...state,
        conversations: merged,
        conversationsFilter: action.filter,
        conversationsQuery: action.query,
        conversationsLater: action.later,
        conversationsIndexing: Boolean(action.indexing),
      };
    }

    case 'capabilities_set': {
      return {
        ...state,
        capabilities: [...action.capabilities],
      };
    }

    case 'loading_earlier_set': {
      if (state.loadingEarlier === action.loading) {
        return state;
      }
      return {
        ...state,
        loadingEarlier: action.loading,
      };
    }

    case 'draft_status_set': {
      if (
        state.draftPendingSync === action.pendingSync &&
        state.draftUncertainSend === action.uncertainSend
      ) {
        return state;
      }
      return {
        ...state,
        draftPendingSync: action.pendingSync,
        draftUncertainSend: action.uncertainSend,
      };
    }

    case 'conversation_selected': {
      if (state.activeConversationId === action.conversationId) {
        return state;
      }
      return {
        ...state,
        activeConversationId: action.conversationId,
        activeContext: undefined,
        selectedProviderId: undefined,
        selectedModelId: undefined,
        modelOverride: false,
        messages: [],
        messagesEarlier: undefined,
        loadingEarlier: false,
        firstVisibleMessageId: undefined,
        pendingPlans: [],
        streamingText: '',
        liveActivities: [],
        runError: undefined,
      };
    }

    case 'message_appended': {
      if (action.message.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        messages: upsertMessage(state.messages, action.message),
      };
    }

    case 'run_error_set': {
      if (action.conversationId !== undefined && action.conversationId !== state.activeConversationId) {
        return state;
      }
      if (state.runError === action.error) {
        return state;
      }
      return {
        ...state,
        runError: action.error,
      };
    }

    case 'config_updated': {
      return {
        ...state,
        config: action.config,
        onboardingOpen: !action.config.defaultProvider,
        selectedProviderId: state.activeConversationId ? state.selectedProviderId : action.config.defaultProvider,
        selectedModelId: state.activeConversationId ? state.selectedModelId : action.config.defaultModel,
      };
    }

    case 'profile_updated': {
      return { ...state, profile: action.profile };
    }

    case 'providers_updated': {
      return { ...state, providers: [...action.providers] };
    }

    case 'memory_updated': {
      return {
        ...state,
        memory: action.content,
        ...(action.revision !== undefined ? { memoryRevision: action.revision } : {}),
        ...(action.observedAt !== undefined ? { memoryObservedAt: action.observedAt } : {}),
        ...(action.origin !== undefined ? { memoryOrigin: action.origin } : {}),
        ...(action.profileConflicts !== undefined
          ? { memoryProfileConflicts: action.profileConflicts }
          : {}),
      };
    }

    case 'context_loaded': {
      if (action.context && action.context.conversationId !== state.activeConversationId) {
        return state;
      }
      return {
        ...state,
        activeContext: action.context,
      };
    }

    case 'models_meta_updated': {
      return {
        ...state,
        ...(action.profiles !== undefined ? { modelProfiles: [...action.profiles] } : {}),
        ...(action.favorites !== undefined ? { modelFavorites: [...action.favorites] } : {}),
      };
    }

    case 'model_selected': {
      return {
        ...state,
        modelOverride: true,
        selectedProviderId: action.providerId,
        selectedModelId: action.modelId,
      };
    }

    case 'rail_set': {
      if (state.railOpen === action.open) {
        return state;
      }
      return { ...state, railOpen: action.open };
    }

    case 'rail_toggle': {
      return { ...state, railOpen: !state.railOpen };
    }

    case 'settings_set': {
      if (state.settingsOpen === action.open) {
        return state;
      }
      return { ...state, settingsOpen: action.open };
    }

    case 'settings_toggle': {
      return { ...state, settingsOpen: !state.settingsOpen };
    }

    case 'onboarding_set': {
      if (state.onboardingOpen === action.open) {
        return state;
      }
      return { ...state, onboardingOpen: action.open };
    }

    case 'theme_set': {
      if (state.theme === action.theme) {
        return state;
      }
      return { ...state, theme: action.theme };
    }

    case 'oauth_started': {
      return {
        ...state,
        oauth: {
          sessionId: action.sessionId,
          providerId: action.providerId,
          status: 'pending',
        },
      };
    }

    case 'oauth_cleared': {
      if (state.oauth === undefined) {
        return state;
      }
      return { ...state, oauth: undefined };
    }

    case 'event': {
      return reduceEvent(state, action.event);
    }
  }
}

export function createAppStore(initial?: Partial<WebAppState>): AppStore {
  let state = createDefaultState(initial);
  const listeners = new Set<(next: WebAppState, prev: WebAppState, action: WebAction) => void>();

  return {
    getState(): WebAppState {
      return state;
    },

    dispatch(action: WebAction): WebAppState {
      const prev = state;
      const next = reduceState(prev, action);
      if (next === prev) {
        return state;
      }
      state = next;
      for (const listener of [...listeners]) {
        listener(next, prev, action);
      }
      return next;
    },

    subscribe(
      listener: (next: WebAppState, prev: WebAppState, action: WebAction) => void,
    ): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
