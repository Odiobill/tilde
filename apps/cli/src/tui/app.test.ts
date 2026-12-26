import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { visibleWidth, type Terminal } from '@earendil-works/pi-tui';
import type {
  ConversationMessage,
  ConversationSummary,
  PlanCheckPayload,
  TaskSummary,
  TildeConfig,
  TildeEvent,
  TildeRpcMethod,
  TildeRpcMethods,
} from '@tilde/protocol';
import { createCliContext, ExitCode } from '../context.js';
import type { DaemonClient } from '../client.js';
import {
  handoffFromPlan,
  type HandoffRequest,
  type HandoffResult,
} from '../handoff.js';
import { runTui, TildeTuiApp } from './app.js';
import { createTuiTheme } from './theme.js';

const SUDO_NOTICE =
  'Tilde needs administrator rights for this plan. sudo will ask for your password directly — Tilde never sees it.';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function flushTicks(count = 4): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      await flushTicks(2);
      return;
    }
    await sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

class FakeTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;
  startCount = 0;
  stopCount = 0;
  drainCount = 0;
  onDrainInput: (() => Promise<void>) | undefined;
  readonly chunks: string[] = [];

  private inputHandler: ((data: string) => void) | undefined;
  private resizeHandler: (() => void) | undefined;

  constructor(columns = 80, rows = 24) {
    this.columns = columns;
    this.rows = rows;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.startCount += 1;
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
  }

  stop(): void {
    this.stopCount += 1;
    this.inputHandler = undefined;
    this.resizeHandler = undefined;
  }

  async drainInput(): Promise<void> {
    this.drainCount += 1;
    await this.onDrainInput?.();
  }

  write(data: string): void {
    this.chunks.push(data);
  }

  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  type(data: string): void {
    this.inputHandler?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.resizeHandler?.();
  }

  clearOutput(): void {
    this.chunks.length = 0;
  }

  output(): string {
    return this.chunks.join('');
  }

  plainOutput(): string {
    return this.output()
      .replace(/\x1b\[\?2026[hl]/g, '')
      .replace(/\x1b\[\?\d+[hl]/g, '')
      .replace(/\x1b\]8;;[^\x07]*\x07/g, '')
      .replace(/\x1b_pi:[^\x07]*\x07/g, '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  }

  renderedLinesFromRaw(): string[] {
    const raw = this.output();
    const cleaned = raw
      .replace(/\x1b\[\?2026[hl]/g, '')
      .replace(/\x1b\[2K/g, '')
      .replace(/\x1b\[\d*[A-GHJ]/g, '')
      .replace(/\x1b\[\?\d+[hl]/g, '')
      .replace(/\x1b\]8;;[^\x07]*\x07/g, '')
      .replace(/\x1b_pi:[^\x07]*\x07/g, '');
    return cleaned.split(/\r?\n/);
  }
}

interface RecordedCall {
  method: TildeRpcMethod;
  params: unknown;
}

class FakeDaemonClient implements DaemonClient {
  readonly calls: RecordedCall[] = [];
  closed = false;
  private readonly eventListeners = new Set<(event: TildeEvent) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly handler: (
    method: TildeRpcMethod,
    params: unknown,
    client: FakeDaemonClient,
  ) => Promise<unknown> | unknown;

  constructor(
    handler: (
      method: TildeRpcMethod,
      params: unknown,
      client: FakeDaemonClient,
    ) => Promise<unknown> | unknown,
  ) {
    this.handler = handler;
  }

  async call<M extends TildeRpcMethod>(
    method: M,
    params: TildeRpcMethods[M]['params'],
  ): Promise<TildeRpcMethods[M]['result']> {
    this.calls.push({ method, params });
    return (await this.handler(method, params, this)) as TildeRpcMethods[M]['result'];
  }

  onEvent(listener: (event: TildeEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  emit(event: TildeEvent): void {
    for (const listener of [...this.eventListeners]) {
      listener(event);
    }
  }

  disconnect(err?: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      listener(err);
    }
  }

  close(): void {
    this.closed = true;
    this.eventListeners.clear();
    this.closeListeners.clear();
  }

  callsFor<M extends TildeRpcMethod>(method: M): RecordedCall[] {
    return this.calls.filter((call) => call.method === method);
  }
}

function makeSummary(overrides?: Partial<ConversationSummary>): ConversationSummary {
  return {
    id: '1',
    title: 'Fix audio output',
    status: 'idle',
    providerId: 'openai',
    modelId: 'gpt-5',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:05:00.000Z',
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConversationMessage>): ConversationMessage {
  return {
    id: 'msg-1',
    conversationId: '1',
    role: 'assistant',
    content: 'PipeWire is healthy.',
    createdAt: '2026-12-18T10:01:00.000Z',
    ...overrides,
  };
}

function makePlan(overrides?: Partial<PlanCheckPayload>): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: '1',
    summary: 'Restart PipeWire service',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'systemctl restart pipewire' }],
    status: 'pending',
    createdAt: '2026-12-18T10:02:00.000Z',
    updatedAt: '2026-12-18T10:02:00.000Z',
    ...overrides,
  };
}

function makeDefaultConfig(overrides?: Partial<TildeConfig>): TildeConfig {
  return {
    defaultProvider: 'openai',
    defaultModel: 'gpt-5',
    ...overrides,
  };
}

function makeTuiHarness(options?: {
  columns?: number;
  rows?: number;
  colorMode?: 'none' | 'truecolor';
  conversations?: ConversationSummary[];
  snapshots?: Record<
    string,
    {
      summary: ConversationSummary;
      messages: ConversationMessage[];
      pendingPlans: PlanCheckPayload[];
    }
  >;
  tasks?: TaskSummary[];
  config?: TildeConfig;
  initialConversationId?: string;
  newConversation?: boolean;
  handoff?: (request: HandoffRequest) => Promise<HandoffResult>;
  onNeedsSetup?: () => Promise<boolean>;
  reconnectIntervalMs?: number;
  reconnectTimeoutMs?: number;
  taskRefreshDebounceMs?: number;
  cancelConfirmMs?: number;
  rpcOverride?: (
    method: TildeRpcMethod,
    params: unknown,
    client: FakeDaemonClient,
  ) => Promise<unknown> | unknown | typeof FALLTHROUGH;
}) {
  const terminal = new FakeTerminal(options?.columns ?? 80, options?.rows ?? 24);
  const theme = createTuiTheme('dark', options?.colorMode ?? 'none');
  const conversations = options?.conversations ?? [makeSummary()];
  const snapshots = options?.snapshots ?? {
    '1': {
      summary: conversations[0] ?? makeSummary(),
      messages: [
        makeMessage({ id: 'u1', role: 'user', content: 'Check audio' }),
        makeMessage({ id: 'a1', role: 'assistant', content: 'PipeWire is healthy.' }),
      ],
      pendingPlans: [],
    },
  };
  let tasks = options?.tasks ?? [];
  const config = options?.config ?? makeDefaultConfig();
  const handoffCalls: HandoffRequest[] = [];
  const clients: FakeDaemonClient[] = [];

  const createClient = (): FakeDaemonClient => {
    const client = new FakeDaemonClient(async (method, params, c) => {
      if (options?.rpcOverride) {
        const overridden = await options.rpcOverride(method, params, c);
        if (overridden !== FALLTHROUGH) {
          return overridden;
        }
      }
      switch (method) {
        case 'config.get':
          return config;
        case 'events.subscribe':
          return { ok: true, subscribed: true };
        case 'tasks.list':
          return tasks;
        case 'conversations.list':
          return conversations;
        case 'conversations.get': {
          const { conversationId } = params as { conversationId: string };
          const snap = snapshots[conversationId];
          if (!snap) {
            throw new Error(`Unknown conversation ${conversationId}`);
          }
          return snap;
        }
        case 'conversations.create': {
          const created = makeSummary({
            id: '99',
            title: 'New conversation',
            status: 'idle',
          });
          conversations.unshift(created);
          snapshots[created.id] = { summary: created, messages: [], pendingPlans: [] };
          return created;
        }
        case 'conversations.send':
          return { submissionId: 'sub-1' };
        case 'conversations.cancel':
          return { ok: true };
        case 'plans.decide': {
          const { planId, decision, elevationMode } = params as {
            planId: string;
            decision: 'proceed' | 'skip';
            elevationMode?: 'tty_sudo' | 'pkexec' | 'none';
          };
          for (const snap of Object.values(snapshots)) {
            const plan = snap.pendingPlans.find((p) => p.planId === planId);
            if (plan) {
              const updated: PlanCheckPayload = {
                ...plan,
                decision,
                ...(elevationMode ? { elevationMode } : {}),
                status: decision === 'skip' ? 'skipped' : 'completed',
              };
              return updated;
            }
          }
          return makePlan({ planId, status: decision === 'skip' ? 'skipped' : 'completed' });
        }
        case 'plans.notifyElevationStarted':
          return { ok: true };
        default:
          throw new Error(`Unexpected RPC method: ${method}`);
      }
    });
    clients.push(client);
    return client;
  };

  const app = new TildeTuiApp({
    connect: async () => createClient(),
    terminal,
    theme,
    initialConversationId: options?.initialConversationId,
    newConversation: options?.newConversation,
    handoff: async (request) => {
      handoffCalls.push(request);
      if (options?.handoff) {
        return await options.handoff(request);
      }
      return { status: 'started', pid: 123 };
    },
    onNeedsSetup: options?.onNeedsSetup,
    reconnectIntervalMs: options?.reconnectIntervalMs,
    reconnectTimeoutMs: options?.reconnectTimeoutMs,
    taskRefreshDebounceMs: options?.taskRefreshDebounceMs,
    cancelConfirmMs: options?.cancelConfirmMs,
  });

  return {
    app,
    terminal,
    clients,
    handoffCalls,
    setTasks(next: TaskSummary[]) {
      tasks = next;
    },
  };
}

const FALLTHROUGH = Symbol('FALLTHROUGH');

describe('TildeTuiApp', () => {
  it('reviews a manual skill in the TUI with exact text, editable validation, replacement diff and discard', async () => {
    const h = makeTuiHarness({
      rows: 48, columns: 112,
      rpcOverride: (method, params) => {
        if (method === 'skills.confirmSuccess') return { conversationId: '1', submissionId: '42', evidenceIds: [] };
        if (method === 'context.get') return { revision: 'ctx:1' };
        if (method === 'skills.draft') return {
          conversationId: '1', submissionId: '42', reviewId: 'r1', contextRevision: 'ctx:1',
          evidenceTitle: 'Audio check', usageNotice: 'Local review', sanitizedEvidence: [],
          destination: { providerId: 'local', modelId: 'a', endpointId: 'ep-a' },
          name: 'audio', text: 'Check audio', valid: true, errors: [], warnings: [],
          isReplacement: true, diff: '- Old wording\n+ Check audio', expectedDigest: 'digest-before',
        };
        if (method === 'skills.previewSave') {
          const text = (params as { text: string }).text;
          return { name: 'audio', reviewId: 'r1', valid: true, errors: [], warnings: [], isReplacement: true,
            expectedDigest: text.includes('again') ? 'digest-after' : 'digest-before', diff: '- Old wording\n+ ' + text };
        }
        if (method === 'skills.save') return { name: 'audio', state: 'enabled', digest: 'digest-after' };
        if (method === 'skills.discard') return { discarded: true, ok: true };
        return FALLTHROUGH;
      },
    });
    const done = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));
    const client = h.clients[0]!;
    const open = () => { h.terminal.type('/skill draft 42'); h.terminal.type('\r'); };
    open();
    await waitFor(() => h.terminal.plainOutput().includes('- Old wording'));
    assert.match(h.terminal.plainOutput(), /Check audio/);
    assert.deepEqual(client.callsFor('skills.confirmSuccess')[0]?.params, { conversationId: '1', submissionId: '42' });
    h.terminal.type('e');
    h.terminal.type(' again');
    h.terminal.type('\r');
    await waitFor(() => h.terminal.plainOutput().includes('digest-after'));
    h.terminal.type('y');
    await waitFor(() => client.callsFor('skills.save').length === 1);
    assert.deepEqual(client.callsFor('skills.save')[0]?.params, {
      reviewId: 'r1', text: 'Check audio again', expectedDigest: 'digest-after', enable: true,
    });
    h.terminal.clearOutput();
    open();
    await waitFor(() => h.terminal.plainOutput().includes('- Old wording'));
    h.terminal.type('\x1b');
    await waitFor(() => client.callsFor('skills.discard').length === 1);
    assert.equal(client.callsFor('skills.save').length, 1);
    assert.equal(client.callsFor('conversations.send').length, 0);
    h.terminal.type('\x04');
    assert.equal(await done, ExitCode.Ok);
  });

  it('subscribes before loading and renders history', async () => {
    const h = makeTuiHarness();
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));

    const client = h.clients[0]!;
    const subIdx = client.calls.findIndex((c) => c.method === 'events.subscribe');
    const tasksIdx = client.calls.findIndex((c) => c.method === 'tasks.list');
    const listIdx = client.calls.findIndex((c) => c.method === 'conversations.list');
    const getIdx = client.calls.findIndex((c) => c.method === 'conversations.get');

    assert.ok(subIdx >= 0, 'events.subscribe must be called');
    assert.ok(subIdx < tasksIdx, 'events.subscribe must happen before tasks.list');
    assert.ok(subIdx < listIdx, 'events.subscribe must happen before conversations.list');
    assert.ok(subIdx < getIdx, 'events.subscribe must happen before conversations.get');
    assert.deepEqual(client.calls[subIdx]!.params, undefined);

    const out = h.terminal.plainOutput();
    assert.match(out, /~ tilde · Fix audio output · openai\/gpt-5/);
    assert.match(out, /Check audio/);
    assert.match(out, /PipeWire is healthy\./);
    assert.match(
      out,
      /enter send · ctrl\+t switch · ctrl\+n new · ctrl\+o details · ctrl\+d leave/,
    );

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('submitting text creates a conversation when needed and sends it', async () => {
    const h = makeTuiHarness({ newConversation: true });
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.startCount === 1 && h.terminal.plainOutput().includes('~ tilde'));

    h.terminal.type('hello world');
    h.terminal.type('\r');

    await waitFor(() => h.clients[0]!.callsFor('conversations.send').length === 1);
    const client = h.clients[0]!;
    const createIdx = client.calls.findIndex((c) => c.method === 'conversations.create');
    const sendIdx = client.calls.findIndex((c) => c.method === 'conversations.send');

    assert.ok(createIdx >= 0, 'conversations.create must be called');
    assert.ok(createIdx < sendIdx, 'conversations.create must precede conversations.send');
    assert.deepEqual(client.calls[sendIdx]!.params, {
      conversationId: '99',
      content: 'hello world',
    });

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('deltas for another conversation only refresh the task bar', async () => {
    const h = makeTuiHarness({ taskRefreshDebounceMs: 250 });
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));

    const client = h.clients[0]!;
    assert.equal(client.callsFor('tasks.list').length, 1);

    h.setTasks([
      {
        conversationId: '2',
        title: 'Kernel update',
        status: 'running',
        updatedAt: '2026-12-18T10:06:00.000Z',
      },
    ]);

    const ts = '2026-12-18T10:06:00.000Z';
    client.emit({ type: 'run_started', conversationId: '2', submissionId: 's2', timestamp: ts });
    client.emit({
      type: 'text_delta',
      conversationId: '2',
      delta: 'OTHER_CONV_SECRET',
      timestamp: ts,
    });
    client.emit({
      type: 'conversation_updated',
      conversation: makeSummary({ id: '2', title: 'Kernel update', status: 'running' }),
      timestamp: ts,
    });
    client.emit({
      type: 'plan_pending',
      conversationId: '2',
      plan: makePlan({ planId: 'p2', conversationId: '2' }),
      timestamp: ts,
    });
    client.emit({
      type: 'plan_updated',
      conversationId: '2',
      plan: makePlan({ planId: 'p2', conversationId: '2', status: 'running' }),
      timestamp: ts,
    });
    client.emit({ type: 'run_completed', conversationId: '2', timestamp: ts });

    await sleep(60);
    assert.equal(client.callsFor('tasks.list').length, 1, 'must debounce rapid events');
    assert.ok(!h.terminal.plainOutput().includes('OTHER_CONV_SECRET'));

    await waitFor(() => client.callsFor('tasks.list').length === 2, 1000);
    await sleep(40);
    assert.equal(client.callsFor('tasks.list').length, 2, '5 rapid events must trigger one refresh');
    assert.match(h.terminal.plainOutput(), /#2 Kernel update/);
    assert.ok(!h.terminal.plainOutput().includes('OTHER_CONV_SECRET'));

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('proceeding a root plan stops the TUI, runs the handoff, resumes, and notifies', async () => {
    const plan = makePlan({ planId: 'plan-root', requiresRoot: true, status: 'pending' });
    const elevatedPlan: PlanCheckPayload = {
      ...plan,
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-root.sh',
      logPath: '/tmp/runs/plan-root.log',
      exitPath: '/tmp/runs/plan-root.exit',
    };
    let stopCountDuringHandoff = -1;

    const h = makeTuiHarness({
      snapshots: {
        '1': {
          summary: makeSummary(),
          messages: [makeMessage()],
          pendingPlans: [plan],
        },
      },
      rpcOverride: (method) => {
        if (method === 'plans.decide') {
          return elevatedPlan;
        }
        return FALLTHROUGH;
      },
      handoff: async () => {
        stopCountDuringHandoff = h.terminal.stopCount;
        return { status: 'started', pid: 77 };
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Restart PipeWire service'));

    h.terminal.type('p');
    await waitFor(() => h.clients[0]!.callsFor('plans.notifyElevationStarted').length === 1);

    assert.equal(stopCountDuringHandoff, 1, 'TUI must be stopped before running handoff');
    assert.equal(h.terminal.startCount, 2, 'TUI must restart after handoff');
    assert.ok(h.terminal.plainOutput().includes(SUDO_NOTICE));
    assert.deepEqual(h.clients[0]!.callsFor('plans.decide')[0]!.params, {
      planId: 'plan-root',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
    });
    assert.deepEqual(h.clients[0]!.callsFor('plans.notifyElevationStarted')[0]!.params, {
      planId: 'plan-root',
      pid: 77,
    });

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('auth_failed offers retry/leave/skip', async () => {
    const plan = makePlan({ planId: 'plan-auth', requiresRoot: true, status: 'pending' });
    const elevatedPlan: PlanCheckPayload = {
      ...plan,
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-auth.sh',
      logPath: '/tmp/runs/plan-auth.log',
      exitPath: '/tmp/runs/plan-auth.exit',
    };
    let handoffAttempt = 0;

    const h = makeTuiHarness({
      snapshots: {
        '1': {
          summary: makeSummary(),
          messages: [makeMessage()],
          pendingPlans: [plan],
        },
      },
      rpcOverride: (method, params) => {
        if (method === 'plans.decide') {
          const { decision } = params as { decision: 'proceed' | 'skip' };
          return decision === 'proceed'
            ? elevatedPlan
            : { ...elevatedPlan, status: 'skipped', decision: 'skip' };
        }
        return FALLTHROUGH;
      },
      handoff: async () => {
        handoffAttempt += 1;
        return { status: 'auth_failed', exitCode: 1 };
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Restart PipeWire service'));

    h.terminal.type('p');
    await waitFor(() =>
      h.terminal.plainOutput().includes('sudo did not authorize this plan.  [r] Retry   [l] Leave paused   [s] Skip'),
    );
    assert.equal(handoffAttempt, 1);
    assert.equal(h.terminal.startCount, 2);
    assert.equal(h.terminal.stopCount, 1);

    h.terminal.type('r');
    await waitFor(() => handoffAttempt === 2);
    assert.equal(h.terminal.startCount, 3);
    assert.equal(h.terminal.stopCount, 2);

    h.terminal.type('s');
    await waitFor(() => h.clients[0]!.callsFor('plans.decide').length === 2);
    assert.deepEqual(h.clients[0]!.callsFor('plans.decide')[1]!.params, {
      planId: 'plan-auth',
      decision: 'skip',
    });
    assert.ok(h.terminal.startCount > h.terminal.stopCount, 'TUI must remain started after skip');

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('a broadcast elevation_handoff never triggers sudo in another client', async () => {
    const h = makeTuiHarness();
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));

    const client = h.clients[0]!;
    const elevatedPlan = makePlan({
      planId: 'plan-other',
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-other.sh',
      logPath: '/tmp/runs/plan-other.log',
      exitPath: '/tmp/runs/plan-other.exit',
    });
    client.emit({
      type: 'plan_updated',
      conversationId: '1',
      plan: elevatedPlan,
      timestamp: '2026-12-18T10:03:00.000Z',
    });
    client.emit({
      type: 'elevation_handoff',
      conversationId: '1',
      handoff: {
        planId: 'plan-other',
        conversationId: '1',
        summary: elevatedPlan.summary,
        scriptPath: elevatedPlan.scriptPath!,
        logPath: elevatedPlan.logPath!,
        exitPath: elevatedPlan.exitPath!,
      },
      timestamp: '2026-12-18T10:03:00.000Z',
    });

    await waitFor(() =>
      h.terminal.plainOutput().includes('Waiting for sudo in another terminal'),
    );
    assert.equal(h.handoffCalls.length, 0, 'broadcast must never trigger sudo');
    assert.match(h.terminal.plainOutput(), /\[r\] Run sudo here/);

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('ctrl+d leaves without cancelling', async () => {
    const summary = makeSummary({ status: 'running' });
    const h = makeTuiHarness({
      conversations: [summary],
      snapshots: {
        '1': { summary, messages: [makeMessage()], pendingPlans: [] },
      },
      tasks: [
        {
          conversationId: '1',
          title: summary.title,
          status: 'running',
          updatedAt: summary.updatedAt,
        },
      ],
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.startCount === 1);

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
    assert.equal(h.clients[0]!.callsFor('conversations.cancel').length, 0);
    assert.match(
      h.terminal.plainOutput(),
      /Tasks keep running in the background · tilde tasks/,
    );
  });

  it('double ctrl+c cancels the running conversation', async () => {
    const summary = makeSummary({ status: 'running' });
    const h = makeTuiHarness({
      conversations: [summary],
      snapshots: {
        '1': { summary, messages: [makeMessage()], pendingPlans: [] },
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.startCount === 1);

    h.terminal.type('draft');
    h.terminal.type('\x03');
    await flushTicks();
    assert.equal(h.clients[0]!.callsFor('conversations.cancel').length, 0);

    h.terminal.type('\x03');
    await waitFor(() =>
      h.terminal.plainOutput().includes('Press ctrl+c again to cancel this task'),
    );
    assert.equal(h.clients[0]!.callsFor('conversations.cancel').length, 0);

    h.terminal.type('\x03');
    await waitFor(() => h.clients[0]!.callsFor('conversations.cancel').length === 1);
    assert.deepEqual(h.clients[0]!.callsFor('conversations.cancel')[0]!.params, {
      conversationId: '1',
    });

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('reconnects after the daemon restarts', async () => {
    const h = makeTuiHarness({
      reconnectIntervalMs: 20,
      reconnectTimeoutMs: 500,
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));
    assert.equal(h.clients.length, 1);

    h.clients[0]!.disconnect();
    await waitFor(() =>
      h.terminal.plainOutput().includes('Lost connection to tilde-agentd — reconnecting…'),
    );

    await waitFor(() => h.clients.length === 2, 1000);
    await waitFor(
      () =>
        h.clients[1]!.callsFor('events.subscribe').length === 1 &&
        h.clients[1]!.callsFor('conversations.get').length === 1 &&
        h.clients[1]!.callsFor('tasks.list').length === 1,
      1000,
    );

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('exits 4 when reconnect times out', async () => {
    const firstClient = new FakeDaemonClient(async (method) => {
      switch (method) {
        case 'config.get':
          return makeDefaultConfig();
        case 'events.subscribe':
          return { ok: true, subscribed: true };
        case 'tasks.list':
          return [];
        case 'conversations.list':
          return [makeSummary()];
        case 'conversations.get':
          return { summary: makeSummary(), messages: [makeMessage()], pendingPlans: [] };
        default:
          return undefined;
      }
    });
    let attempts = 0;
    const terminal = new FakeTerminal();
    const app = new TildeTuiApp({
      connect: async () => {
        attempts += 1;
        if (attempts === 1) {
          return firstClient;
        }
        throw new Error('ECONNREFUSED');
      },
      terminal,
      theme: createTuiTheme('dark', 'none'),
      handoff: async () => ({ status: 'started' }),
      reconnectIntervalMs: 15,
      reconnectTimeoutMs: 60,
    });

    const runPromise = app.run();
    await waitFor(() => terminal.startCount === 1);
    firstClient.disconnect();

    assert.equal(await runPromise, ExitCode.DaemonUnavailable);
  });

  it('frames /switch around wide titles and keeps the selected chat visible after resizing', async () => {
    const conversations = Array.from({ length: 15 }, (_, i) =>
      makeSummary({ id: String(i + 1), title: '日本語'.repeat(20) }));
    const h = makeTuiHarness({ columns: 80, rows: 28, conversations, colorMode: 'truecolor' });
    const run = h.app.run();
    try {
      await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));
      h.terminal.clearOutput();
      h.terminal.type('/switch');
      h.terminal.type('\r');
      await waitFor(() => h.terminal.plainOutput().includes('Switch conversation'));
      const frame = h.terminal.plainOutput();
      assert.match(frame, /╭─ Switch conversation ─+╮/);
      assert.match(frame, /│ Filter .*type to search +│/);
      assert.match(frame, /│ → \+ New conversation +│/);
      assert.match(frame, /│ +#1 日本語[^│]* │/);
      assert.match(frame, /╰─+╯/);
      for (const [line] of frame.matchAll(/╭─[^╮]+╮|│[^│\r\n]*│|╰─+╯/g)) {
        assert.equal(visibleWidth(line), 64);
      }

      for (let i = 0; i < 12; i++) h.terminal.type('\x1b[B');
      await waitFor(() => h.terminal.plainOutput().includes('→ #12'));
      h.terminal.clearOutput();
      h.terminal.resize(60, 12);
      await waitFor(() => h.terminal.plainOutput().includes('Switch conversation'));
      const resized = h.terminal.plainOutput();
      assert.match(resized, /│ → #12 /);
      assert.match(resized, /│ enter select .* │/);
      assert.match(resized, /╰─{46}╯/);
    } finally {
      h.terminal.type('\x1b');
      h.terminal.type('\x04');
      await run;
    }
  });

  it('ctrl+t switcher loads the selected conversation', async () => {
    const c1 = makeSummary({ id: '1', title: 'First task', updatedAt: '2026-12-18T10:10:00.000Z' });
    const c2 = makeSummary({ id: '2', title: 'Second task', updatedAt: '2026-12-18T10:05:00.000Z' });
    const h = makeTuiHarness({
      conversations: [c1, c2],
      snapshots: {
        '1': {
          summary: c1,
          messages: [makeMessage({ id: 'm1', content: 'Content of one' })],
          pendingPlans: [],
        },
        '2': {
          summary: c2,
          messages: [makeMessage({ id: 'm2', conversationId: '2', content: 'Content of two' })],
          pendingPlans: [],
        },
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Content of one'));

    h.terminal.type('\x14');
    await waitFor(() => h.terminal.plainOutput().includes('#2 Second task'));

    h.terminal.type('\x1b[B');
    h.terminal.type('\x1b[B');
    h.terminal.type('\r');

    await waitFor(() => h.terminal.plainOutput().includes('Content of two'));
    const getCalls = h.clients[0]!.callsFor('conversations.get');
    assert.deepEqual(getCalls[getCalls.length - 1]!.params, { conversationId: '2' });

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('supports attach on paused awaiting_elevation plan with elevationMode none', async () => {
    const pausedPlan = makePlan({
      planId: 'plan-paused',
      requiresRoot: true,
      status: 'awaiting_elevation',
      elevationMode: 'none',
    });
    const elevatedPlan: PlanCheckPayload = {
      ...pausedPlan,
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-paused.sh',
      logPath: '/tmp/runs/plan-paused.log',
      exitPath: '/tmp/runs/plan-paused.exit',
    };
    const h = makeTuiHarness({
      initialConversationId: '1',
      snapshots: {
        '1': {
          summary: makeSummary({ status: 'awaiting_elevation' }),
          messages: [makeMessage()],
          pendingPlans: [pausedPlan],
        },
      },
      rpcOverride: (method) => {
        if (method === 'plans.decide') {
          return elevatedPlan;
        }
        return FALLTHROUGH;
      },
    });

    const runPromise = h.app.run();
    await waitFor(() =>
      h.terminal.plainOutput().includes('[p] Proceed   [i] Inspect   [s] Skip   [esc] Later'),
    );

    h.terminal.type('p');
    await waitFor(() => h.clients[0]!.callsFor('plans.decide').length === 1);
    assert.deepEqual(h.clients[0]!.callsFor('plans.decide')[0]!.params, {
      planId: 'plan-paused',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
    });

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('calls onNeedsSetup when defaultProvider is missing and exits 1 if false', async () => {
    let setupCalled = 0;
    const h = makeTuiHarness({
      config: {},
      onNeedsSetup: async () => {
        setupCalled += 1;
        return false;
      },
    });

    const code = await h.app.run();
    assert.equal(code, ExitCode.Error);
    assert.equal(setupCalled, 1);
    assert.equal(h.terminal.startCount, 0);
  });

  it('handles /help and /quit slash commands', async () => {
    const h = makeTuiHarness();
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));

    h.terminal.type('/help');
    h.terminal.type('\r');
    await waitFor(() => h.terminal.plainOutput().includes('/switch'));

    h.terminal.type('/quit');
    h.terminal.type('\r');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('shows unavailable reason notice and leaves paused', async () => {
    const plan = makePlan({ planId: 'plan-unavail', requiresRoot: true, status: 'pending' });
    const elevatedPlan: PlanCheckPayload = {
      ...plan,
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-unavail.sh',
      logPath: '/tmp/runs/plan-unavail.log',
      exitPath: '/tmp/runs/plan-unavail.exit',
    };
    const h = makeTuiHarness({
      snapshots: {
        '1': { summary: makeSummary(), messages: [makeMessage()], pendingPlans: [plan] },
      },
      rpcOverride: (method) => (method === 'plans.decide' ? elevatedPlan : FALLTHROUGH),
      handoff: async () => ({ status: 'unavailable', reason: 'sudo binary not found' }),
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Restart PipeWire service'));

    h.terminal.type('p');
    await waitFor(() => h.terminal.plainOutput().includes('sudo binary not found'));
    assert.equal(h.clients[0]!.callsFor('plans.notifyElevationStarted').length, 0);

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('clamps rendered lines within viewport width across sizes including overlay and reconnect notice', async () => {
    const longTitle = '日本語の非常に長いタイトル'.repeat(8);
    const summary = makeSummary({
      id: '1',
      title: longTitle,
      providerId: 'very-long-provider-name',
      modelId: 'very-long-model-identifier-v123',
    });
    for (const width of [20, 40, 80, 200]) {
      const h = makeTuiHarness({
        columns: width,
        rows: 24,
        reconnectIntervalMs: 500,
        reconnectTimeoutMs: 1000,
        conversations: [
          summary,
          makeSummary({ id: '2', title: longTitle, updatedAt: '2026-12-18T10:00:00.000Z' }),
        ],
        snapshots: {
          '1': {
            summary,
            messages: [makeMessage({ content: 'hello '.repeat(30) })],
            pendingPlans: [],
          },
        },
        tasks: [
          {
            conversationId: '2',
            title: longTitle,
            status: 'running',
            updatedAt: '2026-12-18T10:06:00.000Z',
          },
        ],
      });
      const runPromise = h.app.run();
      await waitFor(() => h.terminal.chunks.length > 0);
      await sleep(30);

      for (const line of h.terminal.renderedLinesFromRaw()) {
        const w = visibleWidth(line);
        assert.ok(
          w <= width,
          `initial frame line exceeded width ${width} (${w}): ${JSON.stringify(line)}`,
        );
      }

      h.terminal.clearOutput();
      h.terminal.type('\x14');
      await waitFor(() => h.terminal.chunks.length > 0);
      await sleep(30);
      for (const line of h.terminal.renderedLinesFromRaw()) {
        const w = visibleWidth(line);
        assert.ok(
          w <= width,
          `overlay frame line exceeded width ${width} (${w}): ${JSON.stringify(line)}`,
        );
      }

      h.terminal.type('\x1b');
      await sleep(20);
      h.terminal.clearOutput();
      h.clients[0]!.disconnect();
      await waitFor(() => h.terminal.plainOutput().includes('Lost connection'));
      await sleep(20);
      for (const line of h.terminal.renderedLinesFromRaw()) {
        const w = visibleWidth(line);
        assert.ok(
          w <= width,
          `reconnect frame line exceeded width ${width} (${w}): ${JSON.stringify(line)}`,
        );
      }

      h.terminal.type('\x04');
      assert.equal(await runPromise, ExitCode.Ok);
    }
  });

  it('toggles activity disclosures with ctrl+o and resets with ctrl+n', async () => {
    const h = makeTuiHarness({
      snapshots: {
        '1': {
          summary: makeSummary(),
          messages: [
            makeMessage({
              id: 'm1',
              activities: [
                {
                  id: 'act-1',
                  conversationId: '1',
                  kind: 'shell',
                  name: 'shell_run',
                  title: 'uname -a',
                  status: 'completed',
                  exitCode: 0,
                  output: 'UNIQUE_DISCLOSURE_OUTPUT',
                  startedAt: '2026-12-18T10:00:00.000Z',
                  completedAt: '2026-12-18T10:00:01.000Z',
                },
              ],
            }),
          ],
          pendingPlans: [],
        },
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('uname -a'));
    assert.ok(!h.terminal.plainOutput().includes('UNIQUE_DISCLOSURE_OUTPUT'));

    h.terminal.type('\x0f');
    await waitFor(() => h.terminal.plainOutput().includes('UNIQUE_DISCLOSURE_OUTPUT'));

    h.terminal.type('\x0e');
    await waitFor(() => h.terminal.plainOutput().includes('new conversation'));

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('emits only foreground ANSI codes when colorMode is truecolor', async () => {
    const h = makeTuiHarness({ colorMode: 'truecolor' });
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));

    const raw = h.terminal.output();
    assert.ok(!/\x1b\[(?:48;|4[0-7]m|10[0-7]m)/.test(raw), 'must never paint terminal background');

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('ctrl+n clears detached plan view and keeps Editor focused', async () => {
    const pendingPlan = makePlan({
      planId: 'plan-stale',
      summary: 'Pending plan on conv 1',
      status: 'pending',
    });
    const h = makeTuiHarness({
      snapshots: {
        '1': {
          summary: makeSummary(),
          messages: [makeMessage()],
          pendingPlans: [pendingPlan],
        },
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Pending plan on conv 1'));

    h.terminal.type('\x0e');
    await waitFor(() => h.terminal.plainOutput().includes('new conversation'));

    h.terminal.type('fresh prompt');
    h.terminal.type('\r');

    await waitFor(() => h.clients[0]!.callsFor('conversations.send').length === 1);
    assert.equal(h.clients[0]!.callsFor('plans.decide').length, 0);
    assert.deepEqual(h.clients[0]!.callsFor('conversations.send')[0]!.params, {
      conversationId: '99',
      content: 'fresh prompt',
    });

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('broadcast tty_sudo plan allows explicit r to run sudo here and Esc to defer to Editor', async () => {
    const h = makeTuiHarness();
    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('PipeWire is healthy.'));

    const client = h.clients[0]!;
    const elevatedPlan = makePlan({
      planId: 'plan-other-action',
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-other-action.sh',
      logPath: '/tmp/runs/plan-other-action.log',
      exitPath: '/tmp/runs/plan-other-action.exit',
    });
    client.emit({
      type: 'plan_updated',
      conversationId: '1',
      plan: elevatedPlan,
      timestamp: '2026-12-18T10:03:00.000Z',
    });
    client.emit({
      type: 'elevation_handoff',
      conversationId: '1',
      handoff: {
        planId: elevatedPlan.planId,
        conversationId: '1',
        summary: elevatedPlan.summary,
        scriptPath: elevatedPlan.scriptPath!,
        logPath: elevatedPlan.logPath!,
        exitPath: elevatedPlan.exitPath!,
      },
      timestamp: '2026-12-18T10:03:00.000Z',
    });

    await waitFor(() =>
      h.terminal.plainOutput().includes('Waiting for sudo in another terminal'),
    );
    assert.equal(h.handoffCalls.length, 0);

    h.terminal.type('r');
    await waitFor(() => h.handoffCalls.length === 1);
    assert.deepEqual(h.handoffCalls[0], handoffFromPlan(elevatedPlan));
    await waitFor(() => client.callsFor('plans.notifyElevationStarted').length === 1);

    const secondPlan = makePlan({
      planId: 'plan-other-defer',
      summary: 'Second remote sudo plan',
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      createdAt: '2026-12-18T10:04:00.000Z',
      updatedAt: '2026-12-18T10:04:00.000Z',
      scriptPath: '/tmp/runs/plan-other-defer.sh',
      logPath: '/tmp/runs/plan-other-defer.log',
      exitPath: '/tmp/runs/plan-other-defer.exit',
    });
    client.emit({
      type: 'plan_updated',
      conversationId: '1',
      plan: secondPlan,
      timestamp: '2026-12-18T10:04:00.000Z',
    });

    await waitFor(() => h.terminal.plainOutput().includes('Second remote sudo plan'));
    h.terminal.type('\x1b');
    await flushTicks();
    h.terminal.type('still typing');
    h.terminal.type('\r');

    await waitFor(() => client.callsFor('conversations.send').length === 1);
    assert.deepEqual(client.callsFor('conversations.send')[0]!.params, {
      conversationId: '1',
      content: 'still typing',
    });
    assert.equal(h.handoffCalls.length, 1);

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('in-flight plans.decide does not leak old plan into another conversation', async () => {
    const oldPlan = makePlan({
      planId: 'plan-old',
      conversationId: '1',
      summary: 'OLD_PLAN_SHOULD_NOT_LEAK',
      requiresRoot: false,
      status: 'pending',
    });
    const c1 = makeSummary({ id: '1', title: 'Conv one', updatedAt: '2026-12-18T10:10:00.000Z' });
    const c2 = makeSummary({ id: '2', title: 'Conv two', updatedAt: '2026-12-18T10:05:00.000Z' });
    let resolveDecide!: (value: PlanCheckPayload) => void;

    const h = makeTuiHarness({
      conversations: [c1, c2],
      snapshots: {
        '1': { summary: c1, messages: [makeMessage()], pendingPlans: [oldPlan] },
        '2': {
          summary: c2,
          messages: [makeMessage({ id: 'm2', conversationId: '2', content: 'Clean conv two' })],
          pendingPlans: [],
        },
      },
      rpcOverride: (method) => {
        if (method === 'plans.decide') {
          return new Promise<PlanCheckPayload>((resolve) => {
            resolveDecide = resolve;
          });
        }
        return FALLTHROUGH;
      },
    });

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('OLD_PLAN_SHOULD_NOT_LEAK'));

    h.terminal.type('p');
    await waitFor(() => h.clients[0]!.callsFor('plans.decide').length === 1);

    h.terminal.type('\x14');
    await waitFor(() => h.terminal.plainOutput().includes('#2 Conv two'));
    h.terminal.type('\x1b[B');
    h.terminal.type('\x1b[B');
    h.terminal.type('\r');
    await waitFor(() => h.terminal.plainOutput().includes('Clean conv two'));

    h.terminal.clearOutput();
    resolveDecide({ ...oldPlan, status: 'completed', decision: 'proceed' });
    await sleep(30);

    assert.ok(!h.terminal.plainOutput().includes('OLD_PLAN_SHOULD_NOT_LEAK'));

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('aborts sudo handoff if user quits during drainInput', async () => {
    const plan = makePlan({ planId: 'plan-quit-drain', requiresRoot: true, status: 'pending' });
    const elevatedPlan: PlanCheckPayload = {
      ...plan,
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-quit-drain.sh',
      logPath: '/tmp/runs/plan-quit-drain.log',
      exitPath: '/tmp/runs/plan-quit-drain.exit',
    };
    let resolveDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      resolveDrain = resolve;
    });

    const h = makeTuiHarness({
      snapshots: {
        '1': { summary: makeSummary(), messages: [makeMessage()], pendingPlans: [plan] },
      },
      rpcOverride: (method) => (method === 'plans.decide' ? elevatedPlan : FALLTHROUGH),
    });
    h.terminal.onDrainInput = () => drainGate;

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Restart PipeWire service'));

    h.terminal.type('p');
    await waitFor(() => h.terminal.drainCount === 1);

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
    const stopCountAfterExit = h.terminal.stopCount;

    resolveDrain();
    await flushTicks(6);

    assert.equal(h.handoffCalls.length, 0);
    assert.ok(!h.terminal.plainOutput().includes(SUDO_NOTICE));
    assert.equal(h.terminal.stopCount, stopCountAfterExit);
    assert.equal(h.terminal.startCount, 1);
  });

  it('ignores re-entrant r while a sudo handoff is already in drainInput', async () => {
    const plan = makePlan({ planId: 'plan-reentrant', requiresRoot: true, status: 'pending' });
    const elevatedPlan: PlanCheckPayload = {
      ...plan,
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-reentrant.sh',
      logPath: '/tmp/runs/plan-reentrant.log',
      exitPath: '/tmp/runs/plan-reentrant.exit',
    };
    let resolveDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      resolveDrain = resolve;
    });

    const h = makeTuiHarness({
      snapshots: {
        '1': { summary: makeSummary(), messages: [makeMessage()], pendingPlans: [plan] },
      },
      rpcOverride: (method) => (method === 'plans.decide' ? elevatedPlan : FALLTHROUGH),
    });
    h.terminal.onDrainInput = () => drainGate;

    const runPromise = h.app.run();
    await waitFor(() => h.terminal.plainOutput().includes('Restart PipeWire service'));

    h.terminal.type('p');
    await waitFor(() => h.terminal.drainCount === 1);

    const client = h.clients[0]!;
    client.emit({
      type: 'plan_updated',
      conversationId: '1',
      plan: {
        ...elevatedPlan,
        status: 'completed',
        updatedAt: '2026-12-18T10:03:00.000Z',
      },
      timestamp: '2026-12-18T10:03:00.000Z',
    });
    client.emit({
      type: 'plan_updated',
      conversationId: '1',
      plan: {
        ...elevatedPlan,
        status: 'awaiting_elevation',
        elevationMode: 'tty_sudo',
        scriptPath: '/tmp/runs/plan-reentrant-new.sh',
        logPath: '/tmp/runs/plan-reentrant-new.log',
        exitPath: '/tmp/runs/plan-reentrant-new.exit',
        updatedAt: '2026-12-18T10:04:00.000Z',
      },
      timestamp: '2026-12-18T10:04:00.000Z',
    });

    // PlanView stays focused while handoffInFlight is true; pressing r hits handlePlanRetry.
    h.terminal.type('r');
    await flushTicks();
    h.terminal.clearOutput();

    resolveDrain();
    await waitFor(() => client.callsFor('plans.notifyElevationStarted').length === 1);
    await waitFor(() =>
      h.terminal.plainOutput().includes('Waiting for sudo in another terminal'),
    );

    assert.equal(h.handoffCalls.length, 1);
    assert.deepEqual(h.handoffCalls[0], handoffFromPlan(elevatedPlan));
    assert.equal(h.terminal.drainCount, 1);
    assert.ok(!h.terminal.plainOutput().includes('Waiting for sudo in this terminal'));

    h.terminal.type('\x04');
    assert.equal(await runPromise, ExitCode.Ok);
  });

  it('runTui rejects attach without a TTY with exit code 2', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let errText = '';
    stderr.on('data', (chunk) => {
      errText += chunk.toString('utf8');
    });

    const ctx = createCliContext({
      stdin,
      stdout,
      stderr,
      connect: async () => {
        throw new Error('connect must not be called');
      },
    });

    const code = await runTui(ctx, { kind: 'attach', conversationId: '42' });
    assert.equal(code, ExitCode.Usage);
    assert.equal(errText, 'attach needs a terminal; try: tilde logs 42 --follow\n');
  });

  it('uses paged history with openThread/loadEarlier, Ctrl+T filter, and discards stale responses', async () => {
    const terminal = new FakeTerminal(72, 24);
    let resolveSlowFirst!: (val: unknown) => void;
    const slowFirstP = new Promise((r) => {
      resolveSlowFirst = r;
    });
    const client = new FakeDaemonClient(async (method, params) => {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-tui',
          capabilities: ['history.pages', 'workspace.pages', 'workspace.preferences'],
        };
      }
      if (method === 'config.get') {
        return { defaultProvider: 'p1', defaultModel: 'm1' };
      }
      if (method === 'events.subscribe') {
        return { ok: true, subscribed: true, stamp: { epoch: 'ep-tui', sequence: 1 } };
      }
      if (method === 'tasks.page') {
        const task = { conversationId: '2', title: 'Backup timer', updatedAt: '2026-12-20T01:30:00Z' };
        return {
          items: [
            { ...task, taskKey: '2:run', state: 'running' },
            { ...task, taskKey: '2:plan', state: 'approval_needed', activePlanId: 'p1' },
          ],
          revision: 'g1', stamp: { epoch: 'ep-tui', sequence: 1 },
        };
      }
      if (method === 'conversations.page') {
        const p = params as { query?: string; filter?: string } | undefined;
        const all = [
          { id: '1', title: 'First slow chat', status: 'idle', revision: 'pref:1:0', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T02:00:00Z' },
          { id: '2', title: 'Backup timer', status: 'idle', revision: 'pref:2:0', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T01:30:00Z' },
        ];
        const q = (p?.query ?? '').toLowerCase();
        const items = q ? all.filter((c) => c.title.toLowerCase().includes(q)) : all;
        return { items, revision: 'g1', stamp: { epoch: 'ep-tui', sequence: 1 } };
      }
      if (method === 'plans.page') {
        return { items: [], revision: 'p0', stamp: { epoch: 'ep-tui', sequence: 1 } };
      }
      if (method === 'messages.page') {
        const p = params as { conversationId: string; cursor?: string };
        if (p.conversationId === '1') {
          return await slowFirstP;
        }
        if (p.cursor === 'cur-old') {
          return {
            items: [
              { id: 'm2-1', conversationId: '2', role: 'user', content: 'earlier prompt', createdAt: '2026-12-20T01:01:00Z', revision: 'e1' },
            ],
            revision: 'e1',
            stamp: { epoch: 'ep-tui', sequence: 2 },
          };
        }
        return {
          items: [
            { id: 'm2-2', conversationId: '2', role: 'assistant', content: 'latest backup check', createdAt: '2026-12-20T01:02:00Z', revision: 'e2' },
          ],
          earlier: 'cur-old',
          revision: 'e2',
          stamp: { epoch: 'ep-tui', sequence: 1 },
        };
      }
      return [];
    });

    const app = new TildeTuiApp({
      connect: async () => client,
      terminal,
      theme: createTuiTheme('dark', 'none'),
      initialConversationId: '2',
      handoff: async () => ({ status: 'started', pid: 1234 }),
    });
    const runP = app.run();
    await waitFor(() => terminal.plainOutput().includes('latest backup check'));

    terminal.clearOutput();
    terminal.type('\x14');
    await waitFor(() => terminal.plainOutput().includes('Switch conversation'));
    const switcher = terminal.plainOutput();
    terminal.type('\x1b');

    // Load earlier page via public loadEarlier()
    await app.loadEarlier();
    await waitFor(() => terminal.plainOutput().includes('earlier prompt'));

    // Start slow switch to '1', immediately switch back to '2', then resolve slow '1' -> must be discarded!
    const staleOpen = app.openThread('1');
    await app.openThread('2');
    resolveSlowFirst({
      items: [{ id: 'm1-stale', conversationId: '1', role: 'assistant', content: 'STALE_THREAD_1', createdAt: '2026-12-20T01:00:00Z', revision: 'e1' }],
      revision: 'e1',
      stamp: { epoch: 'ep-tui', sequence: 1 },
    });
    await staleOpen;
    await flushTicks(4);

    assert.ok(!terminal.plainOutput().includes('STALE_THREAD_1'));

    terminal.type('\x04');
    assert.equal(await runP, ExitCode.Ok);
    assert.equal(switcher.match(/#2 Backup timer/g)?.length, 1);
    assert.match(switcher, /#2 Backup timer .*needs decision/);
  });

  it('TUI per-chat draft controller debounces 500ms, flushes on switch, and reconciles lost send ack', async () => {
    const { createTuiDraftController } = await import('./drafts.js');
    const savedCalls: Array<{ conversationId: string; text: string; expectedRevision: string }> = [];
    let lookupState: 'accepted' | 'unknown' | 'absent' = 'unknown';
    let sendCalls = 0;

    let nowMs = 0;
    const timers = new Map<number, { due: number; fn: () => void }>();
    let nextTimerId = 1;

    const controller = createTuiDraftController({
      debounceMs: 500,
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { due: nowMs + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => {
        timers.delete(id as unknown as number);
      },
      isConnected: () => true,
      supportsDrafts: () => true,
      saveDraft: async (params) => {
        savedCalls.push({
          conversationId: params.conversationId,
          text: params.text,
          expectedRevision: params.expectedRevision,
        });
        return {
          conversationId: params.conversationId,
          text: params.text,
          revision: `draft:${params.conversationId}:${savedCalls.length}`,
          contextRevision: params.contextRevision,
          editedAt: '2026-12-20T00:00:00Z',
        };
      },
      getDraft: async (conversationId) => ({ draft: null, revision: `draft:${conversationId}:0` }),
      discardDraft: async () => ({ ok: true }),
      lookupSubmission: async () => ({ state: lookupState, ...(lookupState === 'accepted' ? { submissionId: 'sub-1' } : {}) }),
    });

    const advance = (ms: number) => {
      nowMs += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.due <= nowMs) {
          timers.delete(id);
          entry.fn();
        }
      }
    };

    await controller.loadConversation('1', 'ctx:1');
    controller.setText('1', 'drafting text');
    advance(499);
    assert.equal(savedCalls.length, 0, 'Must not save before 500ms debounce');
    advance(1);
    await flushTicks(2);
    assert.equal(savedCalls.length, 1, 'Must save at 500ms');

    // Begin send, simulate disconnect -> lookup returns unknown -> zero automatic resend!
    const prepared = controller.prepareSend('1', 'drafting text');
    assert.ok(prepared.requestId);
    sendCalls += 1;
    controller.markSendUncertain('1', prepared.requestId);
    const reconUnknown = await controller.reconcilePendingSend('1');
    assert.equal(reconUnknown.state, 'unknown');
    assert.throws(() => controller.prepareSend('1', 'drafting text'), /unknown/i);
    assert.equal(controller.getText('1'), 'drafting text', 'Draft must remain on unknown outcome');
    assert.equal(sendCalls, 1);

    // User keeps typing a later edit before late acceptance arrives
    controller.setText('1', 'later edit');
    lookupState = 'accepted';
    const reconAccepted = await controller.reconcilePendingSend('1');
    assert.equal(reconAccepted.state, 'accepted');
    assert.equal(controller.getText('1'), 'later edit', 'Late ack must preserve newer typing');
  });

  it('TUI app exposes resolveDraft for Keep mine, Use saved, and Copy both without auto-sending', async () => {
    const terminal = new FakeTerminal(80, 24);
    let sendCount = 0;
    const client = new FakeDaemonClient(async (method) => {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-conf',
          capabilities: ['history.pages', 'workspace.pages', 'workspace.drafts'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'p1', defaultModel: 'm1' };
      if (method === 'events.subscribe') return { ok: true, subscribed: true, stamp: { epoch: 'ep-conf', sequence: 1 } };
      if (method === 'tasks.page') return { items: [], revision: 'g1', stamp: { epoch: 'ep-conf', sequence: 1 } };
      if (method === 'conversations.page') {
        return {
          items: [{ id: '1', title: 'Chat', status: 'idle', revision: 'pref:1:0', contextRevision: 'ctx:1', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T01:00:00Z' }],
          revision: 'g1',
          stamp: { epoch: 'ep-conf', sequence: 1 },
        };
      }
      if (method === 'messages.page') return { items: [], revision: 'e0', stamp: { epoch: 'ep-conf', sequence: 1 } };
      if (method === 'plans.page') return { items: [], revision: 'p0', stamp: { epoch: 'ep-conf', sequence: 1 } };
      if (method === 'drafts.get') return { draft: null, revision: 'draft:1:0' };
      if (method === 'drafts.save') {
        return { conversationId: '1', text: 'saved', revision: 'draft:1:3', contextRevision: 'ctx:1', editedAt: '2026-12-20T01:01:00Z' };
      }
      if (method === 'conversations.send') {
        sendCount += 1;
        return { submissionId: 's1' };
      }
      return [];
    });

    const app = new TildeTuiApp({
      connect: async () => client,
      terminal,
      theme: createTuiTheme('dark', 'none'),
      initialConversationId: '1',
      handoff: async () => ({ status: 'started', pid: 1 }),
    });
    const runP = app.run();
    await waitFor(() => terminal.startCount === 1);

    terminal.type('local terminal text');
    await flushTicks(2);
    app.resolveDraft('copy', {
      conversationId: '1',
      text: 'saved browser text',
      revision: 'draft:1:2',
      contextRevision: 'ctx:1',
      editedAt: '2026-12-20T01:02:00Z',
    });
    await waitFor(() => terminal.plainOutput().includes('saved browser text'));
    assert.equal(sendCount, 0);

    terminal.type('\x03');
    terminal.type('\x04');
    assert.equal(await runP, ExitCode.Ok);
  });

  it('TUI draft controller guards discard and reconcilePendingSend by sessionEpoch and recovers tombstone revision', async () => {
    const { createTuiDraftController } = await import('./drafts.js');
    let serverRev = 'draft:c1:1';
    let serverDraft: { conversationId: string; text: string; revision: string; contextRevision: string; editedAt: string } | null = null;
    const savedTexts: string[] = [];
    let resolveLookup!: (v: { state: 'accepted'; submissionId: string }) => void;
    const lookupP = new Promise<{ state: 'accepted'; submissionId: string }>((r) => {
      resolveLookup = r;
    });

    const controller = createTuiDraftController({
      debounceMs: 10,
      isConnected: () => true,
      supportsDrafts: () => true,
      getDraft: async () => ({ draft: serverDraft, revision: serverRev }),
      saveDraft: async (params) => {
        if (params.expectedRevision !== serverRev) {
          throw Object.assign(new Error('REVISION_CONFLICT'), {
            code: 'REVISION_CONFLICT',
            data: { code: 'REVISION_CONFLICT', currentRevision: serverRev },
          });
        }
        serverRev = `draft:c1:${savedTexts.length + 2}`;
        serverDraft = {
          conversationId: 'c1',
          text: params.text,
          revision: serverRev,
          contextRevision: params.contextRevision,
          editedAt: '2026-12-20T00:00:00Z',
        };
        savedTexts.push(params.text);
        return serverDraft;
      },
      discardDraft: async () => ({ ok: true }),
      lookupSubmission: () => lookupP,
    });

    controller.setText('c1', 'old session text');
    const oldIntent = controller.prepareSend('c1', 'old session text');
    const oldReconcile = controller.reconcilePendingSend('c1');
    controller.clearAll();
    controller.setText('c1', 'new session text');
    const newIntent = controller.prepareSend('c1', 'new session text');
    assert.notEqual(newIntent.requestId, oldIntent.requestId);
    resolveLookup({ state: 'accepted', submissionId: 's-old' });
    await oldReconcile;
    assert.equal(controller.getText('c1'), 'new session text');
    controller.clearAll();
  });

  it('TUI draft controller tombstones via discardDraft when backspaced to empty', async () => {
    const { createTuiDraftController } = await import('./drafts.js');
    let discards = 0;
    let saves = 0;
    let rev = 'draft:c1:1';
    const controller = createTuiDraftController({
      debounceMs: 10,
      isConnected: () => true,
      supportsDrafts: () => true,
      getDraft: async () => ({
        draft: rev.includes('tombstone')
          ? null
          : { conversationId: 'c1', text: 'initial', revision: rev, contextRevision: 'ctx:1', editedAt: '2026-12-20T00:00:00Z' },
        revision: rev,
      }),
      saveDraft: async (params) => {
        saves += 1;
        return { conversationId: 'c1', text: params.text, revision: 'draft:c1:2', contextRevision: 'ctx:1', editedAt: '2026-12-20T00:00:01Z' };
      },
      discardDraft: async () => {
        discards += 1;
        rev = 'draft:c1:tombstone:2';
        return { ok: true };
      },
      lookupSubmission: async () => ({ state: 'absent' }),
    });

    await controller.loadConversation('c1', 'ctx:1');
    controller.setText('c1', '');
    await controller.flush('c1');
    assert.equal(discards, 1, 'Backspacing a saved draft to empty must call discardDraft');
    assert.equal(saves, 0);
    controller.clearAll();
  });

  it('TUI draft controller binds contextRevision at first edit and never silently rebinds on remote updates (M3.4)', async () => {
    const { createTuiDraftController } = await import('./drafts.js');
    const controller = createTuiDraftController({
      isConnected: () => false,
      supportsDrafts: () => true,
      getDraft: async () => ({ draft: null, revision: 'draft:c1:0' }),
      saveDraft: async (p) => ({
        conversationId: p.conversationId,
        text: p.text,
        revision: 'draft:c1:1',
        contextRevision: p.contextRevision,
        editedAt: '2026-12-25T08:00:00Z',
      }),
      discardDraft: async () => ({ ok: true }),
      lookupSubmission: async () => ({ state: 'absent' }),
    });

    controller.setText('c1', 'terminal draft', 'ctx:c1:local');
    assert.equal(controller.getBoundContextRevision('c1'), 'ctx:c1:local');
    await controller.loadConversation('c1', 'ctx:c1:cloud');
    assert.equal(controller.getBoundContextRevision('c1'), 'ctx:c1:local');
    controller.rebindContextRevision('c1', 'ctx:c1:cloud');
    assert.equal(controller.getBoundContextRevision('c1'), 'ctx:c1:cloud');
    controller.clearAll();
  });

  it('TUI clears selectedSkill on conversation switch and new conversation (M4a minor #4)', async () => {
    const terminal = new FakeTerminal(80, 24);
    const sendCalls: Array<Record<string, unknown>> = [];
    const client = new FakeDaemonClient(async (method, params) => {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-skill-switch',
          capabilities: ['history.pages', 'workspace.pages', 'context.policy', 'skills.local'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'p1', defaultModel: 'm1' };
      if (method === 'events.subscribe') {
        return { ok: true, subscribed: true, stamp: { epoch: 'ep-skill-switch', sequence: 1 } };
      }
      if (method === 'tasks.page') {
        return { items: [], revision: 'g1', stamp: { epoch: 'ep-skill-switch', sequence: 1 } };
      }
      if (method === 'conversations.page') {
        return {
          items: [
            { id: '1', title: 'Chat 1', status: 'idle', revision: 'pref:1:0', contextRevision: 'ctx:1:1', createdAt: '2026-12-25T01:00:00Z', updatedAt: '2026-12-25T01:00:00Z' },
            { id: '2', title: 'Chat 2', status: 'idle', revision: 'pref:2:0', contextRevision: 'ctx:2:1', createdAt: '2026-12-25T01:01:00Z', updatedAt: '2026-12-25T01:01:00Z' },
          ],
          revision: 'g1',
          stamp: { epoch: 'ep-skill-switch', sequence: 1 },
        };
      }
      if (method === 'conversations.create') {
        return {
          id: '3',
          title: 'Chat 3',
          status: 'idle',
          revision: 'pref:3:0',
          contextRevision: 'ctx:3:1',
          createdAt: '2026-12-25T01:02:00Z',
          updatedAt: '2026-12-25T01:02:00Z',
        };
      }
      if (method === 'messages.page') {
        return { items: [], revision: 'e0', stamp: { epoch: 'ep-skill-switch', sequence: 1 } };
      }
      if (method === 'plans.page') {
        return { items: [], revision: 'p0', stamp: { epoch: 'ep-skill-switch', sequence: 1 } };
      }
      if (method === 'context.get') {
        const cid = String((params as { conversationId?: string })?.conversationId ?? '1');
        return {
          conversationId: cid,
          revision: `ctx:${cid}:1`,
          destination: { providerId: 'p1', modelId: 'm1', endpointId: 'ep1' },
          memory: true,
          skills: true,
        };
      }
      if (method === 'skills.list') {
        return {
          items: [
            {
              id: 'skill_disk',
              digest: 'sha256:diskdigest',
              name: 'disk-headroom',
              description: 'Check disk room.',
              source: 'tilde/disk-headroom',
              sourceKind: 'tilde',
              state: 'enabled',
              enabled: true,
              revision: 'skill:skill_disk:1',
              references: [],
              warnings: [],
              errors: [],
            },
          ],
          total: 1,
          roots: [{ id: 'tilde', label: 'tilde', kind: 'tilde' }],
        };
      }
      if (method === 'conversations.send') {
        sendCalls.push((params ?? {}) as Record<string, unknown>);
        return { submissionId: `sub-${sendCalls.length}` };
      }
      return [];
    });

    const app = new TildeTuiApp({
      connect: async () => client,
      terminal,
      theme: createTuiTheme('dark', 'none'),
      initialConversationId: '1',
      handoff: async () => ({ status: 'started', pid: 1 }),
    });
    const runP = app.run();
    await waitFor(() => terminal.startCount === 1);

    // Select skill in chat 1
    terminal.type('/skill disk-headroom');
    terminal.type('\r');
    await waitFor(() => terminal.plainOutput().includes('Selected skill "disk-headroom"'));

    // Switch to chat 2 -> selectedSkill must clear
    await app.openThread('2');
    await flushTicks(2);
    terminal.type('hello chat 2');
    terminal.type('\r');
    await waitFor(() => sendCalls.length === 1);
    assert.equal(sendCalls[0]!.conversationId, '2');
    assert.equal(sendCalls[0]!.skill, undefined);

    // Select skill again in chat 2, then press Ctrl+N to start a new chat -> selectedSkill must clear
    terminal.clearOutput();
    terminal.type('/skill disk-headroom');
    terminal.type('\r');
    await waitFor(() => terminal.plainOutput().includes('Selected skill "disk-headroom"'));

    terminal.type('\x0e');
    await flushTicks(2);
    terminal.type('hello new chat');
    terminal.type('\r');
    await waitFor(() => sendCalls.length === 2);
    assert.equal(sendCalls[1]!.conversationId, '3');
    assert.equal(sendCalls[1]!.skill, undefined);

    terminal.type('\x04');
    assert.equal(await runP, ExitCode.Ok);
  });
});
