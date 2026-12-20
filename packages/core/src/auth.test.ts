import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { AuthManager, redactSecrets } from './auth.js';
import { createConfigStore } from './config.js';

const tempDirs: string[] = [];

async function makeTestPaths(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-core-auth-'));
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

describe('createConfigStore', () => {
  it('returns empty config when config.json does not exist', async () => {
    const { paths } = await makeTestPaths();
    const store = createConfigStore(paths);

    assert.deepEqual(await store.load(), {});
    await assert.rejects(() => fs.stat(paths.configPath), { code: 'ENOENT' });
  });

  it('writes config atomically with 0600 inside 0700 dir and serializes concurrent updates', async () => {
    const { paths } = await makeTestPaths();
    const store = createConfigStore(paths);

    await Promise.all([
      store.update({ defaultProvider: 'anthropic' }),
      store.update({ defaultModel: 'claude-sonnet-4-5' }),
      store.update({ elevationMode: 'pkexec' }),
    ]);

    const loaded = await store.load();
    assert.deepEqual(loaded, {
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5',
      elevationMode: 'pkexec',
    });

    const dirStats = await fs.stat(path.dirname(paths.configPath));
    assert.equal(dirStats.mode & 0o777, 0o700);
    const fileStats = await fs.stat(paths.configPath);
    assert.equal(fileStats.mode & 0o777, 0o600);

    const entries = await fs.readdir(path.dirname(paths.configPath));
    assert.deepEqual(entries, ['config.json']);
  });

  it('throws INVALID_CONFIG_FILE on malformed config.json without overwriting it', async () => {
    const { paths } = await makeTestPaths();
    await fs.mkdir(path.dirname(paths.configPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(paths.configPath, '{ invalid json', { encoding: 'utf8', mode: 0o600 });

    const store = createConfigStore(paths);
    await assert.rejects(
      () => store.load(),
      (err: unknown) =>
        err instanceof Error && (err as Error & { code?: string }).code === 'INVALID_CONFIG_FILE',
    );
    await assert.rejects(
      () => store.update({ defaultProvider: 'openai' }),
      (err: unknown) =>
        err instanceof Error && (err as Error & { code?: string }).code === 'INVALID_CONFIG_FILE',
    );
    assert.equal(await fs.readFile(paths.configPath, 'utf8'), '{ invalid json');
  });
});

describe('redactSecrets', () => {
  it('replaces secrets of length >= 6 with [REDACTED] and ignores shorter strings', () => {
    const input =
      'Bearer sk-proj-abc123456789 failed; key+with$regex.chars=999; short=12345; spaces=      ';
    const output = redactSecrets(input, [
      'sk-proj-abc123456789',
      'sk-proj-abc',
      'key+with$regex.chars=999',
      '12345',
      '      ',
      '',
    ]);

    assert.equal(
      output,
      'Bearer [REDACTED] failed; [REDACTED]; short=12345; spaces=      ',
    );
    assert.equal(output.includes('sk-proj-abc123456789'), false);
    assert.equal(output.includes('key+with$regex.chars=999'), false);
  });
});

describe('AuthManager', () => {
  it('detectPiAuth handles missing and malformed auth.json without throwing', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);
    const auth = new AuthManager({ paths, config, env: {} });

    const missing = await auth.detectPiAuth();
    assert.deepEqual(missing, {
      found: false,
      path: paths.defaultPiAuthPath,
      providers: [],
    });

    await fs.mkdir(path.dirname(paths.defaultPiAuthPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      paths.defaultPiAuthPath,
      '{"openai": {"type": "api_key", "key": "sk-secret-do-not-leak"',
      { encoding: 'utf8', mode: 0o600 },
    );

    const invalid = await auth.detectPiAuth();
    assert.deepEqual(invalid, {
      found: false,
      path: paths.defaultPiAuthPath,
      providers: [],
      error: 'INVALID_AUTH_FILE',
    });
    assert.equal(JSON.stringify(invalid).includes('sk-secret-do-not-leak'), false);

    // listProviders must also not throw when auth.json is malformed
    const providers = await auth.listProviders();
    assert.ok(providers.length > 0);
    assert.equal(JSON.stringify(providers).includes('sk-secret-do-not-leak'), false);
  });

  it('setApiKey writes mode 0600, preserves existing providers, and listProviders never exposes raw secrets', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);
    const auth = new AuthManager({ paths, config, env: {} });

    const existingSecret = 'sk-ant-existing-secret-token-999';
    const newSecret = 'sk-openai-new-secret-token-123';
    const oauthAccess = 'oauth-access-token-secret-xyz';
    const oauthRefresh = 'oauth-refresh-token-secret-xyz';

    await fs.mkdir(path.dirname(paths.defaultPiAuthPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      paths.defaultPiAuthPath,
      JSON.stringify({
        anthropic: { type: 'api_key', key: existingSecret },
        'github-copilot': {
          type: 'oauth',
          access: oauthAccess,
          refresh: oauthRefresh,
          expires: Date.now() + 60_000,
        },
        'legacy-custom': { customNote: 'keep-me' },
      }),
      { encoding: 'utf8', mode: 0o644 },
    );

    await auth.setApiKey('openai', newSecret);

    const stats = await fs.stat(paths.defaultPiAuthPath);
    assert.equal(stats.mode & 0o777, 0o600);
    const dirStats = await fs.stat(path.dirname(paths.defaultPiAuthPath));
    assert.equal(dirStats.mode & 0o777, 0o700);
    const dirEntries = await fs.readdir(path.dirname(paths.defaultPiAuthPath));
    assert.deepEqual(dirEntries, ['auth.json']);

    const persisted = JSON.parse(await fs.readFile(paths.defaultPiAuthPath, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.deepEqual(persisted.anthropic, { type: 'api_key', key: existingSecret });
    assert.deepEqual(persisted.openai, { type: 'api_key', key: newSecret });
    assert.deepEqual(persisted['legacy-custom'], { customNote: 'keep-me' });

    const detected = await auth.detectPiAuth();
    assert.equal(detected.found, true);
    assert.deepEqual(detected.providers.sort(), ['anthropic', 'github-copilot', 'openai']);

    const statuses = await auth.listProviders();
    const serialized = JSON.stringify(statuses);
    assert.equal(serialized.includes(existingSecret), false);
    assert.equal(serialized.includes(newSecret), false);
    assert.equal(serialized.includes(oauthAccess), false);
    assert.equal(serialized.includes(oauthRefresh), false);

    const openaiStatus = statuses.find((s) => s.providerId === 'openai');
    assert.ok(openaiStatus);
    assert.equal(openaiStatus.configured, true);
    assert.equal(openaiStatus.authType, 'api_key');

    const copilotStatus = statuses.find((s) => s.providerId === 'github-copilot');
    assert.ok(copilotStatus);
    assert.equal(copilotStatus.configured, true);
    assert.equal(copilotStatus.authType, 'oauth');

    await auth.removeCredential('openai');
    const afterRemove = JSON.parse(await fs.readFile(paths.defaultPiAuthPath, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(afterRemove.openai, undefined);
    assert.deepEqual(afterRemove.anthropic, { type: 'api_key', key: existingSecret });
  });

  it('createModelsForProvider supports built-in providers (stored key & env var) and keyless local custom OpenAI provider', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);

    // 1. Built-in provider via env var
    const envOnlyAuth = new AuthManager({
      paths,
      config,
      env: { OPENAI_API_KEY: 'sk-env-openai-key-123456' },
    });
    const envModels = await envOnlyAuth.createModelsForProvider('openai');
    const envResolved = await envModels.getAuth('openai');
    assert.equal(envResolved?.auth.apiKey, 'sk-env-openai-key-123456');

    // 2. Built-in provider via stored auth.json (overrides env var)
    await envOnlyAuth.setApiKey('openai', 'sk-stored-openai-key-654321');
    const storedModels = await envOnlyAuth.createModelsForProvider('openai');
    const storedResolved = await storedModels.getAuth('openai');
    assert.equal(storedResolved?.auth.apiKey, 'sk-stored-openai-key-654321');

    // 3. Keyless local custom OpenAI-compatible provider actually completing against local mock HTTP server
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        const chunk1 = {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'llama3.2:3b',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello from local!' }, finish_reason: null }],
        };
        const chunk2 = {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'llama3.2:3b',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');

    try {
      await config.update({
        customProviders: [
          {
            id: 'local-ollama',
            name: 'Local Ollama',
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            api: 'openai-completions',
            models: ['llama3.2:3b'],
            keyless: true,
          },
        ],
      });

      const statuses = await envOnlyAuth.listProviders();
      const customStatus = statuses.find((s) => s.providerId === 'local-ollama');
      assert.deepEqual(customStatus, {
        providerId: 'local-ollama',
        name: 'Local Ollama',
        kind: 'custom',
        configured: true,
        authType: 'none',
        hasSavedCredential: false,
        supportsApiKey: true,
        supportsOAuth: false,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        models: ['llama3.2:3b'],
      });

      const localModels = await envOnlyAuth.createModelsForProvider('local-ollama');
      const localModel = localModels.getModel('local-ollama', 'llama3.2:3b');
      assert.ok(localModel);
      const localAuth = await localModels.getAuth(localModel);
      assert.ok(localAuth);

      const result = await localModels.complete(localModel, {
        messages: [{ role: 'user', content: 'Say hi', timestamp: Date.now() }],
      });
      assert.equal(result.stopReason, 'stop');
      assert.deepEqual(result.content, [{ type: 'text', text: 'Hello from local!' }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('checks private credential storage before starting OAuth, including custom paths', async () => {
    const { paths, root } = await makeTestPaths();
    const config = createConfigStore(paths);
    let starts = 0;
    const provider = createProvider({
      id: 'check-storage',
      name: 'Test',
      baseUrl: 'https://example.test',
      auth: { oauth: {
        name: 'Test',
        async login() { starts++; throw new Error('Reached provider'); },
        refresh: async credential => credential,
        toAuth: async credential => ({ apiKey: credential.access }),
      } },
      models: [],
      api: openAICompletionsApi(),
    });
    const auth = new AuthManager({ paths, config, env: {}, providersFactory: () => [provider] });
    const start = () => auth.startOAuthLogin(provider.id);
    const dir = path.dirname(paths.defaultPiAuthPath);
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o775);
    await assert.rejects(start, { code: 'UNSAFE_PRIVATE_DIR', message: /^UNSAFE_PRIVATE_DIR: Existing directory.*0775.*chmod 700 .*\.pi\/agent.*try again/i });
    assert.equal(starts, 0);
    assert.equal((await fs.stat(dir)).mode & 0o777, 0o775);
    assert.deepEqual(await fs.readdir(dir), []);

    const custom = path.join(root, 'shared');
    await fs.mkdir(custom);
    await fs.chmod(custom, 0o755);
    await config.update({ authFile: path.join(custom, 'store.json') });
    await assert.rejects(start, { code: 'UNSAFE_PRIVATE_DIR', message: /shared.*0700/i });
    const link = path.join(root, 'link');
    await fs.symlink(custom, link);
    await config.update({ authFile: path.join(link, 'store.json') });
    await assert.rejects(start, (err: Error) => {
      assert.match(err.message, /symlink/i);
      assert.doesNotMatch(err.message, /chmod/i);
      return true;
    });
    assert.equal(starts, 0);
    await fs.chmod(dir, 0o700);
    await config.update({ authFile: paths.defaultPiAuthPath });
    await assert.rejects(start, /Reached provider/);
    assert.equal(starts, 1);
  });

  it('startOAuthLogin handles auth_url and device_code flows and persists oauth credential', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);

    const dummyModel: Model<'openai-completions'> = {
      id: 'mock-model',
      name: 'Mock Model',
      api: 'openai-completions',
      provider: 'mock-oauth',
      baseUrl: 'http://127.0.0.1:9999/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 2048,
    };

    const mockAuthProvider = createProvider({
      id: 'mock-oauth',
      name: 'Mock OAuth',
      baseUrl: 'http://127.0.0.1:9999/v1',
      auth: {
        oauth: {
          name: 'Mock OAuth',
          login: async (interaction) => {
            const method = await interaction.prompt({
              type: 'select',
              message: 'Select login method',
              options: [{ id: 'browser', label: 'Browser' }],
            });
            assert.equal(method, 'browser');
            interaction.notify({
              type: 'auth_url',
              url: 'https://auth.example.test/authorize?state=abc',
              instructions: 'Open browser to finish login.',
            });
            return {
              type: 'oauth',
              access: 'mock-oauth-access-token',
              refresh: 'mock-oauth-refresh-token',
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [dummyModel],
      api: openAICompletionsApi(),
    });

    const auth = new AuthManager({
      paths,
      config,
      env: {},
      providersFactory: () => [mockAuthProvider],
    });

    const session = await auth.startOAuthLogin('mock-oauth');
    assert.ok(session.sessionId.length > 0);
    assert.equal(session.authUrl, 'https://auth.example.test/authorize?state=abc');
    assert.equal(session.instructions, 'Open browser to finish login.');
    await session.completion;

    const saved = JSON.parse(await fs.readFile(paths.defaultPiAuthPath, 'utf8')) as Record<
      string,
      { type: string; access?: string }
    >;
    assert.equal(saved['mock-oauth']?.type, 'oauth');
    assert.equal(saved['mock-oauth']?.access, 'mock-oauth-access-token');
  });

  it('startOAuthLogin handles async device_code, manual_code submission, cancellation, and pre-ready errors', async () => {
    const { root, paths } = await makeTestPaths();
    const config = createConfigStore(paths);
    const customAuthPath = path.join(root, 'custom-auth', 'auth.json');
    await config.update({ authFile: customAuthPath });

    const dummyModel: Model<'openai-completions'> = {
      id: 'mock-model',
      name: 'Mock Model',
      api: 'openai-completions',
      provider: 'device-oauth',
      baseUrl: 'http://127.0.0.1:9999/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 2048,
    };

    const deviceProvider = createProvider({
      id: 'device-oauth',
      name: 'Device OAuth',
      auth: {
        oauth: {
          name: 'Device OAuth',
          login: async (interaction) => {
            const domain = await interaction.prompt({
              type: 'text',
              message: 'Optional enterprise domain',
            });
            assert.equal(domain, '');
            interaction.notify({
              type: 'device_code',
              userCode: 'ABCD-1234',
              verificationUri: 'https://device.example.test/activate',
            });
            const manual = await interaction.prompt({
              type: 'manual_code',
              message: 'Paste code',
            });
            return {
              type: 'oauth',
              access: `device-access-${manual}`,
              refresh: 'device-refresh',
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [dummyModel],
      api: openAICompletionsApi(),
    });

    const failingProvider = createProvider({
      id: 'failing-oauth',
      name: 'Failing OAuth',
      auth: {
        oauth: {
          name: 'Failing OAuth',
          login: async () => {
            throw new Error('Port 1455 is in use');
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [{ ...dummyModel, provider: 'failing-oauth' }],
      api: openAICompletionsApi(),
    });

    const auth = new AuthManager({
      paths,
      config,
      env: {},
      providersFactory: () => [deviceProvider, failingProvider],
    });

    const session = await auth.startOAuthLogin('device-oauth');
    assert.equal(session.deviceCode, 'ABCD-1234');
    assert.equal(session.authUrl, 'https://device.example.test/activate');
    assert.equal(auth.submitOAuthCode(session.sessionId, 'ok-99'), true);
    await session.completion;

    const detected = await auth.detectPiAuth();
    assert.deepEqual(detected, {
      found: true,
      path: customAuthPath,
      providers: ['device-oauth'],
    });
    const customSaved = JSON.parse(await fs.readFile(customAuthPath, 'utf8')) as Record<
      string,
      { access?: string }
    >;
    assert.equal(customSaved['device-oauth']?.access, 'device-access-ok-99');

    // Verify pre-ready error rejects cleanly without unhandledRejection
    await assert.rejects(() => auth.startOAuthLogin('failing-oauth'), /Port 1455 is in use/);

    // Verify cancellation aborts waiting manual_code flow cleanly
    const cancelSession = await auth.startOAuthLogin('device-oauth');
    assert.equal(auth.cancelOAuthLogin(cancelSession.sessionId), true);
    await assert.rejects(() => cancelSession.completion, /Login cancelled/);

    // Verify manual_code-only provider (without prior auth_url/device_code notify) marks ready immediately
    const manualOnlyProvider = createProvider({
      id: 'manual-only-oauth',
      name: 'Manual Only OAuth',
      auth: {
        oauth: {
          name: 'Manual Only OAuth',
          login: async (interaction) => {
            const code = await interaction.prompt({
              type: 'manual_code',
              message: 'Paste authorization code manually',
            });
            return {
              type: 'oauth',
              access: `manual-${code}`,
              refresh: 'manual-refresh',
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [{ ...dummyModel, provider: 'manual-only-oauth' }],
      api: openAICompletionsApi(),
    });
    const manualAuth = new AuthManager({
      paths,
      config,
      env: {},
      providersFactory: () => [manualOnlyProvider],
    });
    const manualSession = await manualAuth.startOAuthLogin('manual-only-oauth');
    assert.equal(manualSession.instructions, 'Paste authorization code manually');
    assert.equal(manualAuth.submitOAuthCode(manualSession.sessionId, 'code-42'), true);
    await manualSession.completion;
  });

  it('listProviders reports env auth without leaking env secrets and supports custom openai-responses providers', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);
    const envSecret = 'sk-ant-env-secret-must-not-leak';

    await config.update({
      defaultProvider: 'my-responses',
      defaultModel: 'local-r1',
      customProviders: [
        {
          id: 'my-responses',
          name: 'My Responses Server',
          baseUrl: 'http://127.0.0.1:8123/v1',
          api: 'openai-responses',
          models: ['local-r1'],
          keyless: false,
        },
      ],
    });

    const auth = new AuthManager({
      paths,
      config,
      env: { ANTHROPIC_API_KEY: envSecret },
    });

    let statuses = await auth.listProviders();
    assert.equal(JSON.stringify(statuses).includes(envSecret), false);

    const anthropic = statuses.find((s) => s.providerId === 'anthropic');
    assert.equal(anthropic?.configured, true);
    assert.equal(anthropic?.authType, 'env');

    let custom = statuses.find((s) => s.providerId === 'my-responses');
    assert.equal(custom?.configured, false);
    assert.equal(custom?.defaultModel, 'local-r1');

    await auth.setApiKey('my-responses', 'sk-custom-responses-key');
    statuses = await auth.listProviders();
    custom = statuses.find((s) => s.providerId === 'my-responses');
    assert.equal(custom?.configured, true);
    assert.equal(custom?.authType, 'api_key');

    const customModels = await auth.createModelsForProvider('my-responses');
    const model = customModels.getModel('my-responses', 'local-r1');
    assert.equal(model?.api, 'openai-responses');
    assert.equal((await customModels.getAuth('my-responses'))?.auth.apiKey, 'sk-custom-responses-key');

    // removeCredential on missing provider is a no-op and unknown provider rejects
    await auth.removeCredential('does-not-exist');
    await assert.rejects(() => auth.createModelsForProvider('does-not-exist'), /Unknown provider/);
  });

  it('submitOAuthCode buffers a code sent before the manual_code prompt exists', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);

    const dummyModel: Model<'openai-completions'> = {
      id: 'mock-model',
      name: 'Mock Model',
      api: 'openai-completions',
      provider: 'early-code-oauth',
      baseUrl: 'http://127.0.0.1:9999/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 2048,
    };

    const earlyProvider = createProvider({
      id: 'early-code-oauth',
      name: 'Early Code OAuth',
      auth: {
        oauth: {
          name: 'Early Code OAuth',
          login: async (interaction) => {
            interaction.notify({
              type: 'auth_url',
              url: 'https://auth.example.test/early',
              instructions: 'Open browser to sign in.',
            });
            await new Promise((r) => setTimeout(r, 30));
            const code = await interaction.prompt({
              type: 'manual_code',
              message: 'Paste code',
            });
            return {
              type: 'oauth',
              access: `access-${code}`,
              refresh: 'early-refresh',
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [dummyModel],
      api: openAICompletionsApi(),
    });

    const auth = new AuthManager({
      paths,
      config,
      env: {},
      providersFactory: () => [earlyProvider],
    });

    const session = await auth.startOAuthLogin('early-code-oauth');
    assert.equal(auth.submitOAuthCode(session.sessionId, 'early-1'), true);
    await session.completion;

    const saved = JSON.parse(await fs.readFile(paths.defaultPiAuthPath, 'utf8')) as Record<
      string,
      { type: string; access?: string }
    >;
    assert.equal(saved['early-code-oauth']?.access, 'access-early-1');
  });

  it('startOAuthLogin reports acceptsManualCode', async () => {
    const { paths } = await makeTestPaths();
    const config = createConfigStore(paths);

    const dummyModel: Model<'openai-completions'> = {
      id: 'mock-model',
      name: 'Mock Model',
      api: 'openai-completions',
      provider: 'manual-sync-oauth',
      baseUrl: 'http://127.0.0.1:9999/v1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 2048,
    };

    const manualProvider = createProvider({
      id: 'manual-sync-oauth',
      name: 'Manual Sync OAuth',
      auth: {
        oauth: {
          name: 'Manual Sync OAuth',
          login: async (interaction) => {
            interaction.notify({
              type: 'auth_url',
              url: 'https://auth.example.test/manual-sync',
              instructions: 'Authorize or paste code.',
            });
            const code = await interaction.prompt({
              type: 'manual_code',
              message: 'Paste code',
            });
            return {
              type: 'oauth',
              access: `manual-${code}`,
              refresh: 'manual-refresh',
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [dummyModel],
      api: openAICompletionsApi(),
    });

    const deviceOnlyProvider = createProvider({
      id: 'device-only-oauth',
      name: 'Device Only OAuth',
      auth: {
        oauth: {
          name: 'Device Only OAuth',
          login: async (interaction) => {
            interaction.notify({
              type: 'device_code',
              userCode: 'DEV-1234',
              verificationUri: 'https://device.example.test/activate',
            });
            await new Promise((r) => setTimeout(r, 15));
            return {
              type: 'oauth',
              access: 'device-only-access',
              refresh: 'device-only-refresh',
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      models: [{ ...dummyModel, provider: 'device-only-oauth' }],
      api: openAICompletionsApi(),
    });

    const auth = new AuthManager({
      paths,
      config,
      env: {},
      providersFactory: () => [manualProvider, deviceOnlyProvider],
    });

    const manualSession = await auth.startOAuthLogin('manual-sync-oauth');
    assert.equal(manualSession.acceptsManualCode, true);
    assert.equal(auth.submitOAuthCode(manualSession.sessionId, 'code-sync'), true);
    await manualSession.completion;

    const deviceSession = await auth.startOAuthLogin('device-only-oauth');
    assert.equal(deviceSession.acceptsManualCode, false);
    await deviceSession.completion;
  });
});

it('checks only fixed OpenAI metadata, suppresses failures and respects environment fallback', async () => {
  const { paths } = await makeTestPaths();
  const requests: string[] = [];
  const auth = new AuthManager({
    paths, config: createConfigStore(paths), env: { OPENAI_API_KEY: 'synthetic-env' },
    metadataFetch: async (url, init) => {
      requests.push(String(url));
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.method, 'GET');
      assert.equal(init?.body, undefined);
      if (new Headers(init?.headers).get('authorization') !== 'Bearer synthetic-key') throw Error('synthetic-env');
      return Response.json({ object: 'list', data: [] });
    },
  });
  await auth.setApiKey('openai', 'synthetic-key');
  assert.deepEqual(await auth.checkProvider('unsupported'), { status: 'unverified' });
  assert.deepEqual(await auth.checkProvider('openai'), { status: 'verified' });
  await auth.removeCredential('openai');
  assert.equal((await auth.listProviders()).find(p => p.providerId === 'openai')?.authType, 'env');
  assert.deepEqual(await auth.checkProvider('openai'), { status: 'failed' });
  assert.deepEqual(requests, Array(2).fill('https://api.openai.com/v1/models'));
});
