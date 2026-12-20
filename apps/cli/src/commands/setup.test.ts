import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type {
  CustomProviderConfig,
  LocalModelCandidate,
  MachineProfile,
  ProviderAuthStatus,
  TildeConfig,
} from '@tilde/protocol';
import { UsageError } from '../args.js';
import { createCliContext, ExitCode } from '../context.js';
import { createStyle } from '../format.js';
import { runCli } from '../main.js';
import type { PromptIO } from '../prompts.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runOAuthFlow, runSetup } from './setup.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

function makeIo(inputText = ''): {
  io: PromptIO;
  input: PassThrough;
  output: PassThrough;
  getOutput: () => string;
} {
  const input = new PassThrough();
  const output = new PassThrough();
  if (inputText.length > 0) {
    input.end(inputText);
  }
  return {
    io: {
      input,
      output,
      style: createStyle({ enabled: false, theme: 'dark' }),
    },
    input,
    output,
    getOutput: captureStream(output),
  };
}

function makeRawTtyInput(): PassThrough & {
  isTTY: boolean;
  isRaw: boolean;
  setRawMode: (mode: boolean) => void;
} {
  const stream = new PassThrough() as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode: (mode: boolean) => void;
  };
  stream.isTTY = true;
  stream.isRaw = false;
  stream.setRawMode = (mode: boolean) => {
    stream.isRaw = mode;
  };
  return stream;
}

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'desktop',
  distro: {
    id: 'cachyos',
    name: 'CachyOS',
    version: 'rolling',
    prettyName: 'CachyOS Linux',
  },
  kernel: '6.12.0-cachyos',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: false,
  packageManagers: ['pacman', 'paru'],
  session: {
    sessionType: 'wayland',
    desktop: 'Hyprland',
  },
  shell: '/bin/fish',
  cpuModel: 'AMD Ryzen 9',
  memoryGb: 64,
  collectedAt: '2026-12-18T12:00:00.000Z',
};

const ANTHROPIC_PROVIDER: ProviderAuthStatus = {
  providerId: 'anthropic',
  name: 'Anthropic',
  kind: 'builtin',
  configured: true,
  authType: 'oauth',
  supportsOAuth: true,
  models: ['claude-sonnet-4-5', 'claude-opus-4'],
  defaultModel: 'claude-sonnet-4-5',
};

const OPENAI_PROVIDER: ProviderAuthStatus = {
  providerId: 'openai',
  name: 'OpenAI',
  kind: 'builtin',
  configured: false,
  supportsOAuth: true,
  models: ['gpt-5', 'gpt-5-mini'],
  defaultModel: 'gpt-5',
};

async function makeUnavailableSystemctlBin(root: string): Promise<string> {
  const binDir = path.join(root, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return binDir;
}

describe('tilde setup', () => {
  it('uses detected Pi credentials', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};

      fake.respond('auth.detectPi', () => ({
        found: true,
        path: paths.defaultPiAuthPath,
        providers: ['anthropic'],
      }));
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER, OPENAI_PROVIDER]);
      fake.respond('config.get', () => config);
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      const { io, getOutput } = makeIo('\n\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);

      const updates = fake.calls.filter((c) => c.method === 'config.update');
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0]!.params, {
        defaultProvider: 'anthropic',
        defaultModel: 'claude-sonnet-4-5',
      });

      const out = getOutput();
      assert.match(out, /cloud provider.*machine profile.*memory/i);
      assert.match(out, /shell commands.*your user account/i);
      assert.ok(out.includes(`Found your Pi sign-ins at ${paths.defaultPiAuthPath} (anthropic). Use them?`));
      assert.ok(out.includes('CachyOS · Hyprland (Wayland) · pacman, paru · 64 GB'));
      assert.ok(out.includes('You\'re all set. Try: tilde ask "what is using my disk?"'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('shows Pi auth error calmly and continues to method selection', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
        error: 'INVALID_AUTH_FILE',
      }));
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER]);
      fake.respond('auth.setApiKey', () => ({ ok: true as const }));
      fake.respond('config.get', () => config);
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Method 2 (API key), Provider 1 (Anthropic), key, Enter for first model
      const { io, getOutput } = makeIo('2\n1\nsk-ant-test-secret-123\n\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);
      const out = getOutput();
      assert.ok(out.includes('INVALID_AUTH_FILE'));
      assert.ok(out.includes('Sign in with a subscription'));
      assert.ok(!out.includes('sk-ant-test-secret-123'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('headless OAuth with a pasted redirect URL does not open browser under SSH_CONNECTION', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const markerFile = path.join(root, 'xdg-open-called');
      await fs.writeFile(
        path.join(binDir, 'xdg-open'),
        `#!/bin/sh\nprintf '%s' "$1" > "${markerFile}"\nexit 0\n`,
        { mode: 0o755 },
      );

      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};
      const redirectUrl = 'http://127.0.0.1:1455/auth/callback?code=abc&state=test&client_id=client';

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => [OPENAI_PROVIDER]);
      fake.respond('auth.startOAuth', () => ({
        sessionId: 's1',
        authUrl: 'https://auth.example/x',
        instructions: 'Open this URL to sign in.',
        acceptsManualCode: true,
      }));
      fake.respond('auth.submitOAuthCode', () => {
        setImmediate(() => {
          fake.emit({
            type: 'oauth_completed',
            sessionId: 's1',
            providerId: 'openai',
            timestamp: '2026-12-18T12:00:00.000Z',
          });
        });
        return { accepted: true };
      });
      fake.respond('config.get', () => config);
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Method 1 (OAuth), Provider 1 (OpenAI), redirect URL, Enter for first model
      const { io, getOutput } = makeIo(`1\n1\n${redirectUrl}\n\n`);
      const ctx = createCliContext({
        env: {
          ...env,
          PATH: binDir,
          DISPLAY: ':0',
          SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22',
          NO_COLOR: '1',
        },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);

      const submitCall = fake.calls.find((c) => c.method === 'auth.submitOAuthCode');
      assert.ok(submitCall);
      assert.deepEqual(submitCall.params, {
        sessionId: 's1',
        code: redirectUrl,
      });

      await assert.rejects(fs.access(markerFile));
      const out = getOutput();
      assert.ok(out.includes('https://auth.example/x'));
      assert.match(out, /127\.0\.0\.1:1455/);
      assert.match(out, /Paste the full callback URL/i);
      assert.doesNotMatch(out, /Paste the code or/);
      assert.ok(!out.includes(redirectUrl));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('OAuth opens browser via xdg-open when DISPLAY is set and SSH_CONNECTION is not', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const markerFile = path.join(root, 'xdg-open-url');
      await fs.writeFile(
        path.join(binDir, 'xdg-open'),
        `#!/bin/sh\nprintf '%s' "$1" > "${markerFile}"\nexit 0\n`,
        { mode: 0o755 },
      );

      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => [OPENAI_PROVIDER]);
      fake.respond('auth.startOAuth', () => {
        setTimeout(() => {
          fake.emit({
            type: 'oauth_completed',
            sessionId: 's-browser',
            providerId: 'openai',
            timestamp: '2026-12-18T12:00:00.000Z',
          });
        }, 50);
        return {
          sessionId: 's-browser',
          authUrl: 'https://auth.example/browser',
          instructions: 'Finish in your browser.',
          acceptsManualCode: true,
        };
      });
      fake.respond('config.get', () => config);
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Method 1 (OAuth), Provider 1 (OpenAI), leave manual input open so abort cleans it up, then model \n
      const { io, input } = makeIo();
      input.write('1\n1\n');
      const ctx = createCliContext({
        env: {
          ...env,
          PATH: binDir,
          DISPLAY: ':0',
          NO_COLOR: '1',
        },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const setupPromise = runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      setTimeout(() => input.write('\n'), 100);
      const code = await setupPromise;
      assert.equal(code, ExitCode.Ok);
      assert.equal(await fs.readFile(markerFile, 'utf8'), 'https://auth.example/browser');
      assert.equal(fake.calls.filter((c) => c.method === 'auth.submitOAuthCode').length, 0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('OAuth completion arriving before the start response is not lost', async () => {
    const fake = new FakeDaemonClient();
    let browserOpened = false;

    fake.respond('auth.startOAuth', () => {
      fake.emit({
        type: 'oauth_completed',
        sessionId: 's-fast',
        providerId: 'openai',
        timestamp: '2026-12-18T12:00:00.000Z',
      });
      return {
        sessionId: 's-fast',
        authUrl: 'https://auth.example/fast',
        instructions: 'Completing immediately.',
        acceptsManualCode: true,
      };
    });

    const { io } = makeIo();
    const result = await runOAuthFlow(fake, 'openai', io, {
      openBrowser: async () => {
        browserOpened = true;
      },
    });

    assert.equal(result, 'completed');
    assert.equal(browserOpened, false);
    assert.equal(fake.calls.filter((c) => c.method === 'auth.submitOAuthCode').length, 0);
  });

  it('device-code OAuth prints the code and waits for completion', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('auth.startOAuth', () => {
      setTimeout(() => {
        fake.emit({
          type: 'oauth_completed',
          sessionId: 's-device',
          providerId: 'github-copilot',
          timestamp: '2026-12-18T12:00:00.000Z',
        });
      }, 20);
      return {
        sessionId: 's-device',
        authUrl: 'https://github.com/login/device',
        deviceCode: 'ABCD-1234',
        instructions: 'Enter the code in your browser.',
        acceptsManualCode: false,
      };
    });

    const { io, getOutput } = makeIo();
    const result = await runOAuthFlow(fake, 'github-copilot', io, {
      openBrowser: async () => undefined,
    });

    assert.equal(result, 'completed');
    assert.ok(getOutput().includes('Code: ABCD-1234'));
    assert.equal(fake.calls.filter((c) => c.method === 'auth.submitOAuthCode').length, 0);
  });

  it('Ctrl+C during OAuth cancels the session', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => [OPENAI_PROVIDER]);
      fake.respond('auth.startOAuth', () => ({
        sessionId: 's1',
        authUrl: 'https://auth.example/cancel',
        instructions: 'Sign in.',
        acceptsManualCode: true,
      }));
      fake.respond('auth.cancelOAuth', () => ({ cancelled: true }));
      fake.respond('config.get', () => ({}));

      // Method 1 (OAuth), Provider 1 (OpenAI), then EOF on input stream
      const { io } = makeIo('1\n1\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Interrupted);

      const cancelCall = fake.calls.find((c) => c.method === 'auth.cancelOAuth');
      assert.ok(cancelCall);
      assert.deepEqual(cancelCall.params, { sessionId: 's1' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('oauth_failed shows redacted error and offers retry or choose another method', async () => {
    const fake = new FakeDaemonClient();
    let attempt = 0;
    const submittedCode = 'secret-oauth-code-xyz';

    fake.respond('auth.startOAuth', () => {
      attempt += 1;
      return {
        sessionId: `s-${attempt}`,
        authUrl: `https://auth.example/attempt-${attempt}`,
        instructions: 'Sign in.',
        acceptsManualCode: true,
      };
    });
    fake.respond('auth.submitOAuthCode', ({ sessionId }) => {
      setImmediate(() => {
        if (attempt === 1) {
          fake.emit({
            type: 'oauth_failed',
            sessionId,
            providerId: 'openai',
            error: `invalid code ${submittedCode}`,
            timestamp: '2026-12-18T12:00:00.000Z',
          });
        } else {
          fake.emit({
            type: 'oauth_completed',
            sessionId,
            providerId: 'openai',
            timestamp: '2026-12-18T12:00:01.000Z',
          });
        }
      });
      return { accepted: true };
    });

    // Submit code on attempt 1 -> fails -> choose retry (1) -> submit code on attempt 2 -> succeeds
    const { io, getOutput } = makeIo(`${submittedCode}\n1\nsecond-code-ok\n`);
    const result = await runOAuthFlow(fake, 'openai', io, {
      openBrowser: async () => undefined,
    });

    assert.equal(result, 'completed');
    assert.equal(attempt, 2);
    const out = getOutput();
    assert.ok(out.includes('invalid code [REDACTED]'));
    assert.ok(!out.includes(submittedCode));
    assert.ok(out.includes('Retry sign-in'));
    assert.ok(out.includes('Choose another method'));
  });

  it('oauth_failed choose another method returns to provider method selection in runSetup', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER]);
      fake.respond('auth.startOAuth', () => {
        setImmediate(() => {
          fake.emit({
            type: 'oauth_failed',
            sessionId: 's-fail',
            providerId: 'anthropic',
            error: 'browser flow unavailable',
            timestamp: '2026-12-18T12:00:00.000Z',
          });
        });
        return {
          sessionId: 's-fail',
          authUrl: 'https://auth.example/fail',
          instructions: 'Sign in.',
          acceptsManualCode: true,
        };
      });
      fake.respond('auth.setApiKey', () => ({ ok: true as const }));
      fake.respond('config.get', () => config);
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Method 1 (OAuth) -> Provider 1 -> fails -> Choose another method (2) -> Method 2 (API key) -> Provider 1 -> key -> Enter for model
      const { io, input, output } = makeIo();
      output.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('What would you like to do?')) {
          input.end('2\n2\n1\nsk-fallback-key-999\n\n');
        }
      });
      input.write('1\n1\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);
      assert.equal(
        fake.calls.find((c) => c.method === 'auth.setApiKey')?.params &&
          (fake.calls.find((c) => c.method === 'auth.setApiKey')!.params as { apiKey: string }).apiKey,
        'sk-fallback-key-999',
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('API key input is masked and never echoed', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};
      const apiKey = 'sk-super-secret-value-42';

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER]);
      fake.respond('auth.setApiKey', () => ({ ok: true as const }));
      fake.respond('config.get', () => config);
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      const input = makeRawTtyInput();
      const output = new PassThrough();
      const getOutput = captureStream(output);
      const io: PromptIO = {
        input,
        output,
        style: createStyle({ enabled: false, theme: 'dark' }),
      };

      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: input,
        stdout: output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const setupPromise = runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      // Method 2 (API key), Provider 1 (Anthropic), wait for secret prompt, send key, Enter for model
      input.write('2\r');
      setTimeout(() => input.write('1\r'), 20);
      setTimeout(() => input.write(`${apiKey}\r`), 40);
      setTimeout(() => input.write('\r'), 60);

      const code = await setupPromise;
      assert.equal(code, ExitCode.Ok);

      const setKeyCall = fake.calls.find((c) => c.method === 'auth.setApiKey');
      assert.deepEqual(setKeyCall?.params, { providerId: 'anthropic', apiKey });
      assert.ok(!getOutput().includes(apiKey));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('redacts API key from thrown errors when auth.setApiKey fails', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const apiKey = 'sk-leaked-by-daemon-777';

      fake.respond('auth.setApiKey', () => {
        throw new Error(`Rejected key ${apiKey}`);
      });

      const stdin = new PassThrough();
      stdin.end(`${apiKey}\n`);
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      await assert.rejects(
        () =>
          runSetup(ctx, {
            kind: 'setup',
            providerId: 'anthropic',
            apiKeyFromStdin: true,
          }),
        (err: Error) => {
          assert.ok(!err.message.includes(apiKey));
          assert.ok(err.message.includes('[REDACTED]'));
          return true;
        },
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('local probe persists a keyless custom provider', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const existingProvider: CustomProviderConfig = {
        id: 'local-other',
        name: 'Other',
        baseUrl: 'http://127.0.0.1:9999/v1',
        api: 'openai-completions',
        models: ['other-model'],
        keyless: true,
      };
      const staleOllama: CustomProviderConfig = {
        id: 'local-ollama',
        name: 'Ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        api: 'openai-completions',
        models: ['old-model'],
        keyless: true,
      };
      const config: TildeConfig = {
        customProviders: [existingProvider, staleOllama],
      };
      const candidates: LocalModelCandidate[] = [
        { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'qwen3:8b' },
      ];

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => []);
      fake.respond('auth.probeLocal', () => candidates);
      fake.respond('config.get', () => ({ ...config }));
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Method 3 (local), default endpoint (Enter), default first model (Enter)
      const { io } = makeIo('3\n\n\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);

      const updates = fake.calls.filter((c) => c.method === 'config.update');
      assert.equal(updates.length, 2);
      const customUpdate = updates[0]!.params as { customProviders: CustomProviderConfig[] };
      assert.deepEqual(customUpdate.customProviders, [
        existingProvider,
        {
          id: 'local-ollama',
          name: 'Ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['qwen3:8b'],
          keyless: true,
        },
      ]);
      assert.deepEqual(updates[1]!.params, {
        defaultProvider: 'local-ollama',
        defaultModel: 'qwen3:8b',
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('local probe prompts for an endpoint URL when no default server is found', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const config: TildeConfig = {};
      let probeCount = 0;

      fake.respond('auth.detectPi', () => ({
        found: false,
        path: paths.defaultPiAuthPath,
        providers: [],
      }));
      fake.respond('auth.listProviders', () => []);
      fake.respond('auth.probeLocal', (params) => {
        probeCount += 1;
        if (probeCount === 1) {
          return [];
        }
        assert.deepEqual(params?.endpoints, [
          { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
        ]);
        return [
          { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'qwen3:8b' },
        ];
      });
      fake.respond('config.get', () => ({ ...config }));
      fake.respond('config.update', (patch) => {
        Object.assign(config, patch);
        return { ...config };
      });
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Method 3 (local), Enter default endpoint URL, Enter group, Enter model
      const { io } = makeIo('3\n\n\n\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);
      assert.equal(probeCount, 2);
      const updates = fake.calls.filter((c) => c.method === 'config.update');
      const customUpdate = updates[0]!.params as { customProviders: CustomProviderConfig[] };
      assert.deepEqual(customUpdate.customProviders[0], {
        id: 'local-ollama',
        name: 'Ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        api: 'openai-completions',
        models: ['qwen3:8b'],
        keyless: true,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('filters models and caps select list to 15 matches', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const models = Array.from({ length: 20 }, (_, i) => `claude-model-${String(i + 1).padStart(2, '0')}`);

      fake.respond('auth.detectPi', () => ({
        found: true,
        path: paths.defaultPiAuthPath,
        providers: ['anthropic'],
      }));
      fake.respond('auth.listProviders', () => [
        { ...ANTHROPIC_PROVIDER, models, defaultModel: models[0] },
      ]);
      fake.respond('config.get', () => ({}));
      fake.respond('config.update', () => ({}));
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Accept Pi sign-ins, filter by "claude-model-", choose item 2
      const { io, getOutput } = makeIo('\nclaude-model-\n2\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io);
      assert.equal(code, ExitCode.Ok);
      const out = getOutput();
      assert.ok(out.includes('claude-model-15'));
      assert.ok(!out.includes('claude-model-16'));
      assert.deepEqual(fake.calls.find((c) => c.method === 'config.update')?.params, {
        defaultProvider: 'anthropic',
        defaultModel: 'claude-model-02',
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('prompts to enable installed disabled systemd user unit and hints when unit is missing', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = path.join(root, 'bin');
      await fs.mkdir(binDir, { recursive: true });
      const enableLog = path.join(root, 'systemctl-args');
      await fs.writeFile(
        path.join(binDir, 'systemctl'),
        `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "show-environment" ]; then exit 0; fi
if [ "$1" = "--user" ] && [ "$2" = "cat" ]; then exit 0; fi
if [ "$1" = "--user" ] && [ "$2" = "is-active" ]; then exit 3; fi
if [ "$1" = "--user" ] && [ "$2" = "is-enabled" ]; then printf "disabled\\n"; exit 1; fi
if [ "$1" = "--user" ] && [ "$2" = "enable" ]; then printf '%s' "$*" > "${enableLog}"; exit 0; fi
exit 1
`,
        { mode: 0o755 },
      );

      const fake = new FakeDaemonClient();
      fake.respond('auth.detectPi', () => ({
        found: true,
        path: paths.defaultPiAuthPath,
        providers: ['anthropic'],
      }));
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER]);
      fake.respond('config.get', () => ({}));
      fake.respond('config.update', () => ({}));
      fake.respond('profile.get', () => SAMPLE_PROFILE);

      // Accept Pi, first model, accept systemd enable
      const { io } = makeIo('\n\n\n');
      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: io.input,
        stdout: io.output,
        stderr: new PassThrough(),
        connect: async () => fake,
      });

      assert.equal(await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }, io), ExitCode.Ok);
      assert.equal(
        await fs.readFile(enableLog, 'utf8'),
        '--user enable --now tilde-agentd.service',
      );

      // Now test unit not installed hint
      const missingUnitBin = path.join(root, 'bin-missing');
      await fs.mkdir(missingUnitBin, { recursive: true });
      await fs.writeFile(
        path.join(missingUnitBin, 'systemctl'),
        '#!/bin/sh\nif [ "$1" = "--user" ] && [ "$2" = "show-environment" ]; then exit 0; fi\nexit 1\n',
        { mode: 0o755 },
      );
      const fake2 = new FakeDaemonClient();
      fake2.respond('auth.detectPi', () => ({
        found: true,
        path: paths.defaultPiAuthPath,
        providers: ['anthropic'],
      }));
      fake2.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER]);
      fake2.respond('config.get', () => ({}));
      fake2.respond('config.update', () => ({}));
      fake2.respond('profile.get', () => SAMPLE_PROFILE);

      const { io: io2, getOutput: getOutput2 } = makeIo('\n\n');
      const ctx2 = createCliContext({
        env: { ...env, PATH: missingUnitBin, NO_COLOR: '1' },
        paths,
        stdin: io2.input,
        stdout: io2.output,
        stderr: new PassThrough(),
        connect: async () => fake2,
      });
      assert.equal(await runSetup(ctx2, { kind: 'setup', apiKeyFromStdin: false }, io2), ExitCode.Ok);
      assert.ok(getOutput2().includes('scripts/install.sh installs the optional unit'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('non-interactive --api-key-stdin sets key and defaults without echoing the key', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      const apiKey = 'sk-stdin-secret-888';

      fake.respond('auth.setApiKey', () => ({ ok: true as const }));
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER]);
      fake.respond('config.update', () => ({}));

      const stdin = new PassThrough();
      stdin.end(`  ${apiKey}\n`);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const getStdout = captureStream(stdout);
      const getStderr = captureStream(stderr);

      const ctx = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin,
        stdout,
        stderr,
        connect: async () => fake,
      });

      const code = await runCli(
        ['setup', '--provider', 'anthropic', '--api-key-stdin'],
        ctx,
      );
      assert.equal(code, ExitCode.Ok);
      assert.deepEqual(fake.calls.find((c) => c.method === 'auth.setApiKey')?.params, {
        providerId: 'anthropic',
        apiKey,
      });
      assert.deepEqual(fake.calls.find((c) => c.method === 'config.update')?.params, {
        defaultProvider: 'anthropic',
        defaultModel: 'claude-sonnet-4-5',
      });
      assert.ok(!getStdout().includes(apiKey));
      assert.ok(!getStderr().includes(apiKey));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('non-interactive --provider --model requires provider to be configured', async () => {
    const { root, paths, env } = await makeTempPaths();
    try {
      const binDir = await makeUnavailableSystemctlBin(root);
      const fake = new FakeDaemonClient();
      fake.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER, OPENAI_PROVIDER]);
      fake.respond('config.update', () => ({}));

      const stderr1 = new PassThrough();
      const getStderr1 = captureStream(stderr1);
      const ctxUnconfigured = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: stderr1,
        connect: async () => fake,
      });

      const failCode = await runSetup(ctxUnconfigured, {
        kind: 'setup',
        providerId: 'openai',
        modelId: 'gpt-5',
        apiKeyFromStdin: false,
      });
      assert.equal(failCode, ExitCode.Error);
      assert.ok(getStderr1().includes('openai'));
      assert.equal(fake.calls.filter((c) => c.method === 'config.update').length, 0);

      const fake2 = new FakeDaemonClient();
      fake2.respond('auth.listProviders', () => [ANTHROPIC_PROVIDER, OPENAI_PROVIDER]);
      fake2.respond('config.update', () => ({}));

      const ctxConfigured = createCliContext({
        env: { ...env, PATH: binDir, NO_COLOR: '1' },
        paths,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        connect: async () => fake2,
      });

      const okCode = await runSetup(ctxConfigured, {
        kind: 'setup',
        providerId: 'anthropic',
        modelId: 'claude-opus-4',
        apiKeyFromStdin: false,
      });
      assert.equal(okCode, ExitCode.Ok);
      assert.deepEqual(fake2.calls.find((c) => c.method === 'config.update')?.params, {
        defaultProvider: 'anthropic',
        defaultModel: 'claude-opus-4',
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('no tty without flags is a usage error', async () => {
    const ctx = createCliContext({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      connect: async () => {
        throw new Error('connect must not be called');
      },
    });

    await assert.rejects(
      () => runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false }),
      (err: unknown) => {
        assert.ok(err instanceof UsageError);
        assert.equal(
          err.message,
          'setup is interactive; for scripts use --provider <id> --api-key-stdin [--model <id>]',
        );
        return true;
      },
    );

    const stderr = new PassThrough();
    const getStderr = captureStream(stderr);
    const cliCtx = createCliContext({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr,
      connect: async () => {
        throw new Error('connect must not be called');
      },
    });
    const code = await runCli(['setup'], cliCtx);
    assert.equal(code, ExitCode.Usage);
    assert.ok(
      getStderr().includes(
        'setup is interactive; for scripts use --provider <id> --api-key-stdin [--model <id>]',
      ),
    );
  });

  it('does not trigger unhandledRejection when daemon disconnects during auth.startOAuth', async () => {
    const fake = new FakeDaemonClient();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      fake.respond('auth.startOAuth', async () => {
        fake.disconnect(new Error('socket closed'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        return {
          sessionId: 's-disconnect',
          authUrl: 'https://auth.example/disconnect',
          instructions: 'Should not print.',
          acceptsManualCode: true,
        };
      });

      const { io } = makeIo();
      await assert.rejects(
        () =>
          runOAuthFlow(fake, 'openai', io, {
            openBrowser: async () => undefined,
          }),
        /Daemon connection closed during OAuth sign-in|Daemon disconnected/,
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('cancels OAuth session on SIGINT after submitting a manual code', async () => {
    const fake = new FakeDaemonClient();
    let submitted = false;
    fake.respond('auth.startOAuth', () => ({
      sessionId: 's-sigint',
      authUrl: 'https://auth.example/sigint',
      instructions: 'Paste code and wait.',
      acceptsManualCode: true,
    }));
    fake.respond('auth.submitOAuthCode', () => {
      submitted = true;
      return { accepted: true };
    });
    fake.respond('auth.cancelOAuth', () => ({ cancelled: true }));

    const { io } = makeIo('manual-code-123\n');
    const flowPromise = runOAuthFlow(fake, 'openai', io, {
      openBrowser: async () => undefined,
    });

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1000;
      const poll = (): void => {
        if (submitted) {
          resolve();
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error('Timed out waiting for auth.submitOAuthCode'));
          return;
        }
        setTimeout(poll, 5);
      };
      poll();
    });

    const sigintListenersBefore = process.listenerCount('SIGINT');
    assert.ok(sigintListenersBefore > 0, 'SIGINT handler must be registered while waiting after submit');

    process.emit('SIGINT');
    const result = await flowPromise;
    assert.equal(result, 'cancelled');

    const cancelCall = fake.calls.find((c) => c.method === 'auth.cancelOAuth');
    assert.ok(cancelCall);
    assert.deepEqual(cancelCall.params, { sessionId: 's-sigint' });
  });
});
