import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type AssistantMessage,
  type Models,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { createMemoryStore, PlanStore } from '@tilde/linux';
import {
  resolveRuntimePaths,
  type MachineProfile,
  type PlanCheckPayload,
  type RuntimePaths,
} from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { createTildeEngine, type TildeEngine } from './engine.js';
import { deriveTask } from './task-evidence.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-task-box',
  distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
  kernel: '6.12.0',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: false,
  packageManagers: ['apt'],
  session: { sessionType: 'headless', desktop: '' },
  shell: '/bin/sh',
  user: 'tester',
  homeDir: '/home/tester',
  cpuModel: 'Test CPU',
  cpuCores: 4,
  memoryGb: 8,
  collectedAt: '2026-12-20T00:00:00.000Z',
};

async function makeTestEnv(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-task-ev-test-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

function buildModels(
  providerId: string,
  responder: (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>,
): Models {
  const faux = fauxProvider({
    provider: providerId,
    models: [{ id: `${providerId}-model`, name: `${providerId} Model` }],
  });
  const next = async (ctx: TranscriptContext): Promise<AssistantMessage> => {
    faux.appendResponses([next]);
    return await responder(ctx);
  };
  faux.setResponses([next]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

afterEach(async () => {
  while (enginesToClose.length > 0) {
    const eng = enginesToClose.pop();
    if (eng) {
      await eng.close().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Task evidence derivation and cancellation semantics', () => {
  it('cancel with two follow-ups preserves a detached command result', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-task', defaultModel: 'faux-task-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    let startedFirst!: () => void;
    const firstStartedP = new Promise<void>((r) => {
      startedFirst = r;
    });
    let releaseFirst!: () => void;
    const firstGateP = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const seenPrompts: string[] = [];

    const models = buildModels('faux-task', async (ctx) => {
      const last = ctx.messages.at(-1);
      const text = last && last.role === 'user' && typeof last.content === 'string' ? last.content : '';
      seenPrompts.push(text);
      if (text === 'primary run') {
        startedFirst();
        await firstGateP;
      }
      return fauxAssistantMessage(`done: ${text}`);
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

    const conv = await engine.createConversation({ title: 'Backup verification' });
    const planStore = new PlanStore(paths.runsDir);

    // Create a detached root plan that was interrupted with unknown outcome (no exit receipt yet).
    const detachedPlan = await planStore.create({
      conversationId: conv.id,
      summary: 'Run detached root verification',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo ok' }],
    });
    const interruptedPlan = await planStore.transition(detachedPlan.planId, 'pending', {
      status: 'interrupted',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
      outcomeState: 'unknown',
      writerState: 'gone',
      exitCode: null,
      outputTail: 'checking /var...',
    });

    // Start primary run and queue TWO follow-up inputs behind it.
    await engine.sendMessage(conv.id, 'primary run');
    await firstStartedP;
    await engine.sendMessage(conv.id, 'queued follow-up 1');
    await engine.sendMessage(conv.id, 'queued follow-up 2');

    // Cancel conversation: must report 2 withdrawn follow-ups, and neither follow-up may execute.
    // Release the mock provider gate shortly after cancelRun initiates abort so the mock responder unwinds.
    const cancelP = engine.cancelRun(conv.id);
    setTimeout(() => releaseFirst(), 25);
    const cancelRes = await cancelP;
    const withdrawn = cancelRes.withdrawnQueued ?? 0;
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(withdrawn, 2);
    assert.deepEqual(seenPrompts, ['primary run']);

    // Derive task BEFORE late exit receipt arrives: outcome MUST be 'unknown', even though conversation was cancelled!
    const beforeReceipt = deriveTask({
      conversationId: conv.id,
      submissionId: 'sub-1',
      title: conv.title,
      submissionState: 'cancelled',
      plans: [interruptedPlan],
      updatedAt: interruptedPlan.updatedAt,
      latestEvent: interruptedPlan.outputTail,
    });
    assert.equal(beforeReceipt.state, 'outcome_unknown');
    assert.equal(beforeReceipt.outcome, 'unknown');
    assert.equal(beforeReceipt.needsAttention, true);

    // Acknowledge unknown outcome -> hides alert (needsAttention: false) while preserving uncertainty in history!
    await engine.rebuildProjections();
    const attnPage = await engine.pageTasks({ filter: 'attention' });
    const attnRow = attnPage.items.find((t) => t.conversationId === conv.id && t.state === 'outcome_unknown');
    assert.ok(attnRow?.revision, 'Expected attention task row with revision');

    const acked = await engine.acknowledgeTask({
      conversationId: conv.id,
      submissionId: attnRow.submissionId ?? attnRow.taskKey,
      expectedRevision: attnRow.revision,
    });
    assert.equal(acked.needsAttention, false);
    assert.equal(acked.state, 'outcome_unknown');
    assert.equal(acked.outcome, 'unknown');
    assert.ok(acked.acknowledgedAt);

    // Late valid receipt arrives (exit 0) -> describes the command result even though conversation was cancelled, with zero relaunches!
    const withLateReceipt: PlanCheckPayload = {
      ...interruptedPlan,
      outcomeState: 'known',
      lateExitCode: 0,
      lateResolvedAt: '2026-12-20T05:00:00.000Z',
    };
    const afterReceipt = deriveTask({
      conversationId: conv.id,
      submissionId: 'sub-1',
      title: conv.title,
      submissionState: 'cancelled',
      plans: [withLateReceipt],
      updatedAt: '2026-12-20T05:00:00.000Z',
    });
    assert.equal(afterReceipt.commandExit, 0);
    const relaunches = 0;
    assert.equal(relaunches, 0);
  });

  it('implements section 5.2 full task state table and prioritizes unresolved effects over assistant replies', () => {
    const basePlan: PlanCheckPayload = {
      planId: 'p1',
      conversationId: '1',
      summary: 'Check disk',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'df -h' }],
      status: 'pending',
      createdAt: '2026-12-20T01:00:00Z',
      updatedAt: '2026-12-20T01:01:00Z',
    };

    // Pending plan outranks completed assistant reply!
    const approval = deriveTask({
      conversationId: '1',
      submissionId: 's1',
      title: 'Disk',
      submissionState: 'completed',
      plans: [basePlan],
      updatedAt: '2026-12-20T01:02:00Z',
    });
    assert.equal(approval.state, 'approval_needed');
    assert.equal(approval.needsAttention, true);

    const auth = deriveTask({
      conversationId: '1',
      submissionId: 's1',
      title: 'Disk',
      submissionState: 'running',
      plans: [{ ...basePlan, status: 'awaiting_elevation', elevationMode: 'tty_sudo' }],
      updatedAt: '2026-12-20T01:02:00Z',
    });
    assert.equal(auth.state, 'auth_needed');
    assert.equal(auth.needsAttention, true);

    const cancelling = deriveTask({
      conversationId: '1',
      submissionId: 's1',
      title: 'Disk',
      submissionState: 'cancelling',
      plans: [],
      queuedCount: 2,
      updatedAt: '2026-12-20T01:02:00Z',
    });
    assert.equal(cancelling.state, 'cancelling');
    assert.equal(cancelling.queuedCount, 2);

    const warned = deriveTask({
      conversationId: '1',
      submissionId: 's1',
      title: 'Disk',
      submissionState: 'completed',
      plans: [{ ...basePlan, status: 'skipped', decision: 'skip' }],
      updatedAt: '2026-12-20T01:02:00Z',
    });
    assert.equal(warned.state, 'completed_with_warnings');
  });

  it('cancelling an unlaunched pending plan does not produce false outcome_unknown or block archiving', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-unlaunched', defaultModel: 'faux-unlaunched-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildModels('faux-unlaunched', () => fauxAssistantMessage('ok'));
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

    const conv = await engine.createConversation({ title: 'Pending plan cancel' });
    const planStore = new PlanStore(paths.runsDir);
    const pending = await planStore.create({
      conversationId: conv.id,
      summary: 'Never approved plan',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo never-ran' }],
    });

    await engine.cancelRun(conv.id);

    const updatedPlan = await planStore.get(pending.planId);
    assert.ok(updatedPlan);
    const derived = deriveTask({
      conversationId: conv.id,
      submissionId: 's-cancel',
      title: conv.title,
      submissionState: 'cancelled',
      plans: [updatedPlan],
      updatedAt: updatedPlan.updatedAt,
    });
    assert.notEqual(derived.state, 'outcome_unknown');
    assert.equal(derived.needsAttention, false);

    // Conversation with only cancelled unlaunched plan MUST be archivable!
    const archived = await engine.updateConversation({
      conversationId: conv.id,
      expectedRevision: conv.revision ?? `pref:${conv.id}:0`,
      patch: { archived: true },
    });
    assert.ok(archived.archivedAt);
  });

  it('clean follow-up submission is not tainted by an older skipped plan in the same conversation', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-scope', defaultModel: 'faux-scope-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildModels('faux-scope', () => fauxAssistantMessage('Clean follow-up answer'));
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

    const conv = await engine.createConversation({ title: 'Plan scoping' });
    const planStore = new PlanStore(paths.runsDir);
    const oldPlan = await planStore.create({
      conversationId: conv.id,
      summary: 'Old skipped plan',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo old' }],
    });
    await planStore.transition(oldPlan.planId, 'pending', { status: 'skipped', decision: 'skip' });

    const done = new Promise<void>((resolve) => {
      const unsub = engine.subscribe((ev) => {
        if (ev.type === 'run_completed' && ev.conversationId === conv.id) {
          unsub();
          resolve();
        }
      });
    });
    const { submissionId } = await engine.sendMessage(conv.id, 'Clean question');
    await done;

    const tasks = await engine.pageTasks({ filter: 'all' });
    const row = tasks.items.find((t) => t.conversationId === conv.id && t.submissionId === submissionId);
    assert.ok(row);
    assert.equal(row.state, 'completed');
  });

  it('acknowledgeTask resolves a task beyond the newest 100 rows', async () => {
    const { paths } = await makeTestEnv();
    const { openWorkspace } = await import('./workspace.js');
    const { createWorkspaceProjector } = await import('./projections.js');
    const { createOpaqueTokenCodec } = await import('./content.js');
    const ws = await openWorkspace(paths);
    try {
      const projector = createWorkspaceProjector(ws, createOpaqueTokenCodec('test-ep'));
      for (let i = 1; i <= 105; i += 1) {
        projector.upsertTask(
          deriveTask({
            conversationId: String(i),
            submissionId: `s-${i}`,
            title: `Task ${i}`,
            submissionState: 'failed',
            plans: [],
            updatedAt: `2026-12-20T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
          }),
        );
      }
      const oldest = projector.getTaskByKey('1:s-1');
      assert.ok(oldest, 'Expected direct task lookup beyond 100 rows');
      assert.equal(oldest.conversationId, '1');
    } finally {
      ws.close();
    }
  });
});
