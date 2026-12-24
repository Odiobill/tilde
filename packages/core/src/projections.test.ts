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
  DEFAULT_CONVERSATIONS_PAGE_LIMIT,
  MAX_PAGE_ENVELOPE_BYTES,
  resolveRuntimePaths,
  type MachineProfile,
  type RuntimePaths,
} from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { createOpaqueTokenCodec } from './content.js';
import { createTildeEngine, type TildeEngine } from './engine.js';
import { createWorkspaceProjector } from './projections.js';
import { openWorkspace } from './workspace.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-proj-box',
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-projections-test-'));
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

describe('WorkspaceProjector and bounded workspace pages', () => {
  it('same timestamps and live updates survive snapshot races', async () => {
    const { paths } = await makeTestEnv();
    const workspace = openWorkspace(paths);
    const codec = createOpaqueTokenCodec('epoch-proj-1');
    const projector = createWorkspaceProjector(workspace, codec);

    const expectedCount = 55;
    const sameTs = '2026-12-20T12:00:00.000Z';
    let oversizedFrames = 0;

    // Seed 55 conversations with identical timestamps to verify deterministic ID tie-breaking.
    for (let i = 1; i <= expectedCount; i += 1) {
      projector.upsertConversation(
        {
          id: String(i),
          title: `Thread #${i}`,
          status: i <= 3 ? 'awaiting_plan' : i <= 5 ? 'running' : 'idle',
          createdAt: sameTs,
          updatedAt: sameTs,
          lastMessagePreview: `Preview ${i}`,
        },
        [],
      );
    }

    const first = projector.pageConversations(
      { filter: 'all' },
      { epoch: 'epoch-proj-1', sequence: 10 },
    );
    assert.equal(first.items.length, DEFAULT_CONVERSATIONS_PAGE_LIMIT);
    assert.equal(first.items.length, 40);
    if (Buffer.byteLength(JSON.stringify(first), 'utf8') > MAX_PAGE_ENVELOPE_BYTES) {
      oversizedFrames += 1;
    }
    assert.ok(first.later, 'Expected next page cursor for remaining 15 conversations');

    const second = projector.pageConversations(
      { filter: 'all', cursor: first.later },
      { epoch: 'epoch-proj-1', sequence: 10 },
    );
    if (Buffer.byteLength(JSON.stringify(second), 'utf8') > MAX_PAGE_ENVELOPE_BYTES) {
      oversizedFrames += 1;
    }
    assert.equal(second.items.length, 15);
    assert.equal(second.later, undefined);

    const allIds = [...first.items, ...second.items].map((c) => c.id);
    assert.equal(allIds.length, expectedCount);
    assert.equal(new Set(allIds).size, expectedCount);

    // Filter checks: attention vs active.
    const attentionPage = projector.pageConversations(
      { filter: 'attention' },
      { epoch: 'epoch-proj-1', sequence: 10 },
    );
    assert.equal(attentionPage.items.length, 3);

    const activePage = projector.pageConversations(
      { filter: 'active' },
      { epoch: 'epoch-proj-1', sequence: 10 },
    );
    assert.equal(activePage.items.length, 5);

    // Unrelated live update does NOT invalidate active pagination cursor (keyset pagination continues).
    projector.upsertConversation(
      {
        id: '1',
        title: 'Thread #1 updated',
        status: 'idle',
        createdAt: sameTs,
        updatedAt: '2026-12-20T12:05:00.000Z',
        lastMessagePreview: 'Updated preview',
      },
      [],
    );
    const secondAfterLiveUpdate = projector.pageConversations(
      { filter: 'all', cursor: first.later },
      { epoch: 'epoch-proj-1', sequence: 11 },
    );
    assert.ok(secondAfterLiveUpdate.items.length > 0);

    // Rebuilding projections resets generation and invalidates old cursor with STALE_CURSOR.
    await projector.backfill(async () => ({ items: [] }), { reset: true });
    assert.throws(
      () =>
        projector.pageConversations(
          { filter: 'all', cursor: first.later },
          { epoch: 'epoch-proj-1', sequence: 12 },
        ),
      { code: 'STALE_CURSOR' },
    );

    workspace.close();

    // Resumable backfill after simulated crash converges to clean projection without executing work.
    const { paths: backfillPaths } = await makeTestEnv();
    const config = createConfigStore(backfillPaths);
    await config.update({ defaultProvider: 'faux-bf', defaultModel: 'faux-bf-model' });
    const auth = createAuthManager({ paths: backfillPaths, config });
    const memory = createMemoryStore(backfillPaths.memoryPath);

    let providerCalls = 0;
    const models = buildModels('faux-bf', () => {
      providerCalls += 1;
      return fauxAssistantMessage('ok');
    });

    const engine = await createTildeEngine({
      paths: backfillPaths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine);
    await engine.start();

    const createdConvs = [];
    for (let i = 1; i <= 5; i += 1) {
      createdConvs.push(await engine.createConversation({ title: `Backfill Chat ${i}` }));
    }
    const planStore = new PlanStore(backfillPaths.runsDir);
    await planStore.create({
      conversationId: createdConvs[0]!.id,
      summary: 'Pending check for attention filter',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo check' }],
    });

    const callsBeforeRebuild = providerCalls;

    // Simulate interrupted backfill after 1 batch of size 2, then resume.
    await assert.rejects(
      () =>
        engine.rebuildProjections({
          batchSize: 2,
          abortAfterBatches: 1,
        }),
      /BACKFILL_INTERRUPTED/,
    );
    const midPage = await engine.pageConversations({ filter: 'all' });
    assert.equal(midPage.indexing, true);

    await engine.resumeProjections({ batchSize: 2 });
    const afterResume = (await engine.pageConversations({ filter: 'all', limit: 100 })).items;

    await engine.rebuildProjections({ batchSize: 10 });
    const cleanProjection = (await engine.pageConversations({ filter: 'all', limit: 100 })).items;

    assert.deepEqual(afterResume, cleanProjection);
    assert.equal(providerCalls, callsBeforeRebuild, 'Rebuilding projections must never execute model work');

    const attentionTasks = await engine.pageTasks({ filter: 'attention' });
    assert.equal(attentionTasks.items.length, 1);
    assert.equal(attentionTasks.items[0]?.state, 'approval_needed');
    assert.equal(oversizedFrames, 0);
  });

  it('clears stale approval_needed rows in task_projections when a plan settles while another plan is pending', async () => {
    const { paths } = await makeTestEnv();
    const workspace = openWorkspace(paths);
    const codec = createOpaqueTokenCodec('epoch-plan-clear');
    const projector = createWorkspaceProjector(workspace, codec);

    const summary = {
      id: '2',
      title: 'Multi-plan chat',
      status: 'awaiting_plan' as const,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:01:00.000Z',
    };
    const plan1 = {
      planId: 'plan-1',
      conversationId: '2',
      summary: 'First plan',
      requiresRoot: false,
      status: 'pending' as const,
      createdAt: '2026-12-20T10:00:10.000Z',
      updatedAt: '2026-12-20T10:00:10.000Z',
      steps: [{ kind: 'shell' as const, command: 'echo 1' }],
    };
    const plan2 = {
      planId: 'plan-2',
      conversationId: '2',
      summary: 'Second plan',
      requiresRoot: false,
      status: 'pending' as const,
      createdAt: '2026-12-20T10:00:20.000Z',
      updatedAt: '2026-12-20T10:00:20.000Z',
      steps: [{ kind: 'shell' as const, command: 'echo 2' }],
    };

    projector.upsertConversation(summary, [plan1]);
    assert.equal(
      projector.pageTasks({ filter: 'attention' }, { epoch: 'epoch-plan-clear', sequence: 1 }).items
        .length,
      1,
    );

    // Now plan1 settles (completed) while plan2 is pending -> attention must show ONLY plan2!
    const settledPlan1 = { ...plan1, status: 'completed' as const, updatedAt: '2026-12-20T10:00:30.000Z' };
    projector.upsertConversation(summary, [settledPlan1, plan2]);
    const attAfterPlan1 = projector.pageTasks(
      { filter: 'attention' },
      { epoch: 'epoch-plan-clear', sequence: 2 },
    );
    assert.equal(attAfterPlan1.items.length, 1);
    assert.equal(attAfterPlan1.items[0]?.activePlanId, 'plan-2');

    // Now plan2 also settles -> attention must be completely empty!
    const settledPlan2 = { ...plan2, status: 'completed' as const, updatedAt: '2026-12-20T10:00:40.000Z' };
    projector.upsertConversation({ ...summary, status: 'idle' }, [settledPlan1, settledPlan2]);
    const attAfterAll = projector.pageTasks(
      { filter: 'attention' },
      { epoch: 'epoch-plan-clear', sequence: 3 },
    );
    assert.equal(attAfterAll.items.length, 0);

    workspace.close();
  });
});
