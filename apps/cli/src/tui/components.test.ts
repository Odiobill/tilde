import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import type {
  ConversationMessage,
  ConversationSummary,
  PlanCheckPayload,
  PlanStatus,
  TaskSummary,
} from '@tilde/protocol';
import { ActivityDisclosure } from './activity-view.js';
import { ConversationView } from './conversation-view.js';
import { MemoryOverlay } from './memory.js';
import { PlanCheckView } from './plan-check-view.js';
import { initConversationState, type ActivityState } from './state.js';
import { buildSwitcherItems, createSwitcher } from './switcher.js';
import { TaskBar } from './task-bar.js';
import { createTuiTheme } from './theme.js';

const WIDTHS = [20, 40, 80, 200] as const;
const LONG_PATH = '/very/long/directory/segment'.repeat(11);
const WIDE_TITLE = '日本語のタイトル🙂';
const TWO_HUNDRED_LINES = Array.from(
  { length: 200 },
  (_, i) => `line ${i + 1}\t${WIDE_TITLE}\t${LONG_PATH}`,
).join('\n');

function stripLines(lines: readonly string[]): string {
  return lines.map((line) => stripTerminalSequences(line)).join('\n');
}

function assertWidths(label: string, render: (width: number) => readonly string[]): void {
  for (const w of WIDTHS) {
    const lines = render(w);
    for (let i = 0; i < lines.length; i++) {
      const actual = visibleWidth(lines[i]!);
      assert.ok(
        actual <= w,
        `${label} at width ${w} line ${i} exceeded width (${actual} > ${w}): ${JSON.stringify(lines[i])}`,
      );
    }
  }
}

function makeActivity(overrides?: Partial<ActivityState>): ActivityState {
  return {
    id: 'act-1',
    conversationId: '1',
    kind: 'shell',
    name: 'shell_run',
    title: `${WIDE_TITLE}\t${LONG_PATH}`,
    status: 'completed',
    exitCode: 0,
    startedAt: '2026-12-18T12:00:00.000Z',
    completedAt: '2026-12-18T12:00:01.000Z',
    liveOutput: TWO_HUNDRED_LINES,
    ...overrides,
  };
}

function makePlan(overrides?: Partial<PlanCheckPayload>): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: '1',
    summary: `Install package for ${WIDE_TITLE}\t${LONG_PATH}`,
    warning: `Touches ${LONG_PATH}\t${WIDE_TITLE}`,
    requiresRoot: true,
    steps: [
      { kind: 'shell', command: `pacman -Syu\t${LONG_PATH}`, cwd: LONG_PATH },
      { kind: 'write_file', path: LONG_PATH, content: `key\tvalue\n${WIDE_TITLE}\n` },
      {
        kind: 'edit_file',
        path: LONG_PATH,
        oldText: `old\tline\n${WIDE_TITLE}`,
        newText: `new\tline\n${LONG_PATH}`,
      },
    ],
    status: 'pending',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:00:00.000Z',
    ...overrides,
  };
}

function makeSummary(overrides?: Partial<ConversationSummary>): ConversationSummary {
  return {
    id: '1',
    title: `${WIDE_TITLE}\t${LONG_PATH}`,
    status: 'idle',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:05:00.000Z',
    ...overrides,
  };
}

describe('createTuiTheme', () => {
  it('emits zero ESC sequences when colorMode is none', () => {
    const theme = createTuiTheme('dark', 'none');
    const fns = [
      theme.fg.ink,
      theme.fg.muted,
      theme.fg.accent,
      theme.fg.sage,
      theme.bold,
      theme.italic,
      theme.markdown.heading,
      theme.markdown.link,
      theme.markdown.linkUrl,
      theme.markdown.code,
      theme.markdown.codeBlock,
      theme.markdown.codeBlockBorder,
      theme.markdown.quote,
      theme.markdown.quoteBorder,
      theme.markdown.hr,
      theme.markdown.listBullet,
      theme.markdown.bold,
      theme.markdown.italic,
      theme.markdown.strikethrough,
      theme.markdown.underline,
      theme.editor.borderColor,
      theme.selectList.selectedPrefix,
      theme.selectList.selectedText,
      theme.selectList.description,
      theme.selectList.scrollInfo,
      theme.selectList.noMatch,
    ];

    for (const fn of fns) {
      const out = fn('sample text');
      assert.equal(out, 'sample text');
      assert.equal(out.includes('\x1b'), false);
    }
  });

  it('uses foreground-only ANSI colors for dark and light palettes', () => {
    for (const name of ['dark', 'light'] as const) {
      for (const mode of ['truecolor', '256color'] as const) {
        const theme = createTuiTheme(name, mode);
        assert.equal(theme.name, name);
        for (const fn of [
          theme.fg.ink,
          theme.fg.muted,
          theme.fg.accent,
          theme.fg.sage,
          theme.bold,
          theme.italic,
          theme.markdown.heading,
          theme.markdown.code,
          theme.markdown.link,
          theme.editor.borderColor,
        ]) {
          const out = fn('hello');
          assert.ok(out.includes('\x1b['), `Expected ANSI in ${JSON.stringify(out)}`);
          assert.equal(out.includes('\x1b[48;'), false, 'Must never paint terminal background');
          assert.equal(stripTerminalSequences(out), 'hello');
        }
      }
    }
  });
});

describe('component width safety (Review Focus #3)', () => {
  it('renders every component within width across [20, 40, 80, 200] with CJK, emoji, 300-char paths, tabs, and 200-line output', () => {
    const theme = createTuiTheme('dark', 'truecolor');

    const activity = new ActivityDisclosure(makeActivity(), theme);
    assertWidths('ActivityDisclosure collapsed', (w) => activity.render(w));
    activity.setExpanded(true);
    assertWidths('ActivityDisclosure expanded', (w) => activity.render(w));

    const statuses: PlanStatus[] = [
      'pending',
      'running',
      'awaiting_elevation',
      'completed',
      'failed',
      'skipped',
      'interrupted',
    ];
    for (const status of statuses) {
      const planView = new PlanCheckView(
        makePlan({
          status,
          elevationMode: status === 'awaiting_elevation' ? 'tty_sudo' : undefined,
          exitCode: status === 'completed' ? 0 : status === 'failed' ? 1 : undefined,
          error: status === 'failed' || status === 'interrupted' ? `boom\t${LONG_PATH}` : undefined,
        }),
        theme,
      );
      planView.setNotice(`Notice\t${WIDE_TITLE}\t${LONG_PATH}`);
      assertWidths(`PlanCheckView ${status}`, (w) => planView.render(w));
      planView.setInspecting(true);
      assertWidths(`PlanCheckView ${status} inspecting`, (w) => planView.render(w));
    }

    const taskBar = new TaskBar(theme);
    taskBar.setTasks(
      [
        {
          conversationId: '12',
          title: `${WIDE_TITLE}\t${LONG_PATH}`,
          status: 'running',
          updatedAt: '2026-12-18T12:00:00.000Z',
        },
        {
          conversationId: '15',
          title: `${WIDE_TITLE}\t${LONG_PATH}`,
          status: 'awaiting_elevation',
          activePlanId: 'plan-9',
          updatedAt: '2026-12-18T12:01:00.000Z',
        },
      ],
      '1',
    );
    assertWidths('TaskBar', (w) => taskBar.render(w));

    const messages: ConversationMessage[] = [
      {
        id: 'm-1',
        conversationId: '1',
        role: 'user',
        content: `Please check ${WIDE_TITLE}\t${LONG_PATH}`,
        createdAt: '2026-12-18T12:00:00.000Z',
      },
      {
        id: 'm-2',
        conversationId: '1',
        role: 'assistant',
        content: `# ${WIDE_TITLE}\n\nPath: \`${LONG_PATH}\`\n\n> quote\twith\ttab\n\n\`\`\`\n${TWO_HUNDRED_LINES}\n\`\`\``,
        createdAt: '2026-12-18T12:00:02.000Z',
      },
    ];
    const state = initConversationState({
      summary: makeSummary(),
      messages,
      pendingPlans: [makePlan()],
    });
    state.activities.set('act-1', makeActivity());
    state.streamingText = `Streaming ${WIDE_TITLE}\t${LONG_PATH}`;

    const conversationView = new ConversationView(theme);
    conversationView.sync(state);
    assertWidths('ConversationView collapsed', (w) => conversationView.render(w));
    conversationView.setAllExpanded(true);
    assertWidths('ConversationView expanded', (w) => conversationView.render(w));

    const items = buildSwitcherItems(
      [
        {
          conversationId: '12',
          title: `${WIDE_TITLE}\t${LONG_PATH}`,
          status: 'running',
          updatedAt: '2026-12-18T12:04:00.000Z',
        },
        {
          conversationId: '13',
          title: `${WIDE_TITLE}\t${LONG_PATH}`,
          status: 'awaiting_plan',
          updatedAt: '2026-12-18T12:03:00.000Z',
        },
        {
          conversationId: '14',
          title: `${WIDE_TITLE}\t${LONG_PATH}`,
          status: 'awaiting_elevation',
          updatedAt: '2026-12-18T12:02:00.000Z',
        },
      ],
      [makeSummary({ id: '20', updatedAt: '2026-12-18T12:01:00.000Z' })],
    );
    const switcher = createSwitcher(
      items,
      theme,
      () => {},
      () => {},
    );
    assertWidths('Switcher', (w) => switcher.render(w));
  });
});

describe('ActivityDisclosure', () => {
  it('renders collapsed status lines and last 40 output lines when expanded', () => {
    const theme = createTuiTheme('dark', 'none');
    const view = new ActivityDisclosure(
      makeActivity({ title: 'nginx -t', status: 'completed', exitCode: 0, liveOutput: TWO_HUNDRED_LINES }),
      theme,
    );
    assert.deepEqual(view.render(80), ['▸ nginx -t · exit 0']);

    view.update(makeActivity({ title: 'apt update', status: 'running', liveOutput: 'fetching\n' }));
    assert.deepEqual(view.render(80), ['▸ apt update · running…']);

    view.update(makeActivity({ title: 'bad cmd', status: 'failed', exitCode: 2, liveOutput: 'boom' }));
    assert.equal(view.render(80)[0]?.includes('▸ bad cmd'), true);

    view.update(makeActivity({ title: 'seq', status: 'completed', exitCode: 0, liveOutput: TWO_HUNDRED_LINES }));
    view.setExpanded(true);
    const expanded = view.render(400);
    assert.equal(expanded[0], '▾ seq');
    const body = expanded.slice(1);
    assert.equal(body.length, 40);
    assert.ok(body[0]?.startsWith('  │ line 161'));
    assert.ok(body[39]?.startsWith('  │ line 200'));
  });
});

describe('PlanCheckView', () => {
  it('handles p, s, i, and Esc when pending and shows root badge only when requiresRoot', () => {
    const theme = createTuiTheme('dark', 'none');
    const decisions: string[] = [];
    let deferred = 0;

    const view = new PlanCheckView(makePlan({ requiresRoot: true }), theme);
    view.onDecision = (d) => decisions.push(d);
    view.onDefer = () => {
      deferred += 1;
    };

    const initial = stripLines(view.render(100));
    assert.ok(initial.includes('Plan check · requires root'));
    assert.ok(initial.includes('[p] Proceed'));
    assert.ok(initial.includes('[i] Inspect'));
    assert.ok(initial.includes('[s] Skip'));
    assert.ok(initial.includes('[esc] Later'));
    assert.ok(initial.split('\n').every((line) => line.startsWith('┃ ')));
    assert.equal(initial.includes('pacman -Syu'), false);

    view.handleInput('i');
    const inspected = stripLines(view.render(200));
    assert.ok(inspected.includes('$ pacman -Syu'));
    assert.ok(inspected.includes('2. write'));
    assert.ok(inspected.includes('3. edit'));
    assert.ok(inspected.includes(LONG_PATH.slice(0, 60)));

    view.handleInput('p');
    view.handleInput('s');
    view.handleInput('\x1b');
    assert.deepEqual(decisions, ['proceed', 'skip']);
    assert.equal(deferred, 1);

    view.setPlan(
      makePlan({
        requiresRoot: false,
        steps: [{ kind: 'write_file', path: '/etc/nginx.conf', content: 'worker_processes auto;\n' }],
      }),
    );
    const shortInspected = stripLines(view.render(100));
    assert.equal(shortInspected.includes('requires root'), false);
    assert.ok(shortInspected.includes('1. write /etc/nginx.conf'));
  });

  it('ignores keys when status is running and renders terminal status lines', () => {
    const theme = createTuiTheme('dark', 'none');
    const decisions: string[] = [];
    let deferred = 0;
    let retried = 0;

    const view = new PlanCheckView(makePlan({ status: 'running' }), theme);
    view.onDecision = (d) => decisions.push(d);
    view.onDefer = () => {
      deferred += 1;
    };
    view.onRetry = () => {
      retried += 1;
    };

    view.handleInput('p');
    view.handleInput('s');
    view.handleInput('i');
    view.handleInput('r');
    view.handleInput('\x1b');
    assert.deepEqual(decisions, []);
    assert.equal(deferred, 0);
    assert.equal(retried, 0);
    assert.ok(stripLines(view.render(80)).includes('Running…'));

    view.setPlan(makePlan({ status: 'completed', exitCode: 0 }));
    assert.ok(stripLines(view.render(80)).includes('Completed · exit 0'));

    view.setPlan(makePlan({ status: 'skipped' }));
    assert.ok(stripLines(view.render(80)).includes('Skipped'));

    view.setPlan(makePlan({ status: 'failed', error: 'permission denied' }));
    assert.ok(stripLines(view.render(80)).includes('Failed · permission denied'));

    view.setPlan(makePlan({ status: 'interrupted', error: 'daemon stopped' }));
    assert.ok(stripLines(view.render(80)).includes('Interrupted · daemon stopped'));
  });

  it('supports all three awaiting_elevation modes for Task 10 integration', () => {
    const theme = createTuiTheme('dark', 'none');
    const decisions: string[] = [];
    let deferred = 0;
    let retried = 0;

    const view = new PlanCheckView(
      makePlan({ status: 'awaiting_elevation', elevationMode: 'none' }),
      theme,
    );
    view.onDecision = (d) => decisions.push(d);
    view.onDefer = () => {
      deferred += 1;
    };
    view.onRetry = () => {
      retried += 1;
    };

    // 1. elevationMode: 'none' behaves like pending
    assert.ok(stripLines(view.render(100)).includes('[p] Proceed'));
    view.handleInput('p');
    assert.deepEqual(decisions, ['proceed']);

    // 2. elevationMode: 'tty_sudo', other client owns sudo (default false)
    view.setPlan(makePlan({ status: 'awaiting_elevation', elevationMode: 'tty_sudo' }));
    const otherText = stripLines(view.render(100));
    assert.ok(otherText.includes('Waiting for sudo in another terminal'));
    assert.ok(otherText.includes('[r] Run sudo here'));
    view.handleInput('r');
    assert.equal(retried, 1);

    // 3. elevationMode: 'tty_sudo', this client owns sudo
    view.setElevationOwner(true);
    assert.ok(stripLines(view.render(100)).includes('Waiting for sudo in this terminal'));
    view.handleInput('r');
    assert.equal(retried, 1);

    // 3b. auth_failed notice offers retry/leave/skip/inspect
    view.setNotice('sudo did not succeed (exit 1).');
    view.handleInput('r');
    view.handleInput('l');
    view.handleInput('s');
    view.handleInput('i');
    assert.equal(retried, 2);
    assert.equal(deferred, 1);
    assert.deepEqual(decisions, ['proceed', 'skip']);
  });

  it('renders pkexec awaiting_elevation without claiming another terminal sudo or allowing [r] retry', () => {
    const theme = createTuiTheme('dark', 'none');
    const decisions: string[] = [];
    let retried = 0;
    let deferred = 0;

    const view = new PlanCheckView(
      makePlan({ status: 'awaiting_elevation', elevationMode: 'pkexec' }),
      theme,
    );
    view.onRetry = () => {
      retried += 1;
    };
    view.onDecision = (d) => decisions.push(d);
    view.onDefer = () => {
      deferred += 1;
    };

    const rendered = stripLines(view.render(100));
    assert.ok(rendered.includes('Waiting for desktop authentication (pkexec)'));
    assert.equal(rendered.includes('Waiting for sudo in another terminal'), false);
    assert.equal(rendered.includes('[r] Run sudo here'), false);
    assert.ok(rendered.includes('[i] Inspect'));
    assert.ok(rendered.includes('[esc] Later'));

    view.handleInput('r');
    view.handleInput('p');
    view.handleInput('s');
    assert.equal(retried, 0);
    assert.deepEqual(decisions, []);

    assert.equal(stripLines(view.render(200)).includes('pacman -Syu'), false);
    view.handleInput('i');
    assert.ok(stripLines(view.render(200)).includes('$ pacman -Syu'));

    view.handleInput('\x1b');
    assert.equal(deferred, 1);
  });
});

describe('TaskBar', () => {
  it('renders nothing when only the current conversation is present', () => {
    const theme = createTuiTheme('dark', 'none');
    const bar = new TaskBar(theme);
    bar.setTasks(
      [
        {
          conversationId: '1',
          title: 'Current task',
          status: 'running',
          updatedAt: '2026-12-18T12:00:00.000Z',
        },
      ],
      '1',
    );
    assert.deepEqual(bar.render(80), []);
  });

  it('shows counts, task ids, and ctrl+t hint for background tasks', () => {
    const theme = createTuiTheme('dark', 'none');
    const bar = new TaskBar(theme);
    bar.setTasks(
      [
        {
          conversationId: '1',
          title: 'Current',
          status: 'running',
          updatedAt: '2026-12-18T12:00:00.000Z',
        },
        {
          conversationId: '12',
          title: 'Upgrade system',
          status: 'running',
          updatedAt: '2026-12-18T12:01:00.000Z',
        },
        {
          conversationId: '14',
          title: 'Build kernel',
          status: 'running',
          updatedAt: '2026-12-18T12:02:00.000Z',
        },
        {
          conversationId: '15',
          title: 'Fix nginx',
          status: 'awaiting_elevation',
          updatedAt: '2026-12-18T12:03:00.000Z',
        },
      ],
      '1',
    );

    const line = stripLines(bar.render(120));
    assert.equal(bar.render(120).length, 1);
    assert.ok(line.includes('● 2 running'));
    assert.ok(line.includes('◆ 1 need you'));
    assert.ok(line.includes('#12 Upgrade system'));
    assert.ok(line.includes('#15 Fix nginx'));
    assert.ok(line.includes('ctrl+t'));
  });
});

describe('ConversationView', () => {
  it('reuses ActivityDisclosure instances and preserves expansion state across sync calls', () => {
    const theme = createTuiTheme('dark', 'none');
    const view = new ConversationView(theme);

    const state1 = initConversationState({
      summary: makeSummary({ title: 'Test' }),
      messages: [],
      pendingPlans: [],
    });
    state1.activities.set('act-1', makeActivity({ title: 'ls -la', liveOutput: 'file-a\n' }));
    view.sync(state1);

    const firstInstance = view.children.find((c): c is ActivityDisclosure => c instanceof ActivityDisclosure);
    assert.ok(firstInstance);
    firstInstance.setExpanded(true);
    assert.ok(stripLines(view.render(80)).includes('file-a'));

    const state2 = initConversationState({
      summary: makeSummary({ title: 'Test' }),
      messages: [],
      pendingPlans: [],
    });
    state2.activities.set('act-1', makeActivity({ title: 'ls -la', liveOutput: 'file-a\nfile-b\n' }));
    view.sync(state2);

    const secondInstance = view.children.find((c): c is ActivityDisclosure => c instanceof ActivityDisclosure);
    assert.equal(secondInstance, firstInstance);
    const rendered = stripLines(view.render(80));
    assert.ok(rendered.includes('▾ ls -la'));
    assert.ok(rendered.includes('file-b'));
  });

  it('returns the newest pending plan from getFocusablePlan and renders user/assistant/streaming text', () => {
    const theme = createTuiTheme('dark', 'none');
    const view = new ConversationView(theme);

    const state = initConversationState({
      summary: makeSummary(),
      messages: [
        {
          id: 'm-1',
          conversationId: '1',
          role: 'user',
          content: 'check disk',
          createdAt: '2026-12-18T12:00:00.000Z',
        },
        {
          id: 'm-2',
          conversationId: '1',
          role: 'assistant',
          content: 'Looking now.',
          createdAt: '2026-12-18T12:00:01.000Z',
        },
      ],
      pendingPlans: [
        makePlan({ planId: 'plan-old', summary: 'Old plan', status: 'pending', createdAt: '2026-12-18T12:00:01.000Z' }),
        makePlan({ planId: 'plan-new', summary: 'New plan', status: 'pending', createdAt: '2026-12-18T12:00:02.000Z' }),
        makePlan({ planId: 'plan-done', summary: 'Done plan', status: 'completed', createdAt: '2026-12-18T12:00:03.000Z' }),
      ],
    });
    state.streamingText = 'Streaming reply';
    view.sync(state);

    const text = stripLines(view.render(80));
    assert.ok(text.includes('› check disk'));
    assert.ok(text.includes('Looking now.'));
    assert.ok(text.includes('Streaming reply'));

    const focusable = view.getFocusablePlan();
    assert.ok(focusable);
    assert.ok(stripLines(focusable.render(80)).includes('New plan'));

    const pausedState = initConversationState({
      summary: makeSummary({ status: 'awaiting_elevation' }),
      messages: [],
      pendingPlans: [
        makePlan({
          planId: 'plan-paused',
          summary: 'Paused root plan',
          status: 'awaiting_elevation',
          elevationMode: 'none',
        }),
      ],
    });
    view.sync(pausedState);
    const pausedFocusable = view.getFocusablePlan();
    assert.ok(pausedFocusable);
    assert.ok(stripLines(pausedFocusable.render(80)).includes('Paused root plan'));

    const sudoState = initConversationState({
      summary: makeSummary({ status: 'awaiting_elevation' }),
      messages: [],
      pendingPlans: [
        makePlan({
          planId: 'plan-sudo',
          summary: 'Sudo plan',
          status: 'awaiting_elevation',
          elevationMode: 'tty_sudo',
        }),
      ],
    });
    view.sync(sudoState);
    assert.equal(view.getFocusablePlan(), undefined);
    const sudoView = view.getPlanView('plan-sudo');
    assert.ok(sudoView);
    sudoView.setElevationOwner(true);
    sudoView.setNotice('sudo did not succeed (exit 1).');
    assert.equal(view.getFocusablePlan(), sudoView);
    sudoView.setNotice(undefined);
    assert.equal(view.getFocusablePlan(), undefined);
  });
});

describe('switcher', () => {
  it('orders + New conversation, tasks with status markers, then remaining conversations by updatedAt desc', () => {
    const tasks: TaskSummary[] = [
      {
        conversationId: '10',
        title: 'Running task',
        status: 'running',
        updatedAt: '2026-12-18T12:01:00.000Z',
      },
      {
        conversationId: '11',
        title: 'Plan task',
        status: 'awaiting_plan',
        updatedAt: '2026-12-18T12:02:00.000Z',
      },
      {
        conversationId: '12',
        title: 'Sudo task',
        status: 'awaiting_elevation',
        updatedAt: '2026-12-18T12:03:00.000Z',
      },
    ];
    const conversations: ConversationSummary[] = [
      makeSummary({ id: '10', title: 'Running task', updatedAt: '2026-12-18T12:01:00.000Z' }),
      makeSummary({ id: '2', title: 'Older conv', updatedAt: '2026-12-18T10:00:00.000Z' }),
      makeSummary({ id: '3', title: 'Newer conv', updatedAt: '2026-12-18T11:00:00.000Z' }),
    ];

    const items = buildSwitcherItems(tasks, conversations);
    assert.deepEqual(
      items.map((item) => item.value),
      ['new', '10', '11', '12', '3', '2'],
    );
    assert.equal(items[0]?.label, '+ New conversation');
    assert.equal(items[1]?.description, '● running');
    assert.equal(items[2]?.description, '◆ needs decision');
    assert.equal(items[3]?.description, '◆ needs sudo');

    const theme = createTuiTheme('dark', 'none');
    let selected: string | undefined;
    let cancelled = false;
    const list = createSwitcher(
      items,
      theme,
      (value) => {
        selected = value;
      },
      () => {
        cancelled = true;
      },
    );
    const rendered = stripLines(list.render(80));
    assert.ok(rendered.includes('● running'));
    assert.ok(rendered.includes('◆ needs decision'));
    assert.ok(rendered.includes('◆ needs sudo'));

    list.handleInput('\r');
    assert.equal(selected, 'new');
    list.handleInput('\x1b');
    assert.equal(cancelled, true);
  });

  it('PlanCheckView blocks Proceed when reviewComplete is false and TasksOverlay renders evidence groups', async () => {
    const { TasksOverlay } = await import('./tasks.js');
    const theme = createTuiTheme('dark', 'none');
    const decisions: string[] = [];
    const view = new PlanCheckView(makePlan({ status: 'pending' }), theme);
    view.setReviewComplete(false, 'Final step unavailable');
    view.onDecision = (d) => decisions.push(d);

    view.handleInput('p');
    assert.deepEqual(decisions, [], 'Proceed must be blocked while reviewComplete is false');
    const blockedText = stripLines(view.render(80));
    assert.match(blockedText, /Final step unavailable|Complete review/i);

    view.handleInput('s');
    assert.deepEqual(decisions, ['skip'], 'Skip remains allowed');

    const overlay = new TasksOverlay(
      [
        {
          taskKey: '1:s1',
          conversationId: '1',
          submissionId: 's1',
          title: 'Disk check',
          state: 'approval_needed',
          needsAttention: true,
          activePlanId: 'p1',
          planIds: ['p1'],
          updatedAt: '2026-12-20T01:00:00Z',
          latestEvent: 'Approval needed',
        },
        {
          taskKey: '2:s2',
          conversationId: '2',
          submissionId: 's2',
          title: 'Log tail',
          state: 'running',
          needsAttention: false,
          planIds: [],
          queuedCount: 2,
          updatedAt: '2026-12-20T01:00:00Z',
        },
      ],
      theme,
      {
        onOpen: () => {},
        onAcknowledge: () => {},
        onStopConversation: () => {},
        onClose: () => {},
      },
    );
    const rendered = stripLines(overlay.render(60));
    assert.match(rendered, /Needs attention/);
    assert.match(rendered, /Running/);
    assert.match(rendered, /Disk check/);

    // Finding #3: TasksOverlay selection must follow grouped visual order and enforce disabled actions!
    const openedIds: string[] = [];
    const ackedIds: string[] = [];
    const stoppedIds: string[] = [];
    const drafted: string[] = [];
    const manualAction = {
      onSaveAsSkill: (task: { taskKey: string }) => drafted.push(task.taskKey),
    };
    const unsortedOverlay = new TasksOverlay(
      [
        {
          taskKey: '10:recent',
          conversationId: '10',
          submissionId: 'recent',
          title: 'Recent chat',
          state: 'completed', outcomeState: 'known',
          needsAttention: false,
          planIds: [],
          updatedAt: '2026-12-20T03:00:00Z',
          actions: [
            { action: 'acknowledge', label: 'Close alert', enabled: false, disabledReason: 'No alert to close' },
            { action: 'stop_conversation', label: 'Stop conversation', enabled: false, disabledReason: 'Already finished' },
          ],
        },
        {
          taskKey: '20:attn',
          conversationId: '20',
          submissionId: 'attn',
          title: 'Attention chat',
          state: 'approval_needed',
          needsAttention: true,
          activePlanId: 'p20',
          planIds: ['p20'],
          updatedAt: '2026-12-20T01:00:00Z',
        },
      ],
      theme,
      {
        ...manualAction,
        onOpen: (t) => openedIds.push(t.conversationId),
        onAcknowledge: (t) => ackedIds.push(t.conversationId),
        onStopConversation: (id) => stoppedIds.push(id),
        onClose: () => {},
      },
    );
    // Row 0 in grouped render is Attention chat (#20), NOT Recent chat (#10)!
    unsortedOverlay.handleInput('\r');
    assert.deepEqual(openedIds, ['20']);
    // Move down to Recent chat (#10) where ack & stop are disabled.
    unsortedOverlay.handleInput('s');
    unsortedOverlay.handleInput('j');
    unsortedOverlay.handleInput('s');
    assert.deepEqual(drafted, ['10:recent']);
    unsortedOverlay.handleInput('c');
    unsortedOverlay.handleInput('x');
    assert.deepEqual(ackedIds, []);
    assert.deepEqual(stoppedIds, []);
    assert.match(stripLines(unsortedOverlay.render(80)), /Already finished|No alert/i);
  });

  it('MemoryOverlay scrolls visible revision window past index 7 and ignores undo on isCurrent (M3 minor #6)', () => {
    const theme = createTuiTheme('dark', 'none');
    const undone: string[] = [];
    const revisions = Array.from({ length: 12 }, (_, idx) => ({
      revision: `mem:${12 - idx}:hash${12 - idx}`,
      observedAt: `2026-12-25T08:${String(12 - idx).padStart(2, '0')}:00Z`,
      origin: 'user' as const,
      byteLength: 10 + idx,
      sha256: `${idx}`.repeat(64).slice(0, 64),
      isCurrent: idx === 0,
    }));
    const overlay = new MemoryOverlay(
      {
        memory: { content: 'notes\n', revision: revisions[0]!.revision, byteLength: 6 },
        revisions,
      },
      theme,
      {
        onUndo: (target) => undone.push(target),
        onClearCurrent: () => {},
        onRefreshProfile: () => {},
        onClose: () => {},
      },
    );

    // Index 0 isCurrent -> pressing 'u' must be ignored.
    overlay.handleInput('u');
    assert.deepEqual(undone, []);

    // Move down 10 times to index 10 (mem:2:hash2) -> must be rendered with cursor '▸'.
    for (let i = 0; i < 10; i++) {
      overlay.handleInput('j');
    }
    const rendered = stripLines(overlay.render(100));
    assert.ok(rendered.includes('▸ mem:2:hash2'), `Expected scrolled selection in:\n${rendered}`);

    // Pressing 'u' on non-current revision invokes onUndo.
    overlay.handleInput('u');
    assert.deepEqual(undone, ['mem:2:hash2']);
  });
});
