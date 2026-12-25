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
  type RuntimePaths,
} from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { createTildeEngine, type TildeEngine } from './engine.js';
import { RevisionConflictError } from './preferences.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-pref-box',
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-pref-test-'));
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

function waitForEvent<T extends { type: string }>(
  engine: TildeEngine,
  predicate: (event: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error('Timed out waiting for engine event'));
    }, timeoutMs);
    const unsub = engine.subscribe((ev) => {
      if (predicate(ev as unknown as T)) {
        clearTimeout(timer);
        unsub();
        resolve(ev as unknown as T);
      }
    });
  });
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

describe('Conversation preferences and filtered history', () => {
  it('renaming before first send and concurrent archive survive reindex', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-pref', defaultModel: 'faux-pref-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    let releaseRunning!: () => void;
    let runningStarted!: () => void;
    const runningStartedP = new Promise<void>((resolve) => {
      runningStarted = resolve;
    });
    const runningGateP = new Promise<void>((resolve) => {
      releaseRunning = resolve;
    });

    const models = buildModels('faux-pref', async (ctx) => {
      const last = ctx.messages.at(-1);
      const text =
        last && last.role === 'user' && typeof last.content === 'string'
          ? last.content
          : '';
      if (text.includes('HOLD_RUNNING')) {
        runningStarted();
        await runningGateP;
        return fauxAssistantMessage('held done');
      }
      return fauxAssistantMessage(`reply: ${text}`);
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

    // Create four conversations representing the 4 default order buckets.
    const recentConv = await engine.createConversation();
    const pinnedConv = await engine.createConversation();
    const runningConv = await engine.createConversation();
    const attentionConv = await engine.createConversation();
    const archivedConv = await engine.createConversation();

    // Trim title and reject empty/whitespace-only titles.
    const initialPage = await engine.pageConversations({ filter: 'all', limit: 20 });
    const pinnedRow0 = initialPage.items.find((c) => c.id === pinnedConv.id);
    assert.ok(pinnedRow0?.revision, 'Expected conversation row revision');

    await assert.rejects(
      () =>
        engine.updateConversation({
          conversationId: pinnedConv.id,
          expectedRevision: pinnedRow0.revision,
          patch: { title: '   ' },
        }),
      { code: 'INVALID_PREFERENCE' },
    );

    // Rename BEFORE first send, verify trim and preserved createdAt.
    const renamed = await engine.updateConversation({
      conversationId: pinnedConv.id,
      expectedRevision: pinnedRow0.revision,
      patch: { title: '  Backups  ', pinned: true },
    });
    assert.equal(renamed.title, 'Backups');
    assert.equal(renamed.createdAt, pinnedConv.createdAt);
    assert.ok(renamed.pinnedAt);
    assert.notEqual(renamed.revision, pinnedRow0.revision);

    // Stale edit using old revision fails with REVISION_CONFLICT.
    let stale: { code?: string; currentRevision?: string } = {};
    try {
      await engine.updateConversation({
        conversationId: pinnedConv.id,
        expectedRevision: pinnedRow0.revision,
        patch: { title: 'Stale Title' },
      });
    } catch (err) {
      assert.ok(err instanceof RevisionConflictError);
      stale = err;
    }
    assert.equal(stale.code, 'REVISION_CONFLICT');
    assert.equal(stale.currentRevision, renamed.revision);

    // First send MUST NOT overwrite owner's explicit title.
    const pinnedDone = waitForEvent(
      engine,
      (e: { type: string; conversationId?: string }) =>
        e.type === 'run_completed' && e.conversationId === pinnedConv.id,
    );
    await engine.sendMessage(pinnedConv.id, 'Check disk space for nightly archive');
    await pinnedDone;

    const afterFirstSend = (await engine.getConversation(pinnedConv.id)).summary;
    assert.equal(afterFirstSend.title, 'Backups');
    assert.equal(afterFirstSend.createdAt, pinnedConv.createdAt);

    // Name the other chats so we can map bucket order clearly.
    const rowById = async (id: string) => {
      const p = await engine.pageConversations({ filter: 'all', limit: 50 });
      const row = p.items.find((c) => c.id === id);
      assert.ok(row, `Expected row for ${id}`);
      return row;
    };

    await engine.updateConversation({
      conversationId: recentConv.id,
      expectedRevision: (await rowById(recentConv.id)).revision,
      patch: { title: 'Recent chat' },
    });
    await engine.updateConversation({
      conversationId: runningConv.id,
      expectedRevision: (await rowById(runningConv.id)).revision,
      patch: { title: 'Running chat' },
    });
    await engine.updateConversation({
      conversationId: attentionConv.id,
      expectedRevision: (await rowById(attentionConv.id)).revision,
      patch: { title: 'Attention chat' },
    });
    const archivedRenamed = await engine.updateConversation({
      conversationId: archivedConv.id,
      expectedRevision: (await rowById(archivedConv.id)).revision,
      patch: { title: 'Old Backup Notes' },
    });

    // Archive idle conversation.
    const archivedRow = await engine.updateConversation({
      conversationId: archivedConv.id,
      expectedRevision: archivedRenamed.revision,
      patch: { archived: true },
    });
    assert.ok(archivedRow.archivedAt);

    // Sending while archived must be rejected.
    await assert.rejects(
      () => engine.sendMessage(archivedConv.id, 'should fail while archived'),
      { code: 'CONVERSATION_ARCHIVED' },
    );

    // Put attentionConv into awaiting_plan via pending plan, and start runningConv.
    const planStore = new PlanStore(paths.runsDir);
    await planStore.create({
      conversationId: attentionConv.id,
      summary: 'Pending journal vacuum',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo ok' }],
    });
    await engine.rebuildProjections();

    // Archiving with an active pending plan must be forbidden.
    const attnRowBefore = await rowById(attentionConv.id);
    await assert.rejects(
      () =>
        engine.updateConversation({
          conversationId: attentionConv.id,
          expectedRevision: attnRowBefore.revision,
          patch: { archived: true },
        }),
      { code: 'CONVERSATION_HAS_OPEN_WORK' },
    );

    // Start runningConv and hold it active.
    const runDone = waitForEvent(
      engine,
      (e: { type: string; conversationId?: string }) =>
        e.type === 'run_completed' && e.conversationId === runningConv.id,
    );
    await engine.sendMessage(runningConv.id, 'HOLD_RUNNING');
    await runningStartedP;

    // Archiving while running must be forbidden.
    const runRowNow = await rowById(runningConv.id);
    await assert.rejects(
      () =>
        engine.updateConversation({
          conversationId: runningConv.id,
          expectedRevision: runRowNow.revision,
          patch: { archived: true },
        }),
      { code: 'CONVERSATION_HAS_OPEN_WORK' },
    );

    // Verify default order: attention, running, pinned, recent; archived excluded; one item per chat.
    const orderedPage = await engine.pageConversations({ filter: 'all', limit: 20 });
    const idToBucket = new Map<string, string>([
      [attentionConv.id, 'attention'],
      [runningConv.id, 'running'],
      [pinnedConv.id, 'pinned'],
      [recentConv.id, 'recent'],
    ]);
    const order = orderedPage.items.map((c) => idToBucket.get(c.id));
    assert.deepEqual(order, ['attention', 'running', 'pinned', 'recent']);
    assert.equal(new Set(orderedPage.items.map((c) => c.id)).size, orderedPage.items.length);
    assert.equal(
      orderedPage.items.some((c) => c.id === archivedConv.id),
      false,
      'Archived conversation must stay out of default history',
    );

    // Release running conversation so we can test reindex cleanly.
    releaseRunning();
    await runDone;

    // Reindex (reset + rebuild) must preserve explicit rename, pin, and archive!
    await engine.rebuildProjections({ batchSize: 2 });

    const afterReindexAll = await engine.pageConversations({ filter: 'all', limit: 20 });
    const reindexedPinned = afterReindexAll.items.find((c) => c.id === pinnedConv.id);
    assert.equal(reindexedPinned?.title, 'Backups');
    assert.ok(reindexedPinned?.pinnedAt);
    assert.equal(
      afterReindexAll.items.some((c) => c.id === archivedConv.id),
      false,
    );

    const afterReindexArchived = await engine.pageConversations({ filter: 'archived', limit: 20 });
    assert.equal(afterReindexArchived.items.length, 1);
    assert.equal(afterReindexArchived.items[0]?.id, archivedConv.id);
    assert.equal(afterReindexArchived.items[0]?.title, 'Old Backup Notes');
    assert.ok(afterReindexArchived.items[0]?.archivedAt);

    // Case-insensitive search across title & preview; excludes archived unless filter='archived'.
    const defaultSearch = await engine.pageConversations({ query: 'BACKUP', limit: 20 });
    assert.deepEqual(
      defaultSearch.items.map((c) => c.id),
      [pinnedConv.id],
    );
    const archivedSearch = await engine.pageConversations({
      filter: 'archived',
      query: 'backup',
      limit: 20,
    });
    assert.deepEqual(
      archivedSearch.items.map((c) => c.id),
      [archivedConv.id],
    );

    // Unpin restores normal history order; most recent pin sorts first.
    const recentRowNow = await rowById(recentConv.id);
    const pinnedRecent = await engine.updateConversation({
      conversationId: recentConv.id,
      expectedRevision: recentRowNow.revision,
      patch: { pinned: true },
    });
    await new Promise((r) => setTimeout(r, 10));
    const runningRow2 = await rowById(runningConv.id);
    await engine.updateConversation({
      conversationId: runningConv.id,
      expectedRevision: runningRow2.revision,
      patch: { pinned: true },
    });
    const pinnedList = await engine.pageConversations({ filter: 'pinned', limit: 10 });
    assert.equal(pinnedList.items[0]?.id, runningConv.id, 'Most recently pinned must sort first');
    assert.equal(pinnedList.items[1]?.id, recentConv.id);

    // Unpin recentConv -> removed from pinned filter.
    await engine.updateConversation({
      conversationId: recentConv.id,
      expectedRevision: pinnedRecent.revision,
      patch: { pinned: false },
    });
    const pinnedAfterUnpin = await engine.pageConversations({ filter: 'pinned', limit: 10 });
    assert.equal(
      pinnedAfterUnpin.items.some((c) => c.id === recentConv.id),
      false,
    );

    // Unarchive then send succeeds.
    await engine.updateConversation({
      conversationId: archivedConv.id,
      expectedRevision: archivedRow.revision,
      patch: { archived: false },
    });
    const unarchivedDone = waitForEvent(
      engine,
      (e: { type: string; conversationId?: string }) =>
        e.type === 'run_completed' && e.conversationId === archivedConv.id,
    );
    await engine.sendMessage(archivedConv.id, 'unarchived prompt');
    await unarchivedDone;

    // Partial indexing is surfaced when backfill is interrupted mid-way.
    await assert.rejects(
      () => engine.rebuildProjections({ batchSize: 1, abortAfterBatches: 1 }),
      /BACKFILL_INTERRUPTED/,
    );
    const partialPage = await engine.pageConversations({ filter: 'all', limit: 10 });
    assert.equal(partialPage.indexing, true);
    await engine.resumeProjections({ batchSize: 10 });
  });

  it('recovers crash during rename intent and serializes concurrent archive vs send', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-crash', defaultModel: 'faux-crash-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const models = buildModels('faux-crash', () => fauxAssistantMessage('ok'));

    let shouldCrashRename = false;
    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
      onAfterRenameIntentBeforeMetaCommit: () => {
        if (shouldCrashRename) {
          throw new Error('SIMULATED_CRASH_DURING_RENAME');
        }
      },
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const conv = await engine1.createConversation();
    const row0 = (await engine1.pageConversations({ filter: 'all' })).items.find(
      (c) => c.id === conv.id,
    );
    assert.ok(row0);

    shouldCrashRename = true;
    await assert.rejects(
      () =>
        engine1.updateConversation({
          conversationId: conv.id,
          expectedRevision: row0.revision,
          patch: { title: 'Recovered Title' },
        }),
      /SIMULATED_CRASH_DURING_RENAME/,
    );
    await engine1.close();

    // Restart engine: pending rename intent must reconcile cleanly into Pi metadata & survive first send!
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

    const recoveredSummary = (await engine2.getConversation(conv.id)).summary;
    assert.equal(recoveredSummary.title, 'Recovered Title');
    assert.equal(recoveredSummary.createdAt, conv.createdAt);

    // Concurrent archive + send race: at most one succeeds!
    const conv2 = await engine2.createConversation();
    const row2 = (await engine2.pageConversations({ filter: 'all' })).items.find(
      (c) => c.id === conv2.id,
    );
    assert.ok(row2);

    const [archiveRes, sendRes] = await Promise.allSettled([
      engine2.updateConversation({
        conversationId: conv2.id,
        expectedRevision: row2.revision,
        patch: { archived: true },
      }),
      engine2.sendMessage(conv2.id, 'racing message'),
    ]);

    const succeeded = [archiveRes, sendRes].filter((r) => r.status === 'fulfilled');
    const failed = [archiveRes, sendRes].filter((r) => r.status === 'rejected');
    assert.equal(succeeded.length, 1, 'Exactly one of concurrent archive/send must win');
    assert.equal(failed.length, 1, 'The losing operation must be rejected cleanly');
  });

  it('rejects invalid initial title before creating an orphaned conversation', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-title', defaultModel: 'faux-title-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => buildModels('faux-title', () => fauxAssistantMessage('ok')),
    });
    enginesToClose.push(engine);
    await engine.start();

    await assert.rejects(
      () => engine.createConversation({ title: 'x'.repeat(205) }),
      { code: 'INVALID_PREFERENCE' },
    );
    await assert.rejects(
      () => engine.createConversation({ title: 'bad\0title' }),
      { code: 'INVALID_PREFERENCE' },
    );
    const list = await engine.listConversations();
    assert.equal(list.length, 0, 'Invalid initial title must not create an orphaned conversation');
  });
});
