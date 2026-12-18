import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { PlanCheckPayload } from '@tilde/protocol';
import { createStyle } from './format.js';
import type { HandoffRequest, HandoffResult } from './handoff.js';
import { runLinePlanCheck } from './plan-prompt.js';
import type { PromptIO } from './prompts.js';
import { FakeDaemonClient } from './test-helpers.js';

function makePlan(overrides?: Partial<PlanCheckPayload>): PlanCheckPayload {
  return {
    planId: 'plan-1',
    conversationId: '12',
    summary: 'Restart nginx service',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'systemctl restart nginx' }],
    status: 'pending',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:00:00.000Z',
    ...overrides,
  };
}

function makeAwaitingPlan(plan: PlanCheckPayload): PlanCheckPayload {
  return {
    ...plan,
    status: 'awaiting_elevation',
    decision: 'proceed',
    elevationMode: 'tty_sudo',
    scriptPath: `/tmp/runs/${plan.planId}.sh`,
    logPath: `/tmp/runs/${plan.planId}.log`,
    exitPath: `/tmp/runs/${plan.planId}.exit`,
  };
}

function makeIO(inputData: string): { io: PromptIO; getOutput: () => string } {
  const inputStream = new PassThrough();
  const outputStream = new PassThrough();
  const chunks: Buffer[] = [];
  outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
  inputStream.end(inputData);
  return {
    io: {
      input: inputStream,
      output: outputStream,
      style: createStyle({ enabled: false, theme: 'dark' }),
    },
    getOutput: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('runLinePlanCheck', () => {
  it('proceeds on a root plan with tty_sudo, invokes handoff, notifies pid, returns proceeded', async () => {
    const plan = makePlan({ requiresRoot: true });
    const awaiting = makeAwaitingPlan(plan);
    const fake = new FakeDaemonClient();
    fake.respond('plans.decide', () => awaiting);
    fake.respond('plans.notifyElevationStarted', () => ({ ok: true }));

    const handoffRequests: HandoffRequest[] = [];
    const handoff = async (req: HandoffRequest): Promise<HandoffResult> => {
      handoffRequests.push(req);
      return { status: 'started', pid: 4242 };
    };

    const { io, getOutput } = makeIO('1\n');
    const outcome = await runLinePlanCheck(fake, plan, io, handoff);

    assert.equal(outcome, 'proceeded');
    assert.deepEqual(fake.calls[0], {
      method: 'plans.decide',
      params: { planId: 'plan-1', decision: 'proceed', elevationMode: 'tty_sudo' },
    });
    assert.equal(handoffRequests.length, 1);
    assert.deepEqual(handoffRequests[0], {
      planId: 'plan-1',
      conversationId: '12',
      summary: plan.summary,
      steps: plan.steps,
      scriptPath: awaiting.scriptPath,
      logPath: awaiting.logPath,
      exitPath: awaiting.exitPath,
    });
    assert.deepEqual(fake.calls[1], {
      method: 'plans.notifyElevationStarted',
      params: { planId: 'plan-1', pid: 4242 },
    });
    assert.match(
      getOutput(),
      /Tilde needs administrator rights for this plan\. sudo will ask for your password directly — Tilde never sees it\./,
    );
  });

  it('on auth_failed offers retry/defer/skip and skips when user picks 3', async () => {
    const plan = makePlan({ requiresRoot: true });
    const awaiting = makeAwaitingPlan(plan);
    const fake = new FakeDaemonClient();
    fake.respond('plans.decide', (params) =>
      params.decision === 'skip'
        ? { ...plan, status: 'skipped', decision: 'skip' }
        : awaiting,
    );

    let handoffCalls = 0;
    const handoff = async (): Promise<HandoffResult> => {
      handoffCalls += 1;
      return { status: 'auth_failed', exitCode: 1 };
    };

    const { io } = makeIO('1\n3\n');
    const outcome = await runLinePlanCheck(fake, plan, io, handoff);

    assert.equal(outcome, 'skipped');
    assert.equal(handoffCalls, 1);
    assert.deepEqual(fake.calls, [
      {
        method: 'plans.decide',
        params: { planId: 'plan-1', decision: 'proceed', elevationMode: 'tty_sudo' },
      },
      {
        method: 'plans.decide',
        params: { planId: 'plan-1', decision: 'skip' },
      },
    ]);
  });

  it('on auth_failed retries handoff when user picks 1 and succeeds on retry', async () => {
    const plan = makePlan({ requiresRoot: true });
    const awaiting = makeAwaitingPlan(plan);
    const fake = new FakeDaemonClient();
    fake.respond('plans.decide', () => awaiting);
    fake.respond('plans.notifyElevationStarted', () => ({ ok: true }));

    let attempts = 0;
    const handoff = async (): Promise<HandoffResult> => {
      attempts += 1;
      return attempts === 1
        ? { status: 'auth_failed', exitCode: 1 }
        : { status: 'started', pid: 9001 };
    };

    const { io } = makeIO('1\n1\n');
    const outcome = await runLinePlanCheck(fake, plan, io, handoff);

    assert.equal(outcome, 'proceeded');
    assert.equal(attempts, 2);
    assert.deepEqual(
      fake.calls.map((c) => c.method),
      ['plans.decide', 'plans.notifyElevationStarted'],
    );
    assert.deepEqual(fake.calls[1]?.params, { planId: 'plan-1', pid: 9001 });
  });

  it('never calls handoff and sends no elevationMode for non-root plans', async () => {
    const plan = makePlan({ requiresRoot: false, summary: 'List files' });
    const fake = new FakeDaemonClient();
    fake.respond('plans.decide', () => ({ ...plan, status: 'running', decision: 'proceed' }));

    let handoffCalled = false;
    const handoff = async (): Promise<HandoffResult> => {
      handoffCalled = true;
      return { status: 'started' };
    };

    const { io } = makeIO('1\n');
    const outcome = await runLinePlanCheck(fake, plan, io, handoff);

    assert.equal(outcome, 'proceeded');
    assert.equal(handoffCalled, false);
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.calls[0], {
      method: 'plans.decide',
      params: { planId: 'plan-1', decision: 'proceed' },
    });
    assert.equal('elevationMode' in (fake.calls[0]!.params as Record<string, unknown>), false);
  });

  it('re-renders with inspected steps on 2 then defers on 4', async () => {
    const plan = makePlan({ requiresRoot: false });
    const fake = new FakeDaemonClient();

    const { io, getOutput } = makeIO('2\n4\n');
    const outcome = await runLinePlanCheck(fake, plan, io, async () => ({ status: 'started' }));

    assert.equal(outcome, 'deferred');
    assert.equal(fake.calls.length, 0);
    assert.match(getOutput(), /systemctl restart nginx/);
  });

  it('prints reason and returns deferred when handoff is unavailable or rejected', async () => {
    for (const result of [
      { status: 'unavailable' as const, reason: 'sudo missing' },
      { status: 'rejected' as const, reason: 'script mismatch' },
    ]) {
      const plan = makePlan({ requiresRoot: true });
      const awaiting = makeAwaitingPlan(plan);
      const fake = new FakeDaemonClient();
      fake.respond('plans.decide', () => awaiting);

      const { io, getOutput } = makeIO('1\n');
      const outcome = await runLinePlanCheck(fake, plan, io, async () => result);

      assert.equal(outcome, 'deferred');
      assert.ok(getOutput().includes(result.reason));
    }
  });

  it('does not throw or emit ERR_STREAM_DESTROYED when output is destroyed before EOF cancellation', async () => {
    const plan = makePlan({ requiresRoot: true });
    const fake = new FakeDaemonClient();
    const inputStream = new PassThrough();
    const outputStream = new PassThrough();
    const streamErrors: Error[] = [];
    outputStream.on('error', (err) => streamErrors.push(err));

    const io: PromptIO = {
      input: inputStream,
      output: outputStream,
      style: createStyle({ enabled: false, theme: 'dark' }),
    };

    const promise = runLinePlanCheck(fake, plan, io, async () => ({ status: 'started' }));
    let writesAfterDestroy = 0;
    const origWrite = outputStream.write.bind(outputStream);
    outputStream.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (outputStream.destroyed) {
        writesAfterDestroy += 1;
      }
      return origWrite(chunk as string, ...(rest as []));
    }) as typeof outputStream.write;
    outputStream.destroy();
    inputStream.destroy();

    const outcome = await promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(outcome, 'deferred');
    assert.equal(writesAfterDestroy, 0);
    assert.deepEqual(streamErrors, []);
  });

  it('aborts silently via options.signal and returns deferred', async () => {
    const plan = makePlan({ requiresRoot: true });
    const fake = new FakeDaemonClient();
    const inputStream = new PassThrough();
    const outputStream = new PassThrough();
    const chunks: Buffer[] = [];
    outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));

    const controller = new AbortController();
    const promise = runLinePlanCheck(
      fake,
      plan,
      {
        input: inputStream,
        output: outputStream,
        style: createStyle({ enabled: false, theme: 'dark' }),
      },
      async () => ({ status: 'started' }),
      { signal: controller.signal },
    );

    controller.abort();
    const outcome = await promise;
    assert.equal(outcome, 'deferred');
    assert.equal(Buffer.concat(chunks).toString('utf8').includes('Leaving plan paused.'), false);
  });
});
