import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ActivityItem,
  ConversationMessage,
  ConversationSummary,
  PlanCheckPayload,
  TildeConfig,
} from '@tilde/protocol';
import { createAppStore, reduceState } from '../client/state.js';

function makeSummary(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 'conv-1',
    title: 'Fix audio',
    status: 'idle',
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makePlan(overrides: Partial<PlanCheckPayload> = {}): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: 'conv-1',
    summary: 'Restart pipewire',
    requiresRoot: false,
    steps: [{ kind: 'shell', command: 'systemctl --user restart pipewire' }],
    status: 'pending',
    createdAt: '2026-12-19T00:01:00.000Z',
    updatedAt: '2026-12-19T00:01:00.000Z',
    ...overrides,
  };
}

function makeActivity(overrides: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: 'act-1',
    conversationId: 'conv-1',
    kind: 'shell',
    name: 'shell',
    title: 'Check audio sinks',
    status: 'running',
    output: '',
    startedAt: '2026-12-19T00:01:00.000Z',
    ...overrides,
  };
}

describe('state store', () => {
  it('keeps one summary per chat and prioritizes approval over the running submission', () => {
    const running = {
      conversationId: '1', title: 'Updates', status: 'running' as const, updatedAt: '2026-12-24T11:00:00Z',
    };
    const plan = { ...running, status: 'awaiting_plan' as const, activePlanId: 'p1' };
    const other = { ...running, conversationId: '2' };
    for (const tasks of [[plan, running, other], [running, plan, other]]) {
      const store = createAppStore();
      store.dispatch({ type: 'hydrate', snapshot: { tasks } });
      assert.deepEqual(store.getState().tasks, [plan, other]);
    }
  });

  it('reduces streaming text deltas, activity output chunks, plan_pending/plan_updated, and conversation_updated without mutating previous state', () => {
    const store = createAppStore({
      activeConversationId: 'conv-1',
      conversations: [makeSummary()],
      tasks: [{ conversationId: 'conv-1', title: 'Fix audio', status: 'idle', updatedAt: '2026-12-19T00:00:00.000Z' }],
    });

    const initial = store.getState();
    assert.equal(initial.railOpen, false);

    store.dispatch({
      type: 'event',
      event: {
        type: 'run_started',
        conversationId: 'conv-1',
        submissionId: 'sub-1',
        timestamp: '2026-12-19T00:01:00.000Z',
      },
    });
    const afterStart = store.getState();
    assert.equal(afterStart.tasks[0]!.status, 'running');
    assert.equal(initial.tasks[0]!.status, 'idle');

    store.dispatch({
      type: 'event',
      event: {
        type: 'text_delta',
        conversationId: 'conv-1',
        delta: 'Checking ',
        timestamp: '2026-12-19T00:01:01.000Z',
      },
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'text_delta',
        conversationId: 'conv-1',
        delta: 'PipeWire...',
        timestamp: '2026-12-19T00:01:02.000Z',
      },
    });
    assert.equal(store.getState().streamingText, 'Checking PipeWire...');
    assert.equal(afterStart.streamingText, '');

    store.dispatch({
      type: 'event',
      event: {
        type: 'activity_started',
        conversationId: 'conv-1',
        activity: makeActivity(),
        timestamp: '2026-12-19T00:01:03.000Z',
      },
    });
    const afterActStart = store.getState();
    store.dispatch({
      type: 'event',
      event: {
        type: 'activity_output',
        conversationId: 'conv-1',
        activityId: 'act-1',
        chunk: 'line 1\n',
        timestamp: '2026-12-19T00:01:04.000Z',
      },
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'activity_output',
        conversationId: 'conv-1',
        activityId: 'act-1',
        chunk: 'line 2\n',
        timestamp: '2026-12-19T00:01:05.000Z',
      },
    });
    assert.equal(afterActStart.liveActivities[0]!.output, '');
    assert.equal(store.getState().liveActivities[0]!.output, 'line 1\nline 2\n');

    store.dispatch({
      type: 'event',
      event: {
        type: 'activity_completed',
        conversationId: 'conv-1',
        activity: makeActivity({ status: 'completed', output: 'line 1\nline 2\n', exitCode: 0 }),
        timestamp: '2026-12-19T00:01:06.000Z',
      },
    });
    assert.equal(store.getState().liveActivities[0]!.status, 'completed');

    const pendingPlan = makePlan();
    store.dispatch({
      type: 'event',
      event: {
        type: 'plan_pending',
        conversationId: 'conv-1',
        plan: pendingPlan,
        timestamp: '2026-12-19T00:01:07.000Z',
      },
    });
    assert.equal(store.getState().pendingPlans.length, 1);
    assert.equal(store.getState().pendingPlans[0]!.status, 'pending');
    assert.equal(store.getState().tasks[0]!.status, 'awaiting_plan');

    const runningPlan = makePlan({ status: 'running', decision: 'proceed' });
    store.dispatch({
      type: 'event',
      event: {
        type: 'plan_updated',
        conversationId: 'conv-1',
        plan: runningPlan,
        timestamp: '2026-12-19T00:01:08.000Z',
      },
    });
    assert.equal(store.getState().pendingPlans[0]!.status, 'running');
    assert.equal(store.getState().tasks[0]!.status, 'running');
    assert.equal(initial.pendingPlans.length, 0);

    const updatedConv = makeSummary({
      title: 'Fix PipeWire audio',
      status: 'running',
      updatedAt: '2026-12-19T00:01:09.000Z',
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'conversation_updated',
        conversation: updatedConv,
        timestamp: '2026-12-19T00:01:09.000Z',
      },
    });
    assert.equal(store.getState().conversations[0]!.title, 'Fix PipeWire audio');
    assert.equal(initial.conversations[0]!.title, 'Fix audio');

    const finalMsg: ConversationMessage = {
      id: 'msg-1',
      conversationId: 'conv-1',
      role: 'assistant',
      content: 'Checking PipeWire... done.',
      createdAt: '2026-12-19T00:01:10.000Z',
    };
    store.dispatch({
      type: 'event',
      event: {
        type: 'run_completed',
        conversationId: 'conv-1',
        message: finalMsg,
        timestamp: '2026-12-19T00:01:10.000Z',
      },
    });
    assert.equal(store.getState().messages.length, 1);
    assert.equal(store.getState().messages[0]!.content, 'Checking PipeWire... done.');
    assert.equal(store.getState().streamingText, '');
    assert.equal(store.getState().liveActivities.length, 0);
    assert.equal(store.getState().tasks[0]!.status, 'idle');
  });

  it('opens onboarding automatically when config.defaultProvider is unset and closes once configured', () => {
    const store = createAppStore();
    const unconfigured: TildeConfig = { elevationMode: 'pkexec' };

    store.dispatch({ type: 'hydrate', snapshot: { config: unconfigured } });
    assert.equal(store.getState().hydrated, true);
    assert.equal(store.getState().onboardingOpen, true);

    const configured: TildeConfig = {
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5',
      elevationMode: 'pkexec',
    };
    store.dispatch({ type: 'config_updated', config: configured });
    assert.equal(store.getState().onboardingOpen, false);
    assert.equal(store.getState().config?.defaultProvider, 'anthropic');

    // UI toggles stay pure
    store.dispatch({ type: 'rail_toggle' });
    assert.equal(store.getState().railOpen, true);
    store.dispatch({ type: 'settings_toggle' });
    assert.equal(store.getState().settingsOpen, true);
    store.dispatch({ type: 'theme_set', theme: 'light' });
    assert.equal(store.getState().theme, 'light');
  });

  it('routes events for background conversations to task badges without corrupting the active conversation transcript', () => {
    const activeMsg: ConversationMessage = {
      id: 'msg-active',
      conversationId: 'conv-active',
      role: 'assistant',
      content: 'Active transcript',
      createdAt: '2026-12-19T00:00:00.000Z',
    };
    const store = createAppStore({
      activeConversationId: 'conv-active',
      conversations: [
        makeSummary({ id: 'conv-active', title: 'Active' }),
        makeSummary({ id: 'conv-bg', title: 'Background job' }),
      ],
      messages: [activeMsg],
      streamingText: 'In progress',
    });

    const before = store.getState();
    store.dispatch({
      type: 'event',
      event: {
        type: 'run_started',
        conversationId: 'conv-bg',
        submissionId: 'bg-sub',
        timestamp: '2026-12-19T00:02:00.000Z',
      },
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'text_delta',
        conversationId: 'conv-bg',
        delta: 'NOISE FROM BG',
        timestamp: '2026-12-19T00:02:01.000Z',
      },
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'activity_started',
        conversationId: 'conv-bg',
        activity: makeActivity({ id: 'bg-act', conversationId: 'conv-bg' }),
        timestamp: '2026-12-19T00:02:02.000Z',
      },
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'plan_pending',
        conversationId: 'conv-bg',
        plan: makePlan({ planId: 'bg-plan', conversationId: 'conv-bg' }),
        timestamp: '2026-12-19T00:02:03.000Z',
      },
    });

    const after = store.getState();
    assert.deepEqual(after.messages, before.messages);
    assert.equal(after.streamingText, 'In progress');
    assert.equal(after.liveActivities.length, 0);
    assert.equal(after.pendingPlans.length, 0);

    const bgTask = after.tasks.find((task) => task.conversationId === 'conv-bg');
    assert.ok(bgTask);
    assert.equal(bgTask.status, 'awaiting_plan');
    assert.equal(bgTask.activePlanId, 'bg-plan');

    // Also confirm oauth_completed / oauth_failed are pure state transitions
    const withOauth = reduceState(after, {
      type: 'oauth_started',
      sessionId: 'sess-1',
      providerId: 'openai-codex',
    });
    const oauthDone = reduceState(withOauth, {
      type: 'event',
      event: {
        type: 'oauth_completed',
        sessionId: 'sess-1',
        providerId: 'openai-codex',
        timestamp: '2026-12-19T00:02:04.000Z',
      },
    });
    assert.equal(oauthDone.oauth?.status, 'completed');
    assert.equal(withOauth.oauth?.status, 'pending');
  });

  it('clears stale streamingText, liveActivities, and runError on hydrate and applies run_error_set only for matching conversation', () => {
    const store = createAppStore({
      activeConversationId: 'conv-1',
      streamingText: 'partial stale text',
      liveActivities: [makeActivity({ id: 'stale-act' })],
      runError: 'previous error',
    });

    store.dispatch({
      type: 'hydrate',
      snapshot: {
        conversations: [makeSummary({ id: 'conv-1', status: 'idle' })],
      },
    });
    assert.equal(store.getState().streamingText, '');
    assert.deepEqual(store.getState().liveActivities, []);
    assert.equal(store.getState().runError, undefined);

    store.dispatch({ type: 'run_error_set', conversationId: 'conv-other', error: 'other error' });
    assert.equal(store.getState().runError, undefined);

    store.dispatch({ type: 'run_error_set', conversationId: 'conv-1', error: 'send failed' });
    assert.equal(store.getState().runError, 'send failed');

    store.dispatch({ type: 'run_error_set', conversationId: 'conv-1', error: undefined });
    assert.equal(store.getState().runError, undefined);
  });
});

it('checks both access and model availability before skipping setup', () => {
  const config = { defaultProvider: 'test', defaultModel: 'old' };
  const provider = { name: 'Test', providerId: 'test', kind: 'builtin' as const, configured: true, models: ['old'] };
  for (const [saved, entry, open] of [
    [{}, provider, true],
    [{ defaultProvider: 'test' }, provider, true],
    [config, { ...provider, configured: false }, true],
    [config, { ...provider, models: ['new'] }, true],
    [config, provider, false],
  ] as const) {
    const store = createAppStore();
    store.dispatch({ type: 'hydrate', snapshot: { config: saved, providers: [{ ...entry, models: [...entry.models] }] } });
    assert.equal(store.getState().onboardingOpen, open);
  }
});

it('keeps a model override across refresh until confirmed or the conversation changes', () => {
  const store = createAppStore();
  const load = (summary: ConversationSummary) =>
    store.dispatch({ type: 'conversation_loaded', summary, messages: [], pendingPlans: [] });
  const cloud = makeSummary({ providerId: 'remote', modelId: 'cloud' });
  const local = { providerId: 'local', modelId: 'private' };
  load(cloud);
  store.dispatch({ type: 'model_selected', ...local });
  load(cloud);
  assert.equal(store.getState().selectedProviderId, 'local');
  assert.equal(store.getState().selectedModelId, 'private');
  assert.equal(store.getState().modelOverride, true);
  load({ ...cloud, ...local });
  assert.equal(store.getState().modelOverride, false);
  store.dispatch({ type: 'model_selected', ...local });
  load({ ...cloud, id: 'other' });
  assert.equal(store.getState().modelOverride, false);
  assert.equal(store.getState().selectedProviderId, 'remote');
});
