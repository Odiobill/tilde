import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ElevationHandoff } from '@tilde/protocol';
import { ElevationBroker } from './elevation.js';
import { PlanAlreadySettledError, PlanStore } from './plans.js';

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-linux-elevation-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop();
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('ElevationBroker', () => {
  it('executes non-root plans verbatim in the user environment and marks completed', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store);

    const target = path.join(root, 'sub', 'demo.conf');
    const plan = await store.create({
      conversationId: 'conv-user',
      summary: 'Create and patch user config',
      requiresRoot: false,
      steps: [
        { kind: 'write_file', path: target, content: 'port=8080\nmode=dev\n' },
        { kind: 'edit_file', path: target, oldText: 'mode=dev', newText: 'mode=prod' },
        { kind: 'shell', command: `cat "${target}"` },
      ],
    });

    const chunks: string[] = [];
    const settled = await broker.executePlan(plan.planId, {
      mode: 'pkexec',
      onOutput: (chunk) => chunks.push(chunk),
    });

    assert.equal(settled.status, 'completed');
    assert.equal(settled.exitCode, 0);
    assert.equal(settled.decision, 'proceed');
    assert.equal(await fs.readFile(target, 'utf8'), 'port=8080\nmode=prod\n');
    assert.match(chunks.join(''), /mode=prod/);
    assert.match(settled.outputTail ?? '', /mode=prod/);

    // Re-executing an already completed plan must throw PLAN_ALREADY_SETTLED
    await assert.rejects(
      () => broker.executePlan(plan.planId, { mode: 'pkexec' }),
      (err: unknown) =>
        err instanceof PlanAlreadySettledError && err.code === 'PLAN_ALREADY_SETTLED',
    );
  });

  it('invokes pkexecBin exactly once with /bin/sh <scriptPath> for requiresRoot plans', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store);

    const countFile = path.join(root, 'pkexec-count.txt');
    const argsFile = path.join(root, 'pkexec-args.txt');
    const fakePkexec = path.join(root, 'fake-pkexec');
    await fs.writeFile(
      fakePkexec,
      [
        '#!/bin/sh',
        'set -eu',
        `printf '1\\n' >> "${countFile}"`,
        `printf '%s\\n' "$@" > "${argsFile}"`,
        'exec "$@"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const outputFile = path.join(root, 'root-output.txt');
    const plan = await store.create({
      conversationId: 'conv-pkexec',
      summary: 'Privileged multi-step batch',
      requiresRoot: true,
      steps: [
        { kind: 'write_file', path: outputFile, content: 'initial=1\n' },
        { kind: 'edit_file', path: outputFile, oldText: 'initial=1', newText: 'elevated=1' },
        { kind: 'shell', command: 'echo "out-line"; echo "err-line" >&2' },
      ],
    });

    const streamed: string[] = [];
    const settled = await broker.executePlan(plan.planId, {
      mode: 'pkexec',
      pkexecBin: fakePkexec,
      onOutput: (chunk) => streamed.push(chunk),
    });

    assert.equal(settled.status, 'completed');
    assert.equal(settled.exitCode, 0);
    assert.ok(settled.scriptPath);
    assert.ok(settled.logPath);
    assert.ok(settled.exitPath);

    const scriptStat = await fs.stat(settled.scriptPath);
    assert.equal(scriptStat.mode & 0o777, 0o700);

    const invocations = (await fs.readFile(countFile, 'utf8')).trim().split('\n');
    assert.equal(invocations.length, 1);

    const recordedArgs = (await fs.readFile(argsFile, 'utf8')).trim().split('\n');
    assert.deepEqual(recordedArgs, ['/bin/sh', settled.scriptPath]);

    assert.equal(await fs.readFile(outputFile, 'utf8'), 'elevated=1\n');
    assert.match(streamed.join(''), /out-line/);
    assert.match(streamed.join(''), /err-line/);
    assert.equal((await fs.readFile(settled.exitPath, 'utf8')).trim(), '0');
    assert.match(await fs.readFile(settled.logPath, 'utf8'), /out-line/);
  });

  it('handles tty_sudo handoff, incremental log streaming, and detached .exit completion', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store);

    const plan = await store.create({
      conversationId: 'conv-sudo',
      summary: 'Run pacman update via tty_sudo',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo upgrading' }],
    });

    let capturedHandoff: ElevationHandoff | undefined;
    const streamed: string[] = [];

    const executionPromise = broker.executePlan(plan.planId, {
      mode: 'tty_sudo',
      onOutput: (chunk) => streamed.push(chunk),
      onElevationHandoff: (handoff) => {
        capturedHandoff = handoff;
        // Simulate detached client: notify start, write incremental log chunks, then write .exit
        void (async () => {
          await broker.notifyClientElevationStarted(plan.planId, process.pid);
          await fs.writeFile(handoff.logPath, 'chunk-1\n', { mode: 0o600 });
          await new Promise((resolve) => setTimeout(resolve, 60));
          await fs.appendFile(handoff.logPath, 'chunk-2\n');
          await new Promise((resolve) => setTimeout(resolve, 60));
          await fs.writeFile(handoff.exitPath, '0\n', { mode: 0o600 });
        })();
      },
    });

    const settled = await executionPromise;
    assert.ok(capturedHandoff);
    assert.equal(capturedHandoff.planId, plan.planId);
    assert.equal(capturedHandoff.conversationId, 'conv-sudo');
    assert.equal(capturedHandoff.summary, 'Run pacman update via tty_sudo');

    const scriptStat = await fs.stat(capturedHandoff.scriptPath);
    assert.equal(scriptStat.mode & 0o777, 0o700);

    assert.equal(settled.status, 'completed');
    assert.equal(settled.exitCode, 0);
    assert.equal(settled.pid, process.pid);
    assert.equal(streamed.join(''), 'chunk-1\nchunk-2\n');
    assert.match(settled.outputTail ?? '', /chunk-1\nchunk-2/);
  });

  it('transitions cleanly to awaiting_elevation when mode is none for requiresRoot plans', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store);

    const plan = await store.create({
      conversationId: 'conv-none',
      summary: 'Needs manual elevation attach',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo hi' }],
    });

    const paused = await broker.executePlan(plan.planId, { mode: 'none' });
    assert.equal(paused.status, 'awaiting_elevation');
    assert.equal(paused.elevationMode, 'none');
    assert.ok(paused.scriptPath);
    const scriptStat = await fs.stat(paused.scriptPath);
    assert.equal(scriptStat.mode & 0o777, 0o700);

    // Later attach with fake pkexec executes the awaiting_elevation plan cleanly
    const fakePkexec = path.join(root, 'fake-pkexec');
    await fs.writeFile(fakePkexec, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const resumed = await broker.executePlan(plan.planId, {
      mode: 'pkexec',
      pkexecBin: fakePkexec,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.exitCode, 0);
    assert.match(resumed.outputTail ?? '', /hi/);
  });

  it('stops on failed non-root step and handles pkexec failure, tty_sudo non-zero exit, and abort signal cleanly', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store, { pollIntervalMs: 25 });

    // Non-root failure stops before executing subsequent steps
    const untouched = path.join(root, 'untouched.txt');
    const failingUserPlan = await store.create({
      conversationId: 'conv-fail',
      summary: 'Fails mid-way',
      requiresRoot: false,
      steps: [
        { kind: 'shell', command: 'echo before-fail; exit 5' },
        { kind: 'write_file', path: untouched, content: 'should not be written' },
      ],
    });
    const failedUser = await broker.executePlan(failingUserPlan.planId, { mode: 'none' });
    assert.equal(failedUser.status, 'failed');
    assert.equal(failedUser.exitCode, 5);
    assert.match(failedUser.outputTail ?? '', /before-fail/);
    await assert.rejects(() => fs.stat(untouched), { code: 'ENOENT' });

    // pkexec non-zero exit settles as failed
    const failingPkexec = path.join(root, 'fail-pkexec');
    await fs.writeFile(failingPkexec, '#!/bin/sh\necho "denied" >&2\nexit 126\n', {
      mode: 0o755,
    });
    const rootFailPlan = await store.create({
      conversationId: 'conv-fail',
      summary: 'Polkit dismissed',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo never' }],
    });
    const failedPkexec = await broker.executePlan(rootFailPlan.planId, {
      mode: 'pkexec',
      pkexecBin: failingPkexec,
    });
    assert.equal(failedPkexec.status, 'failed');
    assert.equal(failedPkexec.exitCode, 126);
    assert.match(failedPkexec.outputTail ?? '', /denied/);

    // tty_sudo handles split UTF-8 bytes + non-zero exit without notifyClientElevationStarted
    const sudoFailPlan = await store.create({
      conversationId: 'conv-fail',
      summary: 'tty_sudo non-zero exit',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'exit 2' }],
    });
    const streamed: string[] = [];
    const sudoFailed = await broker.executePlan(sudoFailPlan.planId, {
      mode: 'tty_sudo',
      onOutput: (chunk) => streamed.push(chunk),
      onElevationHandoff: (handoff) => {
        void (async () => {
          const emojiBytes = Buffer.from('ok-✓\n', 'utf8');
          await fs.writeFile(handoff.logPath, emojiBytes.subarray(0, 4));
          await new Promise((resolve) => setTimeout(resolve, 40));
          await fs.appendFile(handoff.logPath, emojiBytes.subarray(4));
          await new Promise((resolve) => setTimeout(resolve, 40));
          await fs.writeFile(handoff.exitPath, '2\n');
        })();
      },
    });
    assert.equal(sudoFailed.status, 'failed');
    assert.equal(sudoFailed.exitCode, 2);
    assert.equal(streamed.join(''), 'ok-✓\n');

    // tty_sudo aborted via AbortSignal settles as interrupted without hanging
    const abortPlan = await store.create({
      conversationId: 'conv-fail',
      summary: 'Aborted handoff',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo wait' }],
    });
    const controller = new AbortController();
    const aborted = await broker.executePlan(abortPlan.planId, {
      mode: 'tty_sudo',
      signal: controller.signal,
      onElevationHandoff: () => {
        setTimeout(() => controller.abort(), 40);
      },
    });
    assert.equal(aborted.status, 'interrupted');
    assert.equal(aborted.exitCode, null);

    // Missing pkexec binary settles cleanly as failed without hanging or unhandled rejection
    const missingBinPlan = await store.create({
      conversationId: 'conv-fail',
      summary: 'Missing pkexec binary',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo unreachable' }],
    });
    const missingRes = await broker.executePlan(missingBinPlan.planId, {
      mode: 'pkexec',
      pkexecBin: path.join(root, 'definitely-missing-pkexec'),
    });
    assert.equal(missingRes.status, 'failed');
    assert.equal(missingRes.exitCode, null);
    assert.ok((missingRes.error ?? '').length > 0);
  });

  it('preserves .log, .exit, and .sh when duplicate executePlan is rejected on settled or running plans', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store, { pollIntervalMs: 25 });

    const fakePkexec = path.join(root, 'fake-pkexec');
    await fs.writeFile(fakePkexec, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });

    const settledPlan = await store.create({
      conversationId: 'conv-preserve',
      summary: 'Already completed plan',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo precious-log-line' }],
    });
    const completed = await broker.executePlan(settledPlan.planId, {
      mode: 'pkexec',
      pkexecBin: fakePkexec,
    });
    assert.equal(completed.status, 'completed');
    const origLog = await fs.readFile(completed.logPath!, 'utf8');
    const origExit = await fs.readFile(completed.exitPath!, 'utf8');
    const origScript = await fs.readFile(completed.scriptPath!, 'utf8');
    assert.match(origLog, /precious-log-line/);
    assert.equal(origExit.trim(), '0');

    for (const mode of ['pkexec', 'tty_sudo', 'none'] as const) {
      await assert.rejects(
        () =>
          broker.executePlan(settledPlan.planId, {
            mode,
            pkexecBin: fakePkexec,
          }),
        (err: unknown) =>
          err instanceof PlanAlreadySettledError && err.code === 'PLAN_ALREADY_SETTLED',
      );
      assert.equal(await fs.readFile(completed.logPath!, 'utf8'), origLog);
      assert.equal(await fs.readFile(completed.exitPath!, 'utf8'), origExit);
      assert.equal(await fs.readFile(completed.scriptPath!, 'utf8'), origScript);
    }

    // Externally running plan (different broker or pre-existing state) must also preserve .log/.exit
    const livePlan = await store.create({
      conversationId: 'conv-preserve',
      summary: 'Live running plan',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo live' }],
    });
    const liveLogPath = store.getLogPath(livePlan.planId);
    const liveExitPath = store.getExitPath(livePlan.planId);
    await fs.mkdir(runsDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(liveLogPath, 'active-stream-data\n', { mode: 0o600 });
    await fs.writeFile(liveExitPath, '0\n', { mode: 0o600 });
    await store.transition(livePlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      logPath: liveLogPath,
      exitPath: liveExitPath,
    });

    await assert.rejects(
      () => broker.executePlan(livePlan.planId, { mode: 'tty_sudo' }),
      (err: unknown) =>
        err instanceof PlanAlreadySettledError && err.code === 'PLAN_ALREADY_SETTLED',
    );
    assert.equal(await fs.readFile(liveLogPath, 'utf8'), 'active-stream-data\n');
    assert.equal(await fs.readFile(liveExitPath, 'utf8'), '0\n');
  });

  it('rejects concurrent tty_sudo calls on the same plan without spawning duplicate watchers', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store, { pollIntervalMs: 25 });

    const plan = await store.create({
      conversationId: 'conv-concurrent-tty',
      summary: 'Pause then attach concurrently',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo attach' }],
    });

    await broker.executePlan(plan.planId, { mode: 'none' });

    let handoffCount = 0;
    const chunks: string[] = [];

    const firstCall = broker.executePlan(plan.planId, {
      mode: 'tty_sudo',
      onOutput: (c) => chunks.push(c),
      onElevationHandoff: (handoff) => {
        handoffCount += 1;
        setTimeout(() => {
          void (async () => {
            await fs.writeFile(handoff.logPath, 'single-watcher-output\n', { mode: 0o600 });
            await new Promise((resolve) => setTimeout(resolve, 40));
            await fs.writeFile(handoff.exitPath, '0\n', { mode: 0o600 });
          })();
        }, 30);
      },
    });

    const secondCall = broker.executePlan(plan.planId, {
      mode: 'tty_sudo',
      onElevationHandoff: () => {
        handoffCount += 1;
      },
    });

    const [firstResult, secondResult] = await Promise.allSettled([firstCall, secondCall]);

    assert.equal(handoffCount, 1);
    assert.equal(firstResult.status, 'fulfilled');
    if (firstResult.status === 'fulfilled') {
      assert.equal(firstResult.value.status, 'completed');
      assert.equal(firstResult.value.exitCode, 0);
    }
    assert.equal(secondResult.status, 'rejected');
    if (secondResult.status === 'rejected') {
      assert.ok(secondResult.reason instanceof PlanAlreadySettledError);
      assert.equal((secondResult.reason as { code?: string }).code, 'PLAN_ALREADY_SETTLED');
    }
    assert.equal(chunks.join(''), 'single-watcher-output\n');
  });

  it('serializes drainLog when abort fires during active tty_sudo log streaming without duplicating chunks', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store, { pollIntervalMs: 15 });

    const plan = await store.create({
      conversationId: 'conv-abort-race',
      summary: 'Abort during log stream',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo stream' }],
    });

    const controller = new AbortController();
    const chunks: string[] = [];
    const expectedLine = 'line-0123456789\n'.repeat(20);

    const settled = await broker.executePlan(plan.planId, {
      mode: 'tty_sudo',
      signal: controller.signal,
      onOutput: (c) => chunks.push(c),
      onElevationHandoff: (handoff) => {
        void (async () => {
          await fs.writeFile(handoff.logPath, expectedLine, { mode: 0o600 });
          await fs.appendFile(handoff.logPath, 'tail-part\n');
          controller.abort();
        })();
      },
    });

    assert.equal(settled.status, 'interrupted');
    assert.equal(chunks.join(''), `${expectedLine}tail-part\n`);
    assert.equal(settled.outputTail, `${expectedLine}tail-part\n`);
  });

  it('retains the pkexec log and receipt across detach and reattachment', async () => {
    const root = await makeTempDir();
    const store = new PlanStore(path.join(root, 'runs'));
    const pkexecBin = path.join(root, 'test pkexec');
    await fs.writeFile(pkexecBin, '#!/bin/sh\nexec "$@"\n', { mode: 0o700 });
    const plan = await store.create({
      conversationId: '1', summary: 'Desktop restart', requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo before; sleep 0.3; echo after >&2; exit 9' }],
    });
    const detach = new AbortController();
    const result = await new ElevationBroker(store).executePlan(plan.planId, {
      mode: 'pkexec', pkexecBin, detachSignal: detach.signal,
      onOutput: () => detach.abort(),
    });
    assert.equal(result.status, 'running');
    const recovered = await new ElevationBroker(store).watchRunningPlan(plan.planId);
    assert.equal(recovered.status, 'failed');
    assert.equal(recovered.exitCode, 9);
    assert.equal(recovered.outputTail, 'before\nafter\n');
    assert.equal(await fs.readFile(store.getExitPath(plan.planId), 'utf8'), '9\n');
  });

  it('detaches tty_sudo and pkexec via detachSignal without mutating status and re-attaches via watchRunningPlan', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store, { pollIntervalMs: 25 });

    // 1. Detached tty_sudo preserves running status and watchRunningPlan settles it when .exit arrives
    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const livePid = liveChild.pid!;
    spawnedPids.push(livePid);

    const ttyPlan = await store.create({
      conversationId: 'conv-detach-tty',
      summary: 'Detached tty_sudo survival',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo survived' }],
    });

    const detachController = new AbortController();
    let capturedHandoff: ElevationHandoff | undefined;
    const detachedResult = await broker.executePlan(ttyPlan.planId, {
      mode: 'tty_sudo',
      detachSignal: detachController.signal,
      onElevationHandoff: (handoff) => {
        capturedHandoff = handoff;
        void (async () => {
          await broker.notifyClientElevationStarted(ttyPlan.planId, livePid);
          await fs.writeFile(handoff.logPath, 'before-detach\n', { mode: 0o600 });
          await new Promise((resolve) => setTimeout(resolve, 40));
          detachController.abort();
        })();
      },
    });

    assert.ok(capturedHandoff);
    assert.equal(detachedResult.status, 'running');
    assert.equal((await store.get(ttyPlan.planId))?.status, 'running');

    // Re-attach using a fresh broker instance (simulating daemon restart)
    const broker2 = new ElevationBroker(store, { pollIntervalMs: 25 });
    const watchedChunks: string[] = [];
    const watchPromise = broker2.watchRunningPlan(ttyPlan.planId, {
      onOutput: (chunk) => watchedChunks.push(chunk),
    });

    await fs.appendFile(capturedHandoff.logPath, 'after-reattach\n');
    await fs.writeFile(capturedHandoff.exitPath, '0\n', { mode: 0o600 });

    const settled = await watchPromise;
    assert.equal(settled.status, 'completed');
    assert.equal(settled.exitCode, 0);
    assert.match(watchedChunks.join(''), /after-reattach/);
    assert.match(settled.outputTail ?? '', /before-detach\nafter-reattach/);

    // 2. watchRunningPlan marks a plan interrupted if PID exits without .exit
    const dyingChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const dyingPid = dyingChild.pid!;
    spawnedPids.push(dyingPid);

    const crashedWatchPlan = await store.create({
      conversationId: 'conv-watch-die',
      summary: 'Process dies before .exit',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo crash' }],
    });
    await store.transition(crashedWatchPlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
      pid: dyingPid,
      logPath: store.getLogPath(crashedWatchPlan.planId),
      exitPath: store.getExitPath(crashedWatchPlan.planId),
    });

    const watchDiePromise = broker2.watchRunningPlan(crashedWatchPlan.planId);
    setTimeout(() => {
      try {
        process.kill(dyingPid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }, 50);

    const diedResult = await watchDiePromise;
    assert.equal(diedResult.status, 'interrupted');
    assert.equal(diedResult.exitCode, null);

    // 3. pkexec detachSignal detaches immediately without killing child or mutating status to interrupted
    const termIgnoringPkexec = path.join(root, 'ignore-term-pkexec');
    await fs.writeFile(
      termIgnoringPkexec,
      '#!/bin/sh\ntrap "" TERM\nsleep 10\n',
      { mode: 0o755 },
    );
    const pkexecPlan = await store.create({
      conversationId: 'conv-detach-pkexec',
      summary: 'Unkillable pkexec detach test',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo unreachable' }],
    });

    const pkexecDetach = new AbortController();
    setTimeout(() => pkexecDetach.abort(), 50);
    const startedAt = Date.now();
    const detachedPkexec = await broker2.executePlan(pkexecPlan.planId, {
      mode: 'pkexec',
      pkexecBin: termIgnoringPkexec,
      detachSignal: pkexecDetach.signal,
    });
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 2000, `Expected immediate detach, took ${elapsedMs}ms`);
    assert.equal(detachedPkexec.status, 'running');
    assert.equal((await store.get(pkexecPlan.planId))?.status, 'running');
    if (detachedPkexec.pid !== undefined) {
      spawnedPids.push(detachedPkexec.pid);
    }
  });

  it('records bootId and launchId before launch and preserves cancelledAt when aborted', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);
    const broker = new ElevationBroker(store, { pollIntervalMs: 25 });

    const plan = await store.create({
      conversationId: 'conv-evidence',
      summary: 'Check bootId and claimId recording',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo ok' }],
    });

    let handoffReceived: ElevationHandoff | undefined;
    const abortCtrl = new AbortController();
    const execPromise = broker.executePlan(plan.planId, {
      mode: 'tty_sudo',
      signal: abortCtrl.signal,
      onElevationHandoff: (h) => {
        handoffReceived = h;
      },
    });

    while (!handoffReceived) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const mid = await store.get(plan.planId);
    assert.ok(mid?.launch?.launchId, 'Expected launchId recorded before handoff');
    assert.ok(mid?.launch?.claimId, 'Expected claimId recorded before handoff');
    assert.ok(mid?.launch?.bootId, 'Expected bootId recorded before handoff on Linux');

    abortCtrl.abort();
    const aborted = await execPromise;
    assert.equal(aborted.status, 'interrupted');
    assert.ok(aborted.launch?.cancelledAt, 'Expected cancelledAt preserved on abort');
  });
});
