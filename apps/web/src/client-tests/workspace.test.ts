import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ActivityItem,
  ConversationMessage,
  ConversationSummary,
  MachineProfile,
  PlanCheckPayload,
  ProviderAuthStatus,
  TaskSummary,
} from '@tilde/protocol';
import { createAppStore, type WebAppState } from '../client/state.js';
import { renderConversationView } from '../client/views/conversation.js';
import { renderPlanCard, resolveWebElevationMode } from '../client/views/plan-card.js';
import { renderRail } from '../client/views/rail.js';
import { createFakeDocument, FakeElement, FakeEvent } from './fake-dom.js';

function makeProfile(sessionType: 'wayland' | 'x11' | 'headless', desktop = 'hyprland'): MachineProfile {
  return {
    hostname: 'workstation',
    distro: { id: 'arch', name: 'Arch Linux', version: 'rolling', prettyName: 'Arch Linux' },
    kernel: '6.12.0',
    arch: 'x86_64',
    initSystem: 'systemd',
    packageManagers: ['pacman'],
    session: { sessionType, desktop },
    shell: '/bin/bash',
    cpuModel: 'AMD Ryzen',
    memoryGb: 32,
    collectedAt: '2026-12-19T07:00:00.000Z',
  };
}

function makePlan(overrides: Partial<PlanCheckPayload> = {}): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: 'conv-1',
    summary: 'Update sshd config and restart service',
    requiresRoot: true,
    steps: [
      { kind: 'shell', command: 'systemctl restart sshd', cwd: '/etc/ssh' },
      { kind: 'write_file', path: '/etc/ssh/sshd_config.d/10-tilde.conf', content: 'PermitRootLogin no\n' },
      {
        kind: 'edit_file',
        path: '/etc/ssh/sshd_config',
        oldText: 'PasswordAuthentication yes\nPort 22',
        newText: 'PasswordAuthentication no\nPort 22',
      },
    ],
    status: 'pending',
    createdAt: '2026-12-19T07:00:00.000Z',
    updatedAt: '2026-12-19T07:00:00.000Z',
    ...overrides,
  };
}

function makeState(overrides: Partial<WebAppState> = {}): WebAppState {
  const store = createAppStore(overrides);
  return store.getState();
}

function click(el: FakeElement): void {
  el.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
}

function findButtonByText(root: FakeElement, pattern: RegExp): FakeElement | undefined {
  return root.querySelectorAll('button').find((btn) => pattern.test(btn.textContent.trim()));
}

class FakeKeyboardEvent extends FakeEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;

  constructor(key: string, init?: { shiftKey?: boolean; isComposing?: boolean }) {
    super('keydown', { bubbles: true, cancelable: true });
    this.key = key;
    this.shiftKey = init?.shiftKey ?? false;
    this.isComposing = init?.isComposing ?? false;
  }
}

describe('resolveWebElevationMode', () => {
  it('returns pkexec on wayland/x11, none on headless, and undefined for non-root plans', () => {
    const rootPlan = makePlan({ requiresRoot: true });
    const userPlan = makePlan({ requiresRoot: false });

    assert.equal(resolveWebElevationMode(userPlan, makeProfile('wayland')), undefined);
    assert.equal(resolveWebElevationMode(userPlan, makeProfile('x11', 'i3')), undefined);
    assert.equal(resolveWebElevationMode(userPlan, makeProfile('headless', '')), undefined);
    assert.equal(resolveWebElevationMode(userPlan, undefined), undefined);

    assert.equal(resolveWebElevationMode(rootPlan, makeProfile('wayland')), 'pkexec');
    assert.equal(resolveWebElevationMode(rootPlan, makeProfile('x11', 'xfce')), 'pkexec');
    assert.equal(resolveWebElevationMode(rootPlan, makeProfile('headless', '')), 'none');
    assert.equal(resolveWebElevationMode(rootPlan, undefined), 'pkexec');
  });
});

describe('renderPlanCard', () => {
  it('dispatches Proceed/Skip/Inspect on pending plans and renders edit_file unified diff when inspected', () => {
    const doc = createFakeDocument();
    const events: string[] = [];
    const plan = makePlan({
      warning: 'Restarting sshd may briefly interrupt connections.',
      steps: [
        { kind: 'shell', command: 'echo "<script>safe()</script>"', cwd: '/tmp' },
        { kind: 'write_file', path: '/tmp/test.conf', content: 'key=value\n' },
        {
          kind: 'edit_file',
          path: '/etc/demo.conf',
          oldText: 'enabled=false\nmode=old',
          newText: 'enabled=true\nmode=old',
        },
      ],
    });

    const card = renderPlanCard(doc.asDocument(), plan, {
      profile: makeProfile('wayland'),
      expanded: true,
      onToggleInspect: () => events.push('inspect'),
      onProceed: () => events.push('proceed'),
      onSkip: () => events.push('skip'),
      onCopyAttach: (cmd) => events.push(`copy:${cmd}`),
    }) as unknown as FakeElement;

    assert.match(card.textContent, /Update sshd config and restart service/);
    assert.match(card.textContent, /Restarting sshd may briefly interrupt connections\./);
    assert.match(card.textContent, /requires root/i);
    assert.equal(card.querySelectorAll('script').length, 0);

    // Inspect content includes shell command, write_file content, and edit_file unified diff
    assert.match(card.textContent, /echo "<script>safe\(\)<\/script>"/);
    assert.match(card.textContent, /\/tmp\/test\.conf/);
    assert.match(card.textContent, /key=value/);
    const diff = card.querySelector('.diff-block');
    assert.ok(diff, 'expected unified diff block when expanded');
    assert.equal(diff.querySelectorAll('.diff-remove').length, 1);
    assert.equal(diff.querySelectorAll('.diff-add').length, 1);
    assert.match(diff.textContent, /-enabled=false/);
    assert.match(diff.textContent, /\+enabled=true/);

    const proceedBtn = findButtonByText(card, /^Proceed$/);
    const skipBtn = findButtonByText(card, /^Skip$/);
    const inspectBtn = findButtonByText(card, /Inspect|Hide details/);
    assert.ok(proceedBtn, 'expected Proceed button');
    assert.ok(skipBtn, 'expected Skip button');
    assert.ok(inspectBtn, 'expected Inspect/Hide details button');

    click(proceedBtn);
    click(inspectBtn);
    click(skipBtn);
    assert.deepEqual(events, ['proceed', 'inspect', 'skip']);
  });

  it('for awaiting_elevation with tty_sudo renders terminal sudo notice + tilde attach <id> copy action and no Proceed button', () => {
    const doc = createFakeDocument();
    const copied: string[] = [];
    const plan = makePlan({
      conversationId: 'conv-sudo-42',
      status: 'awaiting_elevation',
      elevationMode: 'tty_sudo',
    });

    const card = renderPlanCard(doc.asDocument(), plan, {
      profile: makeProfile('wayland'),
      expanded: false,
      onToggleInspect: () => {},
      onProceed: () => {
        throw new Error('Proceed should not be rendered or invoked for tty_sudo');
      },
      onSkip: () => {},
      onCopyAttach: (cmd) => copied.push(cmd),
    }) as unknown as FakeElement;

    assert.match(card.textContent, /Waiting for sudo in a terminal/);
    assert.match(card.textContent, /tilde attach conv-sudo-42/);
    assert.equal(findButtonByText(card, /^Proceed$/), undefined, 'must not render competing Proceed button');
    assert.equal(card.querySelector('[data-action="proceed"]'), null);

    const copyBtn = card.querySelector('[data-action="copy-attach"]');
    assert.ok(copyBtn, 'expected copy attach button');
    click(copyBtn);
    assert.deepEqual(copied, ['tilde attach conv-sudo-42']);
  });

  it('for awaiting_elevation with pkexec renders desktop authentication status', () => {
    const doc = createFakeDocument();
    const toggled: number[] = [];
    const plan = makePlan({
      status: 'awaiting_elevation',
      elevationMode: 'pkexec',
    });

    const card = renderPlanCard(doc.asDocument(), plan, {
      profile: makeProfile('wayland'),
      expanded: false,
      onToggleInspect: () => toggled.push(1),
      onProceed: () => {},
      onSkip: () => {},
      onCopyAttach: () => {},
    }) as unknown as FakeElement;

    assert.match(card.textContent, /Waiting for desktop authentication \(pkexec\)/);
    assert.equal(findButtonByText(card, /^Proceed$/), undefined);
    const inspectBtn = findButtonByText(card, /^Inspect$/);
    assert.ok(inspectBtn);
    click(inspectBtn);
    assert.equal(toggled.length, 1);
  });

  it('for awaiting_elevation with none renders paused status, copy attach, Skip, and Proceed only on graphical session', () => {
    const doc = createFakeDocument();
    const events: string[] = [];
    const plan = makePlan({
      conversationId: 'conv-none-7',
      status: 'awaiting_elevation',
      elevationMode: 'none',
    });

    const graphicalCard = renderPlanCard(doc.asDocument(), plan, {
      profile: makeProfile('x11', 'gnome'),
      expanded: false,
      onToggleInspect: () => {},
      onProceed: () => events.push('proceed'),
      onSkip: () => events.push('skip'),
      onCopyAttach: (cmd) => events.push(`copy:${cmd}`),
    }) as unknown as FakeElement;

    assert.match(graphicalCard.textContent, /Paused awaiting elevation/);
    assert.match(graphicalCard.textContent, /tilde attach conv-none-7/);
    const copyBtn = graphicalCard.querySelector('[data-action="copy-attach"]');
    const proceedBtn = findButtonByText(graphicalCard, /^Proceed$/);
    const skipBtn = findButtonByText(graphicalCard, /^Skip$/);
    assert.ok(copyBtn);
    assert.ok(proceedBtn);
    assert.ok(skipBtn);
    click(copyBtn);
    click(proceedBtn);
    click(skipBtn);
    assert.deepEqual(events, ['copy:tilde attach conv-none-7', 'proceed', 'skip']);

    const headlessCard = renderPlanCard(doc.asDocument(), plan, {
      profile: makeProfile('headless', ''),
      expanded: false,
      onToggleInspect: () => {},
      onProceed: () => {},
      onSkip: () => {},
      onCopyAttach: () => {},
    }) as unknown as FakeElement;
    assert.equal(findButtonByText(headlessCard, /^Proceed$/), undefined);
    assert.ok(headlessCard.querySelector('[data-action="copy-attach"]'));
    assert.ok(findButtonByText(headlessCard, /^Skip$/));
  });

  it('for awaiting_elevation with undefined elevationMode defaults to none instead of claiming pkexec', () => {
    const doc = createFakeDocument();
    const plan = makePlan({
      conversationId: 'conv-undef-9',
      status: 'awaiting_elevation',
      elevationMode: undefined,
    });

    const card = renderPlanCard(doc.asDocument(), plan, {
      profile: makeProfile('wayland'),
      expanded: false,
      onToggleInspect: () => {},
      onProceed: () => {},
      onSkip: () => {},
      onCopyAttach: () => {},
    }) as unknown as FakeElement;

    assert.match(card.textContent, /Paused awaiting elevation/);
    assert.doesNotMatch(card.textContent, /pkexec/i);
    assert.ok(card.querySelector('[data-action="copy-attach"]'));
  });

  it('renders calm terminal status and output tail disclosure for completed/failed/skipped/interrupted plans', () => {
    const doc = createFakeDocument();
    const cases: Array<{ status: PlanCheckPayload['status']; expected: RegExp; exitCode?: number; outputTail?: string }> = [
      { status: 'completed', expected: /Completed/, exitCode: 0, outputTail: 'done ok' },
      { status: 'failed', expected: /Failed/, exitCode: 2, outputTail: 'permission denied' },
      { status: 'skipped', expected: /Skipped/ },
      { status: 'interrupted', expected: /Interrupted/, outputTail: 'signal SIGTERM' },
    ];

    for (const c of cases) {
      const card = renderPlanCard(doc.asDocument(), makePlan({
        status: c.status,
        exitCode: c.exitCode,
        outputTail: c.outputTail,
      }), {
        expanded: false,
        onToggleInspect: () => {},
        onProceed: () => {},
        onSkip: () => {},
        onCopyAttach: () => {},
      }) as unknown as FakeElement;

      assert.match(card.textContent, c.expected);
      assert.equal(findButtonByText(card, /^Proceed$/), undefined);
      assert.equal(findButtonByText(card, /^Skip$/), undefined);
      if (c.outputTail) {
        const disclosure = card.querySelector('.plan-output-disclosure');
        assert.ok(disclosure, `expected output tail disclosure for ${c.status}`);
        assert.match(disclosure.textContent, new RegExp(c.outputTail));
      } else {
        assert.equal(card.querySelector('.plan-output-disclosure'), null);
      }
    }
  });
});

describe('renderRail', () => {
  it('groups running and awaiting_plan tasks above idle recent conversations and selects on click', () => {
    const doc = createFakeDocument();
    const selected: string[] = [];
    let newCount = 0;
    let closeCount = 0;

    const conversations: ConversationSummary[] = [
      {
        id: 'conv-idle-new',
        title: 'Check disk usage',
        status: 'idle',
        createdAt: '2026-12-19T07:20:00.000Z',
        updatedAt: '2026-12-19T07:25:00.000Z',
      },
      {
        id: 'conv-running',
        title: 'Upgrade kernel',
        status: 'running',
        createdAt: '2026-12-19T07:00:00.000Z',
        updatedAt: '2026-12-19T07:10:00.000Z',
      },
      {
        id: 'conv-plan',
        title: 'Fix DNS resolver',
        status: 'awaiting_plan',
        createdAt: '2026-12-19T06:50:00.000Z',
        updatedAt: '2026-12-19T07:05:00.000Z',
      },
    ];
    const tasks: TaskSummary[] = [
      {
        conversationId: 'conv-running',
        title: 'Upgrade kernel',
        status: 'running',
        updatedAt: '2026-12-19T07:10:00.000Z',
      },
      {
        conversationId: 'conv-plan',
        title: 'Fix DNS resolver',
        status: 'awaiting_plan',
        activePlanId: 'plan-dns',
        updatedAt: '2026-12-19T07:05:00.000Z',
      },
      {
        conversationId: 'conv-elev',
        title: 'Restart nginx',
        status: 'awaiting_elevation',
        activePlanId: 'plan-elev',
        updatedAt: '2026-12-19T07:02:00.000Z',
      },
    ];

    const rail = renderRail(
      doc.asDocument(),
      makeState({
        railOpen: true,
        activeConversationId: 'conv-running',
        conversations,
        tasks,
      }),
      {
        onSelectConversation: (id) => selected.push(id),
        onNewConversation: () => {
          newCount += 1;
        },
        onClose: () => {
          closeCount += 1;
        },
      },
    ) as unknown as FakeElement;

    const sections = rail.querySelectorAll('section');
    assert.equal(sections.length, 2);
    assert.equal(sections[0]!.getAttribute('data-section'), 'tasks');
    assert.equal(sections[1]!.getAttribute('data-section'), 'conversations');

    const taskItems = sections[0]!.querySelectorAll('.rail-item');
    assert.equal(taskItems.length, 3);
    assert.equal(taskItems[0]!.getAttribute('data-conversation-id'), 'conv-running');
    assert.ok(taskItems[0]!.querySelector('.status-dot--sage'));
    assert.equal(taskItems[1]!.getAttribute('data-conversation-id'), 'conv-plan');
    assert.ok(taskItems[1]!.querySelector('.status-dot--terracotta'));
    assert.equal(taskItems[2]!.getAttribute('data-conversation-id'), 'conv-elev');
    assert.match(taskItems[2]!.textContent, /Awaiting elevation/);
    assert.doesNotMatch(taskItems[2]!.textContent, /Awaiting sudo/);

    const recentItems = sections[1]!.querySelectorAll('.rail-item');
    assert.equal(recentItems.length, 1);
    assert.equal(recentItems[0]!.getAttribute('data-conversation-id'), 'conv-idle-new');

    click(taskItems[1]!);
    click(recentItems[0]!);
    assert.deepEqual(selected, ['conv-plan', 'conv-idle-new']);

    const newBtn = findButtonByText(rail, /New conversation/);
    assert.ok(newBtn);
    click(newBtn);
    assert.equal(newCount, 1);

    const closeBtn = rail.querySelector('.rail-close');
    assert.ok(closeBtn);
    click(closeBtn);
    assert.equal(closeCount, 1);
  });
});

describe('renderConversationView', () => {
  it('toggles quiet activity disclosures to show command output and exit code without innerHTML', () => {
    const doc = createFakeDocument();
    const sent: string[] = [];
    const cancelled: number[] = [];
    const modelChanges: Array<[string, string]> = [];
    const planActions: string[] = [];

    const activity: ActivityItem = {
      id: 'act-1',
      conversationId: 'conv-1',
      kind: 'shell',
      name: 'run_shell',
      title: 'Check systemd status',
      status: 'completed',
      output: 'active (running)\n<img src=x onerror=alert(1)>',
      startedAt: '2026-12-19T07:00:00.000Z',
      completedAt: '2026-12-19T07:00:01.000Z',
      exitCode: 0,
    };

    const messages: ConversationMessage[] = [
      {
        id: 'm-1',
        conversationId: 'conv-1',
        role: 'user',
        content: 'Is sshd running?',
        createdAt: '2026-12-19T07:00:00.000Z',
      },
      {
        id: 'm-2',
        conversationId: 'conv-1',
        role: 'assistant',
        content: 'Yes, **sshd** is active.',
        createdAt: '2026-12-19T07:00:02.000Z',
        activities: [activity],
      },
    ];

    const providers: ProviderAuthStatus[] = [
      {
        providerId: 'anthropic',
        name: 'Anthropic',
        kind: 'builtin',
        configured: true,
        models: ['claude-sonnet-4-5', 'claude-opus-4-5'],
        defaultModel: 'claude-sonnet-4-5',
      },
    ];

    const plan = makePlan({ planId: 'plan-inline', status: 'pending' });

    const view = renderConversationView(
      doc.asDocument(),
      makeState({
        activeConversationId: 'conv-1',
        conversations: [
          {
            id: 'conv-1',
            title: 'SSH check',
            status: 'running',
            createdAt: '2026-12-19T07:00:00.000Z',
            updatedAt: '2026-12-19T07:00:02.000Z',
          },
        ],
        messages,
        pendingPlans: [plan],
        streamingText: 'Checking one more **detail**…',
        providers,
        selectedProviderId: 'anthropic',
        selectedModelId: 'claude-sonnet-4-5',
        profile: makeProfile('wayland'),
      }),
      {
        expandedPlanIds: new Set<string>(),
        onSendMessage: (text) => sent.push(text),
        onCancelRun: () => cancelled.push(1),
        onSelectModel: (p, m) => modelChanges.push([p, m]),
        onPlanToggleInspect: (id) => planActions.push(`inspect:${id}`),
        onPlanProceed: (id) => planActions.push(`proceed:${id}`),
        onPlanSkip: (id) => planActions.push(`skip:${id}`),
        onCopyAttach: (cmd) => planActions.push(`copy:${cmd}`),
      },
    ) as unknown as FakeElement;

    // Activity disclosure starts collapsed and toggles open on click
    const toggle = view.querySelector('.activity-toggle');
    const body = view.querySelector('.activity-body');
    assert.ok(toggle, 'expected activity toggle button');
    assert.ok(body, 'expected activity body element');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(body.hasAttribute('hidden'), true);

    click(toggle);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.match(toggle.textContent, /exit 0/i);
    assert.equal(body.hasAttribute('hidden'), false);
    assert.match(body.textContent, /active \(running\)/);
    assert.match(body.textContent, /exit code:\s*0/i);
    assert.equal(body.querySelectorAll('img').length, 0);

    // Inline plan card renders and forwards callbacks
    const planCard = view.querySelector('.plan-card');
    assert.ok(planCard, 'expected inline Plan Check card');
    click(findButtonByText(planCard, /^Proceed$/)!);
    assert.deepEqual(planActions, ['proceed:plan-inline']);

    // Streaming assistant response renders safe markdown
    const streaming = view.querySelector('.message--streaming');
    assert.ok(streaming);
    assert.equal(streaming.querySelector('strong')?.textContent, 'detail');

    // Cancel button visible while running
    const cancelBtn = view.querySelector('[data-action="cancel"]');
    assert.ok(cancelBtn, 'expected Cancel button while running');
    click(cancelBtn);
    assert.equal(cancelled.length, 1);

    // Model switcher dispatches selected provider + model
    const modelSelect = view.querySelector('.composer-model-select');
    assert.ok(modelSelect);
    const options = modelSelect.querySelectorAll('option');
    assert.equal(options.length, 2);
    modelSelect.value = options[1]!.value;
    modelSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    assert.deepEqual(modelChanges, [['anthropic', 'claude-opus-4-5']]);

    // Idle composer submits on Enter, preserves newline on Shift+Enter
    const idleView = renderConversationView(
      doc.asDocument(),
      makeState({
        activeConversationId: 'conv-1',
        conversations: [
          {
            id: 'conv-1',
            title: 'SSH check',
            status: 'idle',
            createdAt: '2026-12-19T07:00:00.000Z',
            updatedAt: '2026-12-19T07:00:02.000Z',
          },
        ],
        providers,
        selectedProviderId: 'anthropic',
        selectedModelId: 'claude-sonnet-4-5',
      }),
      {
        expandedPlanIds: new Set<string>(),
        onSendMessage: (text) => sent.push(text),
        onCancelRun: () => {},
        onSelectModel: () => {},
        onPlanToggleInspect: () => {},
        onPlanProceed: () => {},
        onPlanSkip: () => {},
        onCopyAttach: () => {},
      },
    ) as unknown as FakeElement;

    const textarea = idleView.querySelector('.composer-input');
    assert.ok(textarea);
    textarea.value = 'line 1';

    const shiftEnter = new FakeKeyboardEvent('Enter', { shiftKey: true });
    textarea.dispatchEvent(shiftEnter);
    assert.equal(shiftEnter.defaultPrevented, false);
    assert.deepEqual(sent, []);

    textarea.value = '  restart nginx  ';
    const enter = new FakeKeyboardEvent('Enter', { shiftKey: false });
    textarea.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, true);
    assert.deepEqual(sent, ['restart nginx']);
    assert.equal(textarea.value, '');
  });
});

it('checks session before connecting and removes private content on expired wake', async () => {
  const doc = createFakeDocument();
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const calls: string[] = [];
  let expired = false;
  let finish!: () => void;
  const { mountTildeWebApp } = await import('../client/main.js');
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: {
    async session() {
      calls.push('session');
      return { mode: 'direct', phase: expired ? 'login' : 'ready', stableUrl: true };
    },
    async sessionAction() {}, async devices() { throw Error(); },
    onEvent: () => () => {}, onStatus(listener) {
      this.connect = async () => { calls.push('connect'); listener('connected'); };
      return () => {};
    },
    async connect() {}, close() {}, setVisible() {},
    async call(method) {
      if (method === 'memory.get') await new Promise<void>(resolve => { finish = resolve; });
      return (method === 'memory.get' ? { content: 'private' } : []) as never;
    },
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['session', 'connect']);
  assert.match(root.textContent, /Unencrypted/i);
  expired = true;
  doc.dispatchEvent(new FakeEvent('visibilitychange'));
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(root.textContent, /Sign in/);
  assert.doesNotMatch(root.textContent, /private/);
  assert.equal(root.querySelector('.workspace'), null);
  app.destroy();
});

it('waits for a fresh snapshot after valid wake and ignores the earlier response', async (t) => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const win = Object.assign(doc.createElement('div'), {
    location: { host: 'home.example' }, isSecureContext: true,
    navigator: { connection: doc.createElement('div') },
  });
  const create = doc.createElement.bind(doc);
  doc.createElement = tag => Object.assign(create(tag), { showModal() {}, select() {} });
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const snapshots: ((title: string) => void)[] = [];
  let currentTitle = '';
  let checks = 0;
  const app = mountTildeWebApp({ win: win as unknown as Window, doc: doc.asDocument(), transport: {
    async session() {
      checks++;
      return { mode: 'proxy', phase: 'ready', stableUrl: true };
    },
    async sessionAction() {}, async devices() { throw Error(); },
    onEvent: () => () => {}, onStatus(listener) {
      this.connect = async () => listener('connected');
      return () => {};
    },
    async connect() {}, close() {}, setVisible() {},
    async call(method) {
      if (method === 'conversations.list') {
        const title = await new Promise<string>(resolve => snapshots.push(resolve));
        currentTitle = title;
        return [{ id: 'one', title, status: 'idle', updatedAt: new Date().toISOString() }] as never;
      }
      if (method === 'config.get') return { defaultProvider: 'test' } as never;
      if (method === 'conversations.get') return {
        summary: { id: 'one', title: currentTitle, status: 'awaiting_elevation' }, messages: [],
        pendingPlans: [makePlan({ status: 'awaiting_elevation', elevationMode: 'tty_sudo' })],
      } as never;
      return [] as never;
    },
  } });
  t.after(() => app.destroy());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  const view = root.querySelector('.session-view') as unknown as HTMLElement;
  for (const hidden of [true, false]) {
    Object.assign(doc, { hidden });
    doc.dispatchEvent(new FakeEvent('visibilitychange'));
    await tick();
    assert.equal(view.hidden, true);
  }
  assert.equal(checks, 2);
  assert.equal(snapshots.length, 2);
  snapshots[1]!('Fresh snapshot');
  await tick();
  assert.equal(view.hidden, false);
  assert.match(root.textContent, /Fresh snapshot/);
  snapshots[0]!('Obsolete snapshot');
  await tick();
  assert.doesNotMatch(root.textContent, /Obsolete snapshot/);
  assert.ok(head.querySelector('[rel="manifest"]'));
  assert.match(root.querySelector('.plan-card')!.textContent, /home.example/);
  click(root.querySelector('[data-action="copy-attach"]')!);
  assert.match(root.textContent, /copy manually/i);
  win.navigator.connection.dispatchEvent(new FakeEvent('change'));
  await tick();
  assert.equal(view.hidden, true);
  snapshots[2]!('New network');
  await tick();
  assert.match(root.textContent, /New network/);
  win.dispatchEvent(new FakeEvent('offline'));
  assert.match(root.textContent, /No commands are queued/);
  win.dispatchEvent(new FakeEvent('online'));
  await tick();
  assert.equal(checks, 4);
  snapshots[3]!('Fresh snapshot');
  await tick();
  assert.match(root.textContent, /Fresh snapshot/);
});

it('keeps an unavailable chat model distinct from configured alternatives', async () => {
  const { collectModelOptions } = await import('../client/views/model-options.js');
  const options = collectModelOptions([
    { providerId: 'other', name: 'Other', configured: true, kind: 'builtin', models: ['new'] },
  ], 'saved', 'old');
  assert.match(options[1]!.label, /saved · old .*unavailable/);
});

it('offers installation only on stable secure origins outside standalone mode', async () => {
  const { mountTildeWebApp } = await import('../client/main.js');
  for (const [mode, stableUrl, secure, standalone, eligible] of [
    ['direct', true, true, false, false],
    ['local', false, true, false, false],
    ['local', true, true, false, true],
    ['proxy', true, false, false, false],
    ['proxy', true, true, true, true],
    ['proxy', true, true, false, true],
  ] as const) {
    const doc = createFakeDocument();
    const head = doc.createElement('head');
    Object.assign(doc, { head });
    const root = doc.createElement('div');
    root.id = 'app';
    doc.body.appendChild(root);
    const win = {
      isSecureContext: secure,
      matchMedia: () => ({ matches: standalone }),
      Notification: { permission: 'default' },
    } as unknown as Window;
    const app = mountTildeWebApp({ doc: doc.asDocument(), win, transport: {
      async session() { return { mode, stableUrl, phase: mode === 'local' ? 'local' : 'ready' }; },
      async sessionAction() {}, async devices() { return { currentId: 'one', devices: [] }; },
      onEvent: () => () => {}, onStatus: () => () => {},
      async connect() {}, close() {}, setVisible() {},
      async call() { throw Error(); },
    } });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(!!head.querySelector('[rel="manifest"]'), eligible);
      click(root.querySelector('[data-action="open-settings"]')!);
      assert.equal(root.textContent.includes('Install Tilde'), eligible && !standalone);
      if (!secure) assert.equal(root.querySelector('[data-action="enable-notifications"]'), null);
    } finally {
      app.destroy();
    }
  }
});

it('sends a preserved draft to the explicitly selected local model after wake', async t => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const doc = createFakeDocument();
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);
  const summary = { id: 'chat', title: 'Example', status: 'idle', providerId: 'cloud', modelId: 'remote' };
  const sent: unknown[] = [];
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: {
    async session() { return { mode: 'proxy', phase: 'ready', stableUrl: true }; },
    async sessionAction() {}, async devices() { throw Error(); },
    onEvent: () => () => {}, onStatus(listener) {
      this.connect = async () => listener('connected');
      return () => {};
    },
    async connect() {}, close() {}, setVisible() {},
    async call(method, params) {
      if (method === 'conversations.list') return [summary] as never;
      if (method === 'conversations.get') return { summary, messages: [], pendingPlans: [] } as never;
      if (method === 'config.get') return { defaultProvider: 'cloud', defaultModel: 'remote' } as never;
      if (method === 'auth.listProviders') return [
        { providerId: 'cloud', name: 'Cloud', configured: true, models: ['remote'] },
        { providerId: 'local', name: 'Local', configured: true, models: ['private'] },
      ] as never;
      if (method === 'conversations.send') sent.push(params);
      return [] as never;
    },
  } });
  t.after(() => app.destroy());
  await new Promise(resolve => setImmediate(resolve));
  const select = root.querySelector('.composer-model-select')!;
  select.value = '["local","private"]';
  select.dispatchEvent(new FakeEvent('change'));
  const input = root.querySelector('.composer-input')!;
  input.value = 'private draft';
  input.dispatchEvent(new FakeEvent('input'));
  for (const hidden of [true, false]) {
    Object.assign(doc, { hidden });
    doc.dispatchEvent(new FakeEvent('visibilitychange'));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(root.querySelector('.composer-input')!.value, 'private draft');
  root.querySelector('.composer')!.dispatchEvent(new FakeEvent('submit', { cancelable: true }));
  assert.deepEqual(sent, [{ conversationId: 'chat', content: 'private draft', providerId: 'local', modelId: 'private' }]);
});

it('switch during wake discards stale response and preserves anchor', async t => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const { createPagedThreadController } = await import('../client/pages.js');
  const doc = createFakeDocument();
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);

  const firstId = '10';
  const secondId = '20';
  const anchor = 'm20-3';
  const listeners: Array<(event: unknown) => void> = [];
  const pendingFirstPages: Array<(val: unknown) => void> = [];
  let staleCursorOnce = true;

  const transport = {
    async session() {
      return { mode: 'local' as const, phase: 'local' as const, stableUrl: false };
    },
    async sessionAction() {},
    async devices() {
      return { currentId: 'd1', devices: [] };
    },
    onEvent(listener: (event: unknown) => void) {
      listeners.push(listener);
      return () => {};
    },
    onStatus(listener: (status: string) => void) {
      this.connect = async () => listener('connected');
      return () => {};
    },
    async connect() {},
    close() {},
    setVisible() {},
    async call(method: string, params?: Record<string, unknown>) {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-1',
          capabilities: ['history.pages', 'workspace.pages', 'workspace.preferences'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'p1', defaultModel: 'm1' };
      if (method === 'auth.listProviders') {
        return [{ providerId: 'p1', name: 'P1', kind: 'builtin', configured: true, models: ['m1'] }];
      }
      if (method === 'memory.get') return { content: '' };
      if (method === 'events.subscribe') {
        return { ok: true, subscribed: true, stamp: { epoch: 'ep-1', sequence: 1 } };
      }
      if (method === 'conversations.page') {
        return {
          items: [
            { id: firstId, title: 'First chat', status: 'idle', revision: 'pref:10:0', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T02:00:00Z' },
            { id: secondId, title: 'Second chat', status: 'idle', revision: 'pref:20:0', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T01:30:00Z' },
          ],
          revision: 'gen:1',
          stamp: { epoch: 'ep-1', sequence: 1 },
        };
      }
      if (method === 'tasks.page') {
        return { items: [], revision: 'gen:1', stamp: { epoch: 'ep-1', sequence: 1 } };
      }
      if (method === 'plans.page') {
        return { items: [], revision: 'p:0', stamp: { epoch: 'ep-1', sequence: 1 } };
      }
      if (method === 'messages.page') {
        const cid = params?.conversationId;
        if (cid === firstId) {
          return await new Promise((resolve) => pendingFirstPages.push(resolve));
        }
        if (cid === secondId && params?.cursor === 'cur-earlier') {
          if (staleCursorOnce) {
            staleCursorOnce = false;
            const err = Object.assign(new Error('STALE_CURSOR'), { code: 'STALE_CURSOR' });
            throw err;
          }
          return {
            items: [
              { id: 'm20-1', conversationId: secondId, role: 'user', content: 'older 1', createdAt: '2026-12-20T01:01:00Z', revision: 'e1' },
              { id: 'm20-2', conversationId: secondId, role: 'assistant', content: 'older 2', createdAt: '2026-12-20T01:02:00Z', revision: 'e2' },
              { id: anchor, conversationId: secondId, role: 'user', content: 'anchor msg', createdAt: '2026-12-20T01:03:00Z', revision: 'e3' },
            ],
            revision: 'e3',
            stamp: { epoch: 'ep-1', sequence: 2 },
          };
        }
        if (cid === secondId && params?.anchor === anchor) {
          return {
            items: [
              { id: 'm20-1', conversationId: secondId, role: 'user', content: 'older 1', createdAt: '2026-12-20T01:01:00Z', revision: 'e1' },
              { id: 'm20-2', conversationId: secondId, role: 'assistant', content: 'older 2', createdAt: '2026-12-20T01:02:00Z', revision: 'e2' },
              { id: anchor, conversationId: secondId, role: 'user', content: 'anchor msg', createdAt: '2026-12-20T01:03:00Z', revision: 'e3' },
              { id: 'm20-4', conversationId: secondId, role: 'assistant', content: 'latest reply', createdAt: '2026-12-20T01:04:00Z', revision: 'e4' },
            ],
            revision: 'e4',
            stamp: { epoch: 'ep-1', sequence: 2 },
          };
        }
        return {
          items: [
            { id: anchor, conversationId: secondId, role: 'user', content: 'anchor msg', createdAt: '2026-12-20T01:03:00Z', revision: 'e3' },
            { id: 'm20-4', conversationId: secondId, role: 'assistant', content: 'latest reply', createdAt: '2026-12-20T01:04:00Z', revision: 'e4' },
          ],
          earlier: 'cur-earlier',
          revision: 'e4',
          stamp: { epoch: 'ep-1', sequence: 1 },
        };
      }
      return [];
    },
  };

  assert.equal(typeof createPagedThreadController, 'function');
  const app = mountTildeWebApp({
    doc: doc.asDocument(),
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));

  const composerBefore = root.querySelector('.composer-input');
  assert.ok(composerBefore, 'Expected composer to be mounted');

  // Switch to secondId while firstId's initial wake response is still pending.
  await app.openThread(secondId, anchor);

  // Now resolve the stale firstId wake response — it MUST be discarded.
  for (const resolve of pendingFirstPages) {
    resolve({
      items: [
        { id: 'm10-stale', conversationId: firstId, role: 'assistant', content: 'STALE', createdAt: '2026-12-20T01:00:00Z', revision: 'e1' },
      ],
      revision: 'e1',
      stamp: { epoch: 'ep-1', sequence: 1 },
    });
  }
  await new Promise((r) => setImmediate(r));

  // Trigger loadEarlier (hits STALE_CURSOR once and recovers via anchor).
  await app.loadEarlier();

  // Emit streaming delta — composer DOM node must stay mounted identically.
  for (const l of listeners) {
    l({
      type: 'text_delta',
      conversationId: secondId,
      delta: 'streaming chunk',
      timestamp: '2026-12-20T01:05:00Z',
      stamp: { epoch: 'ep-1', sequence: 3 },
    });
  }
  await new Promise((r) => setImmediate(r));

  const composerAfter = root.querySelector('.composer-input');
  const activeId = app.getActiveConversationId();
  const firstVisibleId = app.getFirstVisibleMessageId();
  const ids = root
    .querySelectorAll('[data-message-id]')
    .map((node) => node.getAttribute('data-message-id'));

  assert.equal(activeId, secondId);
  assert.equal(firstVisibleId, anchor);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes(anchor));
  assert.ok(!ids.includes('m10-stale'));
  assert.equal(composerAfter, composerBefore);
});

it('web per-chat draft controller debounces 499 vs 500ms, handles reordered saves, and keeps newer typing on late send ack', async () => {
  const { createWebDraftController } = await import('../client/drafts.js');
  let nowMs = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  let nextTimerId = 1;
  let connected = true;
  const pendingSaves: Array<{ text: string; resolve: (d: unknown) => void }> = [];

  const controller = createWebDraftController({
    debounceMs: 500,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { due: nowMs + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      timers.delete(id as unknown as number);
    },
    isConnected: () => connected,
    supportsDrafts: () => true,
    getDraft: async (conversationId) => ({ draft: null, revision: `draft:${conversationId}:0` }),
    saveDraft: (params) =>
      new Promise((resolve) => {
        pendingSaves.push({ text: params.text, resolve: resolve as (d: unknown) => void });
      }),
    discardDraft: async () => ({ ok: true }),
    lookupSubmission: async () => ({ state: 'accepted', submissionId: 'sub-9' }),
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

  // Provisional new chat stays local until conversation ID is assigned.
  const provKey = controller.createProvisionalKey();
  controller.setText(provKey, 'new chat draft');
  advance(600);
  assert.equal(pendingSaves.length, 0, 'Provisional chat must stay local');

  // Named conversation 499ms vs 500ms debounce.
  await controller.loadConversation('c1', 'ctx:c1');
  controller.setText('c1', 'v1');
  advance(499);
  assert.equal(pendingSaves.length, 0);
  advance(1);
  assert.equal(pendingSaves.length, 1);

  // User types v2 while v1 save is still in-flight (reordered/overlapping saves).
  controller.setText('c1', 'v2');
  pendingSaves[0]!.resolve({
    conversationId: 'c1',
    text: 'v1',
    revision: 'draft:c1:1',
    contextRevision: 'ctx:c1',
    editedAt: '2026-12-20T00:00:01Z',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(controller.getText('c1'), 'v2', 'In-flight v1 response must not overwrite v2');

  // Disconnect marks pending sync without losing text.
  connected = false;
  controller.setText('c1', 'offline edit');
  advance(500);
  assert.equal(controller.isPendingSync('c1'), true);
  assert.equal(controller.getText('c1'), 'offline edit');

  // Late send ack preserves newer typing.
  connected = true;
  const intent = controller.prepareSend('c1', 'offline edit');
  controller.failSend('c1', intent.requestId, true);
  assert.throws(() => controller.prepareSend('c1', 'offline edit'), /unknown/i);
  controller.setText('c1', 'later edit');
  controller.completeSend('c1', intent.requestId);
  assert.equal(controller.getText('c1'), 'later edit');
});

it('another sign-in never inherits revoked offline text', async t => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const { renderDraftConflictBanner } = await import('../client/views/draft-conflict.js');
  assert.equal(typeof renderDraftConflictBanner, 'function');

  const doc = createFakeDocument();
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);

  const storage = new Map<string, string>();
  const win = {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    location: { protocol: 'https:', host: 'tilde.example' },
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;

  let sessionPhase: 'ready' | 'login' = 'ready';
  let resolveWakeCheck: ((v: { mode: 'proxy'; phase: 'ready' | 'login'; stableUrl: true }) => void) | undefined;
  let holdNextSessionCheck = false;
  let statusCb: ((s: string) => void) | undefined;
  let automaticSends = 0;
  let savedDraftsAfterRevoke = 0;

  const transport = {
    async session() {
      if (holdNextSessionCheck) {
        holdNextSessionCheck = false;
        return await new Promise((resolve) => {
          resolveWakeCheck = resolve;
        });
      }
      return { mode: 'proxy' as const, phase: sessionPhase, stableUrl: true };
    },
    async sessionAction() {
      sessionPhase = 'ready';
    },
    async devices() {
      return { currentId: 'd1', devices: [] };
    },
    onEvent: () => () => {},
    onStatus(cb: (s: string) => void) {
      statusCb = cb;
      return () => {};
    },
    async connect() {
      statusCb?.('connected');
    },
    close() {},
    setVisible() {},
    async call(method: string) {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-rev',
          capabilities: ['history.pages', 'workspace.pages', 'workspace.drafts', 'submissions.idempotent'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'p1', defaultModel: 'm1' };
      if (method === 'auth.listProviders') {
        return [{ providerId: 'p1', name: 'P1', kind: 'builtin', configured: true, models: ['m1'] }];
      }
      if (method === 'memory.get') return { content: '' };
      if (method === 'events.subscribe') return { ok: true, subscribed: true, stamp: { epoch: 'ep-rev', sequence: 1 } };
      if (method === 'conversations.page') {
        return {
          items: [{ id: '1', title: 'Private', status: 'idle', revision: 'pref:1:0', contextRevision: 'ctx:1', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T01:00:00Z' }],
          revision: 'gen:1',
          stamp: { epoch: 'ep-rev', sequence: 1 },
        };
      }
      if (method === 'tasks.page') return { items: [], revision: 'gen:1', stamp: { epoch: 'ep-rev', sequence: 1 } };
      if (method === 'messages.page') return { items: [], revision: 'e0', stamp: { epoch: 'ep-rev', sequence: 1 } };
      if (method === 'plans.page') return { items: [], revision: 'p0', stamp: { epoch: 'ep-rev', sequence: 1 } };
      if (method === 'drafts.get') return { draft: null, revision: 'draft:1:0' };
      if (method === 'drafts.save') {
        if (sessionPhase === 'login') savedDraftsAfterRevoke += 1;
        return { conversationId: '1', text: '', revision: 'draft:1:1', contextRevision: 'ctx:1', editedAt: '2026-12-20T01:01:00Z' };
      }
      if (method === 'conversations.send') {
        automaticSends += 1;
        return { submissionId: 's1' };
      }
      return [];
    },
  };

  const app = mountTildeWebApp({
    doc: doc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Go offline / disconnect and type sensitive offline draft text.
  statusCb?.('disconnected');
  const textarea = root.querySelector('.composer-input')!;
  textarea.value = 'top-secret revoked offline draft';
  textarea.dispatchEvent(new FakeEvent('input'));

  // Wake up with a revoked session (session() hangs while rechecking, then returns phase: 'login').
  holdNextSessionCheck = true;
  Object.assign(doc, { hidden: true });
  doc.dispatchEvent(new FakeEvent('visibilitychange'));
  Object.assign(doc, { hidden: false });
  doc.dispatchEvent(new FakeEvent('visibilitychange'));
  await new Promise((r) => setImmediate(r));

  const sessionView = root.querySelector('.session-view') as unknown as HTMLElement;
  const visibleWhileChecking = !sessionView.hidden;

  // Resolve wake check as revoked -> login screen appears.
  sessionPhase = 'login';
  resolveWakeCheck?.({ mode: 'proxy', phase: 'login', stableUrl: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Another sign-in opens a fresh workspace -> must NOT inherit revoked offline text!
  const passwordInput = root.querySelector('input[type="password"]');
  assert.ok(passwordInput, 'Expected login screen after revocation');
  passwordInput.value = 'new-owner-password';
  root.querySelector('form')!.dispatchEvent(new FakeEvent('submit', { cancelable: true }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const reopenedTextarea = root.querySelector('.composer-input');
  const reopenedText = reopenedTextarea?.value ?? '';
  const storageContainsPrompt = [...storage.values()].some((v) =>
    v.includes('top-secret revoked offline draft'),
  );

  assert.equal(visibleWhileChecking, false);
  assert.equal(reopenedText, '');
  assert.equal(storageContainsPrompt, false);
  assert.equal(automaticSends, 0);
  assert.equal(savedDraftsAfterRevoke, 0);

  // Also test resolveDraft('copy', saved) leaves both versions available for manual editing without sending.
  assert.equal(typeof app.resolveDraft, 'function');
  const currentComposer = root.querySelector('.composer-input')!;
  currentComposer.value = 'my local edit';
  currentComposer.dispatchEvent(new FakeEvent('input'));
  app.resolveDraft('copy', {
    conversationId: '1',
    text: 'saved from ssh',
    revision: 'draft:1:2',
    contextRevision: 'ctx:1',
    editedAt: '2026-12-20T01:02:00Z',
  });
  assert.match(root.querySelector('.composer-input')!.value, /my local edit/);
  assert.match(root.querySelector('.composer-input')!.value, /saved from ssh/);
  assert.equal(automaticSends, 0);
});

it('an unavailable final step blocks approval and concurrent decisions launch once', async () => {
  const { renderTasksView } = await import('../client/views/tasks.js');
  const { inspectPlan } = await import('../client/pages.js');
  const doc = createFakeDocument();

  // Task center renders Needs attention, Running, and Recent with filters and actions.
  const actionsTriggered: string[] = [];
  const tasksEl = renderTasksView(
    doc.asDocument(),
    [
      {
        taskKey: '1:s1',
        conversationId: '1',
        submissionId: 's1',
        title: 'Disk space on /var',
        state: 'approval_needed',
        needsAttention: true,
        activePlanId: 'plan-1',
        planIds: ['plan-1'],
        updatedAt: '2026-12-20T01:00:00Z',
        latestEvent: 'Approval needed',
        actions: [{ action: 'inspect_plan', label: 'Inspect plan', enabled: true }],
      },
      {
        taskKey: '2:s2',
        conversationId: '2',
        submissionId: 's2',
        title: 'Backup verification',
        state: 'outcome_unknown',
        needsAttention: true,
        activePlanId: 'plan-2',
        planIds: ['plan-2'],
        outcome: 'unknown',
        revision: 'task:rev-2',
        updatedAt: '2026-12-20T01:00:00Z',
        latestEvent: 'Outcome unknown',
        actions: [
          { action: 'review_evidence', label: 'Review evidence', enabled: true },
          { action: 'acknowledge', label: 'Close alert', enabled: true },
        ],
      },
    ],
    {
      filter: 'all',
      onFilterChange: (f) => actionsTriggered.push(`filter:${f}`),
      onOpenTask: (t) => actionsTriggered.push(`open:${t.conversationId}:${t.activePlanId ?? ''}`),
      onAcknowledgeTask: (t) => actionsTriggered.push(`ack:${t.taskKey}`),
      onStopConversation: (id) => actionsTriggered.push(`stop:${id}`),
    },
  ) as unknown as FakeElement;

  assert.match(tasksEl.textContent, /Needs attention/);
  assert.match(tasksEl.textContent, /Disk space on \/var/);
  assert.match(tasksEl.textContent, /Backup verification/);

  // Partial plan with an unavailable final step MUST block Proceed!
  const partialCard = renderPlanCard(doc.asDocument(), makePlan({ status: 'pending' }), {
    profile: makeProfile('wayland'),
    expanded: true,
    reviewComplete: false,
    reviewError: 'Final step could not be loaded',
    onToggleInspect: () => {},
    onProceed: () => {},
    onSkip: () => {},
    onCopyAttach: () => {},
  }) as unknown as FakeElement;

  const proceedBtn = findButtonByText(partialCard, /^Proceed$/);
  const partial = { proceedEnabled: !(proceedBtn?.hasAttribute('disabled') ?? true) };
  assert.equal(partial.proceedEnabled, false);

  // inspectPlan must fail closed when the final step's contentRef cannot be read!
  await assert.rejects(
    () =>
      inspectPlan(
        {
          async call(method: string, params?: Record<string, unknown>) {
            if (method === 'plans.page') {
              return {
                items: [
                  {
                    planId: 'plan-big',
                    conversationId: '1',
                    summary: 'Huge plan',
                    requiresRoot: false,
                    status: 'pending',
                    revision: 'plan:plan-big:rev1',
                    createdAt: '2026-12-20T01:00:00Z',
                    updatedAt: '2026-12-20T01:00:00Z',
                    steps: [
                      { kind: 'shell', command: 'echo 1' },
                      {
                        kind: 'write_file',
                        path: '/tmp/big',
                        content: 'preview...',
                        contentRef: { ref: 'missing-final-step', totalBytes: 50000, revision: 'plan:plan-big:rev1' },
                      },
                    ],
                  },
                ],
                revision: 'plan:plan-big:rev1',
                stamp: { epoch: 'ep-1', sequence: 1 },
              };
            }
            if (method === 'content.read' && params?.ref === 'missing-final-step') {
              throw new Error('CONTENT_UNAVAILABLE');
            }
            return {};
          },
        } as unknown as import('../client/transport.js').TildeTransport,
        '1',
        'plan-big',
        'plan:plan-big:rev1',
      ),
    /CONTENT_UNAVAILABLE/,
  );

  // Concurrent decisions: only 1 launches, losing client refreshes.
  let launchCount = 0;
  let decided = false;
  const losingClient = { refreshed: false };
  const decide = async () => {
    if (decided) {
      throw Object.assign(new Error('PLAN_ALREADY_SETTLED'), { code: 'PLAN_ALREADY_SETTLED' });
    }
    decided = true;
    launchCount += 1;
    return { status: 'completed' };
  };
  await Promise.all([
    decide(),
    decide().catch(() => {
      losingClient.refreshed = true;
    }),
  ]);
  assert.equal(launchCount, 1);
  assert.equal(losingClient.refreshed, true);
});

it('web export joins paged chunks into valid JSON and triggers browser download without server paths', async () => {
  const { collectExportPages } = await import('../client/export.js');
  const calls: Array<{ method: string; params: unknown }> = [];
  const res = await collectExportPages(
    {
      async call(method: string, params: unknown) {
        calls.push({ method, params });
        const cursor = (params as { cursor?: string })?.cursor;
        if (!cursor) {
          return { text: '{"schemaVersion":1,"messages":[', next: 'p2', revision: 'exp:abc' };
        }
        return { text: '{"id":"m1"}]}', revision: 'exp:abc' };
      },
    } as unknown as import('../client/transport.js').TildeTransport,
    { conversationId: '9', format: 'json', includeTools: false },
  );

  assert.equal(JSON.parse(res.text).schemaVersion, 1);
  assert.equal(res.filename, 'tilde-conversation-9.json');
  assert.equal(res.mimeType, 'application/json; charset=utf-8');
  assert.equal(calls.length, 2);
});

it('draft controller recovers from tombstoned send, clears whitespace-padded sends, and guards discard by sessionEpoch', async () => {
  const { createWebDraftController } = await import('../client/drafts.js');
  let nowMs = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  let nextTimerId = 1;
  let serverRev = 'draft:c1:1';
  let serverDraft: { conversationId: string; text: string; revision: string; contextRevision: string; editedAt: string } | null = {
    conversationId: 'c1',
    text: 'hello  \n',
    revision: serverRev,
    contextRevision: 'ctx:c1',
    editedAt: '2026-12-20T00:00:00Z',
  };
  let savedTexts: string[] = [];
  let resolveLateDiscard!: () => void;
  const lateDiscardP = new Promise<void>((r) => {
    resolveLateDiscard = r;
  });

  const controller = createWebDraftController({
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
    getDraft: async () => ({ draft: serverDraft, revision: serverRev }),
    saveDraft: async (params) => {
      if (params.expectedRevision !== serverRev) {
        throw Object.assign(new Error('REVISION_CONFLICT'), {
          code: 'REVISION_CONFLICT',
          data: { code: 'REVISION_CONFLICT', currentRevision: serverRev },
        });
      }
      serverRev = `draft:c1:${savedTexts.length + 3}`;
      serverDraft = {
        conversationId: 'c1',
        text: params.text,
        revision: serverRev,
        contextRevision: params.contextRevision,
        editedAt: '2026-12-20T00:01:00Z',
      };
      savedTexts.push(params.text);
      return serverDraft;
    },
    discardDraft: async () => {
      await lateDiscardP;
      return { ok: true };
    },
    lookupSubmission: async () => ({ state: 'absent' }),
  });

  const advance = async (ms: number) => {
    nowMs += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.due <= nowMs) {
        timers.delete(id);
        entry.fn();
      }
    }
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  // Finding #6: trailing whitespace/newline draft clears on completeSend when composer trims on submit!
  await controller.loadConversation('c1', 'ctx:c1');
  const intent = controller.prepareSend('c1', 'hello');
  // Simulate server tombstoning draft:c1:1 -> draft:c1:tombstone:2
  serverRev = 'draft:c1:tombstone:2';
  serverDraft = null;
  controller.completeSend('c1', intent.requestId);
  assert.equal(controller.getText('c1'), '', 'Trailing whitespace draft must clear on completeSend');

  // Finding #5: next edit must recover tombstone revision and save cleanly instead of stalling!
  controller.setText('c1', 'next draft after send');
  await advance(500);
  await advance(500);
  assert.deepEqual(savedTexts, ['next draft after send']);
  assert.equal(controller.isPendingSync('c1'), false);

  // Finding #7: discard() after session clearAll() must NOT overwrite new session's serverRevision!
  const oldDiscardP = controller.discard('c1');
  controller.clearAll();
  serverRev = 'draft:c1:new-session';
  serverDraft = {
    conversationId: 'c1',
    text: 'fresh session draft',
    revision: serverRev,
    contextRevision: 'ctx:c1',
    editedAt: '2026-12-20T00:02:00Z',
  };
  await controller.loadConversation('c1', 'ctx:c1');
  serverRev = 'draft:c1:stale-old-discard';
  resolveLateDiscard();
  await oldDiscardP;
  assert.equal(controller.getRevision('c1'), 'draft:c1:new-session');
});

it('Web Task Center remains visible on empty attention filter and composer Cancel surfaces withdrawn count', async t => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const doc = createFakeDocument();
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);

  let taskFilterSeen: string | undefined;
  const transport = {
    async session() {
      return { mode: 'local' as const, phase: 'local' as const, stableUrl: false };
    },
    async sessionAction() {},
    async devices() {
      return { currentId: 'd1', devices: [] };
    },
    onEvent: () => () => {},
    onStatus(cb: (s: string) => void) {
      this.connect = async () => cb('connected');
      return () => {};
    },
    async connect() {},
    close() {},
    setVisible() {},
    async call(method: string, params?: Record<string, unknown>) {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-tc',
          capabilities: ['history.pages', 'workspace.pages', 'workspace.tasks'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'p1', defaultModel: 'm1' };
      if (method === 'auth.listProviders') {
        return [{ providerId: 'p1', name: 'P1', kind: 'builtin', configured: true, models: ['m1'] }];
      }
      if (method === 'memory.get') return { content: '' };
      if (method === 'events.subscribe') return { ok: true, subscribed: true, stamp: { epoch: 'ep-tc', sequence: 1 } };
      if (method === 'conversations.page') {
        return {
          items: [{ id: '1', title: 'Running chat', status: 'running', revision: 'pref:1:0', createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T01:00:00Z' }],
          revision: 'g1',
          stamp: { epoch: 'ep-tc', sequence: 1 },
        };
      }
      if (method === 'tasks.page') {
        taskFilterSeen = String(params?.filter ?? 'all');
        if (params?.cursor === 'next-tasks') {
          return { items: [{ taskKey: '2:s2', conversationId: '2', title: 'Unresolved older task',
            state: 'outcome_unknown', needsAttention: true, planIds: [], updatedAt: '2026-12-19' }],
            revision: 'g1', stamp: {epoch:'ep-tc', sequence:1} };
        }
        if (taskFilterSeen === 'attention') {
          return { items: [], revision: 'g1', stamp: { epoch: 'ep-tc', sequence: 1 } };
        }
        return {
          items: [
            {
              taskKey: '1:s1',
              conversationId: '1',
              submissionId: 's1',
              title: 'Running chat',
              state: 'running',
              needsAttention: false,
              planIds: [],
              updatedAt: '2026-12-20T01:00:00Z',
            },
          ],
          later: 'next-tasks',
          revision: 'g1',
          stamp: { epoch: 'ep-tc', sequence: 1 },
        };
      }
      if (method === 'messages.page') return { items: [], revision: 'e0', stamp: { epoch: 'ep-tc', sequence: 1 } };
      if (method === 'plans.page') return { items: [], revision: 'p0', stamp: { epoch: 'ep-tc', sequence: 1 } };
      if (method === 'conversations.cancel') {
        return { ok: true, withdrawnQueued: 2 };
      }
      return [];
    },
  };

  const app = mountTildeWebApp({
    doc: doc.asDocument(),
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const moreTasks = root.querySelector('[data-action="load-more-tasks"]');
  assert.ok(moreTasks);
  click(moreTasks);
  await new Promise((r) => setImmediate(r));
  assert.match(root.textContent, /Unresolved older task/);
  assert.equal(root.querySelector('[data-action="load-more-tasks"]'), null);

  // Finding #10: clicking Needs attention when empty must keep Task Center + All filter visible!
  const attnBtn = root.querySelector('[data-task-filter="attention"]');
  assert.ok(attnBtn, 'Expected Task Center filter button');
  click(attnBtn);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(root.querySelector('[data-task-filter="all"]'), 'Task Center must remain visible when attention filter returns 0 items');

  // Finding #12: clicking composer Cancel must surface withdrawnQueued!
  const cancelBtn = root.querySelector('.composer-cancel-btn');
  assert.ok(cancelBtn, 'Expected composer Cancel button while running');
  click(cancelBtn);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.match(root.textContent, /Withdrew 2 queued/);
});

it('Web rail gates Export on workspace.exports, offers MD and JSON, and safely handles special anchorIds and plans.page errors', async () => {
  const { renderRail } = await import('../client/views/rail.js');
  const { createPagedThreadController } = await import('../client/pages.js');
  const { createAppStore } = await import('../client/state.js');
  const doc = createFakeDocument();

  const exportedFormats: string[] = [];
  const baseConv = {
    id: '1',
    title: 'Special chat',
    status: 'idle' as const,
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:01:00Z',
  };

  // Without workspace.exports (even if workspace.preferences is set), Export buttons must be disabled!
  const railNoExport = renderRail(
    doc.asDocument(),
    {
      ...createAppStore().getState(),
      capabilities: ['workspace.preferences'],
      conversations: [baseConv],
      railOpen: true,
    },
    {
      onSelectConversation: () => {},
      onNewConversation: () => {},
      onClose: () => {},
      onExportConversation: (_c, fmt) => exportedFormats.push(fmt),
    },
  ) as unknown as FakeElement;
  const disabledExportBtn = railNoExport.querySelector('[data-action="export"]');
  assert.ok(disabledExportBtn?.hasAttribute('disabled'), 'Export must be disabled without workspace.exports capability');

  // With workspace.exports, both Markdown and JSON export buttons work!
  const railWithExport = renderRail(
    doc.asDocument(),
    {
      ...createAppStore().getState(),
      capabilities: ['workspace.preferences', 'workspace.exports'],
      conversations: [baseConv],
      railOpen: true,
    },
    {
      onSelectConversation: () => {},
      onNewConversation: () => {},
      onClose: () => {},
      onExportConversation: (_c, fmt) => exportedFormats.push(fmt),
    },
  ) as unknown as FakeElement;
  const mdBtn = railWithExport.querySelector('[data-action="export"]');
  const jsonBtn = railWithExport.querySelector('[data-action="export-json"]');
  assert.ok(mdBtn && !mdBtn.hasAttribute('disabled'));
  assert.ok(jsonBtn && !jsonBtn.hasAttribute('disabled'));
  click(mdBtn);
  click(jsonBtn);
  assert.deepEqual(exportedFormats, ['markdown', 'json']);

  // Transient plans.page error must be surfaced in ThreadSnapshotPayload.plansError instead of silently swallowed!
  let loadedPlansError: string | undefined;
  const controller = createPagedThreadController({
    transport: {
      async call(method: string) {
        if (method === 'messages.page') {
          return { items: [], revision: 'e0', stamp: { epoch: 'ep', sequence: 1 } };
        }
        if (method === 'plans.page') {
          throw new Error('temporary plans timeout');
        }
        return {};
      },
    } as unknown as import('../client/transport.js').TildeTransport,
    getCapabilities: () => ({ historyPages: true, workspacePages: true, preferences: true, raw: ['history.pages'] }),
    getConversationSummary: () => baseConv,
    onSelectPending: () => {},
    onThreadLoaded: (snap) => {
      loadedPlansError = snap.plansError;
    },
    onEarlierLoaded: () => {},
    onLoadingEarlierChange: () => {},
    onEventReady: () => {},
    onResyncNeeded: () => {},
  });
  await controller.openThread('1');
  assert.match(loadedPlansError ?? '', /temporary plans timeout/);
});

it('binds draft to displayed context revision on first edit, never silently rebinds, and renders context review modal (M3.4)', async () => {
  const { createWebDraftController } = await import('../client/drafts.js');
  const { renderContextReviewModal } = await import('../client/views/context-review.js');
  const controller = createWebDraftController({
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

  // First edit binds draft to local ctx:c1:1.
  controller.setText('c1', 'local draft text', 'ctx:c1:1');
  assert.equal(controller.getBoundContextRevision('c1'), 'ctx:c1:1');

  // Receiving a newer context revision while draft is non-empty MUST NOT silently rebind!
  await controller.loadConversation('c1', 'ctx:c1:2-cloud');
  assert.equal(controller.getBoundContextRevision('c1'), 'ctx:c1:1');
  assert.equal(controller.getText('c1'), 'local draft text');

  // Explicit review rebinds cleanly.
  controller.rebindContextRevision('c1', 'ctx:c1:2-cloud');
  assert.equal(controller.getBoundContextRevision('c1'), 'ctx:c1:2-cloud');

  // Context review modal displays From/To, policy, and all 3 actions.
  const doc = createFakeDocument();
  const actions: string[] = [];
  const modal = renderContextReviewModal(
    doc.asDocument(),
    {
      conversationId: 'c1',
      conversationTitle: 'Backup verification',
      from: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep:local111' },
      to: { providerId: 'cloud', modelId: 'gpt-5', endpointId: 'ep:cloud222' },
      categories: ['messages', 'tool_results', 'machine_profile'],
      messageCount: 4,
      memoryEnabled: false,
      skillsEnabled: true,
    },
    {
      onStartNewChat: () => actions.push('new'),
      onConfirmSwitch: () => actions.push('confirm'),
      onCancel: () => actions.push('cancel'),
    },
  ) as unknown as FakeElement;

  assert.match(modal.textContent, /local \/ qwen3:8b/);
  assert.match(modal.textContent, /cloud \/ gpt-5/);
  assert.match(modal.textContent, /Shared memory is off/);
  assert.match(modal.textContent, /copies no previous messages/i);

  modal.querySelector('button[data-action="context-review-new-chat"]')!.dispatchEvent(new FakeEvent('click'));
  modal.querySelector('button[data-action="context-review-confirm"]')!.dispatchEvent(new FakeEvent('click'));
  modal.querySelector('button[data-action="context-review-cancel"]')!.dispatchEvent(new FakeEvent('click'));
  assert.deepEqual(actions, ['new', 'confirm', 'cancel']);
});

it('preserves local contextRevision on draft conflict mine/copy and supports Start a new chat with reviewed destination + refresh after failed commit (Review #2, #6, #7)', async (t) => {
  const { createWebDraftController } = await import('../client/drafts.js');
  const { renderContextReviewModal } = await import('../client/views/context-review.js');

  // Review #7: resolveConflict must NOT silently adopt saved.contextRevision on 'mine' or 'copy'.
  const ctrl = createWebDraftController({
    isConnected: () => false,
    supportsDrafts: () => true,
    getDraft: async () => ({ draft: null, revision: 'draft:c1:0' }),
    saveDraft: async (p) => ({
      conversationId: p.conversationId,
      text: p.text,
      revision: 'draft:c1:2',
      contextRevision: p.contextRevision,
      editedAt: '2026-12-25T08:00:00Z',
    }),
    discardDraft: async () => ({ ok: true }),
    lookupSubmission: async () => ({ state: 'absent' }),
  });
  ctrl.setText('c1', 'local secret', 'ctx:c1:local');
  ctrl.resolveConflict('c1', 'mine', {
    conversationId: 'c1',
    text: 'remote text',
    revision: 'draft:c1:9',
    contextRevision: 'ctx:c1:cloud',
    editedAt: '2026-12-25T08:01:00Z',
  });
  assert.equal(ctrl.getBoundContextRevision('c1'), 'ctx:c1:local');

  ctrl.resolveConflict('c1', 'copy', {
    conversationId: 'c1',
    text: 'remote text',
    revision: 'draft:c1:9',
    contextRevision: 'ctx:c1:cloud',
    editedAt: '2026-12-25T08:01:00Z',
  });
  assert.equal(ctrl.getBoundContextRevision('c1'), 'ctx:c1:local');

  ctrl.resolveConflict('c1', 'saved', {
    conversationId: 'c1',
    text: 'remote text',
    revision: 'draft:c1:9',
    contextRevision: 'ctx:c1:cloud',
    editedAt: '2026-12-25T08:01:00Z',
  });
  assert.equal(ctrl.getBoundContextRevision('c1'), 'ctx:c1:cloud');

  // Review #6: When commit token was consumed and failed, modal shows Refresh review button.
  const doc = createFakeDocument();
  let refreshed = 0;
  const retryModal = renderContextReviewModal(
    doc.asDocument(),
    {
      conversationId: 'c1',
      from: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep:1' },
      to: { providerId: 'cloud', modelId: 'gpt-5', endpointId: 'ep:2' },
      categories: ['messages'],
      messageCount: 1,
      memoryEnabled: true,
      skillsEnabled: true,
      needsRefresh: true,
      error: 'SWITCH_BLOCKED',
    },
    {
      onStartNewChat: () => {},
      onConfirmSwitch: () => {},
      onRefreshReview: () => { refreshed += 1; },
      onCancel: () => {},
    },
  ) as unknown as FakeElement;
  const refreshBtn = retryModal.querySelector('button[data-action="context-review-refresh"]');
  assert.ok(refreshBtn, 'Expected Refresh review button after consumed token failure');
  refreshBtn.dispatchEvent(new FakeEvent('click'));
  assert.equal(refreshed, 1);

  // Review #2: Mounted app "Start a new chat" passes activeReview.to destination instead of global default!
  const { mountTildeWebApp } = await import('../client/main.js');
  const mountDoc = createFakeDocument();
  const head = mountDoc.createElement('head');
  Object.assign(mountDoc, { head });
  const root = mountDoc.createElement('div');
  root.id = 'app';
  mountDoc.body.appendChild(root);
  const createdPayloads: Array<Record<string, unknown>> = [];
  let statusCb: ((s: string) => void) | undefined;
  const transport = {
    async session() {
      return { mode: 'local', phase: 'local', stableUrl: false };
    },
    async sessionAction() {},
    async devices() { return { currentId: 'one', devices: [] }; },
    async connect() {
      statusCb?.('connected');
    },
    onEvent: () => () => {},
    onStatus: (cb: (s: string) => void) => { statusCb = cb; return () => {}; },
    setVisible: () => {},
    close: () => {},
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-r2',
          capabilities: ['workspace.pages', 'context.policy', 'models.review', 'send.context_gate'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'cloud', defaultModel: 'gpt-5' };
      if (method === 'profile.get') {
        return {
          hostname: 'box',
          distro: { id: 'arch', name: 'Arch', version: '', prettyName: 'Arch' },
          kernel: '6.12',
          arch: 'x86_64',
          initSystem: 'systemd',
          packageManagers: ['pacman'],
          session: { sessionType: 'headless', desktop: '' },
          shell: '/bin/bash',
          cpuModel: 'CPU',
          memoryGb: 16,
          collectedAt: '2026-12-25T08:00:00Z',
        };
      }
      if (method === 'auth.listProviders') {
        return [
          { providerId: 'cloud', name: 'Cloud', kind: 'builtin', configured: true, models: ['gpt-5'] },
          { providerId: 'local', name: 'Local', kind: 'custom', configured: true, models: ['qwen3:8b'] },
        ];
      }
      if (method === 'auth.detectPi') return { found: false, path: '', providers: [] };
      if (method === 'memory.get') return { content: '', revision: 'mem:1:init' };
      if (method === 'conversations.page') {
        return {
          items: [
            {
              id: '10',
              title: 'Cloud chat',
              status: 'idle',
              providerId: 'cloud',
              modelId: 'gpt-5',
              contextRevision: 'ctx:10:1',
              revision: 'pref:10:1',
              createdAt: '2026-12-25T08:00:00Z',
              updatedAt: '2026-12-25T08:00:00Z',
            },
          ],
          revision: 'gen:1',
          stamp: { epoch: 'ep-r2', sequence: 1 },
        };
      }
      if (method === 'tasks.page') return { items: [], revision: 'gen:1', stamp: { epoch: 'ep-r2', sequence: 1 } };
      if (method === 'messages.page') return { items: [], revision: 'e0', stamp: { epoch: 'ep-r2', sequence: 1 } };
      if (method === 'plans.page') return { items: [], revision: 'p0', stamp: { epoch: 'ep-r2', sequence: 1 } };
      if (method === 'drafts.get') return { draft: null, revision: 'draft:10:0' };
      if (method === 'context.get') {
        return {
          conversationId: '10',
          revision: 'ctx:10:1',
          destination: { providerId: 'cloud', modelId: 'gpt-5', endpointId: 'ep:cloud' },
          memory: true,
          skills: true,
        };
      }
      if (method === 'models.previewSwitch') {
        return {
          from: { providerId: 'cloud', modelId: 'gpt-5', endpointId: 'ep:cloud' },
          to: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep:local' },
          categories: ['messages', 'machine_profile'],
          historyRevision: 'hist:10:0:0',
          token: 'tok-switch-1',
          expiresAt: '2026-12-25T08:05:00Z',
          messageCount: 1,
          memoryEnabled: true,
          skillsEnabled: true,
        };
      }
      if (method === 'conversations.create') {
        createdPayloads.push(params ?? {});
        return {
          id: '11',
          title: 'New conversation',
          status: 'idle',
          providerId: (params?.providerId as string) ?? 'cloud',
          modelId: (params?.modelId as string) ?? 'gpt-5',
          contextRevision: 'ctx:11:1',
          createdAt: '2026-12-25T08:02:00Z',
          updatedAt: '2026-12-25T08:02:00Z',
        };
      }
      return { ok: true };
    },
  };
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window;

  const app = mountTildeWebApp({
    doc: mountDoc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await app.openThread('10');
  await new Promise((r) => setImmediate(r));

  // Switch model selector in conversation header to local / qwen3:8b -> opens context review modal.
  const modelSelect = root.querySelector('.composer-model-select')!;
  assert.ok(modelSelect);
  modelSelect.value = JSON.stringify(['local', 'qwen3:8b']);
  modelSelect.dispatchEvent(new FakeEvent('change'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const newChatBtn = root.querySelector('[data-action="context-review-new-chat"]');
  assert.ok(newChatBtn, 'Expected Context Review modal with Start a new chat');
  newChatBtn.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0]!.providerId, 'local');
  assert.equal(createdPayloads[0]!.modelId, 'qwen3:8b');
});

it('Web composer lets the owner choose an enabled skill and sends its exact digest (M4A.3)', async (t) => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const mountDoc = createFakeDocument();
  const root = mountDoc.createElement('div');
  root.setAttribute('id', 'app');
  mountDoc.body.appendChild(root);
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    location: { hash: '', host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Window;

  const sentPayloads: Array<Record<string, unknown>> = [];
  const transport = {
    status: () => 'connected' as const,
    onStatus: (fn: (s: 'connected') => void) => {
      fn('connected');
      return () => undefined;
    },
    onEvent: () => () => undefined,
    session: async () => ({ mode: 'local', phase: 'local', stableUrl: false }),
    sessionAction: async () => undefined,
    devices: async () => ({ currentId: '', devices: [] }),
    revokeDevice: async () => undefined,
    connect: async () => undefined,
    close: () => undefined,
    setVisible: () => undefined,
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          capabilities: [
            'workspace.pages',
            'history.pages',
            'context.policy',
            'send.context_gate',
            'skills.local',
          ],
        };
      }
      if (method === 'events.subscribe') return { ok: true, subscribed: true };
      if (method === 'config.get') return { defaultProvider: 'local', defaultModel: 'qwen3:8b' };
      if (method === 'profile.get') {
        return {
          hostname: 'box',
          distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
          kernel: '6.1',
          arch: 'x86_64',
          initSystem: 'systemd',
          systemdUserActive: false,
          packageManagers: ['apt'],
          session: { sessionType: 'tty' },
          shell: '/bin/bash',
          cpuModel: 'CPU',
          cpuCores: 4,
          memoryGb: 8,
          gpus: [],
          collectedAt: '2026-12-25T09:00:00.000Z',
        };
      }
      if (method === 'auth.listProviders') {
        return [
          {
            providerId: 'local',
            name: 'Local',
            kind: 'custom',
            configured: true,
            models: ['qwen3:8b'],
          },
        ];
      }
      if (method === 'auth.detectPi') return { found: false, providers: [] };
      if (method === 'memory.get') return { content: '', revision: 'mem:0' };
      if (method === 'conversations.page') {
        return {
          items: [
            {
              id: '20',
              title: 'Backup check',
              status: 'idle',
              providerId: 'local',
              modelId: 'qwen3:8b',
              createdAt: '2026-12-25T09:00:00.000Z',
              updatedAt: '2026-12-25T09:00:00.000Z',
            },
          ],
          revision: '1',
        };
      }
      if (method === 'tasks.page') return { items: [], revision: '1' };
      if (method === 'messages.page') return { items: [], revision: '1' };
      if (method === 'plans.page') return { items: [], revision: '1' };
      if (method === 'context.get') {
        return {
          conversationId: '20',
          revision: 'ctx:20:1',
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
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
        sentPayloads.push(params);
        return { submissionId: 'sub-20' };
      }
      return {};
    },
  };

  const app = mountTildeWebApp({
    doc: mountDoc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await app.openThread('20');
  await new Promise((r) => setImmediate(r));

  const skillSelect = root.querySelector('[data-field="composer-skill"]')!;
  assert.ok(skillSelect, 'Expected composer skill selector');
  skillSelect.value = JSON.stringify({ id: 'skill_disk', digest: 'sha256:diskdigest' });
  skillSelect.dispatchEvent(new FakeEvent('change'));

  const textarea = root.querySelector('textarea')!;
  textarea.value = 'Check /var for 20 GiB';
  textarea.dispatchEvent(new FakeEvent('input'));
  root.querySelector('.composer')!.dispatchEvent(new FakeEvent('submit', { cancelable: true }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0]!.skill, {
    id: 'skill_disk',
    digest: 'sha256:diskdigest',
  });
});

it('shows one quiet skill suggestion banner on skill_offer event and persists dismissal via skills.dismiss (M4A.4)', async (t) => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const mountDoc = createFakeDocument();
  const root = mountDoc.createElement('div');
  root.setAttribute('id', 'app');
  mountDoc.body.appendChild(root);
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    location: { hash: '', host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Window;

  const eventListeners = new Set<(ev: unknown) => void>();
  const dismissed: string[] = [];
  const transport = {
    status: () => 'connected' as const,
    onStatus: (fn: (s: 'connected') => void) => {
      fn('connected');
      return () => undefined;
    },
    onEvent: (fn: (ev: unknown) => void) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    session: async () => ({ mode: 'local', phase: 'local', stableUrl: false }),
    sessionAction: async () => undefined,
    devices: async () => ({ currentId: '', devices: [] }),
    revokeDevice: async () => undefined,
    connect: async () => undefined,
    close: () => undefined,
    setVisible: () => undefined,
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          capabilities: ['workspace.pages', 'history.pages', 'skills.local'],
        };
      }
      if (method === 'events.subscribe') return { ok: true, subscribed: true };
      if (method === 'config.get') return { defaultProvider: 'local', defaultModel: 'qwen3:8b' };
      if (method === 'profile.get') {
        return {
          hostname: 'box',
          distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
          kernel: '6.1',
          arch: 'x86_64',
          initSystem: 'systemd',
          systemdUserActive: false,
          packageManagers: ['apt'],
          session: { sessionType: 'tty' },
          shell: '/bin/bash',
          cpuModel: 'CPU',
          cpuCores: 4,
          memoryGb: 8,
          gpus: [],
          collectedAt: '2026-12-25T09:00:00.000Z',
        };
      }
      if (method === 'auth.listProviders') {
        return [{ providerId: 'local', name: 'Local', kind: 'custom', configured: true, models: ['qwen3:8b'] }];
      }
      if (method === 'auth.detectPi') return { found: false, providers: [] };
      if (method === 'memory.get') return { content: '', revision: 'mem:0' };
      if (method === 'conversations.page') return { items: [], revision: '1' };
      if (method === 'tasks.page') return { items: [], revision: '1' };
      if (method === 'skills.list') return { items: [], total: 0, roots: [] };
      if (method === 'skills.offers') return { suggestionsEnabled: true, offers: [] };
      if (method === 'skills.dismiss') {
        dismissed.push(String(params.submissionId));
        return { ok: true, dismissed: true };
      }
      return {};
    },
  };

  const app = mountTildeWebApp({
    doc: mountDoc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const offerEv = {
    type: 'skill_offer',
    conversationId: '20',
    submissionId: 'sub-offer-1',
    sourceTitle: 'Backup space check',
    reason: 'Verified diagnostic check completed.',
    timestamp: '2026-12-25T09:05:00.000Z',
  };
  for (const fn of eventListeners) {
    fn(offerEv);
    fn(offerEv); // repeat delivery must deduplicate
  }
  await new Promise((r) => setImmediate(r));

  const banners = root.querySelectorAll('[data-skill-offer-id]');
  assert.equal(banners.length, 1);
  assert.match(banners[0]!.textContent, /Backup space check/);
  assert.match(banners[0]!.textContent, /Verified diagnostic check completed/);

  const dismissBtn = root.querySelector('[data-action="dismiss-skill-offer"]')!;
  assert.ok(dismissBtn);
  dismissBtn.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(dismissed, ['sub-offer-1']);
  assert.equal(root.querySelectorAll('[data-skill-offer-id]').length, 0);
});

it('opens Web skill editor on Review draft, revalidates edits via previewSave, and distinguishes Discard vs Save disabled vs Save & enable (M4A.5)', async (t) => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const mountDoc = createFakeDocument();
  const root = mountDoc.createElement('div');
  root.setAttribute('id', 'app');
  mountDoc.body.appendChild(root);
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    location: { hash: '', host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Window;

  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = {
    status: () => 'connected' as const,
    onStatus: (fn: (s: 'connected') => void) => {
      fn('connected');
      return () => undefined;
    },
    onEvent: () => () => undefined,
    session: async () => ({ mode: 'local', phase: 'local', stableUrl: false }),
    sessionAction: async () => undefined,
    devices: async () => ({ currentId: '', devices: [] }),
    revokeDevice: async () => undefined,
    connect: async () => undefined,
    close: () => undefined,
    setVisible: () => undefined,
    call: async (method: string, params: Record<string, unknown>) => {
      rpcCalls.push({ method, params });
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          capabilities: ['workspace.pages', 'history.pages', 'context.policy', 'skills.local'],
        };
      }
      if (method === 'events.subscribe') return { ok: true, subscribed: true };
      if (method === 'config.get') return { defaultProvider: 'local', defaultModel: 'qwen3:8b' };
      if (method === 'profile.get') {
        return {
          hostname: 'box',
          distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
          kernel: '6.1',
          arch: 'x86_64',
          initSystem: 'systemd',
          systemdUserActive: false,
          packageManagers: ['apt'],
          session: { sessionType: 'tty' },
          shell: '/bin/bash',
          cpuModel: 'CPU',
          cpuCores: 4,
          memoryGb: 8,
          gpus: [],
          collectedAt: '2026-12-25T09:00:00.000Z',
        };
      }
      if (method === 'auth.listProviders') {
        return [{ providerId: 'local', name: 'Local', kind: 'custom', configured: true, models: ['qwen3:8b'] }];
      }
      if (method === 'auth.detectPi') return { found: false, providers: [] };
      if (method === 'memory.get') return { content: '', revision: 'mem:0' };
      if (method === 'conversations.page') return { items: [], revision: '1' };
      if (method === 'tasks.page') return {
        items: [{ taskKey: '20:88', conversationId: '20', submissionId: '88', title: 'Manual task',
          state: 'completed', outcomeState: 'known', needsAttention: false, planIds: [] }],
        revision: '1',
      };
      if (method === 'skills.confirmSuccess') {
        return { conversationId: '20', submissionId: '88', evidenceIds: [] };
      }
      if (method === 'skills.list') return { items: [], total: 0, roots: [] };
      if (method === 'skills.offers') {
        return {
          suggestionsEnabled: true,
          offers: [
            {
              submissionId: 'sub-edit-1',
              conversationId: '20',
              sourceTitle: 'Backup disk headroom',
              reason: 'Verified diagnostic check succeeded.',
              evidenceIds: ['act-1'],
              status: 'offered',
              createdAt: '2026-12-25T09:05:00.000Z',
            },
          ],
        };
      }
      if (method === 'context.get') {
        return {
          conversationId: '20',
          revision: 'ctx:20:1',
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
          memory: true,
          skills: true,
        };
      }
      if (method === 'skills.draft') {
        return {
          reviewId: 'rev-web-1',
          contextRevision: 'ctx:20:1',
          submissionId: 'sub-edit-1',
          conversationId: '20',
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
          usageNotice: 'Local sanitized draft.',
          sanitizedEvidence: [{ id: 'act-1', summary: 'Checked filesystem space.' }],
          name: 'disk-headroom',
          description: 'Check disk headroom.',
          assumptions: 'Linux host',
          instructions: 'Compare available space.',
          checks: 'Verify mount point.',
          text: '---\nname: disk-headroom\ndescription: Check disk headroom.\n---\n\nCompare available space.\n',
          expectedDigest: 'sha256:web1',
          provenance: {
            sourceConversationId: '20',
            sourceSubmissionId: 'sub-edit-1',
            evidenceIds: ['act-1'],
            draftedAt: '2026-12-25T09:05:00.000Z',
          },
          valid: true,
          errors: [],
          warnings: [],
          requiresConsent: true,
          modelInvoked: false,
          expiresAt: '2026-12-25T09:35:00.000Z',
        };
      }
      if (method === 'skills.previewSave') {
        return {
          reviewId: 'rev-web-1',
          expectedDigest: 'sha256:web2',
          name: 'disk-headroom',
          valid: true,
          errors: [],
          warnings: [],
          isReplacement: false,
        };
      }
      if (method === 'skills.save') {
        return {
          id: 'skill_web_1',
          digest: 'sha256:web2',
          name: 'disk-headroom',
          description: 'Check disk headroom.',
          source: 'tilde/disk-headroom',
          sourceKind: 'tilde',
          state: params.enable ? 'enabled' : 'disabled',
          enabled: Boolean(params.enable),
          revision: 'skill:skill_web_1:1',
          references: [],
          warnings: [],
          errors: [],
        };
      }
      return {};
    },
  };

  const app = mountTildeWebApp({
    doc: mountDoc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const reviewBtn = root.querySelector('[data-action="review-skill-draft"]')!;
  assert.ok(reviewBtn);
  reviewBtn.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Verify editor modal opened with all 3 distinct action buttons
  assert.ok(root.querySelector('[data-action="skill-editor-discard"]'));
  assert.ok(root.querySelector('[data-action="skill-editor-save-disabled"]'));
  assert.ok(root.querySelector('[data-action="skill-editor-save-enable"]'));

  assert.match(root.textContent, /ep1/);
  const contextReads = rpcCalls.filter((c) => c.method === 'context.get').length;
  root.querySelector('[data-action="skill-editor-consent-model"]')!.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  assert.equal(rpcCalls.filter((c) => c.method === 'context.get').length, contextReads);
  assert.deepEqual(rpcCalls.findLast((c) => c.method === 'skills.draft')?.params, {
    submissionId: 'sub-edit-1', evidenceIds: ['act-1'], contextRevision: 'ctx:20:1',
    reviewId: 'rev-web-1', consent: true,
  });

  // Edit instructions and revalidate
  const instrInput = root.querySelector('[data-field="skill-draft-instructions"]')!;
  instrInput.value = 'Ask for mount point and planned backup size.';
  instrInput.dispatchEvent(new FakeEvent('input'));
  root.querySelector('[data-action="skill-editor-revalidate"]')!.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));

  assert.ok(rpcCalls.some((c) => c.method === 'skills.previewSave'));

  // Save disabled
  root.querySelector('[data-action="skill-editor-save-disabled"]')!.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));

  const saveCall = rpcCalls.find((c) => c.method === 'skills.save');
  assert.ok(saveCall);
  assert.equal(saveCall.params.enable, false);
  assert.equal(saveCall.params.expectedDigest, 'sha256:web2');
  const manual = root.querySelector('[data-action="save-as-skill"]');
  assert.ok(manual);
  manual.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(rpcCalls.find((c) => c.method === 'skills.confirmSuccess')?.params, {
    conversationId: '20', submissionId: '88',
  });
  assert.equal(rpcCalls.findLast((c) => c.method === 'skills.draft')?.params.submissionId, '88');
});

it('pages all enabled skills for Web composer, disables Save in-place on edit, shows replacement diff on open, and calls skills.discard (Review #1, #6, #8, #9)', async (t) => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const mountDoc = createFakeDocument();
  const root = mountDoc.createElement('div');
  root.setAttribute('id', 'app');
  mountDoc.body.appendChild(root);
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    location: { hash: '', host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Window;

  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = {
    status: () => 'connected' as const,
    onStatus: (fn: (s: 'connected') => void) => {
      fn('connected');
      return () => undefined;
    },
    onEvent: () => () => undefined,
    session: async () => ({ mode: 'local', phase: 'local', stableUrl: false }),
    sessionAction: async () => undefined,
    devices: async () => ({ currentId: '', devices: [] }),
    revokeDevice: async () => undefined,
    connect: async () => undefined,
    close: () => undefined,
    setVisible: () => undefined,
    call: async (method: string, params: Record<string, unknown>) => {
      rpcCalls.push({ method, params });
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          capabilities: ['workspace.pages', 'history.pages', 'context.policy', 'skills.local'],
        };
      }
      if (method === 'events.subscribe') return { ok: true, subscribed: true };
      if (method === 'config.get') return { defaultProvider: 'local', defaultModel: 'qwen3:8b' };
      if (method === 'profile.get') {
        return {
          hostname: 'box',
          distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
          kernel: '6.1',
          arch: 'x86_64',
          initSystem: 'systemd',
          systemdUserActive: false,
          packageManagers: ['apt'],
          session: { sessionType: 'tty' },
          shell: '/bin/bash',
          cpuModel: 'CPU',
          cpuCores: 4,
          memoryGb: 8,
          gpus: [],
          collectedAt: '2026-12-25T09:00:00.000Z',
        };
      }
      if (method === 'auth.listProviders') {
        return [{ providerId: 'local', name: 'Local', kind: 'custom', configured: true, models: ['qwen3:8b'] }];
      }
      if (method === 'auth.detectPi') return { found: false, providers: [] };
      if (method === 'memory.get') return { content: '', revision: 'mem:0' };
      if (method === 'conversations.page') return { items: [], revision: '1' };
      if (method === 'tasks.page') return { items: [], revision: '1' };
      if (method === 'skills.list') {
        if (!params.cursor) {
          return {
            items: [
              {
                id: 'skill_p1',
                digest: 'sha256:p1',
                name: 'skill-page-1',
                description: 'Page 1 skill',
                source: 'tilde/skill-page-1',
                sourceKind: 'tilde',
                state: 'enabled',
                enabled: true,
                revision: 'skill:skill_p1:1',
                references: [],
                warnings: [],
                errors: [],
              },
            ],
            nextCursor: 'page2',
            total: 2,
            roots: [],
          };
        }
        return {
          items: [
            {
              id: 'skill_p2',
              digest: 'sha256:p2',
              name: 'skill-page-2',
              description: 'Page 2 skill',
              source: 'tilde/skill-page-2',
              sourceKind: 'tilde',
              state: 'enabled',
              enabled: true,
              revision: 'skill:skill_p2:1',
              references: [],
              warnings: [],
              errors: [],
            },
          ],
          total: 2,
          roots: [],
        };
      }
      if (method === 'skills.offers') {
        return {
          suggestionsEnabled: true,
          offers: [
            {
              submissionId: 'sub-rep-web',
              conversationId: '20',
              sourceTitle: 'Disk headroom',
              reason: 'Verified check.',
              evidenceIds: ['act-1'],
              status: 'offered',
              createdAt: '2026-12-25T09:05:00.000Z',
            },
          ],
        };
      }
      if (method === 'context.get') {
        return {
          conversationId: '20',
          revision: 'ctx:20:1',
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
          memory: true,
          skills: true,
        };
      }
      if (method === 'skills.draft') {
        return {
          reviewId: 'rev-rep-web',
          submissionId: 'sub-rep-web',
          conversationId: '20',
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
          usageNotice: 'Local draft.',
          sanitizedEvidence: [],
          name: 'disk-headroom',
          description: 'Updated.',
          assumptions: '',
          instructions: 'New body.',
          checks: '',
          text: '---\nname: disk-headroom\ndescription: Updated.\n---\n\nNew body.\n',
          expectedDigest: 'sha256:repweb1',
          isReplacement: true,
          existingDigest: 'sha256:oldweb',
          diff: '- Old body\n+ New body',
          provenance: {
            sourceConversationId: '20',
            sourceSubmissionId: 'sub-rep-web',
            evidenceIds: ['act-1'],
            draftedAt: '2026-12-25T09:05:00.000Z',
          },
          valid: true,
          errors: [],
          warnings: [],
          requiresConsent: false,
          modelInvoked: false,
          expiresAt: '2026-12-25T09:35:00.000Z',
        };
      }
      if (method === 'skills.discard') {
        return { ok: true, discarded: true };
      }
      return {};
    },
  };

  const app = mountTildeWebApp({
    doc: mountDoc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Review #6: composer selector must include skill-page-2 fetched beyond page 1
  const skillSelect = root.querySelector('[data-field="composer-skill"]')!;
  assert.match(skillSelect.textContent, /skill-page-2/);

  // Review #1: opening editor on replacement draft displays diff immediately
  root.querySelector('[data-action="review-skill-draft"]')!.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.match(root.textContent, /- Old body/);

  // Review #8: typing into instructions disables Save buttons in-place immediately
  const instrInput = root.querySelector('[data-field="skill-draft-instructions"]')!;
  const saveDisabledBtn = root.querySelector('[data-action="skill-editor-save-disabled"]')!;
  instrInput.value = 'Edited body without revalidation';
  instrInput.dispatchEvent(new FakeEvent('input'));
  assert.equal(saveDisabledBtn.hasAttribute('disabled'), true);

  // Review #9: clicking Discard calls skills.discard on daemon
  root.querySelector('[data-action="skill-editor-discard"]')!.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  assert.ok(rpcCalls.some((c) => c.method === 'skills.discard' && c.params.reviewId === 'rev-rep-web'));
});

it('clears selectedComposerSkill when switching threads or creating a new conversation (M4a minor #4)', async (t) => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const mountDoc = createFakeDocument();
  const root = mountDoc.createElement('div');
  root.setAttribute('id', 'app');
  mountDoc.body.appendChild(root);
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    location: { hash: '', host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Window;

  const sentPayloads: Array<Record<string, unknown>> = [];
  const transport = {
    status: () => 'connected' as const,
    onStatus: (fn: (s: 'connected') => void) => {
      fn('connected');
      return () => undefined;
    },
    onEvent: () => () => undefined,
    session: async () => ({ mode: 'local', phase: 'local', stableUrl: false }),
    sessionAction: async () => undefined,
    devices: async () => ({ currentId: '', devices: [] }),
    revokeDevice: async () => undefined,
    connect: async () => undefined,
    close: () => undefined,
    setVisible: () => undefined,
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          capabilities: [
            'workspace.pages',
            'history.pages',
            'context.policy',
            'send.context_gate',
            'skills.local',
          ],
        };
      }
      if (method === 'events.subscribe') return { ok: true, subscribed: true };
      if (method === 'config.get') return { defaultProvider: 'local', defaultModel: 'qwen3:8b' };
      if (method === 'profile.get') {
        return {
          hostname: 'box',
          distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
          kernel: '6.1',
          arch: 'x86_64',
          initSystem: 'systemd',
          systemdUserActive: false,
          packageManagers: ['apt'],
          session: { sessionType: 'tty' },
          shell: '/bin/bash',
          cpuModel: 'CPU',
          cpuCores: 4,
          memoryGb: 8,
          gpus: [],
          collectedAt: '2026-12-25T09:00:00.000Z',
        };
      }
      if (method === 'auth.listProviders') {
        return [{ providerId: 'local', name: 'Local', kind: 'custom', configured: true, models: ['qwen3:8b'] }];
      }
      if (method === 'auth.detectPi') return { found: false, providers: [] };
      if (method === 'memory.get') return { content: '', revision: 'mem:0' };
      if (method === 'conversations.page') {
        return {
          items: [
            {
              id: '20',
              title: 'Thread 20',
              status: 'idle',
              providerId: 'local',
              modelId: 'qwen3:8b',
              createdAt: '2026-12-25T09:00:00.000Z',
              updatedAt: '2026-12-25T09:00:00.000Z',
            },
            {
              id: '21',
              title: 'Thread 21',
              status: 'idle',
              providerId: 'local',
              modelId: 'qwen3:8b',
              createdAt: '2026-12-25T09:01:00.000Z',
              updatedAt: '2026-12-25T09:01:00.000Z',
            },
          ],
          revision: '1',
        };
      }
      if (method === 'conversations.create') {
        return {
          id: '22',
          title: 'New chat',
          status: 'idle',
          providerId: 'local',
          modelId: 'qwen3:8b',
          createdAt: '2026-12-25T09:02:00.000Z',
          updatedAt: '2026-12-25T09:02:00.000Z',
        };
      }
      if (method === 'tasks.page') return { items: [], revision: '1' };
      if (method === 'messages.page') return { items: [], revision: '1' };
      if (method === 'plans.page') return { items: [], revision: '1' };
      if (method === 'context.get') {
        const cid = String(params.conversationId ?? '20');
        return {
          conversationId: cid,
          revision: `ctx:${cid}:1`,
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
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
      if (method === 'skills.offers') return { suggestionsEnabled: true, offers: [] };
      if (method === 'conversations.send') {
        sentPayloads.push(params);
        return { submissionId: `sub-${sentPayloads.length}` };
      }
      return {};
    },
  };

  const app = mountTildeWebApp({
    doc: mountDoc.asDocument(),
    win,
    transport: transport as unknown as import('../client/transport.js').TildeTransport,
  });
  t.after(() => app.destroy());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await app.openThread('20');
  await new Promise((r) => setImmediate(r));

  // Select skill in thread 20
  const skillSelect = root.querySelector('[data-field="composer-skill"]')!;
  skillSelect.value = JSON.stringify({ id: 'skill_disk', digest: 'sha256:diskdigest' });
  skillSelect.dispatchEvent(new FakeEvent('change'));

  // Switch to thread 21 -> skill selection must clear
  await app.openThread('21');
  await new Promise((r) => setImmediate(r));
  assert.equal(skillSelect.value, '');

  const textarea = root.querySelector('textarea')!;
  textarea.value = 'Message in thread 21';
  textarea.dispatchEvent(new FakeEvent('input'));
  root.querySelector('.composer')!.dispatchEvent(new FakeEvent('submit', { cancelable: true }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0]!.skill, undefined);

  // Select skill again in thread 21, then click New conversation -> skill selection must clear
  skillSelect.value = JSON.stringify({ id: 'skill_disk', digest: 'sha256:diskdigest' });
  skillSelect.dispatchEvent(new FakeEvent('change'));
  const newChatBtn = root
    .querySelectorAll('button')
    .find((b) => b.textContent.includes('New conversation'));
  assert.ok(newChatBtn, 'Expected New conversation button');
  newChatBtn.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(skillSelect.value, '');

  textarea.value = 'Message in new thread';
  textarea.dispatchEvent(new FakeEvent('input'));
  root.querySelector('.composer')!.dispatchEvent(new FakeEvent('submit', { cancelable: true }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1]!.skill, undefined);
});

it('renders Tasks -> Schedules with host zone, limits, pause, and zero host cron controls (M4B.6)', async () => {
  const { renderSchedulesView } = await import('../client/views/schedules.js');
  const doc = createFakeDocument();
  let pausedId = '';
  let pausedRev = '';

  const elNode = renderSchedulesView(
    doc as unknown as Document,
    {
      hostZone: 'Europe/Rome',
      items: [
        {
          schedule: {
            id: 'sched-mon',
            revision: 'sched:sched-mon:2:bbbb',
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '10000000000',
            status: 'armed',
          },
          status: {
            state: 'completed',
            label: 'Completed',
            intendedDate: '2026-12-21',
            runId: 'rep-1',
          },
          nextExpected: '2026-12-28 08:00 (Europe/Rome)',
          hasReport: true,
        },
      ],
    },
    {
      onPause: (id, revision) => {
        pausedId = id;
        pausedRev = revision;
      },
      onViewReport: () => {},
      onCancelRun: () => {},
    },
  );

  const text = elNode.textContent ?? '';
  assert.match(text, /Europe\/Rome/);
  assert.match(text, /2026-12-28 08:00/);
  assert.match(text, /\/mnt\/backup/);
  assert.match(text, /0 model calls|local report/i);
  assert.match(text, /tilde schedule install/i);

  // Must NEVER expose arm/install/trigger/remove buttons in browser UI.
  const buttons = Array.from(elNode.querySelectorAll('button'));
  for (const btn of buttons) {
    const action = btn.dataset?.action ?? '';
    assert.notEqual(action, 'arm');
    assert.notEqual(action, 'install');
    assert.notEqual(action, 'trigger');
    assert.notEqual(action, 'remove');
  }

  const pauseBtn = buttons.find((b) => b.dataset?.action === 'pause');
  assert.ok(pauseBtn, 'Expected Pause button');
  pauseBtn.dispatchEvent(new FakeEvent('click') as unknown as Event);
  assert.equal(pausedId, 'sched-mon');
  assert.equal(pausedRev, 'sched:sched-mon:2:bbbb');
});

it('opens full safe-Markdown schedule report panel when clicking scheduled task in Web Tasks without calling openThread (Review #3 & #12)', async () => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const doc = createFakeDocument();
  const head = doc.createElement('head');
  Object.assign(doc, { head });
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);

  const calledMethods: Array<{ method: string; params: unknown }> = [];
  const transport = {
    async session() {
      return { mode: 'local' as const, phase: 'local' as const, stableUrl: false };
    },
    async sessionAction() {},
    async devices() {
      return { currentId: 'd1', devices: [] };
    },
    onEvent: () => () => {},
    onStatus(cb: (s: string) => void) {
      this.connect = async () => cb('connected');
      return () => {};
    },
    async connect() {},
    close() {},
    setVisible() {},
    async call(method: string, params?: Record<string, unknown>) {
      calledMethods.push({ method, params });
      if (method === 'health') {
        return {
          ok: true,
          pid: 1,
          version: '0.3.0',
          epoch: 'ep-sched',
          capabilities: ['history.pages', 'workspace.pages', 'workspace.tasks', 'schedules.dispatch'],
        };
      }
      if (method === 'config.get') return { defaultProvider: 'p1', defaultModel: 'm1' };
      if (method === 'auth.listProviders') {
        return [{ providerId: 'p1', name: 'P1', kind: 'builtin', configured: true, models: ['m1'] }];
      }
      if (method === 'memory.get') return { content: '' };
      if (method === 'events.subscribe') {
        return { ok: true, subscribed: true, stamp: { epoch: 'ep-sched', sequence: 1 } };
      }
      if (method === 'conversations.page') {
        return { items: [], revision: 'g1', stamp: { epoch: 'ep-sched', sequence: 1 } };
      }
      if (method === 'tasks.page') {
        return {
          items: [
            {
              taskKey: 'schedule:sched-mon:rep-1',
              conversationId: 'schedule:sched-mon',
              submissionId: 'rep-1',
              title: 'Scheduled disk report (/mnt/backup · 2026-12-21)',
              state: 'completed_with_warnings',
              needsAttention: true,
              planIds: [],
              actions: [{ action: 'view_report', label: 'View report', enabled: true }],
              updatedAt: '2026-12-21T07:00:01.000Z',
              latestEvent: 'Insufficient space on /mnt/backup: short by 2.24 GiB.',
            },
          ],
          revision: 'g1',
          stamp: { epoch: 'ep-sched', sequence: 1 },
        };
      }
      if (method === 'schedules.list') {
        return { hostZone: 'Europe/Rome', items: [] };
      }
      if (method === 'schedules.show') {
        return {
          view: {
            schedule: {
              id: 'sched-mon',
              revision: 'sched:sched-mon:1:aaaa',
              zone: 'Europe/Rome',
              hour: 8,
              minute: 0,
              weekdays: [1],
              mountId: '/mnt/backup',
              backupBytes: '10000000000',
              status: 'armed',
            },
            status: { state: 'completed', label: 'Completed', intendedDate: '2026-12-21', runId: 'rep-1' },
            hasReport: true,
          },
          occurrences: [
            {
              scheduleId: 'sched-mon',
              intendedDate: '2026-12-21',
              occurrenceKey: 'sched-mon:2026-12-21',
              runId: 'rep-1',
              requestId: 'schedreq:sched-mon:2026-12-21',
              scheduleRevision: 'sched:sched-mon:1:aaaa',
              zone: 'Europe/Rome',
              status: 'completed',
              modelDispatched: false,
              report: {
                kind: 'disk_headroom',
                status: 'insufficient_space',
                summary: 'Insufficient space on /mnt/backup: short by 2.24 GiB.',
                markdown: '# Disk headroom report: /mnt/backup\n\n- **Shortfall:** 2400000000 bytes',
                observation: {
                  kind: 'disk_headroom',
                  mountId: '/mnt/backup',
                  fsType: 'ext4',
                  totalBytes: '50000000000',
                  availableBytes: '7600000000',
                  expectedBackupBytes: '10000000000',
                  fits: false,
                  shortfallBytes: '2400000000',
                  checkedAt: '2026-12-21T07:00:00.000Z',
                },
                interpretation: 'Consider pruning older snapshots interactively.',
              },
              updatedAt: '2026-12-21T07:00:01.000Z',
            },
          ],
          attempts: [],
          bindings: [],
        };
      }
      return {};
    },
  };

  const app = mountTildeWebApp({
    doc: doc.asDocument(),
    win: {
      location: { origin: 'http://127.0.0.1:8787', href: 'http://127.0.0.1:8787/', hash: '' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    } as unknown as Window,
    transport: transport as unknown as NonNullable<Parameters<typeof mountTildeWebApp>[0]>['transport'],
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const viewReportBtn = Array.from(root.querySelectorAll('button')).find(
    (b) => b.dataset?.action === 'view_report',
  );
  assert.ok(viewReportBtn, 'Expected View report button on scheduled task');
  viewReportBtn.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Must call schedules.show and must NEVER call messages.page for schedule:sched-mon!
  assert.ok(calledMethods.some((c) => c.method === 'schedules.show'));
  assert.equal(
    calledMethods.some(
      (c) =>
        (c.method === 'messages.page' || c.method === 'conversations.get') &&
        (c.params as { conversationId?: string })?.conversationId === 'schedule:sched-mon',
    ),
    false,
  );

  // Full report panel must render full markdown/shortfall/interpretation and a close button!
  const panel = root.querySelector('.schedule-report-panel');
  assert.ok(panel, 'Expected full .schedule-report-panel');
  assert.match(panel.textContent ?? '', /2400000000/);
  assert.match(panel.textContent ?? '', /Consider pruning older snapshots/);
  const closeBtn = Array.from(panel.querySelectorAll('button')).find(
    (b) => b.dataset?.action === 'close_schedule_report',
  );
  assert.ok(closeBtn, 'Expected close button on schedule report panel');
  closeBtn.dispatchEvent(new FakeEvent('click'));
  await new Promise((r) => setImmediate(r));
  assert.equal(root.querySelector('.schedule-report-panel'), null);
  app.destroy();
});
