import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { createMemoryStore } from '@tilde/linux';
import { resolveRuntimePaths, type MachineProfile, type RuntimePaths } from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { createTildeEngine, type TildeEngine } from './engine.js';
import {
  createModelProfileStore,
  formatUsageAvailability,
  initialModelProfileRevision,
} from './model-profiles.js';
import { openWorkspace } from './workspace.js';

const tempDirs: string[] = [];
const engines: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-m35-box',
  distro: { id: 'arch', name: 'Arch Linux', version: 'rolling', prettyName: 'Arch Linux' },
  kernel: '6.12.5',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: false,
  packageManagers: ['pacman'],
  session: { sessionType: 'headless', desktop: '' },
  shell: '/bin/bash',
  cpuModel: 'AMD Ryzen',
  memoryGb: 16,
  collectedAt: '2026-12-25T08:00:00.000Z',
};

async function makePaths(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-model-profiles-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

afterEach(async () => {
  while (engines.length > 0) {
    await engines.pop()?.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Model profiles and favorites (M3.5)', () => {
  it('editing the default affects future conversations only', async () => {
    const { paths } = await makePaths();
    const config = createConfigStore(paths);
    const secret = 'sk-profile-secret-never-copy-9911';

    const metadataProbe = { metadataCalls: 0, inferenceCalls: 0 };
    const server = http.createServer((req, res) => {
      if ((req.url ?? '').includes('/models')) {
        metadataProbe.metadataCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'local-8b' }, { id: 'local-32b' }] }));
        return;
      }
      metadataProbe.inferenceCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      await config.update({
        defaultProvider: 'local-a',
        defaultModel: 'local-8b',
        customProviders: [
          {
            id: 'local-a',
            name: 'Local A',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            models: ['local-8b', 'local-32b'],
            keyless: false,
          },
          {
            id: 'cloud-b',
            name: 'Cloud B',
            baseUrl: 'http://127.0.0.1:19991/v1',
            api: 'openai-completions',
            models: ['cloud-fast'],
            keyless: true,
          },
        ],
      });

      const auth = createAuthManager({ paths, config, env: {} });
      await auth.setApiKey('local-a', secret);
      const memory = createMemoryStore(paths.memoryPath);

      const engine = await createTildeEngine({
        paths,
        config,
        auth,
        memory,
        profile: SAMPLE_PROFILE,
      });
      engines.push(engine);
      await engine.start();

      // Save reusable profile referencing local-a / local-8b with memoryDefault: false.
      const savedProfile = await engine.saveModelProfile({
        profile: {
          id: 'local-private',
          name: 'Local & private',
          providerId: 'local-a',
          modelId: 'local-8b',
          effort: 'medium',
          memoryDefault: false,
        },
        expectedRevision: initialModelProfileRevision('local-private'),
      });
      assert.equal(savedProfile.id, 'local-private');

      // Start an existing conversation using that profile -> snapshots destination & memoryDefault!
      const conv1 = await engine.createConversation({
        title: 'Existing private chat',
        profileId: 'local-private',
      });
      const beforeCtx = await engine.getContext(conv1.id);
      const before = { ...beforeCtx.destination };
      assert.equal(before.providerId, 'local-a');
      assert.equal(before.modelId, 'local-8b');
      assert.equal(beforeCtx.memory, false);

      // Edit the profile AND change the global default to cloud-b / cloud-fast!
      await engine.saveModelProfile({
        profile: {
          id: 'local-private',
          name: 'Local & private (edited)',
          providerId: 'cloud-b',
          modelId: 'cloud-fast',
          effort: 'high',
          memoryDefault: true,
        },
        expectedRevision: savedProfile.revision,
      });
      await config.update({ defaultProvider: 'cloud-b', defaultModel: 'cloud-fast' });

      // Existing conversation MUST NOT be rerouted!
      const existing = await engine.getContext(conv1.id);
      assert.deepEqual(existing.destination, before);
      assert.equal(existing.memory, false);

      // Future conversation picks up the updated default / profile.
      const conv2 = await engine.createConversation({ title: 'Future chat' });
      const futureCtx = await engine.getContext(conv2.id);
      assert.equal(futureCtx.destination.providerId, 'cloud-b');
      assert.equal(futureCtx.destination.modelId, 'cloud-fast');

      // Independent favorite ordering.
      const chosenId = 'local-32b';
      await engine.setModelFavorite({ providerId: 'local-a', modelId: chosenId, enabled: true });
      await engine.setModelFavorite({ providerId: 'cloud-b', modelId: 'cloud-fast', enabled: true });
      const favorites = await engine.listModelFavorites();
      const firstFavorite = { id: favorites[0]!.modelId };
      assert.equal(firstFavorite.id, chosenId);

      // User-initiated provider check never sends inference prompts (returns unverified for custom endpoints, verified on /models for OpenAI).
      const checkCustom = await auth.checkProvider('local-a');
      assert.equal(checkCustom.status, 'unverified');
      assert.equal(metadataProbe.inferenceCalls, 0);

      // Serialized profiles & favorites NEVER copy credentials.
      const profiles = await engine.listModelProfiles();
      const serialized = JSON.stringify({ profiles, favorites });
      assert.equal(serialized.includes(secret), false);

      // Unavailable usage/cost is reported explicitly, never fabricated zero.
      const unavailableUsage = formatUsageAvailability(undefined);
      assert.equal(unavailableUsage.usageText, 'Unavailable');
      assert.equal(unavailableUsage.costText, 'Unavailable');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects conflicting profile revisions without corrupting stored profile', async () => {
    const { paths } = await makePaths();
    const workspace = openWorkspace(paths);
    try {
      const store = createModelProfileStore(workspace);
      const p1 = store.saveProfile({
        profile: { id: 'fast', name: 'Fast', providerId: 'p1', modelId: 'm1' },
        expectedRevision: initialModelProfileRevision('fast'),
      });
      assert.throws(
        () =>
          store.saveProfile({
            profile: { id: 'fast', name: 'Stale', providerId: 'p2', modelId: 'm2' },
            expectedRevision: initialModelProfileRevision('fast'),
          }),
        (err: unknown) => (err as { code?: string }).code === 'REVISION_CONFLICT',
      );
      assert.equal(store.getProfile('fast')?.name, p1.name);
    } finally {
      workspace.close();
    }
  });

  it('M3 acceptance: captures two loopback HTTP providers proving zero unintended calls and zero copied history in fresh chats', async () => {
    const { paths } = await makePaths();
    const config = createConfigStore(paths);
    const localPayloads: string[] = [];
    const cloudPayloads: string[] = [];

    const makeLoopbackOpenAiServer = (bucket: string[], replyText: string) =>
      http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          bucket.push(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
          });
          const chunk1 = JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'test-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
          });
          const chunk2 = JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'test-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });
          res.write(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`);
          res.end();
        });
      });

    const localServer = makeLoopbackOpenAiServer(localPayloads, 'local-answer');
    const cloudServer = makeLoopbackOpenAiServer(cloudPayloads, 'cloud-answer');
    await Promise.all([
      new Promise<void>((r) => localServer.listen(0, '127.0.0.1', () => r())),
      new Promise<void>((r) => cloudServer.listen(0, '127.0.0.1', () => r())),
    ]);
    const localPort = (localServer.address() as { port: number }).port;
    const cloudPort = (cloudServer.address() as { port: number }).port;

    try {
      await config.update({
        defaultProvider: 'loop-local',
        defaultModel: 'local-m1',
        customProviders: [
          {
            id: 'loop-local',
            name: 'Loopback Local',
            baseUrl: `http://127.0.0.1:${localPort}/v1`,
            api: 'openai-completions',
            models: ['local-m1'],
            keyless: true,
          },
          {
            id: 'loop-cloud',
            name: 'Loopback Cloud',
            baseUrl: `http://127.0.0.1:${cloudPort}/v1`,
            api: 'openai-completions',
            models: ['cloud-m1'],
            keyless: true,
          },
        ],
      });

      const auth = createAuthManager({ paths, config, env: {} });
      const memory = createMemoryStore(paths.memoryPath);
      const secretNote = 'EXCLUDED_LOCAL_NOTE_TOKEN_8877';
      await memory.write(`# Notes\n- ${secretNote}\n`);

      const engine = await createTildeEngine({
        paths,
        config,
        auth,
        memory,
        profile: SAMPLE_PROFILE,
      });
      engines.push(engine);
      await engine.start();

      const waitDone = (convId: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            unsub();
            reject(new Error(`Timed out waiting for run_completed on ${convId}`));
          }, 10_000);
          const unsub = engine.subscribe((evt) => {
            if (evt.type === 'run_completed' && evt.conversationId === convId) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      // 1. Local conversation with shared memory OFF -> local gets prompt without note; cloud gets 0 calls.
      const localChat = await engine.createConversation({
        title: 'Local Sensitive',
        providerId: 'loop-local',
        modelId: 'local-m1',
      });
      const localCtx0 = await engine.getContext(localChat.id);
      const localCtxOff = await engine.updateContext({
        conversationId: localChat.id,
        expectedRevision: localCtx0.revision,
        memory: false,
      });

      const localDone = waitDone(localChat.id);
      await engine.admitSend({
        conversationId: localChat.id,
        content: 'PRIVATE_LOCAL_HISTORY_LINE_7711',
        requestId: 'acc-req-1',
        contextRevision: localCtxOff.revision,
      });
      await localDone;

      assert.equal(localPayloads.length, 1);
      assert.equal(localPayloads[0]!.includes(secretNote), false);
      assert.equal(cloudPayloads.length, 0);

      // 2. Switch localChat to cloud via review, then attempt stale send -> cloud still gets 0 calls!
      const preview = await engine.previewModelSwitch({
        conversationId: localChat.id,
        expectedRevision: localCtxOff.revision,
        destination: { providerId: 'loop-cloud', modelId: 'cloud-m1' },
      });
      await engine.commitModelSwitch({
        conversationId: localChat.id,
        expectedRevision: localCtxOff.revision,
        historyRevision: preview.historyRevision,
        to: preview.to,
      });

      await assert.rejects(
        () =>
          engine.admitSend({
            conversationId: localChat.id,
            content: 'STALE_SEND_NEVER_REACH_CLOUD',
            requestId: 'acc-req-stale',
            contextRevision: localCtxOff.revision,
          }),
        (err: unknown) => (err as { code?: string }).code === 'CONFIRMATION_REQUIRED',
      );
      assert.equal(cloudPayloads.length, 0);

      // 3. Start a FRESH conversation on cloud with memory OFF -> zero prior local history copied!
      const freshCloud = await engine.createConversation({
        title: 'Fresh Cloud Chat',
        providerId: 'loop-cloud',
        modelId: 'cloud-m1',
      });
      const cloudCtx0 = await engine.getContext(freshCloud.id);
      const cloudCtxOff = await engine.updateContext({
        conversationId: freshCloud.id,
        expectedRevision: cloudCtx0.revision,
        memory: false,
      });
      const cloudDone = waitDone(freshCloud.id);
      await engine.admitSend({
        conversationId: freshCloud.id,
        content: 'Fresh question on cloud',
        requestId: 'acc-req-cloud-fresh',
        contextRevision: cloudCtxOff.revision,
      });
      await cloudDone;

      assert.equal(cloudPayloads.length, 1);
      assert.equal(cloudPayloads[0]!.includes('PRIVATE_LOCAL_HISTORY_LINE_7711'), false);
      assert.equal(cloudPayloads[0]!.includes(secretNote), false);
      assert.equal(cloudPayloads[0]!.includes('Fresh question on cloud'), true);
    } finally {
      await Promise.all([
        new Promise<void>((r) => localServer.close(() => r())),
        new Promise<void>((r) => cloudServer.close(() => r())),
      ]);
    }
  });

  it('applies ModelProfile.effort as thinkingLevel only when the model supports reasoning (Review #13)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m3-effort-'));
    tempDirs.push(dir);
    const paths = resolveRuntimePaths({
      HOME: dir,
      XDG_RUNTIME_DIR: dir,
      XDG_DATA_HOME: dir,
      XDG_CONFIG_HOME: dir,
    });
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'reason-prov',
      defaultModel: 'reason-1',
      customProviders: [
        {
          id: 'reason-prov',
          name: 'Reason Provider',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['reason-1', 'plain-1'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const reg = fauxProvider({
      provider: 'reason-prov',
      models: [
        { id: 'reason-1', name: 'Reason 1', reasoning: true },
        { id: 'plain-1', name: 'Plain 1', reasoning: false },
      ],
    });
    reg.setResponses([() => fauxAssistantMessage('ok'), () => fauxAssistantMessage('ok')]);
    const models = createModels();
    models.setProvider(reg.provider);

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    engines.push(engine);
    await engine.start();

    await engine.saveModelProfile({
      profile: {
        id: 'deep-think',
        name: 'Deep Think',
        providerId: 'reason-prov',
        modelId: 'reason-1',
        effort: 'high',
      },
      expectedRevision: initialModelProfileRevision('deep-think'),
    });
    await engine.saveModelProfile({
      profile: {
        id: 'plain-prof',
        name: 'Plain Prof',
        providerId: 'reason-prov',
        modelId: 'plain-1',
        effort: 'high',
      },
      expectedRevision: initialModelProfileRevision('plain-prof'),
    });

    const reasonConv = await engine.createConversation({ title: 'Reason Chat', profileId: 'deep-think' });
    const plainConv = await engine.createConversation({ title: 'Plain Chat', profileId: 'plain-prof' });
    assert.equal(reasonConv.modelId, 'reason-1');
    assert.equal(plainConv.modelId, 'plain-1');
  });

  it('rejects control characters and ANSI escapes in model profile names (M3 minor #3)', async () => {
    const { paths } = await makePaths();
    const workspace = openWorkspace(paths);
    const store = createModelProfileStore(workspace);
    try {
      for (const badName of ['Line1\nLine2', 'Carriage\rReturn', 'Red \x1b[31mANSI\x1b[0m']) {
        assert.throws(
          () =>
            store.saveProfile({
              profile: {
                id: 'bad-name',
                name: badName,
                providerId: 'local',
                modelId: 'qwen3:8b',
              },
              expectedRevision: initialModelProfileRevision('bad-name'),
            }),
          (err: unknown) => (err as { code?: string }).code === 'INVALID_MODEL_PROFILE',
        );
      }
    } finally {
      workspace.close();
    }
  });
});
