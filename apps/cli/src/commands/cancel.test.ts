import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { PlanCheckPayload } from '@tilde/protocol';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runCancel } from './cancel.js';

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
  return {
    ctx,
    getStdout,
    getStderr,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

describe('tilde cancel evidence output', () => {
  it('reports withdrawn queued follow-up count and warns when a detached root command keeps running', async () => {
    const runningRootPlan: PlanCheckPayload = {
      planId: 'plan-detached',
      conversationId: '22',
      summary: 'Run detached backup',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo ok' }],
      status: 'running',
      createdAt: '2026-12-20T01:00:00Z',
      updatedAt: '2026-12-20T01:00:00Z',
    };
    const fake = new FakeDaemonClient();
    fake.respond('plans.list', () => [runningRootPlan]);
    fake.respond('conversations.cancel', () => ({
      ok: true as const,
      withdrawnQueued: 2,
      detachedRunningPlans: ['plan-detached'],
      cancelling: true,
    }));

    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCancel(ctx, { kind: 'cancel', conversationId: '22' });
      assert.equal(code, ExitCode.Ok);
      const out = getStdout();
      assert.ok(out.includes('Cancelled #22.'));
      assert.match(out, /2 queued follow-up/i);
      assert.match(out, /sudo/i);
      assert.match(out, /keeps running/i);
    } finally {
      await cleanup();
    }
  });

  it('parses tilde tasks --attention via runCli', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('tasks.page', () => ({
      items: [
        {
          taskKey: '7:sub-1',
          conversationId: '7',
          submissionId: 'sub-1',
          title: 'Disk space on /var',
          state: 'approval_needed' as const,
          needsAttention: true,
          activePlanId: 'plan-7',
          planIds: ['plan-7'],
          updatedAt: '2026-12-20T01:00:00Z',
          latestEvent: 'Approval needed',
        },
      ],
      revision: 'gen:1',
      stamp: { epoch: 'ep-1', sequence: 1 },
    }));
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runCli(['tasks', '--attention'], ctx);
      assert.equal(code, ExitCode.Ok);
      const out = getStdout();
      assert.match(out, /Disk space on \/var/);
      assert.match(out, /Approval needed|approval_needed/i);
    } finally {
      await cleanup();
    }
  });
});
