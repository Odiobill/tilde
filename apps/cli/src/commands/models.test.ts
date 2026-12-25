import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createCliContext, ExitCode } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

describe('tilde models (M3.5)', () => {
  it('lists profiles, favorites, availability, and explicit unavailable usage', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('config.get', () => ({ defaultProvider: 'local', defaultModel: 'qwen3:8b' }));
      fake.respond('auth.listProviders', () => [
        {
          providerId: 'local',
          name: 'Local',
          kind: 'custom',
          configured: true,
          models: ['qwen3:8b', 'qwen3:32b'],
        },
      ]);
      fake.respond('models.profiles', () => [
        {
          id: 'local-private',
          name: 'Local & private',
          providerId: 'local',
          modelId: 'qwen3:8b',
          effort: 'medium',
          memoryDefault: false,
          revision: 'profile:local-private:1',
          updatedAt: '2026-12-25T08:00:00.000Z',
        },
      ]);
      fake.respond('models.favorites', () => [
        {
          providerId: 'local',
          modelId: 'qwen3:32b',
          sortOrder: 1,
          createdAt: '2026-12-25T08:00:00.000Z',
        },
      ]);
      fake.respond('models.favorite', () => ({ ok: true as const }));
      fake.respond('auth.checkProvider', () => ({ status: 'verified' as const }));
      return fake;
    };

    const ctx = createCliContext({
      env: { ...env, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
      connect: async () => makeFake(),
    });

    try {
      assert.equal(await runCli(['models'], ctx), ExitCode.Ok);
      const out = getStdout();
      assert.match(out, /Local & private/);
      assert.match(out, /qwen3:32b/);
      assert.match(out, /Usage & cost: Unavailable/);

      assert.equal(await runCli(['models', 'favorite', 'local', 'qwen3:8b'], ctx), ExitCode.Ok);
      assert.equal(await runCli(['models', 'check', 'local'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /verified/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
