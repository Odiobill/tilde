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
import { createMemoryStore } from '@tilde/linux';
import {
  MAX_DRAFT_BYTES,
  resolveRuntimePaths,
  type DaemonEvent,
  type MachineProfile,
  type RuntimePaths,
} from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { DraftConflictError, InvalidDraftError } from './drafts.js';
import { createTildeEngine, type TildeEngine } from './engine.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-draft-box',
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-drafts-test-'));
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

describe('Per-conversation revisioned drafts', () => {
  it('conflict retains both versions and deletion rejects a stale save', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-draft', defaultModel: 'faux-draft-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    let inferenceRequests = 0;
    const models = buildModels('faux-draft', () => {
      inferenceRequests += 1;
      return fauxAssistantMessage('reply');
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
    engine.subscribe((ev) => events.push(ev));

    const conv = await engine.createConversation({ title: 'Storage check' });
    const contextRevision = conv.contextRevision!;
    assert.ok(contextRevision, 'Expected initial contextRevision on conversation');

    // Missing draft has a distinct initial revision.
    const initial = await engine.getDraft(conv.id);
    assert.equal(initial.draft, null);
    assert.ok(initial.revision.length > 0);

    // Terminal saves first; web attempts a concurrent save with the stale initial revision.
    const saved = await engine.saveDraft({
      conversationId: conv.id,
      expectedRevision: initial.revision,
      text: 'from terminal',
      contextRevision,
    });
    assert.equal(saved.text, 'from terminal');
    assert.notEqual(saved.revision, initial.revision);

    let loser: { code?: string; currentRevision?: string } = {};
    try {
      await engine.saveDraft({
        conversationId: conv.id,
        expectedRevision: initial.revision,
        text: 'from browser secret-draft-body',
        contextRevision,
      });
    } catch (err) {
      assert.ok(err instanceof DraftConflictError);
      loser = err;
    }
    assert.equal(loser.code, 'REVISION_CONFLICT');
    assert.equal(loser.currentRevision, saved.revision);

    // Stored version remains 'from terminal' (conflict never overwrites winner).
    const afterConflict = await engine.getDraft(conv.id);
    assert.equal(afterConflict.draft?.text, 'from terminal');

    // Draft bodies must NEVER appear in search, conversation lists, or emitted events.
    const searchHits = await engine.pageConversations({ query: 'from terminal' });
    const searchHitsForDraft = searchHits.items.length;
    assert.equal(searchHitsForDraft, 0);
    assert.equal(inferenceRequests, 0);

    const draftEvents = events.filter((e) => e.type === 'draft_updated');
    assert.ok(draftEvents.length >= 1);
    assert.equal(JSON.stringify(events).includes('from terminal'), false);

    // Discard moves to a tombstone revision distinct from the missing initial revision.
    const discarded = await engine.discardDraft({
      conversationId: conv.id,
      expectedRevision: saved.revision,
    });
    assert.deepEqual(discarded, { ok: true });

    const afterDiscard = await engine.getDraft(conv.id);
    assert.equal(afterDiscard.draft, null);
    assert.notEqual(afterDiscard.revision, initial.revision);
    assert.notEqual(afterDiscard.revision, saved.revision);

    // Both stale saved revision and missing initial revision are rejected after discard!
    await assert.rejects(
      () =>
        engine.saveDraft({
          conversationId: conv.id,
          expectedRevision: saved.revision,
          text: 'stale save after discard',
          contextRevision,
        }),
      { code: 'REVISION_CONFLICT' },
    );
    await assert.rejects(
      () =>
        engine.saveDraft({
          conversationId: conv.id,
          expectedRevision: initial.revision,
          text: 'initial rev save after discard',
          contextRevision,
        }),
      { code: 'REVISION_CONFLICT' },
    );

    // Saving with the current tombstone revision succeeds.
    const resaved = await engine.saveDraft({
      conversationId: conv.id,
      expectedRevision: afterDiscard.revision,
      text: 'fresh draft after discard',
      contextRevision,
    });
    assert.equal(resaved.text, 'fresh draft after discard');

    // Bound draft text to 1 MiB UTF-8 (matching CLI piped-input ceiling).
    const oversized = 'x'.repeat(MAX_DRAFT_BYTES + 1);
    await assert.rejects(
      () =>
        engine.saveDraft({
          conversationId: conv.id,
          expectedRevision: resaved.revision,
          text: oversized,
          contextRevision,
        }),
      (err: unknown) => err instanceof InvalidDraftError && err.code === 'INVALID_DRAFT',
    );
  });
});
