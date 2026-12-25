import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { parseCli, UsageError } from '../args.js';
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

  it('rejects extra positionals / empty args in parseModels and supports clearing effort/memoryDefault on save (M3 minors #7 & #8)', async () => {
    for (const argv of [
      ['models', 'list', 'extra'],
      ['models', 'profiles', 'extra'],
      ['models', 'check', 'local', 'extra'],
      ['models', 'favorite', 'local', 'qwen3:8b', 'extra'],
      ['models', 'unfavorite', 'local', 'qwen3:8b', 'extra'],
      ['models', 'favorite', '   ', 'qwen3:8b'],
      ['models', 'favorite', 'local', '   '],
      ['models', 'save', 'p1', 'extra', '--provider', 'local', '--model', 'qwen3:8b'],
      ['models', 'save', 'p1', '--provider', 'local', '--model', 'qwen3:8b', '--effort', 'high', '--clear-effort'],
      ['models', 'save', 'p1', '--provider', 'local', '--model', 'qwen3:8b', '--memory-default', 'on', '--clear-memory-default'],
    ]) {
      assert.throws(() => parseCli(argv), UsageError, `Expected UsageError for ${argv.join(' ')}`);
    }

    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const savedCalls: Array<Record<string, unknown>> = [];

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('models.profiles', () => [
        {
          id: 'p1',
          name: 'Existing Profile',
          providerId: 'local',
          modelId: 'qwen3:8b',
          effort: 'high',
          memoryDefault: false,
          revision: 'profile:p1:1',
          updatedAt: '2026-12-25T08:00:00.000Z',
        },
      ]);
      fake.respond('models.saveProfile', (params) => {
        savedCalls.push(params as unknown as Record<string, unknown>);
        return {
          id: 'p1',
          name: 'Existing Profile',
          providerId: 'local',
          modelId: 'qwen3:32b',
          revision: 'profile:p1:2',
          updatedAt: '2026-12-25T08:01:00.000Z',
        };
      });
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
      // Editing without --clear-* preserves existing effort and memoryDefault.
      assert.equal(
        await runCli(['models', 'save', 'p1', '--provider', 'local', '--model', 'qwen3:32b'], ctx),
        ExitCode.Ok,
      );
      const preserved = savedCalls[0]!.profile as Record<string, unknown>;
      assert.equal(preserved.effort, 'high');
      assert.equal(preserved.memoryDefault, false);

      // Passing --clear-effort and --clear-memory-default explicitly clears them (null).
      assert.equal(
        await runCli(
          [
            'models',
            'save',
            'p1',
            '--provider',
            'local',
            '--model',
            'qwen3:32b',
            '--clear-effort',
            '--clear-memory-default',
          ],
          ctx,
        ),
        ExitCode.Ok,
      );
      const cleared = savedCalls[1]!.profile as Record<string, unknown>;
      assert.equal(cleared.effort, null);
      assert.equal(cleared.memoryDefault, null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
