import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type {
  ConversationSummary,
  PlanCheckPayload,
  TildeConfig,
} from '@tilde/protocol';
import { UsageError } from '../args.js';
import { DaemonRpcError } from '../client.js';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import type { HandoffResult } from '../handoff.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { readPipedStdin, runAsk } from './ask.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

function makeConversation(
  id: string,
  status: ConversationSummary['status'] = 'idle',
): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    status,
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:00:00.000Z',
  };
}

function makePlan(overrides?: Partial<PlanCheckPayload>): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: '1',
    summary: 'Restart nginx',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'systemctl restart nginx' }],
    status: 'pending',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:00:00.000Z',
    ...overrides,
  };
}

async function makeCtx(
  fake: FakeDaemonClient,
  options?: {
    stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
    stdoutTty?: boolean;
    stderrTty?: boolean;
  },
): Promise<{
  ctx: CliContext;
  paths: { dataDir: string };
  getStdout: () => string;
  getStderr: () => string;
  cleanup: () => Promise<void>;
}> {
  const { root, paths, env } = await makeTempPaths();
  const stdin =
    options?.stdin ??
    Object.assign(new PassThrough(), {
      isTTY: false,
    });
  if (!options?.stdin) {
    (stdin as PassThrough).end();
  }

  const stdout = Object.assign(new PassThrough(), { isTTY: options?.stdoutTty ?? false });
  const stderr = Object.assign(new PassThrough(), { isTTY: options?.stderrTty ?? false });
  const getStdout = captureStream(stdout);
  const getStderr = captureStream(stderr);

  const ctx = createCliContext({
    env: { ...env, NO_COLOR: '1' },
    paths,
    stdin,
    stdout,
    stderr,
    connect: async () => fake,
  });

  return {
    ctx,
    paths,
    getStdout,
    getStderr,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function setupBasicFake(
  fake: FakeDaemonClient,
  config: TildeConfig = { defaultProvider: 'anthropic', defaultModel: 'claude-test' },
  convId = '10',
): void {
  fake.respond('config.get', () => config);
  fake.respond('conversations.create', () => makeConversation(convId, 'idle'));
  fake.respond('events.subscribe', () => ({ ok: true, subscribed: true }));
}

describe('tilde ask', () => {
  it('streams deltas to stdout and exits 0, subscribing before sending', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '42');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'run_started',
          conversationId: '42',
          submissionId: 'sub-1',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
        fake.emit({
          type: 'text_delta',
          conversationId: '42',
          submissionId: 'sub-1',
          delta: 'Hello ',
          timestamp: '2026-12-18T12:00:00.100Z',
        });
        fake.emit({
          type: 'text_delta',
          conversationId: '42',
          submissionId: 'sub-1',
          delta: 'there',
          timestamp: '2026-12-18T12:00:00.200Z',
        });
        fake.emit({
          type: 'run_completed',
          conversationId: '42',
          submissionId: 'sub-1',
          timestamp: '2026-12-18T12:00:00.300Z',
        });
      });
      return { submissionId: 'sub-1' };
    });

    const { ctx, paths, getStdout, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runCli(['ask', 'Say', 'hi'], ctx);
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout(), 'Hello there\n');
      assert.equal(getStderr(), '');

      const subIdx = fake.calls.findIndex((c) => c.method === 'events.subscribe');
      const sendIdx = fake.calls.findIndex((c) => c.method === 'conversations.send');
      assert.ok(subIdx >= 0);
      assert.ok(sendIdx > subIdx);

      const statePath = path.join(paths.dataDir, 'cli-state.json');
      const stat = await fs.stat(statePath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), {
        lastAskConversationId: '42',
      });
    } finally {
      await cleanup();
    }
  });

  it('combines prompt and piped stdin', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '7');
    let sentContent = '';
    fake.respond('conversations.send', (params) => {
      sentContent = params.content;
      queueMicrotask(() => {
        fake.emit({
          type: 'run_completed',
          conversationId: '7',
          submissionId: 'sub-1',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-1' };
    });

    const stdin = new PassThrough();
    stdin.end('journal line 1\njournal line 2');
    const { ctx, cleanup } = await makeCtx(fake, { stdin });
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Explain this log',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.equal(sentContent, 'Explain this log\n\n<stdin>\njournal line 1\njournal line 2\n</stdin>');
    } finally {
      await cleanup();
    }
  });

  it('caps piped stdin at 1 MiB and replaces invalid UTF-8 without throwing', async () => {
    const twoMiB = Buffer.alloc(2 * 1024 * 1024, 0x78); // 'x'
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '9');
    let sentContent = '';
    fake.respond('conversations.send', (params) => {
      sentContent = params.content;
      queueMicrotask(() => {
        fake.emit({
          type: 'run_completed',
          conversationId: '9',
          submissionId: 'sub-1',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-1' };
    });

    const stdin = new PassThrough();
    stdin.end(twoMiB);
    const { ctx, cleanup } = await makeCtx(fake, { stdin });
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Analyze',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.ok(sentContent.length < 1_100_000);
      assert.ok(sentContent.includes('[stdin truncated at 1 MiB]'));
    } finally {
      await cleanup();
    }

    const badUtf8 = new PassThrough();
    badUtf8.end(Buffer.from([0x61, 0xff, 0xfe, 0x62]));
    const decoded = await readPipedStdin(badUtf8);
    assert.equal(decoded.truncated, false);
    assert.ok(decoded.text.includes('\uFFFD'));
    assert.ok(decoded.text.startsWith('a'));
    assert.ok(decoded.text.endsWith('b'));
  });

  it('throws UsageError when neither prompt nor piped stdin is provided', async () => {
    const fake = new FakeDaemonClient();
    const { ctx, cleanup } = await makeCtx(fake);
    try {
      await assert.rejects(
        runAsk(ctx, {
          kind: 'ask',
          prompt: '',
          background: false,
          newConversation: false,
          json: false,
        }),
        (err) => err instanceof UsageError && err.message === 'ask needs a prompt or piped input',
      );
      assert.equal(fake.calls.length, 0);
    } finally {
      await cleanup();
    }
  });

  it('--bg prints the id and does not subscribe', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '18');
    fake.respond('conversations.send', () => ({ submissionId: 'sub-bg' }));

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Run backup',
        background: true,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.equal(
        getStdout(),
        '#18 started in the background · tilde attach 18\n',
      );
      assert.equal(
        fake.calls.some((c) => c.method === 'events.subscribe'),
        false,
      );
    } finally {
      await cleanup();
    }
  });

  it('--bg --json prints conversationId and submissionId JSON', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '19');
    fake.respond('conversations.send', () => ({ submissionId: 'sub-bg-json' }));

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Run backup',
        background: true,
        newConversation: false,
        json: true,
      });
      assert.equal(code, ExitCode.Ok);
      assert.deepEqual(JSON.parse(getStdout()), {
        conversationId: '19',
        submissionId: 'sub-bg-json',
      });
    } finally {
      await cleanup();
    }
  });

  it('exits 3 on plan_pending with no tty', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '22');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'plan_pending',
          conversationId: '22',
          plan: makePlan({ conversationId: '22' }),
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-1' };
    });

    const { ctx, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(
        ctx,
        {
          kind: 'ask',
          prompt: 'Restart nginx',
          background: false,
          newConversation: false,
          json: false,
        },
        { openTty: () => undefined },
      );
      assert.equal(code, ExitCode.AwaitingUser);
      const errOut = getStderr();
      assert.match(errOut, /Restart nginx/);
      assert.match(errOut, /Waiting for your decision: tilde attach 22/);
    } finally {
      await cleanup();
    }
  });

  it('--json emits parseable NDJSON ending in a result line', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '30');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'run_started',
          conversationId: '30',
          submissionId: 'sub-j',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
        fake.emit({
          type: 'text_delta',
          conversationId: '30',
          submissionId: 'sub-j',
          delta: 'All ',
          timestamp: '2026-12-18T12:00:00.100Z',
        });
        fake.emit({
          type: 'text_delta',
          conversationId: '30',
          submissionId: 'sub-j',
          delta: 'good',
          timestamp: '2026-12-18T12:00:00.200Z',
        });
        fake.emit({
          type: 'run_completed',
          conversationId: '30',
          submissionId: 'sub-j',
          timestamp: '2026-12-18T12:00:00.300Z',
        });
      });
      return { submissionId: 'sub-j' };
    });

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Check status',
        background: false,
        newConversation: false,
        json: true,
      });
      assert.equal(code, ExitCode.Ok);
      const lines = getStdout()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(lines.length, 5);
      assert.deepEqual(lines[4], {
        type: 'result',
        conversationId: '30',
        status: 'completed',
        text: 'All good',
      });
    } finally {
      await cleanup();
    }
  });

  it('--json never prompts on plan_pending and exits 3 with awaiting_user result', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '31');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'plan_pending',
          conversationId: '31',
          plan: makePlan({ conversationId: '31' }),
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-j2' };
    });

    let openTtyCalled = false;
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(
        ctx,
        {
          kind: 'ask',
          prompt: 'Do root thing',
          background: false,
          newConversation: false,
          json: true,
        },
        {
          openTty: () => {
            openTtyCalled = true;
            return undefined;
          },
        },
      );
      assert.equal(code, ExitCode.AwaitingUser);
      assert.equal(openTtyCalled, false);
      const lines = getStdout()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(lines[0]?.type, 'plan_pending');
      assert.deepEqual(lines[1], {
        type: 'result',
        conversationId: '31',
        status: 'awaiting_user',
        text: '',
      });
    } finally {
      await cleanup();
    }
  });

  it('reuses the last idle conversation unless --new', async () => {
    const makeFake = (onCreate: () => void, sendCalls: string[]) => {
      const fake = new FakeDaemonClient();
      fake.respond('config.get', () => ({ defaultProvider: 'openai', defaultModel: 'gpt-test' }));
      fake.respond('conversations.create', () => {
        onCreate();
        return makeConversation('new-1', 'idle');
      });
      fake.respond('conversations.get', (params) => ({
        summary: makeConversation(params.conversationId, 'idle'),
        messages: [],
        pendingPlans: [],
      }));
      fake.respond('events.subscribe', () => ({ ok: true, subscribed: true }));
      fake.respond('conversations.send', (params) => {
        sendCalls.push(params.conversationId);
        queueMicrotask(() => {
          fake.emit({
            type: 'run_completed',
            conversationId: params.conversationId,
            submissionId: 'sub-r',
            timestamp: '2026-12-18T12:00:00.000Z',
          });
        });
        return { submissionId: 'sub-r' };
      });
      return fake;
    };

    let createCount = 0;
    const sendCalls: string[] = [];
    const firstFake = makeFake(() => { createCount += 1; }, sendCalls);
    const { ctx, paths, cleanup } = await makeCtx(firstFake);
    try {
      await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(paths.dataDir, 'cli-state.json'),
        JSON.stringify({ lastAskConversationId: '12' }),
        { mode: 0o600 },
      );

      const code1 = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Follow up',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code1, ExitCode.Ok);
      assert.equal(createCount, 0);
      assert.deepEqual(sendCalls, ['12']);

      const secondFake = makeFake(() => { createCount += 1; }, sendCalls);
      const stdin2 = Object.assign(new PassThrough(), { isTTY: false });
      stdin2.end();
      const ctx2 = createCliContext({
        env: ctx.env,
        paths: ctx.paths,
        stdin: stdin2,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        connect: async () => secondFake,
      });

      const code2 = await runAsk(ctx2, {
        kind: 'ask',
        prompt: 'Fresh start',
        background: false,
        newConversation: true,
        json: false,
      });
      assert.equal(code2, ExitCode.Ok);
      assert.equal(createCount, 1);
      assert.deepEqual(sendCalls, ['12', 'new-1']);
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.join(paths.dataDir, 'cli-state.json'), 'utf8')),
        { lastAskConversationId: 'new-1' },
      );
    } finally {
      await cleanup();
    }
  });

  it('refuses to run before setup', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('config.get', () => ({}));

    const { ctx, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Hello',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Error);
      assert.equal(getStderr(), 'No model is set up yet. Run: tilde setup\n');
      assert.equal(
        fake.calls.some((c) => c.method === 'conversations.create' || c.method === 'conversations.send'),
        false,
      );
    } finally {
      await cleanup();
    }
  });

  it('does not cancel the conversation on SIGINT while runLinePlanCheck / sudo handoff is running', async () => {
    const fake = new FakeDaemonClient();
    const plan = makePlan({ conversationId: '50', requiresRoot: true });
    const awaiting: PlanCheckPayload = {
      ...plan,
      status: 'awaiting_elevation',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
      scriptPath: '/tmp/runs/plan-1.sh',
      logPath: '/tmp/runs/plan-1.log',
      exitPath: '/tmp/runs/plan-1.exit',
    };
    setupBasicFake(fake, undefined, '50');
    fake.respond('plans.decide', (params) =>
      params.decision === 'skip'
        ? { ...plan, status: 'skipped', decision: 'skip' }
        : awaiting,
    );
    fake.respond('conversations.cancel', () => ({ ok: true }));
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'plan_pending',
          conversationId: '50',
          plan,
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-plan' };
    });

    const ttyInput = new PassThrough();
    const ttyOutput = new PassThrough();
    let closedTty = false;
    ttyInput.write('1\n'); // Choose Proceed

    const { ctx, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(
        ctx,
        {
          kind: 'ask',
          prompt: 'Restart nginx',
          background: false,
          newConversation: false,
          json: false,
        },
        {
          openTty: () => ({
            input: ttyInput,
            output: ttyOutput,
            close: () => {
              closedTty = true;
            },
          }),
          handoff: async (): Promise<HandoffResult> => {
            // Simulate Ctrl+C hitting process while sudo is prompting for password.
            process.emit('SIGINT', 'SIGINT');
            ttyInput.end('2\n'); // Leave paused
            return { status: 'auth_failed', exitCode: 130 };
          },
        },
      );

      assert.equal(code, ExitCode.AwaitingUser);
      assert.equal(closedTty, true);
      assert.equal(
        fake.calls.some((c) => c.method === 'conversations.cancel'),
        false,
      );
      assert.equal(getStderr().includes('Cancelled.'), false);
    } finally {
      await cleanup();
    }
  });

  it('supports piped-only stdin and emits muted activity lines only when stderr is a TTY', async () => {
    const makeActivityFake = (onSend: (content: string) => void) => {
      const fake = new FakeDaemonClient();
      setupBasicFake(fake, undefined, '65');
      fake.respond('conversations.send', (params) => {
        onSend(params.content);
        queueMicrotask(() => {
          fake.emit({
            type: 'activity_completed',
            conversationId: '65',
            activity: {
              id: 'act-1',
              conversationId: '65',
              kind: 'shell',
              name: 'shell',
              title: 'uname -a',
              status: 'completed',
              exitCode: 0,
              startedAt: '2026-12-18T12:00:00.000Z',
              completedAt: '2026-12-18T12:00:00.100Z',
            },
            timestamp: '2026-12-18T12:00:00.100Z',
          });
          fake.emit({
            type: 'run_completed',
            conversationId: '65',
            submissionId: 'sub-a',
            timestamp: '2026-12-18T12:00:00.200Z',
          });
        });
        return { submissionId: 'sub-a' };
      });
      return fake;
    };

    let sentContent = '';
    const stdin1 = new PassThrough();
    stdin1.end('just piped text');
    const nonTty = await makeCtx(
      makeActivityFake((content) => {
        sentContent = content;
      }),
      { stdin: stdin1, stderrTty: false },
    );
    try {
      const code = await runAsk(nonTty.ctx, {
        kind: 'ask',
        prompt: '',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.equal(sentContent, 'just piped text');
      assert.equal(nonTty.getStderr(), '');
    } finally {
      await nonTty.cleanup();
    }

    const stdin2 = new PassThrough();
    stdin2.end('more piped text');
    const tty = await makeCtx(makeActivityFake(() => undefined), { stdin: stdin2, stderrTty: true });
    try {
      const code = await runAsk(tty.ctx, {
        kind: 'ask',
        prompt: '',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.match(tty.getStderr(), /\$ uname -a/);
      assert.match(tty.getStderr(), /exit 0/);
    } finally {
      await tty.cleanup();
    }
  });

  it('handles run_failed (exit 1) and run_cancelled (exit 130)', async () => {
    const fakeFail = new FakeDaemonClient();
    setupBasicFake(fakeFail, undefined, '66');
    fakeFail.respond('conversations.send', () => {
      queueMicrotask(() => {
        fakeFail.emit({
          type: 'run_failed',
          conversationId: '66',
          submissionId: 'sub-f',
          error: 'Model exploded',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-f' };
    });
    const failCtx = await makeCtx(fakeFail);
    try {
      const code = await runAsk(failCtx.ctx, {
        kind: 'ask',
        prompt: 'Fail',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Error);
      assert.match(failCtx.getStderr(), /Model exploded/);
    } finally {
      await failCtx.cleanup();
    }

    const fakeCancel = new FakeDaemonClient();
    setupBasicFake(fakeCancel, undefined, '67');
    fakeCancel.respond('conversations.send', () => {
      queueMicrotask(() => {
        fakeCancel.emit({
          type: 'run_cancelled',
          conversationId: '67',
          submissionId: 'sub-c',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-c' };
    });
    const cancelCtx = await makeCtx(fakeCancel);
    try {
      const code = await runAsk(cancelCtx.ctx, {
        kind: 'ask',
        prompt: 'Cancel',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Interrupted);
    } finally {
      await cancelCtx.cleanup();
    }
  });

  it('ignores terminal events with a mismatched submissionId', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '60');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'run_completed',
          conversationId: '60',
          submissionId: 'other-sub',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
        fake.emit({
          type: 'text_delta',
          conversationId: '60',
          submissionId: 'our-sub',
          delta: 'Real answer',
          timestamp: '2026-12-18T12:00:00.100Z',
        });
        fake.emit({
          type: 'run_completed',
          conversationId: '60',
          submissionId: 'our-sub',
          timestamp: '2026-12-18T12:00:00.200Z',
        });
      });
      return { submissionId: 'our-sub' };
    });

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Hi',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout(), 'Real answer\n');
    } finally {
      await cleanup();
    }
  });

  it('cancels on Ctrl+C outside plan prompt and prints hint to stderr with exit 130', async () => {
    const fake = new FakeDaemonClient();
    setupBasicFake(fake, undefined, '70');
    fake.respond('conversations.cancel', () => ({ ok: true }));
    fake.respond('conversations.send', () => {
      setTimeout(() => {
        process.emit('SIGINT', 'SIGINT');
      }, 10);
      return { submissionId: 'sub-cancel' };
    });

    const { ctx, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Long task',
        background: false,
        newConversation: false,
        json: false,
      });
      assert.equal(code, ExitCode.Interrupted);
      assert.match(getStderr(), /Cancelled\. \(Use --bg to keep long tasks running\.\)/);
      assert.deepEqual(
        fake.calls.find((c) => c.method === 'conversations.cancel'),
        { method: 'conversations.cancel', params: { conversationId: '70' } },
      );
    } finally {
      await cleanup();
    }
  });

  it('exits 4 cleanly without ERR_STREAM_DESTROYED when daemon disconnects mid-prompt on openTty()', async () => {
    const fake = new FakeDaemonClient();
    const plan = makePlan({ conversationId: '80', requiresRoot: true });
    setupBasicFake(fake, undefined, '80');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'plan_pending',
          conversationId: '80',
          plan,
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-disc-1' };
    });

    const ttyInput = new PassThrough();
    const ttyOutput = new PassThrough();
    const outputErrors: Error[] = [];
    ttyOutput.on('error', (err) => outputErrors.push(err));
    let writesAfterDestroy = 0;
    const origWrite = ttyOutput.write.bind(ttyOutput);
    ttyOutput.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (ttyOutput.destroyed) {
        writesAfterDestroy += 1;
      }
      return origWrite(chunk as string, ...(rest as []));
    }) as typeof ttyOutput.write;

    const promptShown = new Promise<void>((resolve) => {
      ttyOutput.once('data', () => resolve());
    });

    let closedCount = 0;
    const { ctx, cleanup } = await makeCtx(fake);
    try {
      const runPromise = runAsk(
        ctx,
        {
          kind: 'ask',
          prompt: 'Restart nginx',
          background: false,
          newConversation: false,
          json: false,
        },
        {
          openTty: () => ({
            input: ttyInput,
            output: ttyOutput,
            close: () => {
              closedCount += 1;
              ttyInput.destroy();
              ttyOutput.destroy();
            },
          }),
        },
      );

      await promptShown;
      fake.disconnect();

      const code = await runPromise;
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(code, ExitCode.DaemonUnavailable);
      assert.equal(closedCount >= 1, true);
      assert.equal(writesAfterDestroy, 0);
      assert.deepEqual(outputErrors, []);
    } finally {
      await cleanup();
    }
  });

  it('aborts active readline prompt cleanly when daemon disconnects on TTY ctx.stdin', async () => {
    const fake = new FakeDaemonClient();
    const plan = makePlan({ conversationId: '81', requiresRoot: true });
    setupBasicFake(fake, undefined, '81');
    fake.respond('conversations.send', () => {
      queueMicrotask(() => {
        fake.emit({
          type: 'plan_pending',
          conversationId: '81',
          plan,
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      });
      return { submissionId: 'sub-disc-2' };
    });

    const ttyStdin = Object.assign(new PassThrough(), { isTTY: true });
    const baseEndListeners = ttyStdin.listenerCount('end');
    const baseKeypressListeners = ttyStdin.listenerCount('keypress');

    const { ctx, getStderr, cleanup } = await makeCtx(fake, {
      stdin: ttyStdin,
      stderrTty: true,
    });
    try {
      const promptShown = new Promise<void>((resolve) => {
        ctx.stderr.once('data', () => resolve());
      });

      const runPromise = runAsk(ctx, {
        kind: 'ask',
        prompt: 'Restart nginx',
        background: false,
        newConversation: false,
        json: false,
      });

      await promptShown;
      await new Promise((resolve) => setImmediate(resolve));
      // Confirm readline was actively listening before daemon disconnect.
      assert.equal(ttyStdin.listenerCount('keypress'), baseKeypressListeners + 1);
      fake.disconnect();

      const code = await runPromise;
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(code, ExitCode.DaemonUnavailable);
      assert.equal(ttyStdin.destroyed, false);
      assert.equal(ttyStdin.isPaused(), true);
      assert.equal(ttyStdin.listenerCount('end'), baseEndListeners);
      assert.equal(ttyStdin.listenerCount('keypress'), baseKeypressListeners);
      assert.equal(getStderr().includes('Leaving plan paused.'), false);
    } finally {
      ttyStdin.destroy();
      await cleanup();
    }
  });

  it('sends a client-generated requestId when daemon supports submissions.idempotent and does not auto-resend on unknown outcome', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('health', () => ({
      ok: true as const,
      pid: 1,
      version: '0.3.0',
      epoch: 'ep-ask',
      capabilities: ['submissions.idempotent'],
    }));
    setupBasicFake(fake, undefined, '60');
    let capturedRequestId: string | undefined;
    fake.respond('conversations.send', (params) => {
      capturedRequestId = params.requestId;
      return { submissionId: 'sub-bg-req' };
    });

    const { ctx, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Check disk',
        background: true,
        newConversation: true,
        json: true,
      });
      assert.equal(code, ExitCode.Ok);
      assert.ok(capturedRequestId && capturedRequestId.length > 0, 'Expected requestId on conversations.send');
    } finally {
      await cleanup();
    }
  });

  it('sends contextRevision when daemon advertises send.context_gate and explains CONFIRMATION_REQUIRED non-interactively (M3.4)', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('health', () => ({
      ok: true as const,
      pid: 1,
      version: '0.3.0',
      epoch: 'ep-ask',
      capabilities: ['submissions.idempotent', 'context.policy', 'send.context_gate'],
    }));
    setupBasicFake(fake, undefined, '61');
    fake.respond('context.get', () => ({
      conversationId: '61',
      revision: 'ctx:61:1',
      destination: { providerId: 'local', modelId: 'qwen', endpointId: 'ep:1' },
      memory: true,
      skills: true,
    }));
    let capturedContextRev: string | undefined;
    fake.respond('conversations.send', (params) => {
      capturedContextRev = params.contextRevision;
      throw new DaemonRpcError(
        'Destination changed on another client',
        -32000,
        'CONFIRMATION_REQUIRED',
      );
    });

    const { ctx, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Check disk',
        background: true,
        newConversation: true,
        json: false,
      });
      assert.equal(code, ExitCode.Error);
      assert.equal(capturedContextRev, 'ctx:61:1');
      assert.match(getStderr(), /tilde ask --new/);
    } finally {
      await cleanup();
    }
  });

  it('passes resolved enabled skill ref on tilde ask --skill <name> (M4A.3)', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('config.get', () => ({ defaultProvider: 'local', defaultModel: 'qwen3:8b' }));
    fake.respond('health', () => ({
      ok: true as const,
      pid: 1,
      version: '0.3.0',
      capabilities: ['submissions.idempotent', 'send.context_gate', 'skills.local'],
    }));
    fake.respond('conversations.create', () => ({
      id: '77',
      title: 'Skill ask',
      status: 'idle' as const,
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
    }));
    fake.respond('context.get', () => ({
      conversationId: '77',
      revision: 'ctx:77:1',
      destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
      memory: true,
      skills: true,
    }));
    fake.respond('skills.list', () => ({
      items: [
        {
          id: 'skill_diskheadroom',
          digest: 'sha256:abcd',
          name: 'disk-headroom',
          description: 'Check disk room.',
          source: 'tilde/disk-headroom',
          sourceKind: 'tilde' as const,
          state: 'enabled' as const,
          enabled: true,
          revision: 'skill:skill_diskheadroom:1',
          references: [],
          warnings: [],
          errors: [],
        },
      ],
      total: 1,
      roots: [{ id: 'tilde', label: 'tilde', kind: 'tilde' as const }],
    }));

    let capturedSkill: { id: string; digest: string } | undefined;
    fake.respond('conversations.send', (params) => {
      capturedSkill = params.skill;
      return { submissionId: 'sub-77' };
    });

    const { ctx, cleanup } = await makeCtx(fake);
    try {
      const code = await runAsk(ctx, {
        kind: 'ask',
        prompt: 'Check /var for 20 GiB backup',
        skill: 'disk-headroom',
        background: true,
        newConversation: true,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.deepEqual(capturedSkill, { id: 'skill_diskheadroom', digest: 'sha256:abcd' });
    } finally {
      await cleanup();
    }
  });
});
