import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { ConversationSummary, PlanCheckPayload, TaskSummary } from '@tilde/protocol';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runCancel } from './cancel.js';
import { runTasks } from './tasks.js';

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
      const fs = await import('node:fs/promises');
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

describe('tilde tasks', () => {
  it('walks attention continuations even when a page is short', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('tasks.page', ({ cursor } = {}) => ({
      items: [{ taskKey: cursor ? 'b' : 'a', title: 'Unresolved', conversationId: '1',
        needsAttention: true, planIds: [], updatedAt: '2026-01-01', state: 'outcome_unknown' }],
      later: cursor ? undefined : 'more', revision: 'r1', stamp: {epoch:'e', sequence:1},
    }));
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      await runTasks(ctx, { kind: 'tasks', json: true, all: false, attention: true });
      assert.deepEqual(JSON.parse(getStdout()).map((r: {taskKey:string}) => r.taskKey), ['a','b']);
    } finally { await cleanup(); }
  });
  it('prints "No tasks running." when active tasks list is empty and closes client', async () => {
    const fake = new FakeDaemonClient();
    let closeCount = 0;
    const origClose = fake.close.bind(fake);
    fake.close = () => {
      closeCount += 1;
      origClose();
    };
    fake.respond('tasks.list', () => []);

    const { ctx, getStdout, getStderr, cleanup } = await makeCtx(fake);
    try {
      const code = await runTasks(ctx, { kind: 'tasks', all: false, json: false });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout().trim(), 'No tasks running.');
      assert.equal(getStderr(), '');
      assert.equal(closeCount, 1);
      assert.equal(fake.calls.length, 1);
      assert.equal(fake.calls[0]?.method, 'tasks.list');
    } finally {
      await cleanup();
    }
  });

  it('prints raw JSON array with --json that round-trips JSON.parse', async () => {
    const tasks: TaskSummary[] = [
      {
        conversationId: '7',
        title: 'Restart nginx',
        status: 'awaiting_elevation',
        activePlanId: 'plan-7',
        updatedAt: '2026-12-18T12:00:00.000Z',
      },
      {
        conversationId: '8',
        title: 'Inspect journal',
        status: 'running',
        updatedAt: '2026-12-18T11:59:00.000Z',
      },
    ];
    const fake = new FakeDaemonClient();
    fake.respond('tasks.list', () => tasks);

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runTasks(ctx, { kind: 'tasks', all: false, json: true });
      assert.equal(code, ExitCode.Ok);
      assert.deepEqual(JSON.parse(getStdout()), tasks);
    } finally {
      await cleanup();
    }
  });

  it('orders --all conversations by updatedAt desc and caps at 20', async () => {
    const conversations: ConversationSummary[] = Array.from({ length: 25 }, (_, i) => {
      // Interleave order so sorting is strictly exercised.
      const id = i + 1;
      const minute = String((i * 7) % 60).padStart(2, '0');
      const hour = String(Math.floor(i / 2)).padStart(2, '0');
      return {
        id: String(id),
        title: `Task ${id}`,
        status: id % 3 === 0 ? 'running' : 'idle',
        createdAt: `2026-12-18T00:00:00.000Z`,
        updatedAt: `2026-12-18T${hour}:${minute}:00.000Z`,
      };
    });
    const expected = [...conversations]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 20);

    const fakeJson = new FakeDaemonClient();
    fakeJson.respond('conversations.list', () => conversations);
    const jsonCtx = await makeCtx(fakeJson);
    try {
      const code = await runTasks(jsonCtx.ctx, { kind: 'tasks', all: true, json: true });
      assert.equal(code, ExitCode.Ok);
      const parsed = JSON.parse(jsonCtx.getStdout()) as ConversationSummary[];
      assert.equal(parsed.length, 20);
      assert.deepEqual(
        parsed.map((c) => c.id),
        expected.map((c) => c.id),
      );
      assert.equal(fakeJson.calls[0]?.method, 'conversations.list');
    } finally {
      await jsonCtx.cleanup();
    }

    const fakeTable = new FakeDaemonClient();
    fakeTable.respond('conversations.list', () => conversations);
    const tableCtx = await makeCtx(fakeTable);
    try {
      const code = await runTasks(tableCtx.ctx, { kind: 'tasks', all: true, json: false });
      assert.equal(code, ExitCode.Ok);
      const lines = tableCtx.getStdout().trim().split('\n');
      // Header + 20 rows.
      assert.equal(lines.length, 21);
      assert.ok(lines[1]?.includes(expected[0]!.title));
      assert.ok(lines[20]?.includes(expected[19]!.title));
    } finally {
      await tableCtx.cleanup();
    }
  });

  it('prints "No tasks running." for empty --all list', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('conversations.list', () => []);
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runTasks(ctx, { kind: 'tasks', all: true, json: false });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout().trim(), 'No tasks running.');
    } finally {
      await cleanup();
    }
  });

  it('dispatches tasks via runCli', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('tasks.list', () => []);
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCli(['tasks'], ctx);
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout().trim(), 'No tasks running.');
    } finally {
      await cleanup();
    }
  });

  it('supports --attention --json using tasks.page with explicit attention rows', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('tasks.page', () => ({
      items: [
        {
          taskKey: '9:plan:p9',
          conversationId: '9',
          submissionId: 'plan:p9',
          title: 'Backup verification',
          state: 'outcome_unknown' as const,
          needsAttention: true,
          activePlanId: 'p9',
          planIds: ['p9'],
          outcome: 'unknown' as const,
          updatedAt: '2026-12-20T01:00:00Z',
          latestEvent: 'Outcome unknown',
        },
      ],
      revision: 'gen:1',
      stamp: { epoch: 'ep-1', sequence: 1 },
    }));
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCli(['tasks', '--attention', '--json'], ctx);
      assert.equal(code, ExitCode.Ok);
      const parsed = JSON.parse(getStdout()) as Array<{ state: string; conversationId: string }>;
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]?.state, 'outcome_unknown');
      assert.equal(parsed[0]?.conversationId, '9');
    } finally {
      await cleanup();
    }
  });
});

describe('tilde cancel', () => {
  it('cancels a conversation and prints Cancelled #<id>. without sudo note when no root plan runs', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('plans.list', () => []);
    fake.respond('conversations.cancel', () => ({ ok: true }));

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCancel(ctx, { kind: 'cancel', conversationId: '12' });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout().trim(), 'Cancelled #12.');
      assert.deepEqual(
        fake.calls.map((c) => c.method),
        ['plans.list', 'conversations.cancel'],
      );
      assert.deepEqual(fake.calls[1]?.params, { conversationId: '12' });
    } finally {
      await cleanup();
    }
  });

  it('warns that a running root sudo process keeps running when cancelling', async () => {
    const runningRootPlan: PlanCheckPayload = {
      planId: 'plan-root',
      conversationId: '15',
      summary: 'Upgrade packages',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'pacman -Syu' }],
      status: 'running',
      createdAt: '2026-12-18T12:00:00.000Z',
      updatedAt: '2026-12-18T12:00:00.000Z',
    };
    const fake = new FakeDaemonClient();
    fake.respond('plans.list', () => [runningRootPlan]);
    fake.respond('conversations.cancel', () => ({ ok: true }));

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCli(['cancel', '15'], ctx);
      assert.equal(code, ExitCode.Ok);
      const out = getStdout();
      assert.ok(out.includes('Cancelled #15.'));
      assert.match(out, /sudo/i);
      assert.match(out, /keeps running/i);
    } finally {
      await cleanup();
    }
  });
});
