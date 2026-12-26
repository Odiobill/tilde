import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Models,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { createMemoryStore, PlanAlreadySettledError, PlanStore } from '@tilde/linux';
import {
  resolveRuntimePaths,
  type DaemonEvent,
  type MachineProfile,
  type RuntimePaths,
} from '@tilde/protocol';
import {
  buildSystemPrompt,
  createAuthManager,
  createConfigStore,
  createTildeEngine,
  ElevationAlreadyStartedError,
  type TildeEngine,
} from './index.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];
const spawnedPids: number[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-test-box',
  distro: { id: 'cachyos', name: 'CachyOS Linux', version: '', prettyName: 'CachyOS Linux' },
  kernel: '6.12.5-cachyos',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: true,
  packageManagers: ['pacman', 'paru', 'flatpak'],
  session: { sessionType: 'wayland', desktop: 'Hyprland' },
  shell: '/bin/zsh',
  user: 'davide',
  homeDir: '/home/davide',
  cpuModel: 'AMD Ryzen 9 7950X',
  cpuCores: 16,
  memoryGb: 64,
  rootDiskFreeGb: 120.5,
  homeDiskFreeGb: 450.2,
  gpus: ['AMD Radeon RX 7900 XTX'],
  audioStack: 'pipewire',
  networkManager: 'NetworkManager',
  collectedAt: '2026-12-18T12:00:00.000Z',
};

async function makeTestEnv(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-core-engine-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

function buildFauxModels(
  providerId: string,
  stepFn: (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>,
  options?: { tokensPerSecond?: number },
): Models {
  const faux = fauxProvider({
    provider: providerId,
    models: [{ id: `${providerId}-model`, name: `${providerId} Model` }],
    tokensPerSecond: options?.tokensPerSecond,
  });
  const nextResponse = async (ctx: TranscriptContext): Promise<AssistantMessage> => {
    faux.appendResponses([nextResponse]);
    return await stepFn(ctx);
  };
  faux.setResponses([nextResponse]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

function waitForEvent<T extends DaemonEvent['type']>(
  events: DaemonEvent[],
  engine: TildeEngine,
  predicate: (event: Extract<DaemonEvent, { type: T }>) => boolean,
  type: T,
  timeoutMs = 10_000,
): Promise<Extract<DaemonEvent, { type: T }>> {
  const existing = events.find(
    (e): e is Extract<DaemonEvent, { type: T }> => e.type === type && predicate(e as Extract<DaemonEvent, { type: T }>),
  );
  if (existing) {
    return Promise.resolve(existing);
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for event "${type}" after ${timeoutMs}ms`));
    }, timeoutMs);

    const unsubscribe = engine.subscribe((event) => {
      if (event.type === type && predicate(event as Extract<DaemonEvent, { type: T }>)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(event as Extract<DaemonEvent, { type: T }>);
      }
    });
  });
}

function lastUserText(ctx: TranscriptContext): string {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const msg = ctx.messages[i];
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') return msg.content;
      return msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
    }
  }
  return '';
}

function systemText(ctx: TranscriptContext): string {
  return ctx.messages
    .filter((m) => m.role === 'system')
    .map((m) => {
      const parts: string[] = [];
      if (typeof m.content === 'string' && m.content) parts.push(m.content);
      if (m.sections) {
        for (const v of Object.values(m.sections)) {
          if (typeof v === 'string') parts.push(v);
        }
      }
      return parts.join('\n');
    })
    .join('\n');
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
  while (enginesToClose.length > 0) {
    const engine = enginesToClose.pop();
    if (engine) {
      await engine.close().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('buildSystemPrompt', () => {
  it('includes machine distro, kernel, package managers, desktop session, living memory, and prudence rules', () => {
    const memory = '- Preferred AUR helper: paru\n- Root filesystem uses Btrfs subvolumes\n';
    const prompt = buildSystemPrompt(SAMPLE_PROFILE, memory);

    assert.match(prompt, /CachyOS Linux/);
    assert.match(prompt, /6\.12\.5-cachyos/);
    assert.match(prompt, /pacman, paru, flatpak/);
    assert.match(prompt, /Hyprland \(wayland\)/);
    assert.match(prompt, /Preferred AUR helper: paru/);
    assert.match(prompt, /Root filesystem uses Btrfs subvolumes/);
    assert.match(prompt, /propose_plan/);
    assert.match(prompt, /codemode/);
  });
});

describe('TildeEngine', () => {
  it('streams text_delta, persists history in SqliteStorage, and survives close + reopen', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    await memory.write('- Remember: test note from memory.md\n');

    const seenContexts: TranscriptContext[] = [];
    const models = buildFauxModels(
      'faux',
      (ctx) => {
        seenContexts.push(ctx);
        const prompt = lastUserText(ctx);
        if (prompt.includes('first turn')) {
          return fauxAssistantMessage('Hello Davide, your CachyOS kernel is ready.');
        }
        return fauxAssistantMessage('Follow-up response referencing prior turn.');
      },
      { tokensPerSecond: 300 },
    );

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const events1: DaemonEvent[] = [];
    engine1.subscribe((e) => events1.push(e));

    const conv = await engine1.createConversation({ title: 'Kernel Check' });
    assert.equal(conv.title, 'Kernel Check');
    assert.equal(conv.providerId, 'faux');
    assert.equal(conv.modelId, 'faux-model');

    const completedPromise = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === conv.id,
      'run_completed',
    );
    const { submissionId } = await engine1.sendMessage(conv.id, 'Hello first turn');
    assert.ok(submissionId.length > 0);
    const completed = await completedPromise;

    assert.equal(completed.message?.role, 'assistant');
    assert.equal(completed.message?.content, 'Hello Davide, your CachyOS kernel is ready.');

    const textDeltas = events1
      .filter((e): e is Extract<DaemonEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('');
    assert.equal(textDeltas, 'Hello Davide, your CachyOS kernel is ready.');
    assert.ok(events1.some((e) => e.type === 'run_started' && e.conversationId === conv.id));
    assert.match(systemText(seenContexts[0]!), /Remember: test note from memory\.md/);
    assert.match(systemText(seenContexts[0]!), /CachyOS Linux/);

    await engine1.close();

    // Reopen fresh engine on the same state.sqlite
    const models2 = buildFauxModels('faux', (ctx) => {
      seenContexts.push(ctx);
      return fauxAssistantMessage('Follow-up response after restart.');
    });

    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models2,
    });
    enginesToClose.push(engine2);
    await engine2.start();

    const listAfterReopen = await engine2.listConversations();
    assert.equal(listAfterReopen.length, 1);
    assert.equal(listAfterReopen[0]?.id, conv.id);
    assert.equal(listAfterReopen[0]?.title, 'Kernel Check');
    assert.equal(listAfterReopen[0]?.status, 'idle');

    const loaded = await engine2.getConversation(conv.id);
    assert.equal(loaded.summary.id, conv.id);
    assert.equal(loaded.messages.length, 2);
    assert.equal(loaded.messages[0]?.role, 'user');
    assert.equal(loaded.messages[0]?.content, 'Hello first turn');
    assert.equal(loaded.messages[1]?.role, 'assistant');
    assert.equal(loaded.messages[1]?.content, 'Hello Davide, your CachyOS kernel is ready.');

    const events2: DaemonEvent[] = [];
    engine2.subscribe((e) => events2.push(e));
    const completed2 = waitForEvent(
      events2,
      engine2,
      (e) => e.conversationId === conv.id,
      'run_completed',
    );
    await engine2.sendMessage(conv.id, 'Second turn after restart');
    await completed2;

    // Prior conversation history must be passed to the model after reopen
    const secondCallUserMessages = seenContexts[1]!.messages
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : ''));
    assert.ok(secondCallUserMessages.includes('Hello first turn'));
    assert.ok(secondCallUserMessages.includes('Second turn after restart'));
  });

  it('runs parallel conversations concurrently without blocking quick questions on paused Plan Checks (Review Focus #4)', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const planOutputFile = path.join(root, 'parallel-plan-target.txt');
    const completionOrder: string[] = [];

    const models = buildFauxModels('faux', (ctx) => {
      const hasToolResult = ctx.messages.some((m) => m.role === 'toolResult');
      const userPrompt = lastUserText(ctx);

      if (userPrompt.includes('spot question')) {
        return fauxAssistantMessage('Spot answer: Hyprland on Wayland.');
      }

      if (!hasToolResult && userPrompt.includes('risky task')) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: 'Write protected file for task A',
            warning: 'Will modify target file',
            requiresRoot: false,
            steps: [{ kind: 'write_file', path: planOutputFile, content: 'from-conv-a\n' }],
          }),
          { stopReason: 'toolUse' },
        );
      }

      return fauxAssistantMessage('Conv A finished after plan decision.');
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => {
      events.push(e);
      if (e.type === 'run_completed') {
        completionOrder.push(e.conversationId);
      }
    });

    const convA = await engine.createConversation({ title: 'Long Task A' });
    const convB = await engine.createConversation({ title: 'Spot Question B' });

    const planPendingPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convA.id,
      'plan_pending',
    );
    const convACompletedPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convA.id,
      'run_completed',
    );

    await engine.sendMessage(convA.id, 'Start risky task');
    const pendingEvent = await planPendingPromise;
    assert.equal(pendingEvent.plan.status, 'pending');

    const convAState = await engine.getConversation(convA.id);
    assert.equal(convAState.summary.status, 'awaiting_plan');
    assert.equal(convAState.pendingPlans.length, 1);

    const activeTasks = await engine.listActiveTasks();
    assert.ok(activeTasks.some((t) => t.conversationId === convA.id && t.status === 'awaiting_plan'));

    // Now send Conv B spot question while Conv A is paused in awaiting_plan
    const convBCompletedPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convB.id,
      'run_completed',
    );
    await engine.sendMessage(convB.id, 'Quick spot question');
    const convBCompleted = await convBCompletedPromise;

    assert.equal(convBCompleted.message?.content, 'Spot answer: Hyprland on Wayland.');
    const convBDelta = events
      .filter(
        (e): e is Extract<DaemonEvent, { type: 'text_delta' }> =>
          e.type === 'text_delta' && e.conversationId === convB.id,
      )
      .map((e) => e.delta)
      .join('');
    assert.equal(convBDelta, 'Spot answer: Hyprland on Wayland.');

    // Conv A must still be awaiting_plan until user decides
    assert.deepEqual(completionOrder, [convB.id]);

    const decided = await engine.decidePlan(pendingEvent.plan.planId, 'proceed');
    assert.equal(decided.status, 'completed');
    const convACompleted = await convACompletedPromise;
    assert.equal(convACompleted.message?.content, 'Conv A finished after plan decision.');
    assert.deepEqual(completionOrder, [convB.id, convA.id]);
    assert.equal(await fs.readFile(planOutputFile, 'utf8'), 'from-conv-a\n');
  });

  it('executes frozen Plan Checks deterministically on proceed, respects skip, rejects double decisions, and reconciles interrupted plans on restart (Review Focus #3)', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const writtenFile = path.join(root, 'plan-written.txt');
    const copiedFile = path.join(root, 'plan-copied.txt');
    const skippedFile = path.join(root, 'plan-skipped.txt');

    let turnToolResultText = '';

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);

      if (prompt.includes('execute-plan-check')) {
        if (toolResults.length === 0) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Write file and copy via shell',
              warning: 'Creates files in workspace',
              requiresRoot: false,
              steps: [
                { kind: 'write_file', path: writtenFile, content: 'frozen-content\n' },
                { kind: 'shell', command: `cat "${writtenFile}" > "${copiedFile}" && echo "plan-shell-ok"` },
              ],
            }),
            { stopReason: 'toolUse' },
          );
        }
        const block = toolResults[0]!.content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
        turnToolResultText = block?.text ?? '';
        return fauxAssistantMessage('Verified plan completed cleanly.');
      }

      if (prompt.includes('skip-plan-check')) {
        if (toolResults.length === 0) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Should be skipped',
              requiresRoot: false,
              steps: [{ kind: 'write_file', path: skippedFile, content: 'must-not-exist\n' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
        const block = toolResults[0]!.content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
        return fauxAssistantMessage(`Skipped outcome: ${block?.text ?? ''}`);
      }

      return fauxAssistantMessage('Done');
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // 1. Proceed flow
    const conv1 = await engine.createConversation({ title: 'Plan Proceed' });
    const pending1 = waitForEvent(events, engine, (e) => e.conversationId === conv1.id, 'plan_pending');
    const done1 = waitForEvent(events, engine, (e) => e.conversationId === conv1.id, 'run_completed');
    await engine.sendMessage(conv1.id, 'Please execute-plan-check');
    const pendingEvt1 = await pending1;

    const proceeded = await engine.decidePlan(pendingEvt1.plan.planId, 'proceed');
    assert.equal(proceeded.status, 'completed');
    assert.equal(proceeded.exitCode, 0);
    assert.match(proceeded.outputTail ?? '', /plan-shell-ok/);

    const completedEvt1 = await done1;
    assert.equal(completedEvt1.message?.content, 'Verified plan completed cleanly.');
    assert.match(turnToolResultText, /completed/);
    assert.equal(await fs.readFile(writtenFile, 'utf8'), 'frozen-content\n');
    assert.equal(await fs.readFile(copiedFile, 'utf8'), 'frozen-content\n');
    assert.ok(events.some((e) => e.type === 'activity_output' && e.conversationId === conv1.id && e.chunk.includes('plan-shell-ok')));
    assert.ok(events.some((e) => e.type === 'plan_updated' && e.plan.planId === pendingEvt1.plan.planId && e.plan.status === 'completed'));

    // Double decision must fail with PLAN_ALREADY_SETTLED
    await assert.rejects(
      () => engine.decidePlan(pendingEvt1.plan.planId, 'proceed'),
      (err: unknown) => err instanceof PlanAlreadySettledError && err.code === 'PLAN_ALREADY_SETTLED',
    );

    // 2. Skip flow
    const conv2 = await engine.createConversation({ title: 'Plan Skip' });
    const pending2 = waitForEvent(events, engine, (e) => e.conversationId === conv2.id, 'plan_pending');
    const done2 = waitForEvent(events, engine, (e) => e.conversationId === conv2.id, 'run_completed');
    const skippedInput = await engine.sendMessage(conv2.id, 'Please skip-plan-check');
    const pendingEvt2 = await pending2;

    const skippedSource = { conversationId: conv2.id, submissionId: skippedInput.submissionId };
    await assert.rejects(engine.confirmSkillSuccess(skippedSource), { code: 'SKILL_INVALID' });
    const skipped = await engine.decidePlan(pendingEvt2.plan.planId, 'skip');
    assert.equal(skipped.status, 'skipped');
    const completedEvt2 = await done2;
    await assert.rejects(engine.confirmSkillSuccess(skippedSource), { code: 'SKILL_INVALID' });
    assert.match(completedEvt2.message?.content ?? '', /skipped/i);
    await assert.rejects(() => fs.stat(skippedFile), { code: 'ENOENT' });

    // 3. Reconcile interrupted plan on restart without re-executing
    const planStore = new PlanStore(paths.runsDir);
    const crashedMarker = path.join(root, 'must-never-rerun.txt');
    const crashedPlan = await planStore.create({
      conversationId: conv2.id,
      summary: 'Interrupted before crash',
      requiresRoot: false,
      steps: [{ kind: 'write_file', path: crashedMarker, content: 'should-not-run' }],
    });
    await planStore.transition(crashedPlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: 999_999_99,
    });

    await engine.close();

    const engineRestarted = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engineRestarted);
    await engineRestarted.start();

    await assert.rejects(engineRestarted.confirmSkillSuccess(skippedSource), { code: 'SKILL_INVALID' });
    const source = { conversationId: conv1.id, submissionId: completedEvt1.submissionId! };
    assert.equal((await engineRestarted.confirmSkillSuccess(source)).submissionId, source.submissionId);
    const reconciled = await planStore.get(crashedPlan.planId);
    assert.equal(reconciled?.status, 'interrupted');
    await assert.rejects(() => fs.stat(crashedMarker), { code: 'ENOENT' });
  });

  it('reads each plan once per listing and keeps task ownership separate', async (t) => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const engine = await createTildeEngine({
      paths, config, auth: createAuthManager({ paths, config, env: {} }),
      memory: createMemoryStore(paths.memoryPath), profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();
    const store = new PlanStore(paths.runsDir);
    const expected = new Map<string, string>();
    for (let i = 0; i < 4; i++) {
      const { id } = await engine.createConversation();
      if (i % 2 === 0) {
        const plan = await store.create({ conversationId: id, summary: 'Check', requiresRoot: false,
          steps: [{ kind: 'shell', command: 'echo ok' }] });
        expected.set(id, plan.planId);
      }
    }
    const reads = t.mock.method(fs, 'readFile');
    const planReads = () => reads.mock.calls.filter(({ arguments: args }) =>
      String(args[0]).startsWith(paths.runsDir + path.sep)).length;
    const history = await engine.listConversations();
    assert.equal(history.filter(c => c.status === 'awaiting_plan').length, 2);
    assert.equal(planReads(), 2);
    reads.mock.resetCalls();
    const tasks = await engine.listActiveTasks();
    assert.deepEqual(new Map(tasks.map(t => [t.conversationId, t.activePlanId])), expected);
    assert.equal(planReads(), 2);
  });

  it('names untitled conversations from the first prompt and keeps the title on follow-up', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const models = buildFauxModels('faux', () => fauxAssistantMessage('Response'));
    const engine = await createTildeEngine({
      paths, config, auth: createAuthManager({ paths, config, env: {} }),
      memory: createMemoryStore(paths.memoryPath), profile: SAMPLE_PROFILE, modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();
    const { id } = await engine.createConversation();
    for (const prompt of ['  Diagnose   audio\nMore context', 'What next?']) {
      const done = waitForEvent([], engine, () => true, 'run_completed');
      await engine.sendMessage(id, prompt);
      await done;
      assert.equal((await engine.getConversation(id)).summary.title, 'Diagnose audio');
    }
  });

  it('does not repeat an interrupted CodeMode shell mutation when reopening SQLite', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const marker = path.join(root, 'count');
    const code = 'return await tools.linux_command(' + JSON.stringify({
      cwd: root, command: 'echo record >> count; sleep 1',
    }) + ');';
    // Stop a separate process after the write, before the tool can checkpoint its result.
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('./codemode-crash.fixture.js', import.meta.url)),
      JSON.stringify({ paths, profile: SAMPLE_PROFILE, code }),
    ], { stdio: 'inherit' });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && child.exitCode === null && !(await fs.stat(marker).catch(() => undefined))) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(await fs.readFile(marker, 'utf8'), 'record\n');
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const models = buildFauxModels('faux', () => fauxAssistantMessage('Recovered'));
    const engine = await createTildeEngine({
      paths, config, auth: createAuthManager({ paths, config, env: {} }),
      memory: createMemoryStore(paths.memoryPath), profile: SAMPLE_PROFILE, modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    const done = waitForEvent([], engine, () => true, 'run_completed');
    await engine.start();
    await done;
    assert.equal(await fs.readFile(marker, 'utf8'), 'record\n');
  });

  it('wires CodeMode with the linux namespace and executes tools.linux_machine_profile() inside QuickJS', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    let offeredToolNames: string[] = [];
    let codemodeSectionText = '';
    let codemodeToolResult = '';

    const models = buildFauxModels('faux', (ctx) => {
      const sysMsg = ctx.messages.find((m) => m.role === 'system');
      if (sysMsg?.toolsAdded) {
        offeredToolNames = sysMsg.toolsAdded.map((t) => t.name);
      }
      codemodeSectionText = systemText(ctx);

      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('codemode', {
            code: [
              'const profile = await tools.linux_machine_profile({});',
              'return { distroId: profile.distro.id, kernel: profile.kernel, desktop: profile.session.desktop };',
            ].join('\n'),
          }),
          { stopReason: 'toolUse' },
        );
      }

      codemodeToolResult = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Profile check complete: ${codemodeToolResult}`);
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));

    const conv = await engine.createConversation({ title: 'CodeMode Check' });
    const done = waitForEvent(events, engine, (e) => e.conversationId === conv.id, 'run_completed');
    await engine.sendMessage(conv.id, 'Inspect my machine profile via CodeMode');
    const completed = await done;

    assert.ok(offeredToolNames.includes('codemode'));
    assert.ok(offeredToolNames.includes('propose_plan'));
    assert.ok(offeredToolNames.includes('shell_run'));
    assert.equal(offeredToolNames.includes('linux_machine_profile'), false);
    assert.match(codemodeSectionText, /\blinux\b/);

    assert.match(codemodeToolResult, /cachyos/);
    assert.match(codemodeToolResult, /6\.12\.5-cachyos/);
    assert.match(codemodeToolResult, /Hyprland/);
    assert.match(completed.message?.content ?? '', /cachyos/);

    const details = await engine.getConversation(conv.id);
    assert.ok(
      details.messages.some((m) =>
        m.activities?.some((a) => a.kind === 'codemode' && a.status === 'completed'),
      ),
    );
  });

  it('enforces shell_run guardrails, streams slow shell activity without blocking parallel turns, updates memory, and supports cancelRun', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const seenSystems: string[] = [];
    const completionOrder: string[] = [];

    const models = buildFauxModels('faux', (ctx) => {
      seenSystems.push(systemText(ctx));
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);

      if (prompt.includes('spot-during-shell')) {
        return fauxAssistantMessage('Spot answer while shell is sleeping.');
      }

      if (prompt.includes('slow-shell')) {
        if (toolResults.length === 0) {
          return fauxAssistantMessage(
            fauxToolCall('shell_run', { command: 'echo chunk-start; sleep 0.25; echo chunk-end' }),
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Slow shell completed.');
      }

      if (prompt.includes('blocked-rm')) {
        if (toolResults.length === 0) {
          return fauxAssistantMessage(
            fauxToolCall('shell_run', { command: 'rm -rf ~/.ssh' }),
            { stopReason: 'toolUse' },
          );
        }
        const text = toolResults[0]!.content
          .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        return fauxAssistantMessage(`Blocked with: ${text}`);
      }

      if (prompt.includes('remember-fact')) {
        if (toolResults.length === 0) {
          return fauxAssistantMessage(
            fauxToolCall('memory_append', { note: '- Preferred editor: neovim' }),
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Saved to memory.');
      }

      if (prompt.includes('cancel-this-plan')) {
        if (toolResults.length === 0) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Will be cancelled',
              requiresRoot: false,
              steps: [{ kind: 'write_file', path: path.join(root, 'never.txt'), content: 'x' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Unreachable');
      }

      return fauxAssistantMessage('Ack.');
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => {
      events.push(e);
      if (e.type === 'run_completed') {
        completionOrder.push(e.conversationId);
      }
    });

    // 1. Slow shell in Conv A while Conv B runs concurrently and finishes first
    const convA = await engine.createConversation({ title: 'Slow Shell A' });
    const convB = await engine.createConversation({ title: 'Quick Spot B' });

    const slowOutputPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convA.id && e.chunk.includes('chunk-start'),
      'activity_output',
    );
    const doneA = waitForEvent(events, engine, (e) => e.conversationId === convA.id, 'run_completed');
    await engine.sendMessage(convA.id, 'Run slow-shell');
    await slowOutputPromise;

    const doneB = waitForEvent(events, engine, (e) => e.conversationId === convB.id, 'run_completed');
    await engine.sendMessage(convB.id, 'Answer spot-during-shell');
    await doneB;
    await doneA;

    assert.deepEqual(completionOrder.slice(0, 2), [convB.id, convA.id]);
    assert.ok(events.some((e) => e.type === 'activity_output' && e.conversationId === convA.id && e.chunk.includes('chunk-end')));

    // 2. Guardrail rejection on rm -rf ~/.ssh
    const convGuard = await engine.createConversation({ title: 'Guardrail Check' });
    const doneGuard = waitForEvent(events, engine, (e) => e.conversationId === convGuard.id, 'run_completed');
    await engine.sendMessage(convGuard.id, 'Run blocked-rm');
    const guardDoneEvt = await doneGuard;
    assert.match(guardDoneEvt.message?.content ?? '', /GUARDRAIL_REQUIRES_PLAN/);
    assert.match(guardDoneEvt.message?.content ?? '', /propose_plan/);

    // 3. Living memory append reflects in subsequent turn's system prompt
    const convMem = await engine.createConversation({ title: 'Memory Check' });
    const doneMem1 = waitForEvent(events, engine, (e) => e.conversationId === convMem.id, 'run_completed');
    await engine.sendMessage(convMem.id, 'Please remember-fact');
    await doneMem1;

    const countBefore = seenSystems.length;
    const doneMem2 = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convMem.id && e.message?.content === 'Ack.',
      'run_completed',
    );
    await engine.sendMessage(convMem.id, 'What is my editor?');
    await doneMem2;
    assert.match(seenSystems[countBefore] ?? '', /Preferred editor: neovim/);

    // 4. cancelRun cancels an awaiting_plan conversation cleanly
    const convCancel = await engine.createConversation({ title: 'Cancel Check' });
    const pendingCancel = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convCancel.id,
      'plan_pending',
    );
    const cancelledEvtPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convCancel.id,
      'run_cancelled',
    );
    await engine.sendMessage(convCancel.id, 'Please cancel-this-plan');
    const pendingEvt = await pendingCancel;

    await engine.cancelRun(convCancel.id);
    await cancelledEvtPromise;

    const afterCancel = await engine.getConversation(convCancel.id);
    assert.equal(afterCancel.summary.status, 'idle');
    assert.equal(afterCancel.pendingPlans.length, 0);
    await assert.rejects(
      () => engine.decidePlan(pendingEvt.plan.planId, 'proceed'),
      (err: unknown) => err instanceof PlanAlreadySettledError && err.code === 'PLAN_ALREADY_SETTLED',
    );
  });

  it('supports requiresRoot Plan Checks across pkexec, tty_sudo handoff, none awaiting_elevation, and real tool crash recovery', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const fakePkexec = path.join(root, 'fake-pkexec');
    await fs.writeFile(fakePkexec, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });

    const pkexecOut = path.join(root, 'pkexec-written.txt');

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);

      if (toolResults.length === 0) {
        if (prompt.includes('root-pkexec')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Root pkexec action',
              requiresRoot: true,
              steps: [{ kind: 'write_file', path: pkexecOut, content: 'via-pkexec\n' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
        if (prompt.includes('root-tty')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Root tty_sudo action',
              requiresRoot: true,
              steps: [{ kind: 'shell', command: 'echo tty-done' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
        if (prompt.includes('root-none')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Root paused action',
              requiresRoot: true,
              steps: [{ kind: 'shell', command: 'echo resumed-after-none' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
        if (prompt.includes('crash-during-running-plan')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Crash test plan',
              requiresRoot: true,
              steps: [{ kind: 'shell', command: 'echo should-not-rerun' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
      }

      const resultText = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Plan tool result: ${resultText}`);
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      pkexecBin: fakePkexec,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // 1. pkexec mode
    const convPk = await engine.createConversation({ title: 'PKExec' });
    const pPk = waitForEvent(events, engine, (e) => e.conversationId === convPk.id, 'plan_pending');
    const dPk = waitForEvent(events, engine, (e) => e.conversationId === convPk.id, 'run_completed');
    await engine.sendMessage(convPk.id, 'Run root-pkexec');
    const pkEvt = await pPk;
    const pkRes = await engine.decidePlan(pkEvt.plan.planId, 'proceed', { elevationMode: 'pkexec' });
    assert.equal(pkRes.status, 'completed');
    await dPk;
    assert.equal(await fs.readFile(pkexecOut, 'utf8'), 'via-pkexec\n');

    // 2. tty_sudo handoff + notifyClientElevationStarted + detached .log/.exit
    const convTty = await engine.createConversation({ title: 'TTY Sudo' });
    const pTty = waitForEvent(events, engine, (e) => e.conversationId === convTty.id, 'plan_pending');
    const handoffPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convTty.id,
      'elevation_handoff',
    );
    const dTty = waitForEvent(events, engine, (e) => e.conversationId === convTty.id, 'run_completed');
    await engine.sendMessage(convTty.id, 'Run root-tty');
    const ttyEvt = await pTty;

    const decideTtyRes = await engine.decidePlan(ttyEvt.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    assert.equal(decideTtyRes.status, 'awaiting_elevation');
    assert.ok(decideTtyRes.decidedAt, 'expected decidedAt on tty_sudo handoff payload');
    const handoffEvt = await handoffPromise;
    assert.equal(handoffEvt.handoff.planId, ttyEvt.plan.planId);

    await engine.notifyClientElevationStarted(ttyEvt.plan.planId, process.pid);
    await fs.writeFile(handoffEvt.handoff.logPath, 'sudo stream output\n', { mode: 0o600 });
    await fs.writeFile(handoffEvt.handoff.exitPath, '0\n', { mode: 0o600 });

    const doneTty = await dTty;
    assert.match(doneTty.message?.content ?? '', /completed/);
    assert.ok(events.some((e) => e.type === 'activity_output' && e.conversationId === convTty.id && e.chunk.includes('sudo stream output')));

    // 3. none -> awaiting_elevation -> resume via pkexec
    const convNone = await engine.createConversation({ title: 'None Mode' });
    const pNone = waitForEvent(events, engine, (e) => e.conversationId === convNone.id, 'plan_pending');
    const dNone = waitForEvent(events, engine, (e) => e.conversationId === convNone.id, 'run_completed');
    await engine.sendMessage(convNone.id, 'Run root-none');
    const noneEvt = await pNone;

    const paused = await engine.decidePlan(noneEvt.plan.planId, 'proceed', { elevationMode: 'none' });
    assert.equal(paused.status, 'awaiting_elevation');
    const pausedConv = await engine.getConversation(convNone.id);
    assert.equal(pausedConv.summary.status, 'awaiting_elevation');
    assert.equal(pausedConv.pendingPlans.length, 1);

    const resumed = await engine.decidePlan(noneEvt.plan.planId, 'proceed', { elevationMode: 'pkexec' });
    assert.equal(resumed.status, 'completed');
    await dNone;

    // 4. Real parked ToolTask whose plan was running at crash time reconciles to interrupted on restart
    const convCrash = await engine.createConversation({ title: 'Crash Recovery' });
    const pCrash = waitForEvent(events, engine, (e) => e.conversationId === convCrash.id, 'plan_pending');
    await engine.sendMessage(convCrash.id, 'Run crash-during-running-plan');
    const crashEvt = await pCrash;

    const planStore = new PlanStore(paths.runsDir);
    await planStore.transition(crashEvt.plan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: 999_999_99,
    });
    await engine.close();

    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      pkexecBin: fakePkexec,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine2);

    const events2: DaemonEvent[] = [];
    engine2.subscribe((e) => events2.push(e));
    const recoveredDone = waitForEvent(
      events2,
      engine2,
      (e) => e.conversationId === convCrash.id,
      'run_completed',
    );
    await engine2.start();
    const recoveredEvt = await recoveredDone;
    assert.match(recoveredEvt.message?.content ?? '', /interrupted/);

    const finalPlan = await planStore.get(crashEvt.plan.planId);
    assert.equal(finalPlan?.status, 'interrupted');
  });

  it('observes all resumed conversations before signalling or resuming tasks on restart so fast stream events are never dropped', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    // Zero-latency fauxProvider (no tokensPerSecond throttling) so wake -> LLM completion happens immediately.
    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);

      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: `Parked plan for ${prompt}`,
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo never-rerun-after-crash' }],
          }),
          { stopReason: 'toolUse' },
        );
      }

      const resultText = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Resumed summary for ${prompt}: ${resultText}`);
    });

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const events1: DaemonEvent[] = [];
    engine1.subscribe((e) => events1.push(e));

    const conv1 = await engine1.createConversation({ title: 'Resume Conv 1' });
    const conv2 = await engine1.createConversation({ title: 'Resume Conv 2' });
    const p1 = waitForEvent(events1, engine1, (e) => e.conversationId === conv1.id, 'plan_pending');
    const p2 = waitForEvent(events1, engine1, (e) => e.conversationId === conv2.id, 'plan_pending');

    await engine1.sendMessage(conv1.id, 'turn-one');
    await engine1.sendMessage(conv2.id, 'turn-two');
    const [pending1, pending2] = await Promise.all([p1, p2]);

    const planStore = new PlanStore(paths.runsDir);
    await Promise.all([
      planStore.transition(pending1.plan.planId, 'pending', {
        status: 'running',
        decision: 'proceed',
        pid: 999_999_98,
      }),
      planStore.transition(pending2.plan.planId, 'pending', {
        status: 'running',
        decision: 'proceed',
        pid: 999_999_97,
      }),
    ]);

    await engine1.close();

    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine2);

    const events2: DaemonEvent[] = [];
    engine2.subscribe((e) => events2.push(e));

    const done1 = waitForEvent(events2, engine2, (e) => e.conversationId === conv1.id, 'run_completed');
    const done2 = waitForEvent(events2, engine2, (e) => e.conversationId === conv2.id, 'run_completed');

    await engine2.start();
    const [completed1, completed2] = await Promise.all([done1, done2]);

    for (const [convId, label, completed] of [
      [conv1.id, 'turn-one', completed1],
      [conv2.id, 'turn-two', completed2],
    ] as const) {
      assert.ok(
        events2.some((e) => e.type === 'run_started' && e.conversationId === convId),
        `expected run_started on ${convId}`,
      );
      assert.ok(
        events2.some(
          (e) =>
            e.type === 'activity_completed' &&
            e.conversationId === convId &&
            e.activity.name === 'propose_plan' &&
            e.activity.status === 'interrupted',
        ),
        `expected interrupted activity_completed on ${convId}`,
      );
      const streamed = events2
        .filter(
          (e): e is Extract<DaemonEvent, { type: 'text_delta' }> =>
            e.type === 'text_delta' && e.conversationId === convId,
        )
        .map((e) => e.delta)
        .join('');
      assert.match(streamed, new RegExp(`Resumed summary for ${label}:.*interrupted`));
      assert.equal(completed.message?.content, streamed);
    }
  });

  it('guards concurrent decidePlan calls and wakes parked propose_plan on tty_sudo background errors and cancelRun', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    let rootFileCounter = 0;
    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);

      if (toolResults.length === 0) {
        if (prompt.includes('concurrent-nonroot')) {
          const target = path.join(root, `concurrent-${++rootFileCounter}.txt`);
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Concurrent proceed race test',
              requiresRoot: false,
              steps: [{ kind: 'write_file', path: target, content: 'ok\n' }],
            }),
            { stopReason: 'toolUse' },
          );
        }

        if (prompt.includes('tty-bg-error')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'TTY sudo background failure test',
              requiresRoot: true,
              steps: [{ kind: 'shell', command: 'echo tty-should-fail' }],
            }),
            { stopReason: 'toolUse' },
          );
        }

        if (prompt.includes('tty-bg-cancel')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'TTY sudo cancel test',
              requiresRoot: true,
              steps: [{ kind: 'shell', command: 'echo tty-should-cancel' }],
            }),
            { stopReason: 'toolUse' },
          );
        }
      }

      const resultText = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Plan outcome: ${resultText}`);
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));
    const planStore = new PlanStore(paths.runsDir);

    // 1. Concurrent decidePlan('proceed') + decidePlan('skip') race on the same planId
    const convRace1 = await engine.createConversation({ title: 'Race Proceed/Proceed' });
    const pRace1 = waitForEvent(events, engine, (e) => e.conversationId === convRace1.id, 'plan_pending');
    const dRace1 = waitForEvent(events, engine, (e) => e.conversationId === convRace1.id, 'run_completed');
    await engine.sendMessage(convRace1.id, 'Run concurrent-nonroot #1');
    const raceEvt1 = await pRace1;

    const [resA, resB] = await Promise.allSettled([
      engine.decidePlan(raceEvt1.plan.planId, 'proceed'),
      engine.decidePlan(raceEvt1.plan.planId, 'proceed'),
    ]);
    assert.equal([resA, resB].filter((r) => r.status === 'fulfilled').length, 1);
    const rejected1 = [resA, resB].find((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.ok(rejected1?.reason instanceof PlanAlreadySettledError);
    await dRace1;

    const convRace2 = await engine.createConversation({ title: 'Race Proceed/Skip' });
    const pRace2 = waitForEvent(events, engine, (e) => e.conversationId === convRace2.id, 'plan_pending');
    const dRace2 = waitForEvent(events, engine, (e) => e.conversationId === convRace2.id, 'run_completed');
    await engine.sendMessage(convRace2.id, 'Run concurrent-nonroot #2');
    const raceEvt2 = await pRace2;

    const [resProceed, resSkip] = await Promise.allSettled([
      engine.decidePlan(raceEvt2.plan.planId, 'proceed'),
      engine.decidePlan(raceEvt2.plan.planId, 'skip'),
    ]);
    assert.equal([resProceed, resSkip].filter((r) => r.status === 'fulfilled').length, 1);
    const rejected2 = [resProceed, resSkip].find((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.ok(rejected2?.reason instanceof PlanAlreadySettledError);
    await dRace2;

    // 2. tty_sudo background failure after handoff wakes parked ToolTask cleanly
    const convBgErr = await engine.createConversation({ title: 'TTY Background Error' });
    const pBgErr = waitForEvent(events, engine, (e) => e.conversationId === convBgErr.id, 'plan_pending');
    const handoffBgErrPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convBgErr.id,
      'elevation_handoff',
    );
    const failedPlanEvtPromise = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convBgErr.id && e.plan.status === 'failed',
      'plan_updated',
    );
    const dBgErr = waitForEvent(events, engine, (e) => e.conversationId === convBgErr.id, 'run_completed');
    await engine.sendMessage(convBgErr.id, 'Run tty-bg-error');
    const bgErrPending = await pBgErr;

    const ttyAwait = await engine.decidePlan(bgErrPending.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    assert.equal(ttyAwait.status, 'awaiting_elevation');
    const bgErrHandoff = await handoffBgErrPromise;

    // Replace exitPath with a directory so ElevationBroker's background runPoll rejects with EISDIR
    await fs.mkdir(bgErrHandoff.handoff.exitPath);

    const failedPlanEvt = await failedPlanEvtPromise;
    assert.equal(failedPlanEvt.plan.status, 'failed');
    assert.ok(failedPlanEvt.plan.error);

    const bgErrCompleted = await dBgErr;
    assert.match(bgErrCompleted.message?.content ?? '', /"status":"failed"/);
    assert.equal((await planStore.get(bgErrPending.plan.planId))?.status, 'failed');

    // 3. tty_sudo active handoff cancelled cleanly via cancelRun
    const convBgCancel = await engine.createConversation({ title: 'TTY Background Cancel' });
    const pBgCancel = waitForEvent(events, engine, (e) => e.conversationId === convBgCancel.id, 'plan_pending');
    const dBgCancelled = waitForEvent(events, engine, (e) => e.conversationId === convBgCancel.id, 'run_cancelled');
    await engine.sendMessage(convBgCancel.id, 'Run tty-bg-cancel');
    const bgCancelPending = await pBgCancel;

    const ttyCancelAwait = await engine.decidePlan(bgCancelPending.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    assert.equal(ttyCancelAwait.status, 'awaiting_elevation');

    await engine.cancelRun(convBgCancel.id);
    await dBgCancelled;

    const afterTtyCancel = await engine.getConversation(convBgCancel.id);
    assert.equal(afterTtyCancel.summary.status, 'idle');
    assert.equal(afterTtyCancel.pendingPlans.length, 0);
    assert.equal((await planStore.get(bgCancelPending.plan.planId))?.status, 'interrupted');
  });

  it('survives daemon engine.close() during tty_sudo awaiting_elevation and running, re-attaches watchRunningPlan on restart, settles on .exit, and still interrupts on cancelRun', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    let factoryCalls = 0;
    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: `Surviving tty_sudo plan for ${prompt}`,
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo tty-survived' }],
          }),
          { stopReason: 'toolUse' },
        );
      }
      const resultText = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Completed after restart: ${resultText}`);
    });

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => {
        factoryCalls += 1;
        return models;
      },
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const events1: DaemonEvent[] = [];
    engine1.subscribe((e) => events1.push(e));
    const planStore = new PlanStore(paths.runsDir);

    // Conv 1: detached while tty_sudo is 'running' with live child PID
    const convRunning = await engine1.createConversation({ title: 'Survive Running' });
    const pRunning = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === convRunning.id,
      'plan_pending',
    );
    const hRunning = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === convRunning.id,
      'elevation_handoff',
    );
    await engine1.sendMessage(convRunning.id, 'run-survive-running');
    const pendingRunning = await pRunning;
    await engine1.decidePlan(pendingRunning.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    const handoffRunning = await hRunning;

    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const livePid = liveChild.pid!;
    spawnedPids.push(livePid);

    await engine1.notifyClientElevationStarted(pendingRunning.plan.planId, livePid);
    await fs.writeFile(handoffRunning.handoff.logPath, 'phase-1\n', { mode: 0o600 });

    // Conv 2: detached while tty_sudo is still 'awaiting_elevation'
    const convAwait = await engine1.createConversation({ title: 'Survive Awaiting' });
    const pAwait = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === convAwait.id,
      'plan_pending',
    );
    const hAwait = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === convAwait.id,
      'elevation_handoff',
    );
    await engine1.sendMessage(convAwait.id, 'run-survive-awaiting');
    const pendingAwait = await pAwait;
    await engine1.decidePlan(pendingAwait.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    const handoffAwait = await hAwait;

    // Conv 3: explicit cancelRun while tty_sudo is 'running' MUST still mark plan interrupted
    const convCancelRunning = await engine1.createConversation({ title: 'Cancel Running TTY' });
    const pCancelRun = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === convCancelRunning.id,
      'plan_pending',
    );
    const cancelledRunEvt = waitForEvent(
      events1,
      engine1,
      (e) => e.conversationId === convCancelRunning.id,
      'run_cancelled',
    );
    await engine1.sendMessage(convCancelRunning.id, 'run-cancel-running');
    const pendingCancelRun = await pCancelRun;
    await engine1.decidePlan(pendingCancelRun.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    await engine1.notifyClientElevationStarted(pendingCancelRun.plan.planId, livePid);
    await engine1.cancelRun(convCancelRunning.id);
    await cancelledRunEvt;
    assert.equal((await planStore.get(pendingCancelRun.plan.planId))?.status, 'interrupted');

    // Now shutdown engine1 gracefully: Conv 1 ('running') & Conv 2 ('awaiting_elevation') must NOT be interrupted
    await engine1.close();

    assert.equal((await planStore.get(pendingRunning.plan.planId))?.status, 'running');
    assert.equal((await planStore.get(pendingAwait.plan.planId))?.status, 'awaiting_elevation');

    // Restart engine2 on the same SQLite + runsDir
    factoryCalls = 0;
    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => {
        factoryCalls += 1;
        return models;
      },
    });
    enginesToClose.push(engine2);

    const events2: DaemonEvent[] = [];
    engine2.subscribe((e) => events2.push(e));

    const runningPlanUpdatedP = waitForEvent(
      events2,
      engine2,
      (e) => e.plan.planId === pendingRunning.plan.planId && e.plan.status === 'completed',
      'plan_updated',
    );
    const runningDoneP = waitForEvent(
      events2,
      engine2,
      (e) => e.conversationId === convRunning.id,
      'run_completed',
    );
    const awaitPlanUpdatedP = waitForEvent(
      events2,
      engine2,
      (e) => e.plan.planId === pendingAwait.plan.planId && e.plan.status === 'completed',
      'plan_updated',
    );
    const awaitDoneP = waitForEvent(
      events2,
      engine2,
      (e) => e.conversationId === convAwait.id,
      'run_completed',
    );

    await engine2.start();
    // Pre-warming deduplicated to 1 call despite 3 conversations + defaultProvider sharing 'faux'
    assert.equal(factoryCalls, 1);

    // Finish the detached scripts after engine2 restarted
    await fs.appendFile(handoffRunning.handoff.logPath, 'phase-2\n');
    await fs.writeFile(handoffRunning.handoff.exitPath, '0\n', { mode: 0o600 });

    await engine2.notifyClientElevationStarted(pendingAwait.plan.planId, livePid);
    await fs.writeFile(handoffAwait.handoff.logPath, 'await-done\n', { mode: 0o600 });
    await fs.writeFile(handoffAwait.handoff.exitPath, '0\n', { mode: 0o600 });

    const [runningPlanEvt, runningDone, awaitPlanEvt, awaitDone] = await Promise.all([
      runningPlanUpdatedP,
      runningDoneP,
      awaitPlanUpdatedP,
      awaitDoneP,
    ]);

    assert.equal(runningPlanEvt.plan.status, 'completed');
    assert.equal(runningPlanEvt.plan.exitCode, 0);
    assert.match(runningPlanEvt.plan.outputTail ?? '', /phase-1\nphase-2/);
    assert.match(runningDone.message?.content ?? '', /Completed after restart:.*completed/);

    assert.equal(awaitPlanEvt.plan.status, 'completed');
    assert.equal(awaitPlanEvt.plan.exitCode, 0);
    assert.match(awaitDone.message?.content ?? '', /Completed after restart:.*completed/);

    assert.equal((await engine2.getConversation(convRunning.id)).summary.status, 'idle');
    assert.equal((await engine2.getConversation(convAwait.id)).summary.status, 'idle');
  });

  it('skip after an abandoned tty_sudo handoff settles the plan as skipped and resumes the run', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const observedToolResults: Array<Array<{ toolName: string; text: string }>> = [];
    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: 'Abandoned tty_sudo plan',
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo should-not-run' }],
          }),
          { stopReason: 'toolUse' },
        );
      }

      observedToolResults.push(
        toolResults.map((tr) => ({
          toolName: tr.toolName,
          text: tr.content
            .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
            .map((c) => c.text)
            .join('\n'),
        })),
      );
      return fauxAssistantMessage(`Skipped outcome: ${observedToolResults.at(-1)![0]!.text}`);
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));

    const conv = await engine.createConversation({ title: 'Skip Abandoned TTY' });
    const pPending = waitForEvent(events, engine, (e) => e.conversationId === conv.id, 'plan_pending');
    const pDone = waitForEvent(events, engine, (e) => e.conversationId === conv.id, 'run_completed');
    await engine.sendMessage(conv.id, 'Propose abandoned tty_sudo plan');
    const pendingEvt = await pPending;

    const handoffRes = await engine.decidePlan(pendingEvt.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    assert.equal(handoffRes.status, 'awaiting_elevation');

    const skippedRes = await engine.decidePlan(pendingEvt.plan.planId, 'skip');
    assert.equal(skippedRes.status, 'skipped');
    assert.equal(skippedRes.decision, 'skip');

    const doneEvt = await pDone;
    assert.match(doneEvt.message?.content ?? '', /"status":"skipped"/);

    const skippedUpdates = events.filter(
      (e) =>
        e.type === 'plan_updated' &&
        e.plan.planId === pendingEvt.plan.planId &&
        e.plan.status === 'skipped',
    );
    assert.equal(skippedUpdates.length, 1);

    assert.equal(observedToolResults.length, 1);
    assert.equal(observedToolResults[0]!.length, 1);
    assert.match(observedToolResults[0]![0]!.text, /"status":"skipped"/);

    await assert.rejects(
      () => fs.stat(path.join(paths.runsDir, `${pendingEvt.plan.planId}.exit`)),
      { code: 'ENOENT' },
    );

    const planStore = new PlanStore(paths.runsDir);
    assert.equal((await planStore.get(pendingEvt.plan.planId))?.status, 'skipped');
    const convAfter = await engine.getConversation(conv.id);
    assert.equal(convAfter.summary.status, 'idle');
    assert.equal(convAfter.pendingPlans.length, 0);
  });

  it('skip is refused once the client reported elevation started', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: 'Started tty_sudo plan',
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo started-tty' }],
          }),
          { stopReason: 'toolUse' },
        );
      }
      const text = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Final: ${text}`);
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));

    const conv = await engine.createConversation({ title: 'Refuse Skip After Start' });
    const pPending = waitForEvent(events, engine, (e) => e.conversationId === conv.id, 'plan_pending');
    const pHandoff = waitForEvent(events, engine, (e) => e.conversationId === conv.id, 'elevation_handoff');
    const pDone = waitForEvent(events, engine, (e) => e.conversationId === conv.id, 'run_completed');
    await engine.sendMessage(conv.id, 'Propose started tty_sudo plan');
    const pendingEvt = await pPending;

    const handoffRes = await engine.decidePlan(pendingEvt.plan.planId, 'proceed', {
      elevationMode: 'tty_sudo',
    });
    assert.equal(handoffRes.status, 'awaiting_elevation');
    const handoffEvt = await pHandoff;

    await engine.notifyClientElevationStarted(pendingEvt.plan.planId, process.pid);

    await assert.rejects(
      () => engine.decidePlan(pendingEvt.plan.planId, 'skip'),
      (err: unknown) =>
        err instanceof ElevationAlreadyStartedError && err.code === 'ELEVATION_ALREADY_STARTED',
    );

    const planStore = new PlanStore(paths.runsDir);
    assert.equal((await planStore.get(pendingEvt.plan.planId))?.status, 'running');

    // Cleanly settle the elevated plan so the run completes before teardown.
    await fs.writeFile(handoffEvt.handoff.exitPath, '0\n', { mode: 0o600 });
    const doneEvt = await pDone;
    assert.match(doneEvt.message?.content ?? '', /"status":"completed"/);
  });

  it('refuses skip when exit receipt already exists or elevation started without pid, and handles skip vs notifyClientElevationStarted race safely', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: `TTY guard edge case ${lastUserText(ctx)}`,
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo guard-edge' }],
          }),
          { stopReason: 'toolUse' },
        );
      }
      const text = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Edge result: ${text}`);
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: new MemoryStorage(),
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));
    const planStore = new PlanStore(paths.runsDir);

    // 1. Refuse skip if exitPath already exists even before notifyClientElevationStarted
    const convExit = await engine.createConversation({ title: 'Exit Exists Before Notify' });
    const pExitPending = waitForEvent(events, engine, (e) => e.conversationId === convExit.id, 'plan_pending');
    const pExitHandoff = waitForEvent(events, engine, (e) => e.conversationId === convExit.id, 'elevation_handoff');
    const pExitDone = waitForEvent(events, engine, (e) => e.conversationId === convExit.id, 'run_completed');
    await engine.sendMessage(convExit.id, 'exit-exists');
    const exitPending = await pExitPending;
    await engine.decidePlan(exitPending.plan.planId, 'proceed', { elevationMode: 'tty_sudo' });
    const exitHandoff = await pExitHandoff;
    await fs.writeFile(exitHandoff.handoff.exitPath, '0\n', { mode: 0o600 });

    await assert.rejects(
      () => engine.decidePlan(exitPending.plan.planId, 'skip'),
      (err: unknown) =>
        err instanceof Error &&
        ((err as { code?: string }).code === 'ELEVATION_ALREADY_STARTED' ||
          (err as { code?: string }).code === 'PLAN_ALREADY_SETTLED'),
    );
    await pExitDone;
    assert.equal((await planStore.get(exitPending.plan.planId))?.status, 'completed');

    // 2. Refuse skip if notifyClientElevationStarted was called without a pid
    const convNoPid = await engine.createConversation({ title: 'Started Without PID' });
    const pNoPidPending = waitForEvent(events, engine, (e) => e.conversationId === convNoPid.id, 'plan_pending');
    const pNoPidHandoff = waitForEvent(events, engine, (e) => e.conversationId === convNoPid.id, 'elevation_handoff');
    const pNoPidDone = waitForEvent(events, engine, (e) => e.conversationId === convNoPid.id, 'run_completed');
    await engine.sendMessage(convNoPid.id, 'started-without-pid');
    const noPidPending = await pNoPidPending;
    await engine.decidePlan(noPidPending.plan.planId, 'proceed', { elevationMode: 'tty_sudo' });
    const noPidHandoff = await pNoPidHandoff;

    await engine.notifyClientElevationStarted(noPidPending.plan.planId);
    await assert.rejects(
      () => engine.decidePlan(noPidPending.plan.planId, 'skip'),
      (err: unknown) =>
        err instanceof ElevationAlreadyStartedError && err.code === 'ELEVATION_ALREADY_STARTED',
    );
    assert.equal((await planStore.get(noPidPending.plan.planId))?.status, 'running');
    await fs.writeFile(noPidHandoff.handoff.exitPath, '0\n', { mode: 0o600 });
    await pNoPidDone;

    // 3. Concurrent skip vs notifyClientElevationStarted leaves a clean, non-corrupted state
    const convRace = await engine.createConversation({ title: 'Skip vs Notify Race' });
    const pRacePending = waitForEvent(events, engine, (e) => e.conversationId === convRace.id, 'plan_pending');
    const pRaceHandoff = waitForEvent(events, engine, (e) => e.conversationId === convRace.id, 'elevation_handoff');
    const pRaceDone = waitForEvent(events, engine, (e) => e.conversationId === convRace.id, 'run_completed');
    await engine.sendMessage(convRace.id, 'skip-vs-notify-race');
    const racePending = await pRacePending;
    await engine.decidePlan(racePending.plan.planId, 'proceed', { elevationMode: 'tty_sudo' });
    const raceHandoff = await pRaceHandoff;

    const [skipOutcome, notifyOutcome] = await Promise.allSettled([
      engine.decidePlan(racePending.plan.planId, 'skip'),
      engine.notifyClientElevationStarted(racePending.plan.planId, process.pid),
    ]);
    assert.equal(
      [skipOutcome, notifyOutcome].filter((r) => r.status === 'fulfilled').length,
      1,
    );
    if (skipOutcome.status === 'fulfilled') {
      assert.equal(skipOutcome.value.status, 'skipped');
      assert.equal(notifyOutcome.status, 'rejected');
      assert.ok(notifyOutcome.reason instanceof PlanAlreadySettledError);
    } else {
      assert.ok(skipOutcome.reason instanceof ElevationAlreadyStartedError);
      assert.equal(skipOutcome.reason.code, 'ELEVATION_ALREADY_STARTED');
      assert.equal((await planStore.get(racePending.plan.planId))?.status, 'running');
      await fs.writeFile(raceHandoff.handoff.exitPath, '0\n', { mode: 0o600 });
    }
    await pRaceDone;

    // 4. Concurrent double-skip on an awaiting_elevation tty_sudo plan rejects the second caller cleanly
    const convDoubleSkip = await engine.createConversation({ title: 'Double Skip Race' });
    const pDoublePending = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convDoubleSkip.id,
      'plan_pending',
    );
    const pDoubleDone = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convDoubleSkip.id,
      'run_completed',
    );
    await engine.sendMessage(convDoubleSkip.id, 'double-skip-race');
    const doublePending = await pDoublePending;
    await engine.decidePlan(doublePending.plan.planId, 'proceed', { elevationMode: 'tty_sudo' });

    const [skipA, skipB] = await Promise.allSettled([
      engine.decidePlan(doublePending.plan.planId, 'skip'),
      engine.decidePlan(doublePending.plan.planId, 'skip'),
    ]);
    assert.equal([skipA, skipB].filter((r) => r.status === 'fulfilled').length, 1);
    const rejectedSkip = [skipA, skipB].find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    assert.ok(rejectedSkip?.reason instanceof PlanAlreadySettledError);
    await pDoubleDone;
  });

  it('allows skipping an abandoned tty_sudo awaiting_elevation plan after daemon restart', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: 'Restarted abandoned tty_sudo plan',
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo should-not-run-after-restart' }],
          }),
          { stopReason: 'toolUse' },
        );
      }
      const text = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Restart skipped: ${text}`);
    });

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const events1: DaemonEvent[] = [];
    engine1.subscribe((e) => events1.push(e));
    const conv = await engine1.createConversation({ title: 'Restart Skip TTY' });
    const pPending = waitForEvent(events1, engine1, (e) => e.conversationId === conv.id, 'plan_pending');
    await engine1.sendMessage(conv.id, 'restart-skip-tty');
    const pendingEvt = await pPending;
    await engine1.decidePlan(pendingEvt.plan.planId, 'proceed', { elevationMode: 'tty_sudo' });
    await engine1.close();

    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine2);

    const events2: DaemonEvent[] = [];
    engine2.subscribe((e) => events2.push(e));
    const pDone = waitForEvent(events2, engine2, (e) => e.conversationId === conv.id, 'run_completed');
    await engine2.start();

    const skipped = await engine2.decidePlan(pendingEvt.plan.planId, 'skip');
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.decision, 'skip');

    const doneEvt = await pDone;
    assert.match(doneEvt.message?.content ?? '', /"status":"skipped"/);
  });

  it('reopens multiple conversations with preserved provider/model bindings across SQLite restart', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'faux-reopen',
      defaultModel: 'faux-reopen-model',
    });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux-reopen', (ctx) => {
      return fauxAssistantMessage(`echo: ${lastUserText(ctx)}`);
    });

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const events1: DaemonEvent[] = [];
    engine1.subscribe((e) => events1.push(e));
    const oldest = await engine1.createConversation({ title: 'Oldest Chat' });
    const newest = await engine1.createConversation({ title: 'Newest Chat' });

    const doneOld = waitForEvent(events1, engine1, (e) => e.conversationId === oldest.id, 'run_completed');
    const doneNew = waitForEvent(events1, engine1, (e) => e.conversationId === newest.id, 'run_completed');
    await Promise.all([
      engine1.sendMessage(oldest.id, 'first message'),
      engine1.sendMessage(newest.id, 'second message'),
    ]);
    await Promise.all([doneOld, doneNew]);
    await engine1.close();

    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine2);
    await engine2.start();

    const list = await engine2.listConversations();
    assert.equal(list.length, 2);
    const reopenedOld = await engine2.getConversation(oldest.id);
    const reopenedNew = await engine2.getConversation(newest.id);
    assert.equal(reopenedOld.summary.providerId, 'faux-reopen');
    assert.equal(reopenedOld.summary.modelId, 'faux-reopen-model');
    assert.equal(reopenedOld.messages.length, 2);
    assert.equal(reopenedNew.messages.length, 2);
    assert.match(reopenedOld.messages[1]!.content, /echo: first message/);
    assert.match(reopenedNew.messages[1]!.content, /echo: second message/);
  });

  it('reconciles a late exit receipt on restart after a previously interrupted elevated plan without re-launching', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'faux-late',
      defaultModel: 'faux-late-model',
    });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const models = buildFauxModels('faux-late', () => fauxAssistantMessage('ok'));

    const planStore = new PlanStore(paths.runsDir);
    const plan = await planStore.create({
      conversationId: '1',
      summary: 'Delayed elevated command',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo delayed' }],
    });
    const exitPath = planStore.getExitPath(plan.planId);
    const logPath = planStore.getLogPath(plan.planId);
    await fs.writeFile(logPath, 'delayed output\n', { mode: 0o600 });
    await planStore.transition(plan.planId, 'pending', {
      status: 'awaiting_elevation',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
      logPath,
      exitPath,
    });
    await fs.rename(`${exitPath}.ready`, `${exitPath}.claimed`);
    await planStore.transition(plan.planId, 'awaiting_elevation', {
      status: 'interrupted',
      exitCode: null,
    });

    // Late receipt arrives before next daemon start.
    await fs.writeFile(exitPath, '0\n', { mode: 0o600 });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const plans = await engine.listPlans();
    const resolved = plans.find((p) => p.planId === plan.planId);
    assert.ok(resolved);
    assert.equal(resolved.status, 'completed');
    assert.equal(resolved.exitCode, 0);
    assert.match(resolved.outputTail ?? '', /delayed output/);
  });

  it('bounds completion entry scans to the settled submission range instead of scanning full history', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-range', defaultModel: 'faux-range-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const backing = new MemoryStorage();
    const recordedScans: Array<{ minEntryId?: number; maxEntryId?: number }> = [];
    const origScanEntries = backing.scanEntries.bind(backing);
    backing.scanEntries = async (query, limit, cursor, ctx) => {
      recordedScans.push({
        minEntryId: query.minEntryId as number | undefined,
        maxEntryId: query.maxEntryId as number | undefined,
      });
      return await origScanEntries(query, limit, cursor, ctx);
    };

    const models = buildFauxModels('faux-range', (ctx) =>
      fauxAssistantMessage(`reply: ${lastUserText(ctx)}`),
    );

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      storage: backing,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));
    const conv = await engine.createConversation({ title: 'Bounded Completion' });

    for (let i = 1; i <= 3; i += 1) {
      const done = waitForEvent(
        events,
        engine,
        (e) => e.conversationId === conv.id && (e.message?.content ?? '').includes(`turn-${i}`),
        'run_completed',
      );
      await engine.sendMessage(conv.id, `turn-${i}`);
      await done;
    }

    // Clear recorded scans before the 4th turn and prove completion uses bounded [minEntryId, maxEntryId].
    recordedScans.length = 0;
    const done4 = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === conv.id && (e.message?.content ?? '').includes('turn-4'),
      'run_completed',
    );
    await engine.sendMessage(conv.id, 'turn-4');
    await done4;

    const boundedScans = recordedScans.filter(
      (s) => s.minEntryId !== undefined && s.maxEntryId !== undefined,
    );
    assert.ok(boundedScans.length >= 1, 'Expected bounded inclusive range scan on submission completion');
    assert.ok(boundedScans[0]!.minEntryId! > 1, 'Expected completion scan to skip earlier turns');
  });

  it('notes stay out of concurrent and recovered requests when disabled', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'test-prov', defaultModel: 'test-prov-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const note = 'SECRET_MACHINE_NOTE_M32_4291';
    await memory.write(`# Machine Notes\n- ${note}\n`);

    const capturedPayloads = new Map<string, string[]>();
    const toolResultsSeen: string[] = [];
    let toolTurn = 0;

    const makeStepModels = () =>
      buildFauxModels('test-prov', (ctx) => {
        const promptText = systemText(ctx);
        const lastUser = [...ctx.messages]
          .reverse()
          .find((m) => m.role === 'user');
        const userText =
          lastUser && typeof lastUser.content === 'string'
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content
                  .map((part) => ('text' in part ? part.text : ''))
                  .join(' ')
              : '';

        if (userText.includes('CONV_OFF')) {
          const list = capturedPayloads.get('off') ?? [];
          list.push(promptText);
          capturedPayloads.set('off', list);

          // First call on CONV_OFF attempts memory_read + memory_append tools!
          if (toolTurn === 0) {
            toolTurn = 1;
            return fauxAssistantMessage(
              [
                fauxToolCall('memory_read', {}),
                fauxToolCall('memory_append', { note: 'SHOULD_NEVER_BE_WRITTEN' }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          for (const msg of ctx.messages) {
            if (msg.role === 'toolResult') {
              for (const part of msg.content) {
                if ('text' in part) toolResultsSeen.push(part.text);
              }
            }
          }
          return fauxAssistantMessage('off-done');
        }

        if (userText.includes('CONV_ON')) {
          const list = capturedPayloads.get('on') ?? [];
          list.push(promptText);
          capturedPayloads.set('on', list);
          return fauxAssistantMessage('on-done');
        }

        return fauxAssistantMessage('other-done');
      });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => makeStepModels(),
    });
    enginesToClose.push(engine);
    await engine.start();

    const events: DaemonEvent[] = [];
    engine.subscribe((e) => events.push(e));

    const convOff = await engine.createConversation({ title: 'Off Chat' });
    const convOn = await engine.createConversation({ title: 'On Chat' });

    const ctxOff0 = await engine.getContext(convOff.id);
    assert.equal(ctxOff0.memory, true);
    const ctxOff1 = await engine.updateContext({
      conversationId: convOff.id,
      expectedRevision: ctxOff0.revision,
      memory: false,
    });
    assert.equal(ctxOff1.memory, false);

    // Run both conversations concurrently!
    const doneOff = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convOff.id && e.message?.content === 'off-done',
      'run_completed',
    );
    const doneOn = waitForEvent(
      events,
      engine,
      (e) => e.conversationId === convOn.id && e.message?.content === 'on-done',
      'run_completed',
    );

    await Promise.all([
      engine.sendMessage(convOff.id, 'CONV_OFF check memory'),
      engine.sendMessage(convOn.id, 'CONV_ON check memory'),
    ]);

    await Promise.all([doneOff, doneOn]);

    const offPayload = (capturedPayloads.get('off') ?? []).join('\n');
    const onPayload = (capturedPayloads.get('on') ?? []).join('\n');
    assert.ok(!offPayload.includes(note));
    assert.ok(onPayload.includes(note));
    assert.ok(toolResultsSeen.some((t) => t.includes('MEMORY_DISABLED')));
    assert.ok(!toolResultsSeen.some((t) => t.includes(note)));

    const afterDisk = await memory.read();
    const disabledToolWrites = afterDisk.includes('SHOULD_NEVER_BE_WRITTEN') ? 1 : 0;
    assert.equal(disabledToolWrites, 0);

    // Restart engine (simulating recovered turn) and prove memory stays OFF for convOff!
    await engine.close();
    enginesToClose.pop();

    toolTurn = 0;
    capturedPayloads.clear();
    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => makeStepModels(),
    });
    enginesToClose.push(engine2);
    await engine2.start();
    const events2: DaemonEvent[] = [];
    engine2.subscribe((e) => events2.push(e));

    const ctxAfterRestart = await engine2.getContext(convOff.id);
    assert.equal(ctxAfterRestart.memory, false);

    const doneOff2 = waitForEvent(
      events2,
      engine2,
      (e) => e.conversationId === convOff.id && e.message?.content === 'off-done',
      'run_completed',
    );
    await engine2.sendMessage(convOff.id, 'CONV_OFF resumed turn');
    await doneOff2;

    const resumedOffPayload = (capturedPayloads.get('off') ?? []).join('\n');
    assert.ok(!resumedOffPayload.includes(note));
    const afterRestartDisk = await memory.read();
    assert.equal(afterRestartDisk.includes('SHOULD_NEVER_BE_WRITTEN'), false);
  });

  it('phone sleeps while terminal switches to cloud', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'local-prov',
      defaultModel: 'local-model',
      customProviders: [
        {
          id: 'local-prov',
          name: 'Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['local-model'],
          keyless: true,
        },
        {
          id: 'cloud-prov',
          name: 'Cloud',
          baseUrl: 'http://127.0.0.1:19998/v1',
          api: 'openai-completions',
          models: ['cloud-model'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const cloud = { calls: 0 };
    const localModels = buildFauxModels('local-prov', () => fauxAssistantMessage('local-ok'));
    const cloudModels = buildFauxModels('cloud-prov', () => {
      cloud.calls += 1;
      return fauxAssistantMessage('cloud-ok');
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async (providerId) =>
        providerId === 'cloud-prov' ? cloudModels : localModels,
    });
    enginesToClose.push(engine);
    await engine.start();

    const conv = await engine.createConversation({
      title: 'Private local thread',
      providerId: 'local-prov',
      modelId: 'local-model',
    });
    const phoneCtxBeforeSleep = await engine.getContext(conv.id);

    // Phone starts typing a draft bound to the displayed local context revision.
    const typed = 'Sensitive local host diagnostics draft';
    const initialDraft = await engine.getDraft(conv.id);
    const savedDraft = await engine.saveDraft({
      conversationId: conv.id,
      expectedRevision: initialDraft.revision,
      text: typed,
      contextRevision: phoneCtxBeforeSleep.revision,
    });

    // While phone sleeps, terminal switches the conversation to cloud-prov via reviewed commit.
    const preview = await engine.previewModelSwitch({
      conversationId: conv.id,
      expectedRevision: phoneCtxBeforeSleep.revision,
      destination: { providerId: 'cloud-prov', modelId: 'cloud-model' },
    });
    await engine.commitModelSwitch({
      conversationId: conv.id,
      expectedRevision: phoneCtxBeforeSleep.revision,
      historyRevision: preview.historyRevision,
      to: preview.to,
    });

    // 1. Legacy client without contextRevision -> CLIENT_UPGRADE_REQUIRED.
    let legacy: { code?: string } = {};
    try {
      await engine.admitSend({
        conversationId: conv.id,
        content: typed,
      });
    } catch (err) {
      legacy = { code: (err as { code?: string }).code };
    }
    assert.equal(legacy.code, 'CLIENT_UPGRADE_REQUIRED');

    // 2. Phone wakes and submits with its stale pre-sleep local contextRevision -> CONFIRMATION_REQUIRED.
    let unreviewed: { code?: string } = {};
    try {
      await engine.admitSend({
        conversationId: conv.id,
        content: typed,
        requestId: 'phone-req-1',
        contextRevision: phoneCtxBeforeSleep.revision,
        draftRevision: savedDraft.revision,
      });
    } catch (err) {
      unreviewed = { code: (err as { code?: string }).code };
    }
    assert.equal(unreviewed.code, 'CONFIRMATION_REQUIRED');

    // 3. Raw override bypass attempt is also rejected with CONFIRMATION_REQUIRED.
    const cloudCtx = await engine.getContext(conv.id);
    await assert.rejects(
      () =>
        engine.admitSend({
          conversationId: conv.id,
          content: typed,
          requestId: 'phone-req-bypass',
          contextRevision: cloudCtx.revision,
          providerId: 'local-prov',
          modelId: 'local-model',
        }),
      (err: unknown) => (err as { code?: string }).code === 'CONFIRMATION_REQUIRED',
    );

    // Zero calls reached the cloud provider and the typed draft stays preserved!
    assert.equal(cloud.calls, 0);
    const recoveredDraftRes = await engine.getDraft(conv.id);
    const recoveredDraft = recoveredDraftRes.draft!;
    assert.equal(recoveredDraft.text, typed);

    // 4. assertDispatchContext rejects when endpoint changes after review.
    await config.update({
      customProviders: [
        {
          id: 'local-prov',
          name: 'Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['local-model'],
          keyless: true,
        },
        {
          id: 'cloud-prov',
          name: 'Cloud',
          baseUrl: 'http://127.0.0.1:29998/v2',
          api: 'openai-completions',
          models: ['cloud-model'],
          keyless: true,
        },
      ],
    });
    await assert.rejects(
      () => engine.assertDispatchContext(conv.id, cloudCtx.revision),
      (err: unknown) => (err as { code?: string }).code === 'CONFIRMATION_REQUIRED',
    );
    assert.equal(cloud.calls, 0);
  });

  it('persists per-submission dispatch context across restart, fails closed on missing endpointId, and omits memory tools from prompt when disabled (Review #3 & #12)', async () => {
    const promptOff = buildSystemPrompt(SAMPLE_PROFILE, 'secret', { memoryEnabled: false });
    assert.equal(promptOff.includes('updating durable machine notes (`memory_read`, `memory_append`) should proceed directly'), false);

    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'local-prov',
      defaultModel: 'local-prov-model',
      customProviders: [
        {
          id: 'local-prov',
          name: 'Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['local-prov-model'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () =>
        buildFauxModels('local-prov', () => fauxAssistantMessage('ok')),
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const conv = await engine1.createConversation({
      title: 'Persisted Dispatch Check',
      providerId: 'local-prov',
      modelId: 'local-prov-model',
    });
    const ctx1 = await engine1.getContext(conv.id);
    const events1: DaemonEvent[] = [];
    engine1.subscribe((e) => events1.push(e));
    const done1 = waitForEvent(events1, engine1, (e) => e.conversationId === conv.id, 'run_completed');
    const firstDraft = await engine1.saveDraft({
      conversationId: conv.id, text: 'first message', contextRevision: ctx1.revision,
      expectedRevision: (await engine1.getDraft(conv.id)).revision,
    });
    const input = {
      conversationId: conv.id,
      content: 'first message',
      requestId: 'persisted-dispatch-1',
      contextRevision: ctx1.revision,
      draftRevision: firstDraft.revision,
    };
    const sub1 = await engine1.admitSend(input);
    await done1;
    const afterSend = await engine1.getDraft(conv.id);
    assert.equal(afterSend.draft, null);
    // A second device can intentionally type the same text again.
    const newerDraft = await engine1.saveDraft({
      conversationId: conv.id, text: input.content, contextRevision: ctx1.revision,
      expectedRevision: afterSend.revision,
    });

    // Update memory policy to false -> contextRevision advances to ctx2.
    const ctx2 = await engine1.updateContext({
      conversationId: conv.id,
      expectedRevision: ctx1.revision,
      memory: false,
    });
    await engine1.close();
    enginesToClose.pop();

    // Restart engine: persisted dispatch context for sub1 still knows it was admitted at ctx1!
    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () =>
        buildFauxModels('local-prov', () => fauxAssistantMessage('ok')),
    });
    enginesToClose.push(engine2);
    await engine2.start();

    await assert.rejects(engine2.admitSend({ ...input, draftRevision: newerDraft.revision }),
      { code: 'REQUEST_CONFLICT' });
    assert.equal((await engine2.admitSend(input)).submissionId, sub1.submissionId);
    assert.equal((await engine2.getDraft(conv.id)).draft?.text, input.content);
    assert.equal((await engine2.getDraft(conv.id)).revision, newerDraft.revision);

    // Rechecking sub1's persisted dispatch context against now-drifted ctx2 MUST throw CONFIRMATION_REQUIRED!
    await assert.rejects(
      () => engine2.assertDispatchContext(conv.id, ctx1.revision, sub1.submissionId),
      (err: unknown) => (err as { code?: string }).code === 'CONFIRMATION_REQUIRED',
    );
    // And checking current ctx2 passes while endpoint is unchanged.
    await engine2.assertDispatchContext(conv.id, ctx2.revision);
  });

  it('includes currentRevision on ContextRevisionConflictError and bounds switch scans (M3 minors #4 & #5)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'prov-a',
      defaultModel: 'prov-a-model',
      customProviders: [
        {
          id: 'prov-a',
          name: 'Prov A',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['prov-a-model'],
          keyless: true,
        },
        {
          id: 'prov-b',
          name: 'Prov B',
          baseUrl: 'http://127.0.0.1:11435/v1',
          api: 'openai-completions',
          models: ['prov-b-model'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const backing = new MemoryStorage();
    const scanLog: Array<{ order?: string; limit: number }> = [];
    const origScan = backing.scanEntries.bind(backing);
    backing.scanEntries = async (query, limit, cursor, ctx) => {
      scanLog.push({ order: query.order, limit });
      return await origScan(query, limit, cursor, ctx);
    };

    const modelsA = buildFauxModels('prov-a', () => fauxAssistantMessage('reply-a'));
    const modelsB = buildFauxModels('prov-b', () => fauxAssistantMessage('reply-b'));
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      storage: backing,
      modelsFactory: async (p) => (p === 'prov-b' ? modelsB : modelsA),
    });
    enginesToClose.push(engine);
    await engine.start();

    const conv = await engine.createConversation({
      title: 'Bounded Switch Scan',
      providerId: 'prov-a',
      modelId: 'prov-a-model',
    });
    const ctx0 = await engine.getContext(conv.id);

    // Minor #4: stale previewModelSwitch error carries currentRevision.
    let staleErr: { code?: string; currentRevision?: string } = {};
    try {
      await engine.previewModelSwitch({
        conversationId: conv.id,
        expectedRevision: 'ctx:stale:0',
        destination: { providerId: 'prov-b', modelId: 'prov-b-model' },
      });
    } catch (err) {
      staleErr = err as { code?: string; currentRevision?: string };
    }
    assert.equal(staleErr.code, 'REVISION_CONFLICT');
    assert.equal(staleErr.currentRevision, ctx0.revision);

    // Minor #5: previewModelSwitch uses a single bounded descending scan and commitModelSwitch uses O(1) limit:1 descending scan.
    scanLog.length = 0;
    const preview = await engine.previewModelSwitch({
      conversationId: conv.id,
      expectedRevision: ctx0.revision,
      destination: { providerId: 'prov-b', modelId: 'prov-b-model' },
    });
    assert.equal(scanLog.length, 1);
    assert.equal(scanLog[0]!.order, 'descending');

    scanLog.length = 0;
    await engine.commitModelSwitch({
      conversationId: conv.id,
      expectedRevision: ctx0.revision,
      historyRevision: preview.historyRevision,
      to: preview.to,
    });
    assert.equal(scanLog.length, 1);
    assert.equal(scanLog[0]!.order, 'descending');
    assert.equal(scanLog[0]!.limit, 1);
  });

  it('enforces per-conversation skills policy and progressive skill loading in engine turns (M4A.3)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'prov-a',
      defaultModel: 'prov-a-model',
      customProviders: [
        {
          id: 'prov-a',
          name: 'Prov A',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['prov-a-model'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    // Seed an enabled skill on disk
    const skillDir = path.join(paths.skillsDir, 'disk-headroom');
    await fs.mkdir(path.join(skillDir, 'references'), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: disk-headroom',
        'description: UNIQUE_DISK_HEADROOM_CATALOG_DESC',
        '---',
        '',
        'UNIQUE_DISK_HEADROOM_BODY_TEXT',
      ].join('\n'),
      { mode: 0o600 },
    );
    await fs.writeFile(
      path.join(skillDir, 'references', 'thresholds.md'),
      'UNIQUE_THRESHOLDS_REF_TEXT',
      { mode: 0o600 },
    );

    const seenSystemPrompts: string[] = [];
    const modelsA = buildFauxModels('prov-a', (ctx) => {
      seenSystemPrompts.push(systemText(ctx));
      return fauxAssistantMessage('done');
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      storage: new MemoryStorage(),
      modelsFactory: async () => modelsA,
    });
    enginesToClose.push(engine);
    await engine.start();

    const listed = await engine.listSkills();
    const skill = listed.items.find((s) => s.name === 'disk-headroom')!;
    const enabled = await engine.setSkillEnabled({
      ref: { id: skill.id, digest: skill.digest },
      enabled: true,
      expectedRevision: skill.revision,
    });

    // Conversation 1 (skills ON): catalog only on normal send, body loaded only on explicit skill send.
    const convOn = await engine.createConversation({
      title: 'Skills On',
      providerId: 'prov-a',
      modelId: 'prov-a-model',
    });
    const ctxOn = await engine.getContext(convOn.id);

    const waitCompleted = (convId: string) =>
      new Promise<void>((resolve, reject) => {
        const unsub = engine.subscribe((ev) => {
          if (ev.type === 'run_completed' && ev.conversationId === convId) {
            unsub();
            resolve();
          } else if (ev.type === 'run_failed' && ev.conversationId === convId) {
            unsub();
            reject(new Error(ev.error));
          }
        });
      });

    const p1 = waitCompleted(convOn.id);
    await engine.admitSend({
      conversationId: convOn.id,
      content: 'hello',
      requestId: 'req-cat-only',
      contextRevision: ctxOn.revision,
    });
    await p1;
    assert.ok(seenSystemPrompts[0]!.includes('UNIQUE_DISK_HEADROOM_CATALOG_DESC'));
    assert.equal(seenSystemPrompts[0]!.includes('UNIQUE_DISK_HEADROOM_BODY_TEXT'), false);
    assert.equal(seenSystemPrompts[0]!.includes('UNIQUE_THRESHOLDS_REF_TEXT'), false);

    // Explicit skill send loads body (still not unrequested reference)
    const p2 = waitCompleted(convOn.id);
    await engine.admitSend({
      conversationId: convOn.id,
      content: 'check /var',
      requestId: 'req-explicit-skill',
      contextRevision: ctxOn.revision,
      skill: { id: enabled.id, digest: enabled.digest },
    });
    await p2;
    assert.ok(seenSystemPrompts[1]!.includes('UNIQUE_DISK_HEADROOM_BODY_TEXT'));
    assert.equal(seenSystemPrompts[1]!.includes('UNIQUE_THRESHOLDS_REF_TEXT'), false);

    // Conversation 2 (skills OFF): receives NO catalog description and rejects explicit skill send
    const convOff = await engine.createConversation({
      title: 'Skills Off',
      providerId: 'prov-a',
      modelId: 'prov-a-model',
    });
    const ctxOff0 = await engine.getContext(convOff.id);
    const ctxOff = await engine.updateContext({
      conversationId: convOff.id,
      expectedRevision: ctxOff0.revision,
      skills: false,
    });

    await assert.rejects(
      () =>
        engine.admitSend({
          conversationId: convOff.id,
          content: 'try skill when off',
          requestId: 'req-off-skill',
          contextRevision: ctxOff.revision,
          skill: { id: enabled.id, digest: enabled.digest },
        }),
      /SKILL_NOT_APPROVED|disabled/i,
    );

    const p3 = waitCompleted(convOff.id);
    await engine.admitSend({
      conversationId: convOff.id,
      content: 'normal question',
      requestId: 'req-off-normal',
      contextRevision: ctxOff.revision,
    });
    await p3;
    assert.equal(seenSystemPrompts[2]!.includes('UNIQUE_DISK_HEADROOM_CATALOG_DESC'), false);
    assert.equal(seenSystemPrompts[2]!.includes('UNIQUE_DISK_HEADROOM_BODY_TEXT'), false);
  });

  it('emits context_updated on skill catalog change, cleans up turn state, isolates consecutive turns, and filters non-diagnostic auto-offers (Review #5, #10, #11, #13)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'prov-a',
      defaultModel: 'prov-a-model',
      customProviders: [
        {
          id: 'prov-a',
          name: 'Prov A',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['prov-a-model'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const skillDir = path.join(paths.skillsDir, 'disk-headroom');
    await fs.mkdir(skillDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: disk-headroom\ndescription: Disk check.\n---\n\nONLY_WHEN_EXPLICITLY_SELECTED\n',
      { mode: 0o600 },
    );

    const seenPrompts: string[] = [];
    let turnNum = 0;
    const targetFile = path.join(paths.dataDir, 'mutated.txt');
    const modelsA = buildFauxModels('prov-a', (ctx) => {
      const latestSys = ctx.messages.filter((m) => m.role === 'system').at(-1);
      const latestText = latestSys
        ? [
            typeof latestSys.content === 'string' ? latestSys.content : '',
            ...(latestSys.sections ? Object.values(latestSys.sections) : []),
          ].join('\n')
        : '';
      seenPrompts.push(latestText);
      turnNum += 1;
      // On turn 3, invoke file_write (mutating, non-diagnostic) -> must NOT auto-offer a skill!
      if (turnNum === 3) {
        return fauxAssistantMessage([
          fauxToolCall('file_write', { path: targetFile, content: 'hello' }),
        ]);
      }
      return fauxAssistantMessage('done');
    });

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      storage: new MemoryStorage(),
      modelsFactory: async () => modelsA,
    });
    enginesToClose.push(engine);
    await engine.start();

    const conv = await engine.createConversation({
      title: 'Review fixes test',
      providerId: 'prov-a',
      modelId: 'prov-a-model',
    });
    const ctx0 = await engine.getContext(conv.id);

    const contextUpdatedEvents: string[] = [];
    const skillOffers: string[] = [];
    const unsub = engine.subscribe((ev) => {
      if (ev.type === 'context_updated' && ev.conversationId === conv.id) {
        contextUpdatedEvents.push(ev.context.revision);
      }
      if (ev.type === 'skill_offer') {
        skillOffers.push(ev.submissionId);
      }
    });

    // Review #11: enabling a skill must emit context_updated for skills-enabled conversations
    const [skill] = (await engine.listSkills()).items;
    const enabled = await engine.setSkillEnabled({
      ref: { id: skill!.id, digest: skill!.digest },
      enabled: true,
      expectedRevision: skill!.revision,
    });
    assert.ok(contextUpdatedEvents.length >= 1, 'Expected context_updated event on skill enable');
    const ctxAfterEnable = await engine.getContext(conv.id);
    assert.notEqual(ctxAfterEnable.revision, ctx0.revision);
    assert.equal(contextUpdatedEvents.at(-1), ctxAfterEnable.revision);

    const waitCompleted = (subId: string) =>
      new Promise<void>((resolve, reject) => {
        const u = engine.subscribe((ev) => {
          if (ev.type === 'run_completed' && ev.submissionId === subId) {
            u();
            resolve();
          } else if (ev.type === 'run_failed' && ev.submissionId === subId) {
            u();
            reject(new Error(ev.error));
          }
        });
      });

    // Turn 1: explicit skill selected
    const sub1 = await engine.admitSend({
      conversationId: conv.id,
      content: 'turn 1 with skill',
      requestId: 'req-t1',
      contextRevision: ctxAfterEnable.revision,
      skill: { id: enabled.id, digest: enabled.digest },
    });
    await waitCompleted(sub1.submissionId);
    assert.ok(seenPrompts[0]!.includes('ONLY_WHEN_EXPLICITLY_SELECTED'));

    // Review #10: turn state cleared on completion
    assert.equal(engine.getSkillContext().getTurnBinding(sub1.submissionId), undefined);

    // Review #5: Turn 2 without skill must NOT inherit Turn 1's selectedSkill!
    const sub2 = await engine.admitSend({
      conversationId: conv.id,
      content: 'turn 2 without skill',
      requestId: 'req-t2',
      contextRevision: ctxAfterEnable.revision,
    });
    await waitCompleted(sub2.submissionId);
    assert.equal(seenPrompts[1]!.includes('ONLY_WHEN_EXPLICITLY_SELECTED'), false);

    // Review #13: Turn 3 runs mutating file_write -> must NOT auto-offer a skill!
    const sub3 = await engine.admitSend({
      conversationId: conv.id,
      content: 'write a file',
      requestId: 'req-t3',
      contextRevision: ctxAfterEnable.revision,
    });
    await waitCompleted(sub3.submissionId);
    assert.equal(skillOffers.includes(sub3.submissionId), false);

    unsub();
  });
});
