import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ActivityItem,
  ConversationMessage,
  ConversationSummary,
  PlanCheckPayload,
  TildeEvent,
} from '@tilde/protocol';
import {
  initConversationState,
  MAX_ACTIVITY_OUTPUT_CHARS,
  reduceEvent,
} from './state.js';

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      deepFreeze(k);
      deepFreeze(v);
    }
    return Object.freeze(value);
  }
  if (value instanceof Set) {
    for (const v of value.values()) {
      deepFreeze(v);
    }
    return Object.freeze(value);
  }
  for (const key of Reflect.ownKeys(value)) {
    const child = (value as Record<PropertyKey, unknown>)[key];
    deepFreeze(child);
  }
  return Object.freeze(value);
}

function makeSummary(overrides?: Partial<ConversationSummary>): ConversationSummary {
  return {
    id: '1',
    title: 'Fix nginx',
    status: 'idle',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:00:00.000Z',
    ...overrides,
  };
}

function makeActivity(overrides?: Partial<ActivityItem>): ActivityItem {
  return {
    id: 'act-1',
    conversationId: '1',
    kind: 'shell',
    name: 'shell_run',
    title: 'nginx -t',
    status: 'running',
    startedAt: '2026-12-18T12:00:01.000Z',
    ...overrides,
  };
}

function makePlan(overrides?: Partial<PlanCheckPayload>): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: '1',
    summary: 'Reload nginx',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'systemctl reload nginx' }],
    status: 'pending',
    createdAt: '2026-12-18T12:00:02.000Z',
    updatedAt: '2026-12-18T12:00:02.000Z',
    ...overrides,
  };
}

describe('conversation event reducer', () => {
  it('initializes state from snapshot with pending plans and running flag', () => {
    const summary = makeSummary({ status: 'running' });
    const message: ConversationMessage = {
      id: 'm-1',
      conversationId: '1',
      role: 'user',
      content: 'Check nginx',
      createdAt: '2026-12-18T12:00:00.000Z',
    };
    const plan = makePlan();

    const state = initConversationState({
      summary,
      messages: [message],
      pendingPlans: [plan],
    });

    assert.equal(state.summary, summary);
    assert.deepEqual(state.messages, [message]);
    assert.equal(state.streamingText, '');
    assert.equal(state.running, true);
    assert.equal(state.activities.size, 0);
    assert.equal(state.plans.get('plan-1'), plan);
    assert.equal(state.lastError, undefined);
  });

  it('reduces a full event sequence without mutating frozen inputs', () => {
    const initial = deepFreeze(
      initConversationState({
        summary: makeSummary(),
        messages: [],
        pendingPlans: [],
      }),
    );

    const finalMessage: ConversationMessage = {
      id: 'm-2',
      conversationId: '1',
      role: 'assistant',
      content: 'Hello world',
      createdAt: '2026-12-18T12:00:05.000Z',
    };

    const events: TildeEvent[] = [
      {
        type: 'run_started',
        conversationId: '1',
        submissionId: 'sub-1',
        timestamp: '2026-12-18T12:00:00.500Z',
      },
      {
        type: 'text_delta',
        conversationId: '1',
        submissionId: 'sub-1',
        delta: 'Hello ',
        timestamp: '2026-12-18T12:00:01.000Z',
      },
      {
        type: 'text_delta',
        conversationId: '1',
        submissionId: 'sub-1',
        delta: 'world',
        timestamp: '2026-12-18T12:00:01.100Z',
      },
      {
        type: 'activity_started',
        conversationId: '1',
        activity: makeActivity(),
        timestamp: '2026-12-18T12:00:01.200Z',
      },
      {
        type: 'activity_output',
        conversationId: '1',
        activityId: 'act-1',
        stream: 'stdout',
        chunk: 'line 1\n',
        timestamp: '2026-12-18T12:00:01.300Z',
      },
      {
        type: 'activity_output',
        conversationId: '1',
        activityId: 'act-1',
        stream: 'stdout',
        chunk: 'line 2\n',
        timestamp: '2026-12-18T12:00:01.400Z',
      },
      {
        type: 'activity_output',
        conversationId: '1',
        activityId: 'act-1',
        stream: 'stderr',
        chunk: 'line 3\n',
        timestamp: '2026-12-18T12:00:01.500Z',
      },
      {
        type: 'activity_completed',
        conversationId: '1',
        activity: makeActivity({
          status: 'completed',
          exitCode: 0,
          completedAt: '2026-12-18T12:00:01.600Z',
        }),
        timestamp: '2026-12-18T12:00:01.600Z',
      },
      {
        type: 'plan_pending',
        conversationId: '1',
        plan: makePlan(),
        timestamp: '2026-12-18T12:00:02.000Z',
      },
      {
        type: 'run_completed',
        conversationId: '1',
        submissionId: 'sub-1',
        message: finalMessage,
        timestamp: '2026-12-18T12:00:05.000Z',
      },
    ];

    let state = initial;
    for (const event of events) {
      const next = reduceEvent(state, event);
      state = deepFreeze(next);
    }

    assert.equal(state.running, false);
    assert.equal(state.streamingText, '');
    assert.deepEqual(state.messages, [finalMessage]);
    const act = state.activities.get('act-1');
    assert.ok(act);
    assert.equal(act.status, 'completed');
    assert.equal(act.exitCode, 0);
    assert.equal(act.liveOutput, 'line 1\nline 2\nline 3\n');
    assert.equal(state.plans.get('plan-1')?.status, 'pending');
  });

  it('ignores events for other conversations and ConnectionEvents with === identity', () => {
    const state = deepFreeze(
      initConversationState({
        summary: makeSummary({ id: '1' }),
        messages: [],
        pendingPlans: [],
      }),
    );

    const ignored: TildeEvent[] = [
      {
        type: 'run_started',
        conversationId: '99',
        submissionId: 'sub-99',
        timestamp: '2026-12-18T12:00:00.000Z',
      },
      {
        type: 'text_delta',
        conversationId: '99',
        delta: 'nope',
        timestamp: '2026-12-18T12:00:00.000Z',
      },
      {
        type: 'conversation_updated',
        conversation: makeSummary({ id: '99', title: 'Other' }),
        timestamp: '2026-12-18T12:00:00.000Z',
      },
      {
        type: 'oauth_completed',
        sessionId: 'sess-1',
        providerId: 'openai',
        timestamp: '2026-12-18T12:00:00.000Z',
      },
      {
        type: 'oauth_failed',
        sessionId: 'sess-1',
        providerId: 'openai',
        error: 'denied',
        timestamp: '2026-12-18T12:00:00.000Z',
      },
    ];

    for (const event of ignored) {
      assert.equal(reduceEvent(state, event), state);
    }
  });

  it('keeps exactly the last MAX_ACTIVITY_OUTPUT_CHARS characters of activity output', () => {
    assert.equal(MAX_ACTIVITY_OUTPUT_CHARS, 65_536);

    let state = initConversationState({
      summary: makeSummary(),
      messages: [],
      pendingPlans: [],
    });

    state = reduceEvent(state, {
      type: 'activity_started',
      conversationId: '1',
      activity: makeActivity(),
      timestamp: '2026-12-18T12:00:01.000Z',
    });

    const chunkA = 'A'.repeat(40_000);
    const chunkB = 'B'.repeat(40_000);
    const chunkC = 'C'.repeat(20_000);
    const full = chunkA + chunkB + chunkC;
    assert.equal(full.length, 100_000);

    for (const chunk of [chunkA, chunkB, chunkC]) {
      state = reduceEvent(state, {
        type: 'activity_output',
        conversationId: '1',
        activityId: 'act-1',
        chunk,
        timestamp: '2026-12-18T12:00:02.000Z',
      });
    }

    const output = state.activities.get('act-1')?.liveOutput;
    assert.ok(output !== undefined);
    assert.equal(output.length, MAX_ACTIVITY_OUTPUT_CHARS);
    assert.equal(output, full.slice(-MAX_ACTIVITY_OUTPUT_CHARS));
  });

  it('handles plan_updated, run_failed, conversation_updated, and run_started error clearing', () => {
    let state = initConversationState({
      summary: makeSummary(),
      messages: [],
      pendingPlans: [makePlan()],
    });

    const updatedPlan = makePlan({ status: 'completed', exitCode: 0 });
    state = reduceEvent(state, {
      type: 'plan_updated',
      conversationId: '1',
      plan: updatedPlan,
      timestamp: '2026-12-18T12:00:03.000Z',
    });
    assert.equal(state.plans.get('plan-1')?.status, 'completed');

    state = reduceEvent(state, {
      type: 'run_failed',
      conversationId: '1',
      error: 'Provider timeout',
      timestamp: '2026-12-18T12:00:04.000Z',
    });
    assert.equal(state.lastError, 'Provider timeout');
    assert.equal(state.running, false);

    const updatedSummary = makeSummary({ title: 'Updated title', status: 'error' });
    state = reduceEvent(state, {
      type: 'conversation_updated',
      conversation: updatedSummary,
      timestamp: '2026-12-18T12:00:05.000Z',
    });
    assert.deepEqual(state.summary, updatedSummary);

    state = reduceEvent(state, {
      type: 'run_started',
      conversationId: '1',
      submissionId: 'sub-2',
      timestamp: '2026-12-18T12:00:06.000Z',
    });
    assert.equal(state.running, true);
    assert.equal(state.streamingText, '');
    assert.equal(state.lastError, undefined);
  });

  it('does not throw or mutate Map/array inputs when deep-frozen on every event type', () => {
    const initial = deepFreeze(
      initConversationState({
        summary: makeSummary(),
        messages: [
          {
            id: 'm-0',
            conversationId: '1',
            role: 'user',
            content: 'hi',
            createdAt: '2026-12-18T12:00:00.000Z',
          },
        ],
        pendingPlans: [makePlan()],
      }),
    );

    const withActivity = deepFreeze(
      reduceEvent(initial, {
        type: 'activity_started',
        conversationId: '1',
        activity: makeActivity(),
        timestamp: '2026-12-18T12:00:01.000Z',
      }),
    );

    const afterOutput = reduceEvent(withActivity, {
      type: 'activity_output',
      conversationId: '1',
      activityId: 'act-1',
      chunk: 'ok\n',
      timestamp: '2026-12-18T12:00:02.000Z',
    });

    assert.equal(withActivity.activities.get('act-1')?.liveOutput, '');
    assert.equal(afterOutput.activities.get('act-1')?.liveOutput, 'ok\n');
    assert.notEqual(afterOutput.activities, withActivity.activities);
  });
});
