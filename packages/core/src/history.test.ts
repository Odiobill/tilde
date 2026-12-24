import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Models,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { createMemoryStore, PlanStore } from '@tilde/linux';
import {
  DEFAULT_MAX_LINE_BYTES,
  MAX_CONTENT_CHUNK_BYTES,
  MAX_PAGE_ENVELOPE_BYTES,
  resolveRuntimePaths,
  type DaemonEvent,
  type MachineProfile,
  type RuntimePaths,
} from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { readUtf8Chunk } from './content.js';
import { createTildeEngine, type TildeEngine } from './engine.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-history-box',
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-history-test-'));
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
    tokenSize: { min: 1024 * 1024, max: 2 * 1024 * 1024 },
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

function waitForRunCompleted(engine: TildeEngine, conversationId: string): Promise<DaemonEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for run_completed on ${conversationId}`));
    }, 15_000);
    const unsub = engine.subscribe((event) => {
      if (event.type === 'run_completed' && event.conversationId === conversationId) {
        clearTimeout(timer);
        unsub();
        resolve(event);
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

describe('History paging and content chunking', () => {
  it('reassembles split tools and UTF-8 beyond the legacy frame', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'faux-hist',
      defaultModel: 'faux-hist-model',
    });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    // Build an original payload > 16 MiB with multibyte UTF-8 emoji and control characters.
    const repeatUnit = '🚀αβγ\x00\x07\n"\\line-payload-1234567890-';
    const unitBytes = Buffer.byteLength(repeatUnit, 'utf8');
    const repeatCount = Math.ceil((DEFAULT_MAX_LINE_BYTES + 256 * 1024) / unitBytes);
    const original = repeatUnit.repeat(repeatCount);
    assert.ok(Buffer.byteLength(original, 'utf8') > DEFAULT_MAX_LINE_BYTES);

    let turnCounter = 0;
    const models = buildModels('faux-hist', (ctx) => {
      const last = ctx.messages[ctx.messages.length - 1];
      const prompt =
        last?.role === 'user' && typeof last.content === 'string' ? last.content : '';
      if (prompt === 'giant-message') {
        return fauxAssistantMessage(original);
      }
      if (prompt.startsWith('tool-turn-') && last?.role === 'user') {
        return fauxAssistantMessage(
          fauxToolCall('memory_read', {}),
          { stopReason: 'toolUse' },
        );
      }
      turnCounter += 1;
      return fauxAssistantMessage(`answer-${turnCounter}:${prompt || 'post-tool'}`);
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

    const conv = await engine.createConversation({ title: 'Large History' });

    // Create 30 turns (60 messages total, including tool turns and one >16 MiB message).
    for (let i = 1; i <= 29; i += 1) {
      const done = waitForRunCompleted(engine, conv.id);
      const prompt = i % 10 === 0 ? `tool-turn-${i}` : `prompt-${i}`;
      await engine.sendMessage(conv.id, prompt);
      await done;
    }
    const giantDone = waitForRunCompleted(engine, conv.id);
    await engine.sendMessage(conv.id, 'giant-message');
    await giantDone;

    // 1. First page defaults to 50 items, fits within 512 KiB escaped JSON envelope.
    const first = await engine.pageMessages({ conversationId: conv.id });
    assert.equal(first.items.length, 50);
    const envelope = { jsonrpc: '2.0', id: 'req-page-1', result: first };
    assert.ok(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= MAX_PAGE_ENVELOPE_BYTES);
    assert.ok(first.earlier, 'Expected earlier cursor for remaining 10 messages');

    // 2. Walk to earliest page and verify zero duplicate activities or messages.
    const second = await engine.pageMessages({
      conversationId: conv.id,
      cursor: first.earlier,
    });
    const allItems = [...second.items, ...first.items];
    assert.equal(allItems.length, 60);
    const seenMsgIds = new Set(allItems.map((m) => m.id));
    assert.equal(seenMsgIds.size, 60);

    const activityIds: string[] = [];
    for (const msg of allItems) {
      for (const act of msg.activities ?? []) {
        activityIds.push(act.id);
      }
    }
    const duplicateActivities = activityIds.length - new Set(activityIds).size;
    assert.equal(duplicateActivities, 0);
    assert.ok(activityIds.length >= 2, 'Expected stitched tool activities across history');

    // 3. Read back the >16 MiB message via content.read in <=64 KiB UTF-8-aligned chunks.
    const giantMsg = first.items[first.items.length - 1]!;
    assert.ok(giantMsg.contentRef, 'Expected oversized message to carry contentRef');

    let offset = 0;
    const parts: string[] = [];
    let chunk = await engine.readContent({
      conversationId: conv.id,
      ref: giantMsg.contentRef.ref,
      offset,
      limit: MAX_CONTENT_CHUNK_BYTES,
    });
    assert.ok(Buffer.byteLength(chunk.text, 'utf8') <= MAX_CONTENT_CHUNK_BYTES);
    parts.push(chunk.text);
    offset = chunk.nextOffset;
    while (!chunk.eof) {
      chunk = await engine.readContent({
        conversationId: conv.id,
        ref: giantMsg.contentRef.ref,
        offset,
        limit: MAX_CONTENT_CHUNK_BYTES,
      });
      assert.ok(Buffer.byteLength(chunk.text, 'utf8') <= MAX_CONTENT_CHUNK_BYTES);
      parts.push(chunk.text);
      offset = chunk.nextOffset;
    }
    const reassembled = parts.join('');
    assert.equal(reassembled, original);

    // 4. Rejects filesystem path as content ref and invalid UTF-8 mid-character offset.
    await assert.rejects(
      () =>
        engine.readContent({
          conversationId: conv.id,
          ref: '/etc/passwd',
          offset: 0,
          limit: 1024,
        }),
      { code: 'INVALID_CONTENT_REF' },
    );
    await assert.rejects(
      () =>
        engine.readContent({
          conversationId: conv.id,
          ref: giantMsg.contentRef!.ref,
          offset: 1, // mid-byte inside leading 4-byte 🚀 emoji!
          limit: 1024,
        }),
      { code: 'INVALID_OFFSET' },
    );

    // 5. Rejects cursor bound to a different conversation with STALE_CURSOR.
    const otherConv = await engine.createConversation({ title: 'Other' });
    await assert.rejects(
      () =>
        engine.pageMessages({
          conversationId: otherConv.id,
          cursor: first.earlier,
        }),
      { code: 'STALE_CURSOR' },
    );
  });

  it('externalizes oversized plan steps in plans.page while keeping frozen steps intact', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => buildModels('p', () => fauxAssistantMessage('ok')),
    });
    enginesToClose.push(engine);
    await engine.start();

    const planStore = new PlanStore(paths.runsDir);
    const hugeStepContent = 'X🚀\n'.repeat(40_000);
    const created = await planStore.create({
      conversationId: '1',
      summary: 'Write large config file',
      requiresRoot: false,
      steps: [
        { kind: 'write_file', path: '/tmp/synthetic-large.conf', content: hugeStepContent },
      ],
    });

    const page = await engine.pagePlans({ conversationId: '1' });
    assert.equal(page.items.length, 1);
    const row = page.items[0]!;
    assert.equal(row.planId, created.planId);
    const step0 = row.steps[0];
    assert.ok(step0 && step0.kind === 'write_file' && step0.contentRef, 'Expected oversized plan step content externalized');
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= MAX_PAGE_ENVELOPE_BYTES);

    // Reassemble the complete step content via content.read.
    const parts: string[] = [];
    let offset = 0;
    while (true) {
      const res = await engine.readContent({
        conversationId: '1',
        ref: step0.contentRef.ref,
        offset,
        limit: MAX_CONTENT_CHUNK_BYTES,
      });
      parts.push(res.text);
      offset = res.nextOffset;
      if (res.eof) break;
    }
    assert.equal(parts.join(''), hugeStepContent);
  });

  it('readUtf8Chunk handles multibyte boundaries and control chars cleanly', () => {
    const sample = Buffer.from('a🚀b\x00c€d', 'utf8');
    // Slice limit 3 starting at offset 0: 'a' (1) + '🚀' (4) -> must stop at 1, not split '🚀'.
    const c1 = readUtf8Chunk(sample, 0, 3);
    assert.equal(c1.text, 'a');
    assert.equal(c1.nextOffset, 1);
    assert.equal(c1.eof, false);

    // Slice starting at '🚀' with limit 4 -> gets '🚀'.
    const c2 = readUtf8Chunk(sample, 1, 4);
    assert.equal(c2.text, '🚀');
    assert.equal(c2.nextOffset, 5);
    assert.equal(c2.eof, false);

    // Offset inside continuation byte throws INVALID_OFFSET.
    assert.throws(() => readUtf8Chunk(sample, 2, 10), { code: 'INVALID_OFFSET' });
  });

  it('preserves pendingCommentary byte-for-byte when reassembling externalized multi-entry assistant turns via content.read', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-comm', defaultModel: 'faux-comm-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const commentary = `Commentary prefix: ${'C'.repeat(20_000)}`;
    const finalAnswer = `Final answer suffix: ${'F'.repeat(20_000)}`;

    const models = buildModels('faux-comm', (ctx) => {
      const last = ctx.messages[ctx.messages.length - 1];
      if (last?.role === 'user') {
        return fauxAssistantMessage(
          [
            { type: 'text', text: commentary },
            fauxToolCall('memory_read', {}),
          ],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage(finalAnswer);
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

    const conv = await engine.createConversation({ title: 'Commentary Externalize' });
    const done = waitForRunCompleted(engine, conv.id);
    await engine.sendMessage(conv.id, 'trigger commentary + tool + final');
    await done;

    const page = await engine.pageMessages({ conversationId: conv.id, limit: 10 });
    const assistantMsg = page.items.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg?.contentRef, 'Expected combined assistant text to be externalized');

    const expectedFull = `${commentary}\n${finalAnswer}`;
    assert.equal(assistantMsg.contentRef.totalBytes, Buffer.byteLength(expectedFull, 'utf8'));

    const chunks: string[] = [];
    let offset = 0;
    while (true) {
      const res = await engine.readContent({
        conversationId: conv.id,
        ref: assistantMsg.contentRef.ref,
        offset,
        limit: MAX_CONTENT_CHUNK_BYTES,
      });
      chunks.push(res.text);
      offset = res.nextOffset;
      if (res.eof) break;
    }
    assert.equal(chunks.join(''), expectedFull);
  });

  it('bounds a plan with hundreds of steps inside MAX_PAGE_ENVELOPE_BYTES', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => buildModels('p2', () => fauxAssistantMessage('ok')),
    });
    enginesToClose.push(engine);
    await engine.start();

    const planStore = new PlanStore(paths.runsDir);
    const manySteps = Array.from({ length: 1500 }, (_, i) => ({
      kind: 'shell' as const,
      command: `echo step-${i}-` + 'x'.repeat(2000),
    }));
    await planStore.create({
      conversationId: '2',
      summary: 'Many steps plan',
      requiresRoot: false,
      steps: manySteps,
    });

    const page = await engine.pagePlans({ conversationId: '2' });
    assert.equal(page.items.length, 1);
    const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    assert.ok(
      bytes <= MAX_PAGE_ENVELOPE_BYTES,
      `Expected plans.page with 400 steps to fit within ${MAX_PAGE_ENVELOPE_BYTES}, got ${bytes}`,
    );

    // Finding #1: truncated multi-step plans MUST expose stepsRef + totalSteps and be readable via content.read
    // without silently dropping steps or allowing legacy unreviewed approval.
    const row = page.items[0]!;
    assert.equal(row.totalSteps, manySteps.length);
    assert.ok(row.stepsRef, 'Expected truncated multi-step plan to attach stepsRef');
    const chunks: string[] = [];
    let offset = 0;
    while (true) {
      const res = await engine.readContent({
        conversationId: '2',
        ref: row.stepsRef.ref,
        offset,
      });
      chunks.push(res.text);
      if (res.eof) break;
      offset = res.nextOffset;
    }
    const fullSteps = JSON.parse(chunks.join('')) as Array<{ kind: string; command: string }>;
    assert.equal(fullSteps.length, manySteps.length);
    assert.equal(fullSteps[fullSteps.length - 1]!.command, manySteps[manySteps.length - 1]!.command);

    // Legacy proceed without expectedRevision must be rejected on a multi-step truncated plan too.
    await assert.rejects(
      () => engine.decidePlan(row.planId, 'proceed'),
      { code: 'PLAN_REVIEW_REQUIRED' },
    );
  });
});
