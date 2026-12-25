import type {
  ActivityItem,
  ContentRef,
  ConversationMessage,
  ConversationSummary,
  PlanCheckPayload,
  TildeEvent,
} from '@tilde/protocol';
import { mergeUniqueMessages } from '../pages.js';

export const MAX_ACTIVITY_OUTPUT_CHARS = 65_536;

export interface ActivityState extends ActivityItem {
  liveOutput: string;
}

export type TuiMessage = ConversationMessage & { contentRef?: ContentRef };

export interface ConversationState {
  summary: ConversationSummary;
  messages: TuiMessage[];
  earlierCursor?: string;
  firstVisibleMessageId?: string;
  streamingText: string;
  activities: Map<string, ActivityState>;
  plans: Map<string, PlanCheckPayload>;
  running: boolean;
  lastError?: string;
}

function clampTail(output: string): string {
  return output.length > MAX_ACTIVITY_OUTPUT_CHARS
    ? output.slice(-MAX_ACTIVITY_OUTPUT_CHARS)
    : output;
}

export function initConversationState(snapshot: {
  summary: ConversationSummary;
  messages: TuiMessage[];
  pendingPlans: PlanCheckPayload[];
  earlierCursor?: string;
  firstVisibleMessageId?: string;
}): ConversationState {
  return {
    summary: snapshot.summary,
    messages: [...snapshot.messages],
    ...(snapshot.earlierCursor !== undefined ? { earlierCursor: snapshot.earlierCursor } : {}),
    ...(snapshot.firstVisibleMessageId !== undefined
      ? { firstVisibleMessageId: snapshot.firstVisibleMessageId }
      : snapshot.messages[0]
        ? { firstVisibleMessageId: snapshot.messages[0].id }
        : {}),
    streamingText: '',
    activities: new Map(),
    plans: new Map(snapshot.pendingPlans.map((plan) => [plan.planId, plan])),
    running: snapshot.summary.status === 'running',
  };
}

export function prependConversationMessages(
  state: ConversationState,
  earlierMessages: readonly TuiMessage[],
  earlierCursor?: string,
): ConversationState {
  return {
    ...state,
    messages: mergeUniqueMessages(earlierMessages, state.messages),
    earlierCursor,
  };
}

export function reduceEvent(
  state: ConversationState,
  event: TildeEvent,
): ConversationState {
  if (
    event.type === 'oauth_completed' ||
    event.type === 'oauth_failed' ||
    event.type === 'events_resync' ||
    event.type === 'memory_updated' ||
    event.type === 'schedule_updated'
  ) {
    return state;
  }

  if (event.type === 'context_updated') {
    if (event.conversationId !== state.summary.id) {
      return state;
    }
    return {
      ...state,
      summary: {
        ...state.summary,
        contextRevision: event.context.revision,
        providerId: event.context.destination.providerId || state.summary.providerId,
        modelId: event.context.destination.modelId || state.summary.modelId,
      },
    };
  }

  if (event.type === 'conversation_updated') {
    if (event.conversation.id !== state.summary.id) {
      return state;
    }
    return {
      ...state,
      summary: event.conversation,
    };
  }

  if (event.conversationId !== state.summary.id) {
    return state;
  }

  switch (event.type) {
    case 'run_started':
      return {
        ...state,
        running: true,
        streamingText: '',
        lastError: undefined,
      };
    case 'text_delta':
      return {
        ...state,
        streamingText: state.streamingText + event.delta,
      };
    case 'activity_started': {
      const activities = new Map(state.activities);
      const existing = activities.get(event.activity.id);
      const liveOutput = clampTail(existing?.liveOutput ?? event.activity.output ?? '');
      activities.set(event.activity.id, {
        ...event.activity,
        liveOutput,
      });
      return {
        ...state,
        activities,
      };
    }
    case 'activity_output': {
      const existing = state.activities.get(event.activityId);
      if (!existing) {
        return state;
      }
      const activities = new Map(state.activities);
      activities.set(event.activityId, {
        ...existing,
        liveOutput: clampTail(existing.liveOutput + event.chunk),
      });
      return {
        ...state,
        activities,
      };
    }
    case 'activity_completed': {
      const activities = new Map(state.activities);
      const existing = activities.get(event.activity.id);
      const mergedOutput = existing?.liveOutput
        ? existing.liveOutput
        : (event.activity.output ?? '');
      activities.set(event.activity.id, {
        ...event.activity,
        liveOutput: clampTail(mergedOutput),
      });
      return {
        ...state,
        activities,
      };
    }
    case 'plan_pending':
    case 'plan_updated': {
      const plans = new Map(state.plans);
      plans.set(event.plan.planId, event.plan);
      return {
        ...state,
        plans,
      };
    }
    case 'run_completed':
      return {
        ...state,
        messages: event.message ? [...state.messages, event.message] : state.messages,
        streamingText: '',
        running: false,
      };
    case 'run_failed':
      return {
        ...state,
        running: false,
        lastError: event.error,
      };
    case 'run_cancelled':
      return {
        ...state,
        running: false,
      };
    case 'draft_updated':
    case 'elevation_handoff':
    case 'skill_offer':
      return state;
  }
}
