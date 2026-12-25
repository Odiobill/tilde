import { INLINE_PREVIEW_BYTES, INLINE_TEXT_MAX_BYTES, truncateUtf8Preview } from '@tilde/core';
import type { DaemonEvent, Stamp, TildeEvent } from '@tilde/protocol';

const DEFAULT_MAX_BUFFER_EVENTS = 512;

interface BufferedEvent {
  sequence: number;
  event: DaemonEvent;
}

interface StreamState {
  sequence: number;
  buffer: BufferedEvent[];
  subscribers: Set<(event: TildeEvent) => void>;
}

export interface EventBrokerOptions {
  epoch: string;
  maxBufferEvents?: number;
}

export interface SubscribeEventsOptions {
  conversationId?: string;
  since?: Stamp;
  onEvent: (event: TildeEvent) => void;
}

export interface SubscribeEventsResult {
  stamp: Stamp;
  resyncRequired?: boolean;
  resyncReason?: 'gap' | 'overflow' | 'epoch';
  unsubscribe: () => void;
}

export interface EventBroker {
  readonly epoch: string;
  currentStamp(conversationId?: string): Stamp;
  publish(event: DaemonEvent): void;
  subscribe(options: SubscribeEventsOptions): SubscribeEventsResult;
}

function eventConversationId(event: DaemonEvent): string | undefined {
  if (event.type === 'conversation_updated') {
    return event.conversation.id;
  }
  if (event.type === 'memory_updated') {
    return event.sourceConversationId;
  }
  if (event.type === 'schedule_updated') {
    return `schedule:${event.scheduleId}`;
  }
  return event.conversationId;
}

function exceedsLiveBound(text: string): boolean {
  if (Buffer.byteLength(text, 'utf8') > INLINE_TEXT_MAX_BYTES) {
    return true;
  }
  return Buffer.byteLength(JSON.stringify(text), 'utf8') > INLINE_TEXT_MAX_BYTES * 2;
}

function boundLiveString(text: string, maxRaw = INLINE_PREVIEW_BYTES): string {
  if (!exceedsLiveBound(text) && Buffer.byteLength(text, 'utf8') <= maxRaw) {
    return text;
  }
  return truncateUtf8Preview(text, maxRaw, maxRaw * 2);
}

const MAX_LIVE_PLAN_STEPS = 50;
const LIVE_PLAN_STEP_FIELD_BYTES = 2048;

function boundPlanForLiveEvent(
  plan: Extract<DaemonEvent, { type: 'plan_pending' | 'plan_updated' }>['plan'],
): Extract<DaemonEvent, { type: 'plan_pending' | 'plan_updated' }>['plan'] {
  let changed = false;
  let outputTail = plan.outputTail;
  if (outputTail && exceedsLiveBound(outputTail)) {
    outputTail = truncateUtf8Preview(outputTail, INLINE_PREVIEW_BYTES, INLINE_PREVIEW_BYTES * 2);
    changed = true;
  }
  let summary = plan.summary;
  if (exceedsLiveBound(summary)) {
    summary = boundLiveString(summary, LIVE_PLAN_STEP_FIELD_BYTES);
    changed = true;
  }
  let error = plan.error;
  if (error && exceedsLiveBound(error)) {
    error = boundLiveString(error, LIVE_PLAN_STEP_FIELD_BYTES);
    changed = true;
  }
  const sourceSteps =
    plan.steps.length > MAX_LIVE_PLAN_STEPS
      ? ((changed = true), plan.steps.slice(0, MAX_LIVE_PLAN_STEPS))
      : plan.steps;
  const boundedSteps = sourceSteps.map((step) => {
    if (step.kind === 'shell') {
      if (Buffer.byteLength(step.command, 'utf8') > LIVE_PLAN_STEP_FIELD_BYTES || exceedsLiveBound(step.command)) {
        changed = true;
        return { ...step, command: boundLiveString(step.command, LIVE_PLAN_STEP_FIELD_BYTES) };
      }
      return step;
    }
    if (step.kind === 'write_file') {
      if (Buffer.byteLength(step.content, 'utf8') > LIVE_PLAN_STEP_FIELD_BYTES || exceedsLiveBound(step.content)) {
        changed = true;
        return { ...step, content: boundLiveString(step.content, LIVE_PLAN_STEP_FIELD_BYTES) };
      }
      return step;
    }
    if (step.kind === 'edit_file') {
      const oldOver =
        Buffer.byteLength(step.oldText, 'utf8') > LIVE_PLAN_STEP_FIELD_BYTES || exceedsLiveBound(step.oldText);
      const newOver =
        Buffer.byteLength(step.newText, 'utf8') > LIVE_PLAN_STEP_FIELD_BYTES || exceedsLiveBound(step.newText);
      if (oldOver || newOver) {
        changed = true;
        return {
          ...step,
          oldText: oldOver ? boundLiveString(step.oldText, LIVE_PLAN_STEP_FIELD_BYTES) : step.oldText,
          newText: newOver ? boundLiveString(step.newText, LIVE_PLAN_STEP_FIELD_BYTES) : step.newText,
        };
      }
      return step;
    }
    return step;
  });

  if (!changed) {
    return plan;
  }
  return {
    ...plan,
    summary,
    ...(outputTail !== undefined ? { outputTail } : {}),
    ...(error !== undefined ? { error } : {}),
    steps: boundedSteps,
  };
}

function boundEventContent(event: DaemonEvent): DaemonEvent {
  if (event.type === 'text_delta') {
    if (exceedsLiveBound(event.delta)) {
      return {
        ...event,
        delta: truncateUtf8Preview(event.delta, INLINE_PREVIEW_BYTES, INLINE_PREVIEW_BYTES * 2),
      };
    }
    return event;
  }
  if (event.type === 'activity_output') {
    if (exceedsLiveBound(event.chunk)) {
      return {
        ...event,
        chunk: truncateUtf8Preview(event.chunk, INLINE_PREVIEW_BYTES, INLINE_PREVIEW_BYTES * 2),
      };
    }
    return event;
  }
  if (event.type === 'activity_completed' && event.activity.output) {
    if (exceedsLiveBound(event.activity.output)) {
      return {
        ...event,
        activity: {
          ...event.activity,
          output: truncateUtf8Preview(
            event.activity.output,
            INLINE_PREVIEW_BYTES,
            INLINE_PREVIEW_BYTES * 2,
          ),
        },
      };
    }
    return event;
  }
  if (event.type === 'run_completed' && event.message) {
    if (exceedsLiveBound(event.message.content)) {
      return {
        ...event,
        message: {
          ...event.message,
          content: truncateUtf8Preview(
            event.message.content,
            INLINE_PREVIEW_BYTES,
            INLINE_PREVIEW_BYTES * 2,
          ),
        },
      };
    }
    return event;
  }
  if (event.type === 'plan_pending' || event.type === 'plan_updated') {
    const boundedPlan = boundPlanForLiveEvent(event.plan);
    if (boundedPlan !== event.plan) {
      return {
        ...event,
        plan: boundedPlan,
      };
    }
    return event;
  }
  return event;
}

/**
 * Sequences visible daemon events with per-stream contiguous watermarks so filtered
 * subscriptions and connection-private OAuth events never create false sequence gaps.
 */
export function createEventBroker(options: EventBrokerOptions): EventBroker {
  const { epoch } = options;
  const maxBufferEvents = Math.max(16, options.maxBufferEvents ?? DEFAULT_MAX_BUFFER_EVENTS);

  const globalStream: StreamState = {
    sequence: 0,
    buffer: [],
    subscribers: new Set(),
  };
  const convStreams = new Map<string, StreamState>();

  const getOrCreateConvStream = (conversationId: string): StreamState => {
    let stream = convStreams.get(conversationId);
    if (!stream) {
      stream = { sequence: 0, buffer: [], subscribers: new Set() };
      convStreams.set(conversationId, stream);
    }
    return stream;
  };

  const appendToStream = (stream: StreamState, baseEvent: DaemonEvent, streamKey: string): void => {
    stream.sequence += 1;
    const seq = stream.sequence;
    const stamped: DaemonEvent = {
      ...baseEvent,
      stamp: { epoch, sequence: seq },
      eventId: `${epoch}:${streamKey}:${seq}`,
    };
    stream.buffer.push({ sequence: seq, event: stamped });
    if (stream.buffer.length > maxBufferEvents) {
      stream.buffer.splice(0, stream.buffer.length - maxBufferEvents);
    }
    for (const listener of stream.subscribers) {
      try {
        listener(stamped);
      } catch {
        // Isolate misbehaving subscriber callbacks.
      }
    }
  };

  return {
    epoch,

    currentStamp(conversationId?: string): Stamp {
      if (conversationId !== undefined) {
        const stream = convStreams.get(conversationId);
        return { epoch, sequence: stream?.sequence ?? 0 };
      }
      return { epoch, sequence: globalStream.sequence };
    },

    publish(event: DaemonEvent): void {
      const bounded = boundEventContent(event);
      appendToStream(globalStream, bounded, 'global');
      const convId = eventConversationId(bounded);
      if (convId !== undefined) {
        appendToStream(getOrCreateConvStream(convId), bounded, `c${convId}`);
      }
    },

    subscribe(subOpts: SubscribeEventsOptions): SubscribeEventsResult {
      const stream =
        subOpts.conversationId !== undefined
          ? getOrCreateConvStream(subOpts.conversationId)
          : globalStream;

      const currentStamp: Stamp = { epoch, sequence: stream.sequence };
      let resyncRequired = false;
      let resyncReason: 'gap' | 'overflow' | 'epoch' | undefined;
      let replay: BufferedEvent[] = [];

      if (subOpts.since !== undefined) {
        if (subOpts.since.epoch !== epoch) {
          resyncRequired = true;
          resyncReason = 'epoch';
        } else if (subOpts.since.sequence > stream.sequence) {
          resyncRequired = true;
          resyncReason = 'gap';
        } else if (subOpts.since.sequence < stream.sequence) {
          const oldestBuffered = stream.buffer[0]?.sequence ?? stream.sequence + 1;
          if (subOpts.since.sequence < oldestBuffered - 1) {
            resyncRequired = true;
            resyncReason = 'overflow';
          } else {
            replay = stream.buffer.filter((entry) => entry.sequence > subOpts.since!.sequence);
          }
        }
      }

      stream.subscribers.add(subOpts.onEvent);

      if (resyncRequired && resyncReason) {
        subOpts.onEvent({
          type: 'events_resync',
          reason: resyncReason,
          stamp: currentStamp,
          timestamp: new Date().toISOString(),
        });
      } else if (replay.length > 0) {
        for (const entry of replay) {
          subOpts.onEvent(entry.event);
        }
      }

      return {
        stamp: currentStamp,
        ...(resyncRequired ? { resyncRequired: true, resyncReason } : {}),
        unsubscribe: () => {
          stream.subscribers.delete(subOpts.onEvent);
        },
      };
    },
  };
}
