import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import {
  computeEndpointId,
  DestinationUnavailableError,
  destinationsEqual,
  needsSwitchReview,
  resolveDestination,
} from './destination.js';

const tempDirs: string[] = [];

async function makePaths(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-destination-'));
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Destination resolution & endpoint fingerprinting (M3.3)', () => {
  it('endpoint replacement invalidates review even under the same provider ID', async () => {
    const { paths } = await makePaths();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });

    const unintendedProvider = { requests: [] as string[] };
    const server = http.createServer((req, res) => {
      unintendedProvider.requests.push(req.url ?? '/');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      await config.update({
        customProviders: [
          {
            id: 'local-llm',
            name: 'Local LLM',
            baseUrl: 'http://127.0.0.1:11434/v1',
            api: 'openai-completions',
            models: ['qwen3:8b'],
            keyless: true,
          },
        ],
      });

      const resolvedBefore = await resolveDestination({
        providerId: 'local-llm',
        modelId: 'qwen3:8b',
        config,
        auth,
      });

      // Replace the custom endpoint URL while keeping the EXACT same providerId!
      await config.update({
        customProviders: [
          {
            id: 'local-llm',
            name: 'Local LLM',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            models: ['qwen3:8b'],
            keyless: true,
          },
        ],
      });

      const resolvedAfter = await resolveDestination({
        providerId: 'local-llm',
        modelId: 'qwen3:8b',
        config,
        auth,
      });

      assert.equal(resolvedBefore.providerId, resolvedAfter.providerId);
      assert.notEqual(resolvedBefore.endpointId, resolvedAfter.endpointId);
      assert.equal(destinationsEqual(resolvedBefore, resolvedAfter), false);
      assert.equal(
        needsSwitchReview({
          from: resolvedBefore,
          to: resolvedAfter,
          destinationVerified: true,
          messageCount: 2,
        }),
        true,
      );

      // Distinguish provider identity even at the exact same endpoint.
      const epA = computeEndpointId({
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:11434/v1/',
      });
      const epB = computeEndpointId({
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:11434/v1?secret=should-strip',
      });
      assert.equal(epA, epB);
      assert.equal(epB.includes('secret'), false);
      assert.equal(
        destinationsEqual(
          { providerId: 'prov-a', modelId: 'm1', endpointId: epA },
          { providerId: 'prov-b', modelId: 'm1', endpointId: epA },
        ),
        false,
      );

      // Unavailable provider never falls back implicitly.
      await assert.rejects(
        () =>
          resolveDestination({
            providerId: 'missing-provider',
            modelId: 'any-model',
            config,
            auth,
          }),
        (err: unknown) =>
          err instanceof DestinationUnavailableError && err.code === 'DESTINATION_UNAVAILABLE',
      );

      assert.equal(unintendedProvider.requests.length, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails closed on unconfigured non-keyless custom provider and strips raw credentials from malformed URLs (Review #10)', async () => {
    const { paths } = await makePaths();
    const config = createConfigStore(paths);
    await config.update({
      customProviders: [
        {
          id: 'needs-key',
          name: 'Needs Key',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['m1'],
          keyless: false,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    // Even if listProviders omits the provider entry, non-keyless custom provider must fail closed.
    const fakeAuth = {
      listProviders: async () => [],
      getProviderEndpointInfo: auth.getProviderEndpointInfo.bind(auth),
    } as unknown as typeof auth;

    await assert.rejects(
      () =>
        resolveDestination({
          providerId: 'needs-key',
          modelId: 'm1',
          config,
          auth: fakeAuth,
        }),
      (err: unknown) =>
        err instanceof DestinationUnavailableError && err.code === 'DESTINATION_UNAVAILABLE',
    );

    const malformed = computeEndpointId({
      api: 'openai-completions',
      baseUrl: 'not-a-url://user:topsecret@host/path?api_key=leak',
    });
    assert.equal(malformed.includes('topsecret'), false);
    assert.equal(malformed.includes('leak'), false);
  });
});
