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
  resolveRuntimePaths,
  type DaemonEvent,
  type MachineProfile,
  type RuntimePaths,
} from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { createTildeEngine, type TildeEngine } from './engine.js';
import { RequestConflictError, RequestUncertainError } from './submissions.js';

const tempDirs: string[] = [];
const enginesToClose: TildeEngine[] = [];

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-sub-box',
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-submissions-test-'));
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

function waitForRunCompleted(
  engine: TildeEngine,
  conversationId: string,
  submissionId?: string,
): Promise<DaemonEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for run_completed on ${conversationId}`));
    }, 10_000);
    const unsub = engine.subscribe((event) => {
      if (
        event.type === 'run_completed' &&
        event.conversationId === conversationId &&
        (submissionId === undefined || event.submissionId === submissionId)
      ) {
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

describe('Submission deduplication and acknowledgement recovery', () => {
  it('crash after Pi commit never submits the follow-up twice', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-sub', defaultModel: 'faux-sub-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    let providerCalls = 0;
    const models = buildModels('faux-sub', (ctx) => {
      providerCalls += 1;
      const last = ctx.messages[ctx.messages.length - 1];
      const text = last?.role === 'user' && typeof last.content === 'string' ? last.content : '';
      return fauxAssistantMessage(`ack:${text}`);
    });

    // Inject a simulated crash right AFTER Pi commits the submission, before ack/workspace update!
    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
      onAfterSubmitBeforeAck: () => {
        throw new Error('SIMULATED_CRASH_AFTER_PI_COMMIT');
      },
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const conv = await engine1.createConversation({ title: 'Dedup Chat' });
    assert.ok(conv.contextRevision, 'Expected stable contextRevision on ConversationSummary');
    const initialRevision = conv.contextRevision;

    // Lookup before sending -> absent.
    const beforeLookup = await engine1.lookupSubmission(conv.id, 'req-crash-1');
    assert.deepEqual(beforeLookup, { state: 'absent' });

    // First send commits in Pi Durable, then throws simulated crash before returning ack.
    await assert.rejects(
      () =>
        engine1.sendMessage(conv.id, 'follow-up once', {
          requestId: 'req-crash-1',
          contextRevision: initialRevision,
        }),
      /SIMULATED_CRASH_AFTER_PI_COMMIT/,
    );

    // Wait briefly for in-flight turn to settle, then close engine1 to simulate daemon restart.
    await new Promise((r) => setTimeout(r, 150));
    await engine1.close();

    // Restart clean engine2 on the same SQLite roots.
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

    // Lookup recovers the exact accepted submissionId from Pi Durable.
    const first = await engine2.lookupSubmission(conv.id, 'req-crash-1');
    assert.equal(first.state, 'accepted');
    assert.ok(first.submissionId);

    // Retrying the exact same send with the same requestId recovers original submissionId and makes ZERO extra provider calls!
    const recovered = await engine2.sendMessage(conv.id, 'follow-up once', {
      requestId: 'req-crash-1',
      contextRevision: initialRevision,
    });
    assert.equal(recovered.submissionId, first.submissionId);
    assert.equal(providerCalls, 1);

    // Reusing the same requestId with changed text or destination rejects with REQUEST_CONFLICT.
    const changedPayload = () =>
      engine2.sendMessage(conv.id, 'different follow-up text', {
        requestId: 'req-crash-1',
        contextRevision: initialRevision,
      });
    await assert.rejects(changedPayload(), (err: unknown) => {
      assert.ok(err instanceof RequestConflictError);
      assert.equal(err.code, 'REQUEST_CONFLICT');
      return true;
    });

    // Racing identical calls converge to one submissionId and one provider call.
    const callsBeforeRace = providerCalls;
    const doneRace = waitForRunCompleted(engine2, conv.id);
    const [race1, race2] = await Promise.all([
      engine2.sendMessage(conv.id, 'race payload', {
        requestId: 'req-race-1',
        contextRevision: initialRevision,
      }),
      engine2.sendMessage(conv.id, 'race payload', {
        requestId: 'req-race-1',
        contextRevision: initialRevision,
      }),
    ]);
    await doneRace;
    assert.equal(race1.submissionId, race2.submissionId);
    assert.equal(providerCalls, callsBeforeRace + 1);

    // Metadata updates alone preserve selection contextRevision.
    const afterSummary = (await engine2.getConversation(conv.id)).summary;
    assert.equal(afterSummary.contextRevision, initialRevision);
  });

  it('refuses resending an uncertain request when crash occurred after reservation and before Pi commit', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-unc', defaultModel: 'faux-unc-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    let providerCalls = 0;
    const models = buildModels('faux-unc', () => {
      providerCalls += 1;
      return fauxAssistantMessage('ok');
    });

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
      onAfterReserveBeforeSubmit: () => {
        throw new Error('SIMULATED_CRASH_BEFORE_PI_COMMIT');
      },
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const conv = await engine1.createConversation({ title: 'Uncertain Reserve' });
    await assert.rejects(
      () => engine1.sendMessage(conv.id, 'maybe sent', { requestId: 'req-uncertain-1' }),
      /SIMULATED_CRASH_BEFORE_PI_COMMIT/,
    );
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

    const looked = await engine2.lookupSubmission(conv.id, 'req-uncertain-1');
    assert.deepEqual(looked, { state: 'unknown' });

    await assert.rejects(
      () => engine2.sendMessage(conv.id, 'maybe sent', { requestId: 'req-uncertain-1' }),
      (err: unknown) => err instanceof RequestUncertainError && err.code === 'REQUEST_UNCERTAIN',
    );
    assert.equal(providerCalls, 0);
  });
});
