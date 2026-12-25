import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type {
  ActivityItem,
  ConversationMessage,
  ConversationSummary,
  PlanCheckPayload,
} from '@tilde/protocol';
import { DaemonRpcError } from '../client.js';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runLogs } from './logs.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

async function makeCtx(fake: FakeDaemonClient): Promise<{
  ctx: CliContext;
  getStdout: () => string;
  getStderr: () => string;
  cleanup: () => Promise<void>;
}> {
  const { root, paths, env } = await makeTempPaths();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const getStdout = captureStream(stdout);
  const getStderr = captureStream(stderr);
  const ctx = createCliContext({
    env: { ...env, NO_COLOR: '1' },
    paths,
    stdout,
    stderr,
    connect: async () => fake,
  });
  assert.equal(ctx.style.enabled, false);
  return {
    ctx,
    getStdout,
    getStderr,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function makeSampleHistory(): {
  summary: ConversationSummary;
  messages: ConversationMessage[];
  pendingPlans: PlanCheckPayload[];
} {
  const summary: ConversationSummary = {
    id: '4',
    title: 'restart nginx',
    status: 'awaiting_plan',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:01:00.000Z',
  };
  const activity: ActivityItem = {
    id: 'act-1',
    conversationId: '4',
    kind: 'shell',
    name: 'shell_run',
    title: 'systemctl restart nginx',
    status: 'completed',
    exitCode: 0,
    output: 'active (running)\nsince Fri 12:00\n',
    startedAt: '2026-12-18T12:00:10.000Z',
    completedAt: '2026-12-18T12:00:11.000Z',
  };
  const pendingPlan: PlanCheckPayload = {
    planId: 'plan-1',
    conversationId: '4',
    summary: 'Reload nginx configuration',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'systemctl reload nginx' }],
    status: 'pending',
    outputTail: 'syntax is ok\ntest is successful\n',
    createdAt: '2026-12-18T12:00:20.000Z',
    updatedAt: '2026-12-18T12:00:20.000Z',
  };
  const messages: ConversationMessage[] = [
    {
      id: 'm1',
      conversationId: '4',
      role: 'user',
      content: 'restart nginx',
      createdAt: '2026-12-18T12:00:00.000Z',
    },
    {
      id: 'm2',
      conversationId: '4',
      role: 'assistant',
      content: 'Checking nginx and proposing a reload.',
      activities: [activity],
      planId: 'plan-1',
      createdAt: '2026-12-18T12:00:12.000Z',
    },
  ];
  return { summary, messages, pendingPlans: [pendingPlan] };
}

describe('tilde logs', () => {
  it('renders user prompt, activity line, indented output, and inspected plan with outputTail', async () => {
    const history = makeSampleHistory();
    const fake = new FakeDaemonClient();
    fake.respond('conversations.get', () => history);

    const { ctx, getStdout, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runLogs(ctx, {
        kind: 'logs',
        conversationId: '4',
        follow: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStderr(), '');
      const out = getStdout();
      assert.ok(out.includes('› restart nginx'));
      assert.ok(out.includes('Checking nginx and proposing a reload.'));
      assert.ok(out.includes('$ systemctl restart nginx · exit 0'));
      assert.ok(out.includes('  │ active (running)'));
      assert.ok(out.includes('  │ since Fri 12:00'));
      assert.ok(out.includes('Reload nginx configuration'));
      assert.ok(out.includes('$ systemctl reload nginx'));
      assert.ok(out.includes('  │ syntax is ok'));
      assert.ok(out.includes('  │ test is successful'));
    } finally {
      await cleanup();
    }
  });

  it('also renders historical plans returned by plans.list when not in pendingPlans', async () => {
    const history = makeSampleHistory();
    const historicalPlan: PlanCheckPayload = {
      ...history.pendingPlans[0]!,
      planId: 'plan-old',
      summary: 'Backup nginx config',
      status: 'completed',
      steps: [{ kind: 'shell', command: 'cp /etc/nginx/nginx.conf /tmp/nginx.bak' }],
      outputTail: 'backup done\n',
    };
    const fake = new FakeDaemonClient();
    fake.respond('conversations.get', () => ({
      summary: history.summary,
      messages: [
        ...history.messages,
        {
          id: 'm3',
          conversationId: '4',
          role: 'assistant',
          content: 'Backup finished.',
          planId: 'plan-old',
          createdAt: '2026-12-18T12:00:30.000Z',
        },
      ],
      pendingPlans: [],
    }));
    fake.respond('plans.list', () => [historicalPlan]);

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCli(['logs', '4'], ctx);
      assert.equal(code, ExitCode.Ok);
      const out = getStdout();
      assert.ok(out.includes('Backup nginx config'));
      assert.ok(out.includes('  │ backup done'));
    } finally {
      await cleanup();
    }
  });

  it('emits exact conversations.get JSON object with --json', async () => {
    const history = makeSampleHistory();
    const fake = new FakeDaemonClient();
    fake.respond('conversations.get', () => history);
    fake.respond('plans.list', () => {
      throw new DaemonRpcError('should not be required for --json', -32603);
    });

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runLogs(ctx, {
        kind: 'logs',
        conversationId: '4',
        follow: false,
        json: true,
      });
      assert.equal(code, ExitCode.Ok);
      assert.deepEqual(JSON.parse(getStdout()), history);
    } finally {
      await cleanup();
    }
  });

  it('--follow sends events.subscribe before conversations.get, streams events, and exits 130 on SIGINT', async () => {
    const history = makeSampleHistory();
    const fake = new FakeDaemonClient();
    let resolveHistoryCalled!: () => void;
    const historyCalled = new Promise<void>((resolve) => {
      resolveHistoryCalled = resolve;
    });

    fake.respond('events.subscribe', () => ({ ok: true as const, subscribed: true as const }));
    fake.respond('conversations.get', () => {
      resolveHistoryCalled();
      return history;
    });

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const promise = runLogs(ctx, {
        kind: 'logs',
        conversationId: '4',
        follow: true,
        json: false,
      });

      await historyCalled;
      // Let event subscription flush and live streaming loop engage.
      await new Promise((r) => setTimeout(r, 20));

      fake.emit({
        type: 'text_delta',
        conversationId: '4',
        delta: 'Reloading now...',
        timestamp: '2026-12-18T12:01:01.000Z',
      });
      fake.emit({
        type: 'activity_started',
        conversationId: '4',
        activity: {
          id: 'act-2',
          conversationId: '4',
          kind: 'shell',
          name: 'shell_run',
          title: 'nginx -t',
          status: 'running',
          startedAt: '2026-12-18T12:01:02.000Z',
        },
        timestamp: '2026-12-18T12:01:02.000Z',
      });
      fake.emit({
        type: 'plan_updated',
        conversationId: '4',
        plan: {
          ...history.pendingPlans[0]!,
          summary: 'Apply nginx reload',
          status: 'completed',
        },
        timestamp: '2026-12-18T12:01:03.000Z',
      });

      await new Promise((r) => setTimeout(r, 10));
      process.emit('SIGINT', 'SIGINT');

      const code = await promise;
      assert.equal(code, ExitCode.Interrupted);
      assert.equal(fake.calls[0]?.method, 'events.subscribe');
      assert.deepEqual(fake.calls[0]?.params, { conversationId: '4' });
      assert.equal(fake.calls[1]?.method, 'conversations.get');
      assert.deepEqual(fake.calls[1]?.params, { conversationId: '4' });

      const out = getStdout();
      assert.ok(out.includes('› restart nginx'));
      assert.ok(out.includes('Reloading now...'));
      assert.ok(out.includes('$ nginx -t · running'));
      assert.ok(out.includes('Apply nginx reload'));
    } finally {
      await cleanup();
    }
  });

  it('--follow --json outputs initial history line and NDJSON events until SIGINT', async () => {
    const history = makeSampleHistory();
    const fake = new FakeDaemonClient();
    fake.respond('events.subscribe', () => ({ ok: true as const, subscribed: true as const }));
    fake.respond('conversations.get', () => history);

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const promise = runLogs(ctx, {
        kind: 'logs',
        conversationId: '4',
        follow: true,
        json: true,
      });

      await new Promise((r) => setTimeout(r, 20));
      const deltaEvent = {
        type: 'text_delta' as const,
        conversationId: '4',
        delta: 'hi',
        timestamp: '2026-12-18T12:01:01.000Z',
      };
      fake.emit(deltaEvent);

      await new Promise((r) => setTimeout(r, 10));
      process.emit('SIGINT', 'SIGINT');

      const code = await promise;
      assert.equal(code, ExitCode.Interrupted);
      const lines = getStdout().trim().split('\n');
      assert.equal(lines.length, 2);
      assert.deepEqual(JSON.parse(lines[0]!), history);
      assert.deepEqual(JSON.parse(lines[1]!), deltaEvent);
    } finally {
      await cleanup();
    }
  });

  it('streams paged messages and large content.read chunks in order without calling legacy conversations.get', async () => {
    const fake = new FakeDaemonClient();
    let getCalls = 0;
    const hugeChunkA = 'A'.repeat(65_536);
    const hugeChunkB = 'B'.repeat(1024);

    fake.respond('health', () => ({
      ok: true as const,
      pid: 1,
      version: '0.3.0',
      epoch: 'ep-logs',
      capabilities: ['history.pages', 'workspace.pages'],
    }));
    fake.respond('conversations.get', () => {
      getCalls += 1;
      throw new DaemonRpcError('UPGRADE_REQUIRED', -32000, 'UPGRADE_REQUIRED');
    });
    fake.respond('plans.page', () => ({
      items: [],
      revision: 'p0',
      stamp: { epoch: 'ep-logs', sequence: 1 },
    }));
    fake.respond('messages.page', (params) => {
      const p = params as { conversationId: string; cursor?: string };
      if (p.cursor === 'cur-oldest') {
        return {
          items: [
            {
              id: 'm1',
              conversationId: '9',
              role: 'user' as const,
              content: 'first message',
              createdAt: '2026-12-20T01:00:00Z',
              revision: 'e1',
            },
          ],
          later: 'cur-newest',
          revision: 'e2',
          stamp: { epoch: 'ep-logs', sequence: 1 },
        };
      }
      return {
        items: [
          {
            id: 'm2',
            conversationId: '9',
            role: 'assistant' as const,
            content: 'preview...',
            contentRef: { ref: 'ref-big', totalBytes: hugeChunkA.length + hugeChunkB.length, revision: 'e2' },
            createdAt: '2026-12-20T01:01:00Z',
            revision: 'e2',
          },
        ],
        earlier: 'cur-oldest',
        revision: 'e2',
        stamp: { epoch: 'ep-logs', sequence: 1 },
      };
    });
    fake.respond('content.read', (params) => {
      const p = params as { offset: number };
      if (p.offset === 0) {
        return { text: hugeChunkA, nextOffset: hugeChunkA.length, eof: false, revision: 'e2' };
      }
      return { text: hugeChunkB, nextOffset: hugeChunkA.length + hugeChunkB.length, eof: true, revision: 'e2' };
    });

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runLogs(ctx, {
        kind: 'logs',
        conversationId: '9',
        follow: false,
        json: false,
      });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getCalls, 0);
      const out = getStdout();
      const idxFirst = out.indexOf('first message');
      const idxBig = out.indexOf(hugeChunkA);
      assert.ok(idxFirst >= 0, 'Expected oldest page message');
      assert.ok(idxBig > idxFirst, 'Expected chronological order oldest -> newest');
      assert.ok(out.includes(hugeChunkB), 'Expected full streamed content.read chunks');
    } finally {
      await cleanup();
    }
  });

  it('streamConversationPages walks forward with pinned later cursors without unpinned final refetch', async () => {
    const { streamConversationPages } = await import('../pages.js');
    const seenCursors: Array<string | undefined> = [];
    const client = {
      async call(method: string, params?: { cursor?: string }) {
        assert.equal(method, 'messages.page');
        seenCursors.push(params?.cursor);
        if (params?.cursor === undefined) {
          return {
            items: [{ id: 'm2', conversationId: '1', role: 'assistant', content: 'second', createdAt: '2026-12-20T01:01:00Z', revision: 'e2' }],
            earlier: 'cur-older',
            revision: 'e2',
            stamp: { epoch: 'ep', sequence: 2 },
          };
        }
        if (params.cursor === 'cur-older') {
          return {
            items: [{ id: 'm1', conversationId: '1', role: 'user', content: 'first', createdAt: '2026-12-20T01:00:00Z', revision: 'e1' }],
            later: 'cur-pinned-later',
            revision: 'e2',
            stamp: { epoch: 'ep', sequence: 2 },
          };
        }
        if (params.cursor === 'cur-pinned-later') {
          return {
            items: [{ id: 'm2', conversationId: '1', role: 'assistant', content: 'second', createdAt: '2026-12-20T01:01:00Z', revision: 'e2' }],
            revision: 'e2',
            stamp: { epoch: 'ep', sequence: 2 },
          };
        }
        throw new Error(`Unexpected cursor: ${params.cursor}`);
      },
    } as unknown as import('../client.js').DaemonClient;

    const emitted: string[] = [];
    await streamConversationPages(client, '1', (page) => {
      for (const m of page.items) emitted.push(m.id);
    });
    assert.deepEqual(emitted, ['m1', 'm2']);
    assert.deepEqual(seenCursors, [undefined, 'cur-older', 'cur-pinned-later']);
  });
});
