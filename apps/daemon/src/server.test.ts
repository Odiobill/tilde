import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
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
import {
  createAuthManager,
  createConfigStore,
  createTildeEngine,
  type AuthManager,
  type TildeEngine,
} from '@tilde/core';
import { createMemoryStore, PlanStore } from '@tilde/linux';
import {
  createFrameDecoder,
  encodeFrame,
  resolveRuntimePaths,
  type ConversationMessage,
  type ConversationSummary,
  type DaemonEvent,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type LocalModelCandidate,
  type MachineProfile,
  type PlanCheckPayload,
  type ProviderAuthStatus,
  type RuntimePaths,
  type TaskSummary,
  type TildeConfig,
  type TildeEvent,
} from '@tilde/protocol';
import {
  createDaemonServer,
  DaemonAlreadyRunningError,
  type DaemonServer,
} from './index.js';

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-daemon-test',
  distro: { id: 'cachyos', name: 'CachyOS Linux', version: '', prettyName: 'CachyOS Linux' },
  kernel: '6.12.5-cachyos',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: true,
  packageManagers: ['pacman', 'paru', 'flatpak'],
  session: { sessionType: 'wayland', desktop: 'Hyprland' },
  shell: '/bin/zsh',
  user: 'davide',
  homeDir: '/home/davide',
  cpuModel: 'AMD Ryzen 9 7950X',
  cpuCores: 16,
  memoryGb: 64,
  rootDiskFreeGb: 120.5,
  homeDiskFreeGb: 450.2,
  gpus: ['AMD Radeon RX 7900 XTX'],
  audioStack: 'pipewire',
  networkManager: 'NetworkManager',
  collectedAt: '2026-12-18T12:00:00.000Z',
};

const tempDirs: string[] = [];
const serversToStop: DaemonServer[] = [];
const enginesToClose: TildeEngine[] = [];
const clientsToClose: RpcClient[] = [];

interface RpcClient {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  sendRaw(raw: string): void;
  events: TildeEvent[];
  waitForEvent<T extends TildeEvent['type']>(
    type: T,
    predicate?: (event: Extract<TildeEvent, { type: T }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<TildeEvent, { type: T }>>;
  waitForRawResponse(predicate: (res: JsonRpcResponse) => boolean, timeoutMs?: number): Promise<JsonRpcResponse>;
  close(): Promise<void>;
}

async function makeTestEnv(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-daemon-test-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

function buildFauxModels(
  providerId: string,
  stepFn: (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>,
  options?: { tokensPerSecond?: number; tokenSize?: { min?: number; max?: number } },
): Models {
  const faux = fauxProvider({
    provider: providerId,
    models: [{ id: `${providerId}-model`, name: `${providerId} Model` }],
    tokensPerSecond: options?.tokensPerSecond,
    tokenSize: options?.tokenSize,
  });
  const nextResponse = async (ctx: TranscriptContext): Promise<AssistantMessage> => {
    faux.appendResponses([nextResponse]);
    return await stepFn(ctx);
  };
  faux.setResponses([nextResponse]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

function lastUserText(ctx: TranscriptContext): string {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const msg = ctx.messages[i];
    if (msg?.role === 'user') {
      if (typeof msg.content === 'string') return msg.content;
      return msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
    }
  }
  return '';
}

class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

async function sendReviewed(
  client: RpcClient,
  conversationId: string,
  content: string,
  extra?: { requestId?: string; contextRevision?: string; draftRevision?: string },
): Promise<{ submissionId: string }> {
  const ctx =
    extra?.contextRevision !== undefined
      ? { revision: extra.contextRevision }
      : await client.call<{ revision: string }>('context.get', { conversationId });
  return await client.call<{ submissionId: string }>('conversations.send', {
    conversationId,
    content,
    requestId: extra?.requestId ?? `test-req-${Math.random().toString(36).slice(2, 10)}`,
    contextRevision: ctx.revision,
    ...(extra?.draftRevision !== undefined ? { draftRevision: extra.draftRevision } : {}),
  });
}

async function connectRpcClient(socketPath: string): Promise<RpcClient> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(socketPath);
    const onErr = (err: Error): void => {
      s.destroy();
      reject(err);
    };
    s.once('error', onErr);
    s.once('connect', () => {
      s.off('error', onErr);
      resolve(s);
    });
  });

  let nextId = 1;
  const pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  const events: TildeEvent[] = [];
  const eventWaiters = new Set<(event: TildeEvent) => void>();
  const rawResponses: JsonRpcResponse[] = [];
  const rawResponseWaiters = new Set<(res: JsonRpcResponse) => void>();

  const decode = createFrameDecoder(
    (msg) => {
      if (typeof msg !== 'object' || msg === null) {
        return;
      }
      const record = msg as Record<string, unknown>;
      if ('id' in record && (typeof record.id === 'string' || typeof record.id === 'number' || record.id === null)) {
        const res = msg as JsonRpcResponse;
        rawResponses.push(res);
        for (const waiter of [...rawResponseWaiters]) {
          waiter(res);
        }
        if (res.id !== null) {
          const entry = pending.get(res.id);
          if (entry) {
            pending.delete(res.id);
            if (res.error) {
              entry.reject(new RpcError(res.error.code, res.error.message, res.error.data));
            } else {
              entry.resolve(res.result);
            }
          }
        }
        return;
      }
      if (record.method === 'event' && record.params && typeof record.params === 'object') {
        const note = msg as JsonRpcNotification<TildeEvent>;
        const evt = note.params!;
        events.push(evt);
        for (const waiter of [...eventWaiters]) {
          waiter(evt);
        }
      }
    },
    () => {
      // Ignore malformed server frames in tests
    },
  );

  socket.on('data', (chunk) => decode(chunk));
  socket.on('close', () => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error('Socket closed before RPC response arrived'));
    }
  });
  socket.on('error', () => {
    // Handled via close
  });

  const client: RpcClient = {
    events,
    call<T = unknown>(method: string, params?: unknown): Promise<T> {
      const id = nextId++;
      const req: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        socket.write(encodeFrame(req));
      });
    },
    sendRaw(raw: string): void {
      socket.write(raw);
    },
    waitForEvent<T extends TildeEvent['type']>(
      type: T,
      predicate: (event: Extract<TildeEvent, { type: T }>) => boolean = () => true,
      timeoutMs = 10_000,
    ): Promise<Extract<TildeEvent, { type: T }>> {
      const existing = events.find(
        (e): e is Extract<TildeEvent, { type: T }> =>
          e.type === type && predicate(e as Extract<TildeEvent, { type: T }>),
      );
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          eventWaiters.delete(onEvent);
          reject(new Error(`Timed out waiting for IPC event "${type}" after ${timeoutMs}ms`));
        }, timeoutMs);
        const onEvent = (evt: TildeEvent): void => {
          if (evt.type === type && predicate(evt as Extract<TildeEvent, { type: T }>)) {
            clearTimeout(timer);
            eventWaiters.delete(onEvent);
            resolve(evt as Extract<TildeEvent, { type: T }>);
          }
        };
        eventWaiters.add(onEvent);
      });
    },
    waitForRawResponse(
      predicate: (res: JsonRpcResponse) => boolean,
      timeoutMs = 5_000,
    ): Promise<JsonRpcResponse> {
      const existing = rawResponses.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          rawResponseWaiters.delete(onRes);
          reject(new Error(`Timed out waiting for raw JSON-RPC response after ${timeoutMs}ms`));
        }, timeoutMs);
        const onRes = (res: JsonRpcResponse): void => {
          if (predicate(res)) {
            clearTimeout(timer);
            rawResponseWaiters.delete(onRes);
            resolve(res);
          }
        };
        rawResponseWaiters.add(onRes);
      });
    },
    async close(): Promise<void> {
      if (socket.destroyed) return;
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.end();
        setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 100);
      });
    },
  };

  clientsToClose.push(client);
  return client;
}

async function createDeadUnixSocketFile(socketPath: string): Promise<void> {
  await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const net = require("node:net");
const s = net.createServer();
s.listen(${JSON.stringify(socketPath)}, () => { process.stdout.write("READY\\n"); });
setInterval(() => {}, 60000);`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        resolve();
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!out.includes('READY')) {
        reject(new Error(`Helper exited early with code ${code}`));
      }
    });
  });

  child.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
}

afterEach(async () => {
  while (clientsToClose.length > 0) {
    const client = clientsToClose.pop();
    if (client) {
      await client.close().catch(() => undefined);
    }
  }
  while (serversToStop.length > 0) {
    const server = serversToStop.pop();
    if (server) {
      await server.stop().catch(() => undefined);
    }
  }
  while (enginesToClose.length > 0) {
    const engine = enginesToClose.pop();
    if (engine) {
      await engine.close().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('DaemonServer & tilde-agentd IPC', () => {
  it('creates 0700 socket dir and 0600 socket, handles health and JSON-RPC error cases', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    assert.equal(server.socketPath, paths.socketPath);

    const dirStat = await fs.lstat(paths.socketDir);
    assert.equal(dirStat.mode & 0o777, 0o700);

    const sockStat = await fs.lstat(paths.socketPath);
    assert.ok(sockStat.isSocket());
    assert.equal(sockStat.mode & 0o777, 0o600);

    const client = await connectRpcClient(paths.socketPath);
    const health = await client.call<{ ok: boolean; pid: number; version: string }>('health');
    assert.equal(health.ok, true);
    assert.equal(health.pid, process.pid);
    assert.equal(typeof health.version, 'string');
    assert.ok(health.version.length > 0);

    // Malformed JSON triggers -32700 parse error without corrupting subsequent calls
    client.sendRaw('{not valid json\n');
    const parseErrRes = await client.waitForRawResponse(
      (res) => res.id === null && res.error?.code === -32700,
    );
    assert.equal(parseErrRes.error?.code, -32700);

    // Unknown method returns -32601
    await assert.rejects(
      () => client.call('does.not.exist'),
      (err: unknown) => err instanceof RpcError && err.code === -32601,
    );

    // Invalid params returns -32602
    await assert.rejects(
      () => client.call('conversations.get', {}),
      (err: unknown) => err instanceof RpcError && err.code === -32602,
    );
    await assert.rejects(
      () => client.call('plans.decide', { planId: 'p1', decision: 'invalid' }),
      (err: unknown) => err instanceof RpcError && err.code === -32602,
    );
    await assert.rejects(
      () => client.call('plans.notifyElevationStarted', { planId: 'p1', pid: -5 }),
      (err: unknown) => err instanceof RpcError && err.code === -32602,
    );
    await assert.rejects(
      () => client.call('config.update', { unknownField: 123 }),
      (err: unknown) => err instanceof RpcError && err.code === -32602,
    );
    for (const forbiddenId of ['__proto__', 'constructor', 'prototype']) {
      await assert.rejects(
        () =>
          client.call('config.update', {
            customProviders: [
              {
                id: forbiddenId,
                name: 'Forbidden',
                baseUrl: 'http://127.0.0.1:11434/v1',
                models: ['m1'],
              },
            ],
          }),
        (err: unknown) => err instanceof RpcError && err.code === -32602,
      );
    }

    // Connection remains healthy after errors
    const healthAgain = await client.call<{ ok: boolean; pid: number; version: string }>('health');
    assert.equal(healthAgain.ok, true);

    await client.close();
    await server.stop();

    await assert.rejects(() => fs.lstat(paths.socketPath), { code: 'ENOENT' });

    // Calling start() while stop() is still in flight awaits stopPromise cleanly
    await server.start();
    const stopInFlight = server.stop();
    await server.start();
    await stopInFlight;
    const restartClient = await connectRpcClient(paths.socketPath);
    assert.equal((await restartClient.call<{ ok: boolean }>('health')).ok, true);
    await restartClient.close();
    await server.stop();
    await assert.rejects(() => fs.lstat(paths.socketPath), { code: 'ENOENT' });
  });

  it('recovers from dead stale sockets and rejects a second live daemon with DAEMON_ALREADY_RUNNING (Review Focus #1)', async () => {
    const { paths } = await makeTestEnv();
    await createDeadUnixSocketFile(paths.socketPath);

    const deadStat = await fs.lstat(paths.socketPath);
    assert.ok(deadStat.isSocket());

    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server1 = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server1);
    await server1.start();

    const client = await connectRpcClient(paths.socketPath);
    const health1 = await client.call<{ ok: boolean; pid: number }>('health');
    assert.equal(health1.ok, true);
    assert.equal(health1.pid, process.pid);

    // Attempting to start a second server on the same live socket must throw DAEMON_ALREADY_RUNNING
    const server2 = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server2);
    await assert.rejects(
      () => server2.start(),
      (err: unknown) =>
        err instanceof DaemonAlreadyRunningError &&
        err.code === 'DAEMON_ALREADY_RUNNING' &&
        /DAEMON_ALREADY_RUNNING/.test(err.message),
    );

    // Calling stop() on failed server2 must NOT unlink server1's live socket
    await server2.stop();
    const liveStat = await fs.lstat(paths.socketPath);
    assert.ok(liveStat.isSocket());

    const healthAfter = await client.call<{ ok: boolean }>('health');
    assert.equal(healthAfter.ok, true);

    // Refuses symlinked socketPath or unsafe socketDir permissions with UNSAFE_PRIVATE_DIR
    const symEnv = await makeTestEnv();
    await fs.mkdir(symEnv.paths.socketDir, { recursive: true, mode: 0o700 });
    await fs.symlink(path.join(symEnv.root, 'elsewhere'), symEnv.paths.socketPath);
    const symServer = createDaemonServer({
      paths: symEnv.paths,
      engine,
      config,
      auth,
      memory,
    });
    serversToStop.push(symServer);
    await assert.rejects(
      () => symServer.start(),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === 'UNSAFE_PRIVATE_DIR',
    );
  });

  it('exposes profile, config, memory, local probe, and auth RPCs without leaking secrets', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);

    // profile.get & profile.refresh
    const profile = await client.call<MachineProfile>('profile.get');
    assert.equal(profile.distro.id, 'cachyos');
    const refreshed = await client.call<MachineProfile>('profile.refresh');
    assert.ok(refreshed.hostname.length > 0);
    assert.ok(refreshed.collectedAt.length > 0);

    // config.get & config.update
    assert.deepEqual(await client.call<TildeConfig>('config.get'), {});
    const updatedCfg = await client.call<TildeConfig>('config.update', {
      defaultProvider: 'openai',
      defaultModel: 'gpt-4o-mini',
      elevationMode: 'pkexec',
    });
    assert.equal(updatedCfg.defaultProvider, 'openai');
    assert.equal(updatedCfg.defaultModel, 'gpt-4o-mini');
    assert.equal(updatedCfg.elevationMode, 'pkexec');
    assert.deepEqual(await client.call<TildeConfig>('config.get'), updatedCfg);

    const clearedCfg = await client.call<TildeConfig>('config.update', {
      elevationMode: null,
    });
    assert.equal(clearedCfg.elevationMode, undefined);
    assert.equal(clearedCfg.defaultProvider, 'openai');

    // memory.get & memory.set
    const initialMem = await client.call<{ content: string; revision: string }>('memory.get');
    assert.equal(initialMem.content, '');
    assert.equal(typeof initialMem.revision, 'string');
    const savedMem = await client.call<{ ok: true; revision: string }>('memory.set', {
      content: '- Preferred editor: nvim\n',
      expectedRevision: initialMem.revision,
    });
    assert.equal(savedMem.ok, true);
    const reloadedMem = await client.call<{ content: string; revision: string }>('memory.get');
    assert.equal(reloadedMem.content, '- Preferred editor: nvim\n');
    assert.equal(reloadedMem.revision, savedMem.revision);

    // auth.detectPi, auth.setApiKey, auth.listProviders, auth.removeCredential, auth.startOAuth
    const detectedBefore = await client.call<{ found: boolean; providers: string[] }>('auth.detectPi');
    assert.equal(detectedBefore.found, false);

    const secretKey = 'sk-super-secret-token-value-987654';
    const setRes = await client.call('auth.setApiKey', {
      providerId: 'openai',
      apiKey: secretKey,
    });
    assert.ok(!JSON.stringify(setRes).includes(secretKey));

    const detectedAfter = await client.call<{ found: boolean; providers: string[] }>('auth.detectPi');
    assert.equal(detectedAfter.found, true);
    assert.deepEqual(detectedAfter.providers, ['openai']);

    const providers = await client.call<ProviderAuthStatus[]>('auth.listProviders');
    const openai = providers.find((p) => p.providerId === 'openai');
    assert.equal(openai?.configured, true);
    assert.equal(openai?.authType, 'api_key');
    assert.ok(!JSON.stringify(providers).includes(secretKey));

    // Empty apiKey error must not leak anything and returns structured error
    await assert.rejects(
      () => client.call('auth.setApiKey', { providerId: 'openai', apiKey: '   ' }),
      RpcError,
    );

    await client.call('auth.removeCredential', { providerId: 'openai' });
    assert.deepEqual(await client.call('auth.checkProvider', { providerId: 'other' }), { status: 'unverified' });
    const providersAfterRemove = await client.call<ProviderAuthStatus[]>('auth.listProviders');
    assert.equal(providersAfterRemove.find((p) => p.providerId === 'openai')?.configured, false);

    // auth.startOAuth delegates cleanly and omits unserializable Promise fields
    const fakeAuth = {
      detectPiAuth: () => auth.detectPiAuth(),
      listProviders: () => auth.listProviders(),
      setApiKey: (p: string, k: string) => auth.setApiKey(p, k),
      removeCredential: (p: string) => auth.removeCredential(p),
      startOAuthLogin: async () => ({
        sessionId: 'oauth-sess-1',
        authUrl: 'https://example.test/authorize',
        deviceCode: 'ABCD-1234',
        instructions: 'Enter code ABCD-1234',
        completion: Promise.resolve(),
      }),
    } as unknown as AuthManager;

    const oauthServerPaths = resolveRuntimePaths({
      HOME: paths.dataDir,
      XDG_DATA_HOME: paths.dataDir,
      XDG_CONFIG_HOME: paths.configDir,
      XDG_RUNTIME_DIR: path.join(paths.socketDir, 'oauth-test'),
    });
    const oauthServer = createDaemonServer({
      paths: oauthServerPaths,
      engine,
      config,
      auth: fakeAuth,
      memory,
    });
    serversToStop.push(oauthServer);
    await oauthServer.start();
    const oauthClient = await connectRpcClient(oauthServerPaths.socketPath);
    const oauthStart = await oauthClient.call<{
      sessionId: string;
      authUrl?: string;
      deviceCode?: string;
      instructions: string;
    }>('auth.startOAuth', { providerId: 'openai-codex' });
    assert.equal(oauthStart.sessionId, 'oauth-sess-1');
    assert.equal(oauthStart.authUrl, 'https://example.test/authorize');
    assert.equal(oauthStart.deviceCode, 'ABCD-1234');
    assert.equal(oauthStart.instructions, 'Enter code ABCD-1234');
    await oauthClient.close();
    await oauthServer.stop();

    // auth.probeLocal against a local mock OpenAI-compatible server + non-loopback rejection
    const mockHttp = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen2.5:14b' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockHttp.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = mockHttp.address() as net.AddressInfo;
      const candidates = await client.call<LocalModelCandidate[]>('auth.probeLocal', {
        endpoints: [{ name: 'ollama', baseUrl: `http://127.0.0.1:${addr.port}/v1` }],
        timeoutMs: 500,
      });
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0]?.modelId, 'qwen2.5:14b');
      assert.equal(candidates[0]?.providerId, 'ollama');

      await assert.rejects(
        () =>
          client.call('auth.probeLocal', {
            endpoints: [{ name: 'remote', baseUrl: 'https://example.com/v1' }],
          }),
        (err: unknown) =>
          err instanceof RpcError &&
          (err.data as { code?: string } | undefined)?.code === 'NON_LOOPBACK_ENDPOINT',
      );
    } finally {
      await new Promise<void>((resolve) => mockHttp.close(() => resolve()));
    }
  });

  it('streams multi-client parallel conversations and deterministic Plan Check approval over IPC (Review Focus #3 & #4)', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const planFile = path.join(root, 'ipc-plan-output.txt');
    const completionOrder: string[] = [];

    const models = buildFauxModels(
      'faux',
      (ctx) => {
        const hasToolResult = ctx.messages.some((m) => m.role === 'toolResult');
        const prompt = lastUserText(ctx);

        if (prompt.includes('spot question')) {
          return fauxAssistantMessage('Spot answer over IPC: PipeWire active.');
        }

        if (!hasToolResult && prompt.includes('risky task')) {
          return fauxAssistantMessage(
            fauxToolCall('propose_plan', {
              summary: 'Write protected file via IPC Plan Check',
              warning: 'Modifies target file on disk',
              requiresRoot: false,
              steps: [{ kind: 'write_file', path: planFile, content: 'ipc-verified\n' }],
            }),
            { stopReason: 'toolUse' },
          );
        }

        return fauxAssistantMessage('Plan finished deterministically over IPC.');
      },
      { tokensPerSecond: 300 },
    );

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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client1 = await connectRpcClient(paths.socketPath);
    const client2 = await connectRpcClient(paths.socketPath);

    await client1.call('events.subscribe');
    await client2.call('events.subscribe');

    const convA = await client1.call<ConversationSummary>('conversations.create', {
      title: 'IPC Plan Check Task',
    });
    const convB = await client2.call<ConversationSummary>('conversations.create', {
      title: 'IPC Spot Question',
    });

    const planPendingP = client1.waitForEvent(
      'plan_pending',
      (e) => e.conversationId === convA.id,
    );
    const convADoneP = client1.waitForEvent(
      'run_completed',
      (e) => e.conversationId === convA.id,
    );

    const sendA = await sendReviewed(client1, convA.id, 'Run risky task now');
    assert.ok(sendA.submissionId.length > 0);

    const pendingEvt = await planPendingP;
    assert.equal(pendingEvt.plan.status, 'pending');

    const plansForA = await client1.call<PlanCheckPayload[]>('plans.list', {
      conversationId: convA.id,
    });
    assert.equal(plansForA.length, 1);
    assert.equal(plansForA[0]?.planId, pendingEvt.plan.planId);

    const tasks = await client1.call<TaskSummary[]>('tasks.list');
    assert.ok(tasks.some((t) => t.conversationId === convA.id && t.status === 'awaiting_plan'));

    // Client 2 runs a spot question in parallel while Conv A is waiting for plan approval
    const convBDoneP = client2.waitForEvent(
      'run_completed',
      (e) => e.conversationId === convB.id,
    );
    await sendReviewed(client2, convB.id, 'Quick spot question about audio');
    const convBDone = await convBDoneP;
    assert.equal(convBDone.message?.content, 'Spot answer over IPC: PipeWire active.');

    const convBDeltas = client2.events
      .filter(
        (e): e is Extract<DaemonEvent, { type: 'text_delta' }> =>
          e.type === 'text_delta' && e.conversationId === convB.id,
      )
      .map((e) => e.delta)
      .join('');
    assert.equal(convBDeltas, 'Spot answer over IPC: PipeWire active.');

    for (const evt of client1.events) {
      if (evt.type === 'run_completed') {
        completionOrder.push(evt.conversationId);
      }
    }
    assert.deepEqual(completionOrder, [convB.id]);

    // Client 1 approves the frozen plan over IPC
    const decided = await client1.call<PlanCheckPayload>('plans.decide', {
      planId: pendingEvt.plan.planId,
      decision: 'proceed',
    });
    assert.equal(decided.status, 'completed');
    assert.equal(await fs.readFile(planFile, 'utf8'), 'ipc-verified\n');

    const convADone = await convADoneP;
    assert.equal(convADone.message?.content, 'Plan finished deterministically over IPC.');

    // Duplicate decision must fail cleanly with PLAN_ALREADY_SETTLED
    await assert.rejects(
      () =>
        client1.call('plans.decide', {
          planId: pendingEvt.plan.planId,
          decision: 'proceed',
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        (err.data as { code?: string } | undefined)?.code === 'PLAN_ALREADY_SETTLED',
    );
  });

  it('supports tty_sudo notifyElevationStarted and conversations.cancel over IPC', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);
      if (toolResults.length === 0) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: `Root plan for ${prompt}`,
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo root-ok' }],
          }),
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('TTY elevation completed cleanly.');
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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);
    await client.call('events.subscribe');

    // 1. tty_sudo + plans.notifyElevationStarted
    const convTty = await client.call<ConversationSummary>('conversations.create', {
      title: 'IPC TTY Sudo',
    });
    const pendingP = client.waitForEvent('plan_pending', (e) => e.conversationId === convTty.id);
    const handoffP = client.waitForEvent('elevation_handoff', (e) => e.conversationId === convTty.id);
    const doneP = client.waitForEvent('run_completed', (e) => e.conversationId === convTty.id);

    await sendReviewed(client, convTty.id, 'tty-sudo-test');
    const pending = await pendingP;

    const decideRes = await client.call<PlanCheckPayload>('plans.decide', {
      planId: pending.plan.planId,
      decision: 'proceed',
      elevationMode: 'tty_sudo',
    });
    assert.equal(decideRes.status, 'awaiting_elevation');

    const handoff = await handoffP;
    await client.call('plans.notifyElevationStarted', {
      planId: pending.plan.planId,
      pid: process.pid,
    });
    await fs.writeFile(handoff.handoff.logPath, 'sudo output line\n', { mode: 0o600 });
    await fs.writeFile(handoff.handoff.exitPath, '0\n', { mode: 0o600 });

    const done = await doneP;
    assert.equal(done.message?.content, 'TTY elevation completed cleanly.');

    // 2. conversations.cancel while awaiting plan
    const convCancel = await client.call<ConversationSummary>('conversations.create', {
      title: 'IPC Cancel Test',
    });
    const pendingCancelP = client.waitForEvent(
      'plan_pending',
      (e) => e.conversationId === convCancel.id,
    );
    const cancelledP = client.waitForEvent(
      'run_cancelled',
      (e) => e.conversationId === convCancel.id,
    );

    await sendReviewed(client, convCancel.id, 'cancel-test');
    const pendingCancel = await pendingCancelP;
    await client.call('conversations.cancel', { conversationId: convCancel.id });
    await cancelledP;

    const allPlans = await client.call<PlanCheckPayload[]>('plans.list', {
      conversationId: convCancel.id,
    });
    assert.equal(allPlans[0]?.planId, pendingCancel.plan.planId);
    assert.equal(allPlans[0]?.status, 'interrupted');
  });

  it('recovers persisted history and marks running plans without exit receipt as interrupted after daemon restart (Review Focus #3)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux', (ctx) => {
      const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
      const prompt = lastUserText(ctx);

      if (prompt.includes('history turn')) {
        return fauxAssistantMessage('Persisted history reply.');
      }
      if (toolResults.length === 0 && prompt.includes('simulate crash')) {
        return fauxAssistantMessage(
          fauxToolCall('propose_plan', {
            summary: 'Crash test plan',
            requiresRoot: true,
            steps: [{ kind: 'shell', command: 'echo never-rerun-after-crash' }],
          }),
          { stopReason: 'toolUse' },
        );
      }

      const resultText = toolResults[0]!.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      return fauxAssistantMessage(`Post-restart wake: ${resultText}`);
    });

    const engine1 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine1);
    await engine1.start();

    const server1 = createDaemonServer({ paths, engine: engine1, config, auth, memory });
    serversToStop.push(server1);
    await server1.start();

    const client1 = await connectRpcClient(paths.socketPath);
    await client1.call('events.subscribe');

    const convHist = await client1.call<ConversationSummary>('conversations.create', {
      title: 'History Conv',
    });
    const histDoneP = client1.waitForEvent('run_completed', (e) => e.conversationId === convHist.id);
    await sendReviewed(client1, convHist.id, 'First history turn');
    await histDoneP;

    const convCrash = await client1.call<ConversationSummary>('conversations.create', {
      title: 'Crash Conv',
    });
    const crashPendingP = client1.waitForEvent(
      'plan_pending',
      (e) => e.conversationId === convCrash.id,
    );
    await sendReviewed(client1, convCrash.id, 'Please simulate crash plan');
    const crashPending = await crashPendingP;

    // Simulate a running plan whose process vanished before writing an .exit receipt
    const planStore = new PlanStore(paths.runsDir);
    await planStore.transition(crashPending.plan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: 999_999_95,
    });

    await client1.close();
    await server1.stop();
    await engine1.close();

    // Restart fresh engine2 + server2 on the same dataDir & socketPath
    const engine2 = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    enginesToClose.push(engine2);

    const crashRecoveredP = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for restart recovery')), 10_000);
      const unsub = engine2.subscribe((evt) => {
        if (evt.type === 'run_completed' && evt.conversationId === convCrash.id) {
          clearTimeout(timer);
          unsub();
          resolve();
        }
      });
    });

    await engine2.start();
    const server2 = createDaemonServer({ paths, engine: engine2, config, auth, memory });
    serversToStop.push(server2);
    await server2.start();

    await crashRecoveredP;

    const client2 = await connectRpcClient(paths.socketPath);
    const listAfterRestart = await client2.call<ConversationSummary[]>('conversations.list');
    assert.equal(listAfterRestart.length, 2);
    assert.ok(listAfterRestart.some((c) => c.id === convHist.id && c.title === 'History Conv'));
    assert.ok(listAfterRestart.some((c) => c.id === convCrash.id && c.title === 'Crash Conv'));

    const histDetail = await client2.call<{
      summary: ConversationSummary;
      messages: ConversationMessage[];
      pendingPlans: PlanCheckPayload[];
    }>('conversations.get', { conversationId: convHist.id });
    assert.equal(histDetail.messages.length, 2);
    assert.equal(histDetail.messages[0]?.content, 'First history turn');
    assert.equal(histDetail.messages[1]?.content, 'Persisted history reply.');

    const crashDetail = await client2.call<{
      summary: ConversationSummary;
      messages: ConversationMessage[];
      pendingPlans: PlanCheckPayload[];
    }>('conversations.get', { conversationId: convCrash.id });
    assert.equal(crashDetail.pendingPlans.length, 0);

    const crashPlans = await client2.call<PlanCheckPayload[]>('plans.list', {
      conversationId: convCrash.id,
    });
    assert.equal(crashPlans.length, 1);
    assert.equal(crashPlans[0]?.status, 'interrupted');
  });

  it('starts tilde-agentd CLI entrypoint and shuts down cleanly on SIGTERM', async () => {
    const { root, paths } = await makeTestEnv();
    const mainJsPath = path.resolve(import.meta.dirname, 'main.js');

    const child = spawn(process.execPath, [mainJsPath], {
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        XDG_DATA_HOME: path.join(root, 'data'),
        XDG_CONFIG_HOME: path.join(root, 'config'),
        XDG_RUNTIME_DIR: path.join(root, 'runtime'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      // Wait for socket to appear and accept health
      const deadline = Date.now() + 10_000;
      let client: RpcClient | undefined;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`tilde-agentd exited prematurely with code ${child.exitCode}`);
        }
        try {
          client = await connectRpcClient(paths.socketPath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      assert.ok(client, 'Expected tilde-agentd to bind Unix socket');

      const health = await client.call<{ ok: boolean; pid: number; version: string }>('health');
      assert.equal(health.ok, true);
      assert.equal(health.pid, child.pid);

      await client.close();
      child.kill('SIGTERM');

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for SIGTERM exit')), 5_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
      await assert.rejects(() => fs.lstat(paths.socketPath), { code: 'ENOENT' });
      await assert.rejects(() => fs.lstat(path.join(paths.dataDir, 'agentd.lock')), {
        code: 'ENOENT',
      });
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('exits 0 with pid when a duplicate tilde-agentd CLI process races against a running tilde-agentd CLI process', async () => {
    const { root, paths } = await makeTestEnv();
    const mainJsPath = path.resolve(import.meta.dirname, 'main.js');
    const childEnv = {
      ...process.env,
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    };

    const child1 = spawn(process.execPath, [mainJsPath], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const deadline = Date.now() + 10_000;
      let client: RpcClient | undefined;
      while (Date.now() < deadline) {
        if (child1.exitCode !== null) {
          throw new Error(`tilde-agentd exited prematurely with code ${child1.exitCode}`);
        }
        try {
          client = await connectRpcClient(paths.socketPath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      assert.ok(client, 'Expected primary tilde-agentd to bind Unix socket');

      const child2 = spawn(process.execPath, [mainJsPath], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let child2Stderr = '';
      child2.stderr.on('data', (chunk: Buffer) => {
        child2Stderr += chunk.toString('utf8');
      });

      const child2Code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for duplicate exit')), 5_000);
        child2.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(child2Code, 0);
      assert.equal(child2Stderr.replace(
        /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n)?/m,
        '',
      ).trim(), `tilde-agentd is already running (pid ${child1.pid})`);

      const lockPayload = JSON.parse(
        await fs.readFile(path.join(paths.dataDir, 'agentd.lock'), 'utf8'),
      ) as { pid: number };
      assert.equal(lockPayload.pid, child1.pid);

      const health = await client.call<{ ok: boolean; pid: number }>('health');
      assert.equal(health.ok, true);
      assert.equal(health.pid, child1.pid);

      await client.close();
      child1.kill('SIGTERM');
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for SIGTERM exit')), 5_000);
        child1.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      if (child1.exitCode === null) {
        child1.kill('SIGKILL');
      }
    }
  });

  it('exits 0 for duplicate tilde-agentd CLI process without touching live socket or state, and cleans up filtered subscriptions on disconnect', async () => {
    const { root, paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux', defaultModel: 'faux-model' });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const models = buildFauxModels('faux', (ctx) => {
      const prompt = lastUserText(ctx);
      return fauxAssistantMessage(`Reply: ${prompt}`);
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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    // Spawning a second tilde-agentd process against the live socket must exit 0 cleanly
    // without touching the live socket, state, or leaving a stale lock behind.
    const mainJsPath = path.resolve(import.meta.dirname, 'main.js');
    const duplicateProc = spawn(process.execPath, [mainJsPath], {
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        XDG_DATA_HOME: path.join(root, 'data'),
        XDG_CONFIG_HOME: path.join(root, 'config'),
        XDG_RUNTIME_DIR: path.join(root, 'runtime'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let dupStderr = '';
    duplicateProc.stderr.on('data', (chunk: Buffer) => {
      dupStderr += chunk.toString('utf8');
    });

    const dupCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for duplicate exit')), 5_000);
      duplicateProc.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(dupCode, 0);
    assert.match(dupStderr, /tilde-agentd is already running/);
    await assert.rejects(() => fs.lstat(path.join(paths.dataDir, 'agentd.lock')), {
      code: 'ENOENT',
    });

    // Original socket and conversation subscription filtering must still work cleanly
    const clientA = await connectRpcClient(paths.socketPath);
    const clientB = await connectRpcClient(paths.socketPath);
    const convA = await clientA.call<ConversationSummary>('conversations.create', { title: 'A' });
    const convB = await clientB.call<ConversationSummary>('conversations.create', { title: 'B' });

    await clientA.call('events.subscribe', { conversationId: convA.id });
    await clientB.call('events.subscribe', { conversationId: convB.id });

    const doneA = clientA.waitForEvent('run_completed', (e) => e.conversationId === convA.id);
    const doneB = clientB.waitForEvent('run_completed', (e) => e.conversationId === convB.id);

    await sendReviewed(clientA, convA.id, 'msg-A');
    await sendReviewed(clientB, convB.id, 'msg-B');
    await Promise.all([doneA, doneB]);

    assert.ok(
      clientA.events.every((e) =>
        e.type === 'conversation_updated'
          ? e.conversation.id === convA.id
          : 'conversationId' in e && e.conversationId === convA.id,
      ),
    );
    assert.ok(
      clientB.events.every((e) =>
        e.type === 'conversation_updated'
          ? e.conversation.id === convB.id
          : 'conversationId' in e && e.conversationId === convB.id,
      ),
    );

    // Abruptly closing clientA must unsubscribe cleanly without affecting clientB
    await clientA.close();
    const doneB2 = clientB.waitForEvent(
      'run_completed',
      (e) => e.conversationId === convB.id && (e.message?.content ?? '').includes('msg-B2'),
    );
    await sendReviewed(clientB, convB.id, 'msg-B2');
    await doneB2;
  });

  it('supports auth.submitOAuthCode and auth.cancelOAuth with secret redaction', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const realAuth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth: realAuth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const submitted: Array<{ sessionId: string; code: string }> = [];
    const cancelled: string[] = [];
    let throwOnSubmit = false;

    const fakeAuth = {
      detectPiAuth: () => realAuth.detectPiAuth(),
      listProviders: () => realAuth.listProviders(),
      setApiKey: (p: string, k: string) => realAuth.setApiKey(p, k),
      removeCredential: (p: string) => realAuth.removeCredential(p),
      startOAuthLogin: async () => ({
        sessionId: 'oauth-sess-1',
        authUrl: 'https://example.test/authorize',
        instructions: 'Enter code',
        acceptsManualCode: true,
        completion: new Promise<void>(() => {}),
      }),
      submitOAuthCode: (sessionId: string, code: string) => {
        if (throwOnSubmit) {
          throw new Error(`Upstream rejected code ${code}`);
        }
        submitted.push({ sessionId, code });
        return sessionId === 'oauth-sess-1';
      },
      cancelOAuthLogin: (sessionId: string) => {
        cancelled.push(sessionId);
        return sessionId === 'oauth-sess-1';
      },
    } as unknown as AuthManager;

    const server = createDaemonServer({ paths, engine, config, auth: fakeAuth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);

    await client.call('auth.startOAuth', { providerId: 'test' });
    const other = await connectRpcClient(paths.socketPath);
    assert.deepEqual(await other.call('auth.submitOAuthCode', { sessionId: 'oauth-sess-1', code: 'foreign' }), { accepted: false });
    assert.deepEqual(await other.call('auth.cancelOAuth', { sessionId: 'oauth-sess-1' }), { cancelled: false });
    await other.close();
    const accepted = await client.call<{ accepted: boolean }>('auth.submitOAuthCode', {
      sessionId: 'oauth-sess-1',
      code: 'manual-code-42',
    });
    assert.deepEqual(accepted, { accepted: true });
    assert.deepEqual(submitted, [{ sessionId: 'oauth-sess-1', code: 'manual-code-42' }]);

    const rejected = await client.call<{ accepted: boolean }>('auth.submitOAuthCode', {
      sessionId: 'unknown-sess',
      code: 'manual-code-42',
    });
    assert.deepEqual(rejected, { accepted: false });

    throwOnSubmit = true;
    await assert.rejects(
      () =>
        client.call('auth.submitOAuthCode', {
          sessionId: 'oauth-sess-1',
          code: 'sekret-code-123',
        }),
      (err: unknown) =>
        err instanceof RpcError &&
        err.message.includes('[REDACTED]') &&
        !err.message.includes('sekret-code-123'),
    );

    const cancelOk = await client.call<{ cancelled: boolean }>('auth.cancelOAuth', {
      sessionId: 'oauth-sess-1',
    });
    assert.deepEqual(cancelOk, { cancelled: true });
    assert.deepEqual(cancelled, ['oauth-sess-1']);

    const cancelMissing = await client.call<{ cancelled: boolean }>('auth.cancelOAuth', {
      sessionId: 'unknown-sess',
    });
    assert.deepEqual(cancelMissing, { cancelled: false });
  });

  it('delivers OAuth completion and redacted failure events only to the starting connection', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const realAuth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth: realAuth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    let callIndex = 0;
    const fakeAuth = {
      detectPiAuth: () => realAuth.detectPiAuth(),
      listProviders: () => realAuth.listProviders(),
      setApiKey: (p: string, k: string) => realAuth.setApiKey(p, k),
      removeCredential: (p: string) => realAuth.removeCredential(p),
      startOAuthLogin: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          return {
            sessionId: 'sess-ok',
            authUrl: 'https://example.test/ok',
            instructions: 'Complete login',
            acceptsManualCode: false,
            completion: new Promise<void>((resolve) => setTimeout(resolve, 20)),
          };
        }
        return {
          sessionId: 'sess-fail',
          authUrl: 'https://example.test/fail',
          instructions: 'Complete login',
          acceptsManualCode: true,
          completion: new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('Token exchange failed for sekret-code-999')), 30),
          ),
        };
      },
      submitOAuthCode: () => true,
      cancelOAuthLogin: () => false,
    } as unknown as AuthManager;

    const server = createDaemonServer({ paths, engine, config, auth: fakeAuth, memory });
    serversToStop.push(server);
    await server.start();

    const clientA = await connectRpcClient(paths.socketPath);
    const clientB = await connectRpcClient(paths.socketPath);
    await clientB.call('events.subscribe');

    const startOk = await clientA.call<{ sessionId: string; acceptsManualCode: boolean }>(
      'auth.startOAuth',
      { providerId: 'openai-codex' },
    );
    assert.equal(startOk.sessionId, 'sess-ok');
    assert.equal(startOk.acceptsManualCode, false);

    const completedEvt = await clientA.waitForEvent(
      'oauth_completed',
      (e) => e.sessionId === 'sess-ok',
    );
    assert.equal(completedEvt.type, 'oauth_completed');
    assert.equal(completedEvt.sessionId, 'sess-ok');
    assert.equal(completedEvt.providerId, 'openai-codex');
    assert.equal(typeof completedEvt.timestamp, 'string');

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(clientB.events.length, 0);

    const startFail = await clientA.call<{ sessionId: string; acceptsManualCode: boolean }>(
      'auth.startOAuth',
      { providerId: 'anthropic' },
    );
    assert.equal(startFail.sessionId, 'sess-fail');
    assert.equal(startFail.acceptsManualCode, true);

    await clientA.call('auth.submitOAuthCode', {
      sessionId: 'sess-fail',
      code: 'sekret-code-999',
    });

    const failedEvt = await clientA.waitForEvent(
      'oauth_failed',
      (e) => e.sessionId === 'sess-fail',
    );
    assert.equal(failedEvt.type, 'oauth_failed');
    assert.equal(failedEvt.sessionId, 'sess-fail');
    assert.equal(failedEvt.providerId, 'anthropic');
    assert.equal(typeof failedEvt.error, 'string');
    assert.ok(failedEvt.error.includes('[REDACTED]'));
    assert.equal(failedEvt.error.includes('sekret-code-999'), false);

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(clientB.events.length, 0);
  });

  it('cancels pending OAuth session when the starting connection closes', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const realAuth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth: realAuth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const cancelledSessions: string[] = [];
    const fakeAuth = {
      detectPiAuth: () => realAuth.detectPiAuth(),
      listProviders: () => realAuth.listProviders(),
      setApiKey: (p: string, k: string) => realAuth.setApiKey(p, k),
      removeCredential: (p: string) => realAuth.removeCredential(p),
      startOAuthLogin: async () => ({
        sessionId: 'sess-pending-close',
        authUrl: 'https://example.test/pending',
        instructions: 'Pending login',
        acceptsManualCode: true,
        completion: new Promise<void>(() => {
          // Never settles until cancelled
        }),
      }),
      submitOAuthCode: () => true,
      cancelOAuthLogin: (sessionId: string) => {
        cancelledSessions.push(sessionId);
        return true;
      },
    } as unknown as AuthManager;

    const server = createDaemonServer({ paths, engine, config, auth: fakeAuth, memory });
    serversToStop.push(server);
    await server.start();

    const clientA = await connectRpcClient(paths.socketPath);
    const started = await clientA.call<{ sessionId: string }>('auth.startOAuth', {
      providerId: 'anthropic',
    });
    assert.equal(started.sessionId, 'sess-pending-close');

    await clientA.close();

    const deadline = Date.now() + 200;
    while (Date.now() < deadline && !cancelledSessions.includes('sess-pending-close')) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(cancelledSessions, ['sess-pending-close']);
  });

  it('recreates its socket after the socket directory is removed', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({
      paths,
      engine,
      config,
      auth,
      memory,
      watchdogIntervalMs: 50,
    });
    serversToStop.push(server);
    await server.start();

    const clientBefore = await connectRpcClient(paths.socketPath);
    const initialHealth = await clientBefore.call<{ ok: boolean }>('health');
    assert.equal(initialHealth.ok, true);

    await fs.rm(paths.socketDir, { recursive: true, force: true });

    const deadline = Date.now() + 1_000;
    let clientAfter: RpcClient | undefined;
    while (Date.now() < deadline) {
      try {
        clientAfter = await connectRpcClient(paths.socketPath);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    assert.ok(clientAfter, 'Expected watchdog to recreate socket within 1s');

    const healedHealth = await clientAfter.call<{ ok: boolean; pid: number }>('health');
    assert.equal(healedHealth.ok, true);
    assert.equal(healedHealth.pid, process.pid);

    const socketStat = await fs.lstat(paths.socketPath);
    assert.equal(socketStat.mode & 0o777, 0o600);
    const dirStat = await fs.lstat(paths.socketDir);
    assert.equal(dirStat.mode & 0o777, 0o700);

    // Pre-existing client connections must remain open and functional
    const beforeHealthAfterHeal = await clientBefore.call<{ ok: boolean }>('health');
    assert.equal(beforeHealthAfterHeal.ok, true);
  });

  it('does not recreate socket when watchdogIntervalMs is 0', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({
      paths,
      engine,
      config,
      auth,
      memory,
      watchdogIntervalMs: 0,
    });
    serversToStop.push(server);
    await server.start();

    await fs.rm(paths.socketDir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 120));
    await assert.rejects(() => fs.lstat(paths.socketPath), { code: 'ENOENT' });
  });

  it('converges concurrent tilde-agentd CLI startups against stale lock and stale socket onto one daemon', async () => {
    const { root, paths } = await makeTestEnv();
    await createDeadUnixSocketFile(paths.socketPath);
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(paths.dataDir, 'agentd.lock'),
      JSON.stringify({ pid: 999_999_999, starttime: '1' }),
      { mode: 0o600 },
    );

    const mainJsPath = path.resolve(import.meta.dirname, 'main.js');
    const childEnv = {
      ...process.env,
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    };

    const children = [0, 1, 2].map(() =>
      spawn(process.execPath, [mainJsPath], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    const stderrs = ['', '', ''];
    children.forEach((child, idx) => {
      child.stderr.on('data', (chunk: Buffer) => {
        stderrs[idx] += chunk.toString('utf8');
      });
    });

    try {
      const deadline = Date.now() + 10_000;
      let client: RpcClient | undefined;
      while (Date.now() < deadline) {
        try {
          client = await connectRpcClient(paths.socketPath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 30));
        }
      }
      assert.ok(client, 'Expected one tilde-agentd to recover stale lock/socket and listen');

      const health = await client.call<{ ok: boolean; pid: number }>('health');
      assert.equal(health.ok, true);
      const winnerPid = health.pid;
      assert.ok(children.some((c) => c.pid === winnerPid));

      // Both losing processes must exit 0 with already-running message naming winnerPid
      const loserPromises = children
        .filter((c) => c.pid !== winnerPid)
        .map((loser) => {
          const idx = children.indexOf(loser);
          return new Promise<void>((resolve, reject) => {
            if (loser.exitCode !== null) {
              try {
                assert.equal(loser.exitCode, 0);
                assert.match(stderrs[idx]!, new RegExp(`tilde-agentd is already running \\(pid ${winnerPid}\\)`));
                resolve();
              } catch (err) {
                reject(err);
              }
              return;
            }
            const timer = setTimeout(() => reject(new Error('Timed out waiting for loser exit')), 5_000);
            loser.once('exit', (code) => {
              clearTimeout(timer);
              try {
                assert.equal(code, 0);
                assert.match(stderrs[idx]!, new RegExp(`tilde-agentd is already running \\(pid ${winnerPid}\\)`));
                resolve();
              } catch (err) {
                reject(err);
              }
            });
          });
        });
      await Promise.all(loserPromises);

      const lockPayload = JSON.parse(
        await fs.readFile(path.join(paths.dataDir, 'agentd.lock'), 'utf8'),
      ) as { pid: number };
      assert.equal(lockPayload.pid, winnerPid);

      await client.close();
      const winner = children.find((c) => c.pid === winnerPid)!;
      winner.kill('SIGTERM');
      const winnerExit = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for winner SIGTERM')), 5_000);
        winner.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(winnerExit, 0);
    } finally {
      for (const child of children) {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }
    }
  });

  it('keeps existing server and clients alive when socket heal fails on EACCES, then heals once writable', async () => {
    const { root, paths } = await makeTestEnv();
    const runtimeParent = path.dirname(paths.socketDir);
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({
      paths,
      engine,
      config,
      auth,
      memory,
      watchdogIntervalMs: 50,
    });
    serversToStop.push(server);
    await server.start();

    const clientBefore = await connectRpcClient(paths.socketPath);
    assert.equal((await clientBefore.call<{ ok: boolean }>('health')).ok, true);

    try {
      await fs.rm(paths.socketDir, { recursive: true, force: true });
      await fs.chmod(runtimeParent, 0o500);

      // Let several watchdog ticks run while ensurePrivateDir fails with EACCES.
      await new Promise((r) => setTimeout(r, 220));

      assert.equal((await clientBefore.call<{ ok: boolean }>('health')).ok, true);
      await assert.rejects(() => fs.lstat(paths.socketPath), { code: 'ENOENT' });

      await fs.chmod(runtimeParent, 0o700);

      const deadline = Date.now() + 1_000;
      let clientAfter: RpcClient | undefined;
      while (Date.now() < deadline) {
        try {
          clientAfter = await connectRpcClient(paths.socketPath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      assert.ok(clientAfter, 'Expected watchdog to heal socket once parent directory became writable');
      assert.equal((await clientAfter.call<{ ok: boolean }>('health')).ok, true);
      assert.equal((await clientBefore.call<{ ok: boolean }>('health')).ok, true);
    } finally {
      await fs.chmod(runtimeParent, 0o700).catch(() => undefined);
    }
  });

  it('keeps standalone daemon process ref-d with zero clients while socket heal fails on EACCES, then heals once writable', async () => {
    const { root, paths } = await makeTestEnv();
    const runtimeParent = path.dirname(paths.socketDir);
    const daemonIndexUrl = new URL('./index.js', import.meta.url).href;

    const childScript = `
      import { createAuthManager, createConfigStore, createTildeEngine } from '@tilde/core';
      import { createMemoryStore } from '@tilde/linux';
      import { resolveRuntimePaths } from '@tilde/protocol';
      import { createDaemonServer } from ${JSON.stringify(daemonIndexUrl)};

      const paths = resolveRuntimePaths(process.env);
      const config = createConfigStore(paths);
      const auth = createAuthManager({ paths, config, env: {} });
      const memory = createMemoryStore(paths.memoryPath);
      const engine = await createTildeEngine({ paths, config, auth, memory });
      const server = createDaemonServer({ paths, engine, config, auth, memory, watchdogIntervalMs: 50 });

      const shutdown = async () => {
        await server.stop().catch(() => undefined);
        await engine.close().catch(() => undefined);
        process.exit(0);
      };
      process.on('SIGTERM', () => { void shutdown(); });

      await engine.start();
      await server.start();
      process.stdout.write('READY\\n');
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        XDG_DATA_HOME: path.join(root, 'data'),
        XDG_CONFIG_HOME: path.join(root, 'config'),
        XDG_RUNTIME_DIR: path.join(root, 'runtime'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for READY: ${errOut}`)), 5_000);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          errOut += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited early with code ${code}: ${errOut}`));
        });
      });

      // Zero clients are connected; removing socketDir and making runtimeParent 0o500
      // causes ensurePrivateDir to fail on EACCES. The process must stay alive via oldServer.
      await fs.rm(paths.socketDir, { recursive: true, force: true });
      await fs.chmod(runtimeParent, 0o500);

      await new Promise((r) => setTimeout(r, 250));
      assert.equal(child.exitCode, null, 'Daemon process exited prematurely while heal was failing');

      await fs.chmod(runtimeParent, 0o700);

      const deadline = Date.now() + 1_000;
      let clientAfter: RpcClient | undefined;
      while (Date.now() < deadline) {
        try {
          clientAfter = await connectRpcClient(paths.socketPath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      assert.ok(clientAfter, 'Expected standalone daemon to recreate socket once writable again');
      const health = await clientAfter.call<{
        ok: boolean;
        pid: number;
        epoch?: string;
        capabilities?: string[];
      }>('health');
      assert.equal(health.ok, true);
      assert.equal(health.pid, child.pid);
      assert.equal(typeof health.epoch, 'string');
      assert.ok((health.epoch ?? '').length > 0);
      assert.ok(Array.isArray(health.capabilities));
      assert.ok(health.capabilities!.includes('workspace.v1'));

      const wsStatus = await clientAfter.call<{ schema: number; phase: string }>('workspace.status');
      assert.ok(wsStatus.schema >= 2);
      assert.equal(wsStatus.phase, 'ready');

      await clientAfter.close();
      child.kill('SIGTERM');
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for SIGTERM exit')), 5_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      await fs.chmod(runtimeParent, 0o700).catch(() => undefined);
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('serves bounded messages.page, plans.page, content.read and returns UPGRADE_REQUIRED for oversized legacy conversations.get', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-big', defaultModel: 'faux-big-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);

    const bigText = 'Z'.repeat(17 * 1024 * 1024);
    const models = buildFauxModels('faux-big', () => fauxAssistantMessage(bigText), {
      tokenSize: { min: 2 * 1024 * 1024, max: 4 * 1024 * 1024 },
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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);
    await client.call('events.subscribe');

    const conv = await client.call<ConversationSummary>('conversations.create', {
      title: 'Oversized Legacy Test',
    });
    const doneP = client.waitForEvent('run_completed', (e) => e.conversationId === conv.id);
    await sendReviewed(client, conv.id, 'send giant');
    await doneP;

    // Legacy conversations.get must reject with structured UPGRADE_REQUIRED rather than silently truncating or blowing frame limit.
    await assert.rejects(
      () => client.call('conversations.get', { conversationId: conv.id }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { data?: { code?: string } }).data?.code, 'UPGRADE_REQUIRED');
        return true;
      },
    );

    // New bounded paging works cleanly over IPC.
    const page = await client.call<{
      items: Array<{ id: string; contentRef?: { ref: string } }>;
      revision: string;
    }>('messages.page', { conversationId: conv.id });
    assert.equal(page.items.length, 2);
    const ref = page.items[1]?.contentRef?.ref;
    assert.ok(ref, 'Expected contentRef on giant assistant message');

    const chunk = await client.call<{ text: string; nextOffset: number; eof: boolean }>(
      'content.read',
      { conversationId: conv.id, ref, offset: 0, limit: 65536 },
    );
    assert.equal(Buffer.byteLength(chunk.text, 'utf8'), 65536);
    assert.equal(chunk.eof, false);

    const plansPage = await client.call<{ items: unknown[] }>('plans.page', {
      conversationId: conv.id,
    });
    assert.deepEqual(plansPage.items, []);

    await client.close();
  });

  it('sequences visible events without false gaps, supports conversations.page & tasks.page, and signals resync on stale epoch', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-ev', defaultModel: 'faux-ev-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const models = buildFauxModels('faux-ev', (ctx) =>
      fauxAssistantMessage(`echo:${lastUserText(ctx)}`),
    );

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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const c1 = await connectRpcClient(paths.socketPath);
    const c2 = await connectRpcClient(paths.socketPath);

    // Subscribe BEFORE loading snapshot.
    const subGlobal = await c1.call<{
      ok: true;
      subscribed: true;
      stamp?: { epoch: string; sequence: number };
    }>('events.subscribe');
    assert.ok(subGlobal.stamp?.epoch);
    assert.equal(typeof subGlobal.stamp?.sequence, 'number');

    const convA = await c1.call<ConversationSummary>('conversations.create', { title: 'Conv A' });
    const convB = await c1.call<ConversationSummary>('conversations.create', { title: 'Conv B' });

    // Filtered subscription on convA must receive contiguous sequences with zero false gaps from convB events!
    const subFiltered = await c2.call<{
      ok: true;
      subscribed: true;
      stamp?: { epoch: string; sequence: number };
    }>('events.subscribe', { conversationId: convA.id });
    assert.ok(subFiltered.stamp?.epoch);

    const doneB = c1.waitForEvent('run_completed', (e) => e.conversationId === convB.id);
    const doneA = c2.waitForEvent('run_completed', (e) => e.conversationId === convA.id);
    await Promise.all([
      sendReviewed(c1, convB.id, 'msg-b'),
      sendReviewed(c1, convA.id, 'msg-a'),
    ]);
    await Promise.all([doneA, doneB]);

    // Verify filtered subscriber saw strictly contiguous sequences (no gaps from convB).
    const filteredSeqs = c2.events
      .map((e) => (e as { stamp?: { sequence: number } }).stamp?.sequence)
      .filter((s): s is number => typeof s === 'number');
    assert.ok(filteredSeqs.length >= 2);
    for (let i = 1; i < filteredSeqs.length; i += 1) {
      assert.equal(filteredSeqs[i], filteredSeqs[i - 1]! + 1, 'Filtered events must not have false sequence gaps');
    }

    // Resubscribe with stale epoch -> resyncRequired: true, reason: 'epoch'.
    const staleRes = await c1.call<{
      ok: true;
      subscribed: true;
      resyncRequired?: boolean;
      resyncReason?: string;
    }>('events.subscribe', { since: { epoch: 'old-dead-epoch', sequence: 1 } });
    assert.equal(staleRes.resyncRequired, true);
    assert.equal(staleRes.resyncReason, 'epoch');

    // conversations.page and tasks.page return consistent watermarks.
    const convPage = await c1.call<{
      items: ConversationSummary[];
      stamp: { epoch: string; sequence: number };
    }>('conversations.page', { filter: 'all' });
    assert.equal(convPage.items.length, 2);
    assert.equal(convPage.stamp.epoch, subGlobal.stamp!.epoch);

    const taskPage = await c1.call<{
      items: Array<{ conversationId: string; state: string }>;
      stamp: { epoch: string; sequence: number };
    }>('tasks.page', { filter: 'recent' });
    assert.ok(taskPage.items.length >= 2);
    assert.equal(taskPage.stamp.epoch, subGlobal.stamp!.epoch);

    // Idempotent conversations.send with requestId and submissions.lookup over IPC.
    const preLookup = await c1.call<{ state: string }>('submissions.lookup', {
      conversationId: convA.id,
      requestId: 'ipc-req-1',
    });
    assert.equal(preLookup.state, 'absent');

    const doneDedup = c1.waitForEvent('run_completed', (e) => e.conversationId === convA.id);
    const ctxDedup = await c1.call<{ revision: string }>('context.get', { conversationId: convA.id });
    const send1 = await sendReviewed(c1, convA.id, 'dedup-over-ipc', {
      requestId: 'ipc-req-1',
      contextRevision: ctxDedup.revision,
    });
    const send2 = await sendReviewed(c1, convA.id, 'dedup-over-ipc', {
      requestId: 'ipc-req-1',
      contextRevision: ctxDedup.revision,
    });
    await doneDedup;
    assert.equal(send2.submissionId, send1.submissionId);

    const postLookup = await c1.call<{ state: string; submissionId?: string }>(
      'submissions.lookup',
      { conversationId: convA.id, requestId: 'ipc-req-1' },
    );
    assert.equal(postLookup.state, 'accepted');
    assert.equal(postLookup.submissionId, send1.submissionId);

    await c1.close();
    await c2.close();
  });

  it('validates conversations.update over IPC with revision conflicts, search, and archive guards', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-upd', defaultModel: 'faux-upd-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const models = buildFauxModels('faux-upd', () => fauxAssistantMessage('done'));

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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);
    const conv = await client.call<ConversationSummary>('conversations.create', {});
    const page0 = await client.call<{
      items: Array<ConversationSummary & { revision: string; pinnedAt?: string; archivedAt?: string }>;
    }>('conversations.page', { filter: 'all' });
    const row0 = page0.items.find((c) => c.id === conv.id);
    assert.ok(row0?.revision);

    // Reject empty title via RPC validation.
    await assert.rejects(
      () =>
        client.call('conversations.update', {
          conversationId: conv.id,
          expectedRevision: row0.revision,
          patch: { title: '   ' },
        }),
      (err: unknown) => {
        assert.equal((err as { data?: { code?: string } }).data?.code, 'INVALID_PARAMS');
        return true;
      },
    );

    // Valid rename + pin over IPC.
    const updated = await client.call<
      ConversationSummary & { revision: string; pinnedAt?: string; archivedAt?: string }
    >('conversations.update', {
      conversationId: conv.id,
      expectedRevision: row0.revision,
      patch: { title: '  Nightly Backups  ', pinned: true },
    });
    assert.equal(updated.title, 'Nightly Backups');
    assert.ok(updated.pinnedAt);
    assert.notEqual(updated.revision, row0.revision);

    // Stale revision returns REVISION_CONFLICT with currentRevision metadata.
    await assert.rejects(
      () =>
        client.call('conversations.update', {
          conversationId: conv.id,
          expectedRevision: row0.revision,
          patch: { pinned: false },
        }),
      (err: unknown) => {
        const data = (err as { data?: { code?: string; currentRevision?: string } }).data;
        assert.equal(data?.code, 'REVISION_CONFLICT');
        assert.equal(data?.currentRevision, updated.revision);
        return true;
      },
    );

    // Archive and verify search excludes archived unless filter='archived'.
    const archived = await client.call<
      ConversationSummary & { revision: string; archivedAt?: string }
    >('conversations.update', {
      conversationId: conv.id,
      expectedRevision: updated.revision,
      patch: { archived: true },
    });
    assert.ok(archived.archivedAt);

    const searchDefault = await client.call<{ items: ConversationSummary[] }>('conversations.page', {
      query: 'nightly',
    });
    assert.equal(searchDefault.items.length, 0);

    const searchArchived = await client.call<{ items: ConversationSummary[] }>('conversations.page', {
      filter: 'archived',
      query: 'nightly',
    });
    assert.equal(searchArchived.items.length, 1);
    assert.equal(searchArchived.items[0]?.id, conv.id);

    await client.close();
  });

  it('supports drafts.get, drafts.save, drafts.discard with metadata-only events and conflict metadata over IPC', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-dr', defaultModel: 'faux-dr-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const models = buildFauxModels('faux-dr', () => fauxAssistantMessage('done'));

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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);
    await client.call('events.subscribe');

    const conv = await client.call<ConversationSummary>('conversations.create', {
      title: 'Draft IPC Chat',
    });
    const ctxRev = conv.contextRevision!;
    assert.ok(ctxRev);

    const got0 = await client.call<{ draft: unknown; revision: string }>('drafts.get', {
      conversationId: conv.id,
    });
    assert.equal(got0.draft, null);

    const evP = client.waitForEvent('draft_updated', (e) => e.conversationId === conv.id);
    const saved = await client.call<{ revision: string; text: string }>('drafts.save', {
      conversationId: conv.id,
      expectedRevision: got0.revision,
      text: 'private terminal draft',
      contextRevision: ctxRev,
    });
    const ev = await evP;
    assert.equal(saved.text, 'private terminal draft');
    assert.equal(JSON.stringify(ev).includes('private terminal draft'), false);

    // Stale save fails with REVISION_CONFLICT + currentRevision.
    await assert.rejects(
      () =>
        client.call('drafts.save', {
          conversationId: conv.id,
          expectedRevision: got0.revision,
          text: 'competing draft',
          contextRevision: ctxRev,
        }),
      (err: unknown) => {
        const data = (err as { data?: { code?: string; currentRevision?: string } }).data;
        assert.equal(data?.code, 'REVISION_CONFLICT');
        assert.equal(data?.currentRevision, saved.revision);
        return true;
      },
    );

    const discarded = await client.call<{ ok: true }>('drafts.discard', {
      conversationId: conv.id,
      expectedRevision: saved.revision,
    });
    assert.deepEqual(discarded, { ok: true });

    await client.close();
  });

  it('rejects unreviewed oversized plans, enforces expectedRevision on plans.decide, and launches concurrent decisions once', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: 'faux-plan-rev', defaultModel: 'faux-plan-rev-model' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const models = buildFauxModels('faux-plan-rev', () => fauxAssistantMessage('ok'));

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

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client1 = await connectRpcClient(paths.socketPath);
    const client2 = await connectRpcClient(paths.socketPath);

    const conv = await client1.call<ConversationSummary>('conversations.create', {
      title: 'Oversized Plan Review',
    });

    const markerFile = path.join(paths.dataDir, 'plan-launch-count.txt');
    const planStore = new PlanStore(paths.runsDir);
    const hugeContent = 'L'.repeat(32 * 1024);
    const createdPlan = await planStore.create({
      conversationId: conv.id,
      summary: 'Write large config and mark run',
      requiresRoot: false,
      steps: [
        { kind: 'shell', command: `printf 'x' >> ${JSON.stringify(markerFile)}` },
        { kind: 'write_file', path: path.join(paths.dataDir, 'big-step.txt'), content: hugeContent },
      ],
    });

    // Legacy proceed WITHOUT expectedRevision on an oversized plan must be rejected!
    await assert.rejects(
      () =>
        client1.call('plans.decide', {
          planId: createdPlan.planId,
          decision: 'proceed',
        }),
      (err: unknown) => {
        assert.equal((err as { data?: { code?: string } }).data?.code, 'PLAN_REVIEW_REQUIRED');
        return true;
      },
    );

    // Fetch exact revision via plans.page.
    const plansPage = await client1.call<{ items: Array<{ planId: string; revision: string }> }>(
      'plans.page',
      { conversationId: conv.id },
    );
    const exactRev = plansPage.items.find((p) => p.planId === createdPlan.planId)?.revision;
    assert.ok(exactRev);

    // Wrong expectedRevision rejects with REVISION_CONFLICT.
    await assert.rejects(
      () =>
        client1.call('plans.decide', {
          planId: createdPlan.planId,
          decision: 'proceed',
          expectedRevision: 'plan:wrong:rev',
        }),
      (err: unknown) => {
        assert.equal((err as { data?: { code?: string } }).data?.code, 'REVISION_CONFLICT');
        return true;
      },
    );

    // Simultaneous proceed vs skip across two clients produces at most 1 launch!
    const [r1, r2] = await Promise.allSettled([
      client1.call('plans.decide', {
        planId: createdPlan.planId,
        decision: 'proceed',
        expectedRevision: exactRev,
      }),
      client2.call('plans.decide', {
        planId: createdPlan.planId,
        decision: 'skip',
        expectedRevision: exactRev,
      }),
    ]);

    const wins = [r1, r2].filter((r) => r.status === 'fulfilled');
    const losses = [r1, r2].filter((r) => r.status === 'rejected');
    assert.equal(wins.length, 1, 'Exactly one concurrent decision must win');
    assert.equal(losses.length, 1, 'Losing client must be rejected so it refreshes');

    if (r1.status === 'fulfilled') {
      const marks = await fs.readFile(markerFile, 'utf8');
      assert.equal(marks.length, 1, 'Plan script must have launched exactly once');
    }

    await client1.close();
    await client2.close();
  });

  it('rejects unversioned memory.set with CLIENT_UPGRADE_REQUIRED and serves context + memory history RPCs (M3.2)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);
    try {
      // Legacy unversioned memory.set fails with CLIENT_UPGRADE_REQUIRED.
      let legacyEdit: { code?: string } = {};
      try {
        await client.call('memory.set', { content: 'legacy overwrite\n' });
      } catch (err) {
        legacyEdit = { code: (err as { data?: { code?: string } }).data?.code };
      }
      assert.equal(legacyEdit.code, 'CLIENT_UPGRADE_REQUIRED');

      const mem0 = await client.call<{ content: string; revision: string }>('memory.get');
      assert.equal(typeof mem0.revision, 'string');

      const set1 = await client.call<{ ok: true; revision: string }>('memory.set', {
        content: '# Notes\n- Host runs Ubuntu\n',
        expectedRevision: mem0.revision,
      });
      assert.equal(set1.ok, true);
      assert.notEqual(set1.revision, mem0.revision);

      // memory.get detects dated profile conflict (Ubuntu note vs CachyOS profile).
      const mem1 = await client.call<{
        content: string;
        revision: string;
        profileConflicts?: Array<{ field: string; profileValue: string; profileCollectedAt: string }>;
      }>('memory.get');
      assert.ok((mem1.profileConflicts?.length ?? 0) >= 1);
      assert.equal(mem1.profileConflicts?.[0]?.field, 'distro');

      // memory.history returns metadata only (no note body).
      const hist = await client.call<{ revisions: Array<{ revision: string; origin: string }> }>('memory.history');
      assert.ok(hist.revisions.length >= 1);
      assert.equal(JSON.stringify(hist).includes('Host runs Ubuntu'), false);

      // memory.revision fetches one revision text.
      const revDetail = await client.call<{ content: string; meta: { revision: string } }>('memory.revision', {
        revision: set1.revision,
      });
      assert.equal(revDetail.content, '# Notes\n- Host runs Ubuntu\n');

      // memory.undo creates a new revision.
      const set2 = await client.call<{ ok: true; revision: string }>('memory.set', {
        content: '# Notes\n- Second edit\n',
        expectedRevision: set1.revision,
      });
      const undone = await client.call<{ ok: true; revision: string; content: string }>('memory.undo', {
        targetRevision: set1.revision,
        expectedRevision: set2.revision,
      });
      assert.equal(undone.ok, true);
      assert.equal(undone.content, '# Notes\n- Host runs Ubuntu\n');
      assert.notEqual(undone.revision, set1.revision);

      // context.get / context.update
      const conv = await client.call<{ id: string }>('conversations.create', { title: 'Ctx test' });
      const ctx0 = await client.call<{ conversationId: string; revision: string; memory: boolean; skills: boolean }>(
        'context.get',
        { conversationId: conv.id },
      );
      assert.equal(ctx0.memory, true);
      assert.equal(ctx0.skills, true);

      const ctx1 = await client.call<{ conversationId: string; revision: string; memory: boolean; skills: boolean }>(
        'context.update',
        { conversationId: conv.id, expectedRevision: ctx0.revision, memory: false },
      );
      assert.equal(ctx1.memory, false);
      assert.notEqual(ctx1.revision, ctx0.revision);
    } finally {
      await client.close();
    }
  });

  it('endpoint replacement invalidates review even under the same provider ID (M3.3)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'my-custom',
      defaultModel: 'my-custom-model',
      customProviders: [
        {
          id: 'my-custom',
          name: 'Custom Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['my-custom-model'],
          keyless: true,
        },
        {
          id: 'cloud-prov',
          name: 'Cloud Custom',
          baseUrl: 'http://127.0.0.1:19999/v1',
          api: 'openai-completions',
          models: ['cloud-1'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const unintendedProvider = { requests: [] as string[] };
    const models = buildFauxModels('my-custom', () => fauxAssistantMessage('local reply'));
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async (providerId) => {
        if (providerId === 'cloud-prov') {
          unintendedProvider.requests.push(providerId);
        }
        return models;
      },
    });
    enginesToClose.push(engine);
    await engine.start();

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client1 = await connectRpcClient(paths.socketPath);
    const client2 = await connectRpcClient(paths.socketPath);
    try {
      await client1.call('events.subscribe');
      const conv = await client1.call<{ id: string }>('conversations.create', {
        title: 'Switch review',
        providerId: 'my-custom',
        modelId: 'my-custom-model',
      });
      const ctx0 = await client1.call<{
        conversationId: string;
        revision: string;
        destination: { providerId: string; modelId: string; endpointId: string };
      }>('context.get', { conversationId: conv.id });

      // 1. Preview switch on client1, attempt commit from second connection -> CONFIRMATION_REQUIRED.
      const preview1 = await client1.call<{
        from: { providerId: string; modelId: string; endpointId: string };
        to: { providerId: string; modelId: string; endpointId: string };
        categories: string[];
        historyRevision: string;
        token: string;
        expiresAt: string;
      }>('models.previewSwitch', {
        conversationId: conv.id,
        expectedRevision: ctx0.revision,
        destination: { providerId: 'cloud-prov', modelId: 'cloud-1' },
      });
      assert.ok(preview1.token.length > 0);
      assert.ok(preview1.categories.includes('machine_profile'));

      let secondConnection: { code?: string } = {};
      try {
        await client2.call('models.commitSwitch', { token: preview1.token });
      } catch (err) {
        secondConnection = { code: (err as { data?: { code?: string } }).data?.code };
      }
      assert.equal(secondConnection.code, 'CONFIRMATION_REQUIRED');

      // 2. Replace custom provider endpoint URL under the SAME providerId before commit -> invalidated!
      await client1.call('config.update', {
        customProviders: [
          {
            id: 'my-custom',
            name: 'Custom Local',
            baseUrl: 'http://127.0.0.1:11434/v1',
            api: 'openai-completions',
            models: ['my-custom-model'],
            keyless: true,
          },
          {
            id: 'cloud-prov',
            name: 'Cloud Custom',
            baseUrl: 'http://127.0.0.1:29999/v2',
            api: 'openai-completions',
            models: ['cloud-1'],
            keyless: true,
          },
        ],
      });

      await assert.rejects(
        () => client1.call('models.commitSwitch', { token: preview1.token }),
        (err: unknown) =>
          (err as { data?: { code?: string } }).data?.code === 'CONFIRMATION_REQUIRED',
      );
      // Previous selection must be preserved.
      const ctxAfterFailed = await client1.call<{
        destination: { providerId: string; modelId: string };
      }>('context.get', { conversationId: conv.id });
      assert.equal(ctxAfterFailed.destination.providerId, 'my-custom');

      // 3. Stale history invalidates review token.
      const preview2 = await client1.call<{ token: string; historyRevision: string }>(
        'models.previewSwitch',
        {
          conversationId: conv.id,
          expectedRevision: ctx0.revision,
          destination: { providerId: 'cloud-prov', modelId: 'cloud-1' },
        },
      );
      const staleDone = client1.waitForEvent(
        'run_completed',
        (e) => e.conversationId === conv.id,
      );
      await sendReviewed(client1, conv.id, 'New history message before commit');
      await staleDone;
      let staleHistory = { accepted: true };
      try {
        await client1.call('models.commitSwitch', { token: preview2.token });
      } catch (err) {
        assert.equal(
          (err as { data?: { code?: string } }).data?.code,
          'CONFIRMATION_REQUIRED',
        );
        staleHistory = { accepted: false };
      }
      assert.equal(staleHistory.accepted, false);

      // 4. Fresh preview + commit succeeds on owning connection, and single-use replay fails.
      const ctxLatest = await client1.call<{ revision: string }>('context.get', {
        conversationId: conv.id,
      });
      const preview3 = await client1.call<{ token: string }>('models.previewSwitch', {
        conversationId: conv.id,
        expectedRevision: ctxLatest.revision,
        destination: { providerId: 'cloud-prov', modelId: 'cloud-1' },
      });
      const committed = await client1.call<{
        revision: string;
        destination: { providerId: string; modelId: string; endpointId: string };
      }>('models.commitSwitch', { token: preview3.token });
      assert.equal(committed.destination.providerId, 'cloud-prov');
      assert.equal(committed.destination.modelId, 'cloud-1');
      assert.notEqual(committed.revision, ctxLatest.revision);

      // Single-use replay rejected.
      await assert.rejects(
        () => client1.call('models.commitSwitch', { token: preview3.token }),
        (err: unknown) =>
          (err as { data?: { code?: string } }).data?.code === 'CONFIRMATION_REQUIRED',
      );

      assert.equal(unintendedProvider.requests.length, 0);
    } finally {
      await client1.close();
      await client2.close();
    }
  });

  it('drafts, previews, saves, and enables disk-headroom on client 1 and invokes exact digest from client 2 (M4A.5)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'local-prov',
      defaultModel: 'local-prov-model',
      customProviders: [
        {
          id: 'local-prov',
          name: 'Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['local-prov-model'],
          keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);

    const seenSystemPrompts: string[] = [];
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () =>
        buildFauxModels('local-prov', (ctx) => {
          seenSystemPrompts.push(JSON.stringify(ctx));
          return fauxAssistantMessage('Disk headroom verified.');
        }),
    });
    await engine.start();

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client1 = await connectRpcClient(paths.socketPath);
    const client2 = await connectRpcClient(paths.socketPath);

    try {
      const conv = await client1.call<{ id: string }>('conversations.create', {
        title: 'Backup disk headroom check',
        providerId: 'local-prov',
        modelId: 'local-prov-model',
      });
      const ctxView = await client1.call<{ revision: string }>('context.get', {
        conversationId: conv.id,
      });

      // Seed a completed verified offer directly via the engine's proposal store for the conversation
      const now = new Date().toISOString();
      await engine.getSkillProposalStore().offerSkill(
        {
          taskKey: `${conv.id}:sub-synthetic-1`,
          conversationId: conv.id,
          submissionId: 'sub-synthetic-1',
          title: 'Backup disk headroom check',
          state: 'completed',
          needsAttention: false,
          planIds: [],
          outcomeState: 'known',
          revision: 'task:syn1',
          actions: [],
          updatedAt: now,
          completedAt: now,
        },
        true,
        { evidenceIds: ['act-df-1'] },
      );

      // Client 1 drafts -> edits -> previews -> saves & enables
      const draft = await client1.call<{ reviewId: string; text: string }>('skills.draft', {
        submissionId: 'sub-synthetic-1',
        evidenceIds: ['act-df-1'],
        contextRevision: ctxView.revision,
      });

      const finalText = [
        '---',
        'name: disk-headroom',
        'description: Check whether the selected filesystem has room for a backup.',
        '---',
        '',
        'DISK_HEADROOM_APPROVED_PROCEDURE_V1',
        'Ask for the mount point and expected backup size.',
      ].join('\n');

      const preview = await client1.call<{ reviewId: string; expectedDigest: string; valid: boolean }>(
        'skills.previewSave',
        { reviewId: draft.reviewId, text: finalText },
      );
      assert.equal(preview.valid, true);

      // Client 2 cannot hijack client 1's reviewId
      await assert.rejects(
        () =>
          client2.call('skills.save', {
            reviewId: draft.reviewId,
            expectedDigest: preview.expectedDigest,
            text: finalText,
            enable: true,
          }),
        RpcError,
      );

      const saved = await client1.call<{ id: string; digest: string; enabled: boolean; state: string }>(
        'skills.save',
        {
          reviewId: draft.reviewId,
          expectedDigest: preview.expectedDigest,
          text: finalText,
          enable: true,
        },
      );
      assert.equal(saved.enabled, true);
      assert.equal(saved.state, 'enabled');

      // Client 2 discovers and invokes the exact approved skill revision in a fresh chat
      const listed2 = await client2.call<{ items: Array<{ id: string; digest: string; name: string; enabled: boolean }> }>(
        'skills.list',
        {},
      );
      const found2 = listed2.items.find((s) => s.name === 'disk-headroom')!;
      assert.ok(found2);
      assert.equal(found2.id, saved.id);
      assert.equal(found2.digest, saved.digest);
      assert.equal(found2.enabled, true);

      const conv2 = await client2.call<{ id: string }>('conversations.create', {
        title: 'Second device check',
        providerId: 'local-prov',
        modelId: 'local-prov-model',
      });
      const ctx2 = await client2.call<{ revision: string }>('context.get', {
        conversationId: conv2.id,
      });
      await client2.call('events.subscribe', { conversationId: conv2.id });
      const skillActivities: Array<{ digest?: string; name?: string }> = [];
      const done2 = new Promise<void>((resolve, reject) => {
        const unsub = engine.subscribe((ev) => {
          if (ev.type === 'activity_completed' && ev.conversationId === conv2.id && ev.activity.skillInvocation) {
            skillActivities.push({
              name: ev.activity.skillInvocation.name,
              digest: ev.activity.skillInvocation.digest,
            });
          }
          if (ev.type === 'run_completed' && ev.conversationId === conv2.id) {
            unsub();
            resolve();
          } else if (ev.type === 'run_failed' && ev.conversationId === conv2.id) {
            unsub();
            reject(new Error(ev.error));
          }
        });
      });

      await client2.call('conversations.send', {
        conversationId: conv2.id,
        content: 'Check /var for 25 GiB backup',
        requestId: 'req-c2-skill',
        contextRevision: ctx2.revision,
        skill: { id: found2.id, digest: found2.digest },
      });
      await done2;

      assert.ok(seenSystemPrompts.some((p) => p.includes('DISK_HEADROOM_APPROVED_PROCEDURE_V1')));
      assert.deepEqual(skillActivities, [{ name: 'disk-headroom', digest: saved.digest }]);
    } finally {
      await client1.close();
      await client2.close();
      await engine.close();
    }
  });

  it('wires manual Save as skill, real sanitized evidence, isolated tool-free model drafting, active API key redaction, and skills.discard over IPC (Review #4 & #9)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    await config.update({
      defaultProvider: 'local-prov',
      defaultModel: 'local-prov-model',
      customProviders: [
        {
          id: 'local-prov',
          name: 'Local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          models: ['local-prov-model'],
          keyless: true,
        },
        {
          id: 'remote-prov', name: 'Remote', baseUrl: 'https://remote.example/v1',
          api: 'openai-completions', models: ['remote-prov-model'], keyless: true,
        },
      ],
    });
    const auth = createAuthManager({ paths, config, env: {} });
    // Store a custom non-sk API key that only knownSecrets can catch!
    const customApiKey = 'CUSTOM_NONSTANDARD_TOKEN_XYZ999888';
    await auth.setApiKey('openai', customApiKey);
    const memory = createMemoryStore(paths.memoryPath);

    let draftModelPrompt = '';
    let draftModelToolCount = -1;
    const providersCalled: string[] = [];
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async (providerId) =>
        buildFauxModels(providerId, (ctx) => {
          providersCalled.push(providerId);
          if (providerId === 'local-prov') {
            // Simple completed check (prose only, suggestions will be off)
            return fauxAssistantMessage(`Checked /mnt/data cleanly.`);
          }
          // Isolated tool-free draftWithModel call
          draftModelPrompt = JSON.stringify(ctx);
          draftModelToolCount = (ctx as { tools?: unknown[] }).tools?.length ?? 0;
          return fauxAssistantMessage(
            [
              '---',
              'name: manual-disk-check',
              'description: Check space on a chosen mount.',
              '---',
              '',
              'Ask for mount point and compare free bytes.',
            ].join('\n'),
          );
        }),
    });
    await engine.start();

    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();

    const client = await connectRpcClient(paths.socketPath);
    const other = await connectRpcClient(paths.socketPath);
    try {
      // Turn OFF automatic suggestions -> manual Save as skill must STILL work!
      await client.call('skills.setSuggestions', { enabled: false });

      const conv = await client.call<{ id: string }>('conversations.create', {
        title: 'Manual disk space check',
        providerId: 'local-prov',
        modelId: 'local-prov-model',
      });
      const ctx0 = await client.call<{ revision: string }>('context.get', {
        conversationId: conv.id,
      });

      let completedSubId = '';
      const done = new Promise<void>((resolve, reject) => {
        const unsub = engine.subscribe((ev) => {
          if (ev.type === 'run_completed' && ev.conversationId === conv.id && ev.submissionId) {
            completedSubId = ev.submissionId;
            unsub();
            resolve();
          } else if (ev.type === 'run_failed' && ev.conversationId === conv.id) {
            unsub();
            reject(new Error(ev.error));
          }
        });
      });

      await client.call('conversations.send', {
        conversationId: conv.id,
        content: 'Check free space on /mnt/data',
        requestId: 'req-manual-1',
        contextRevision: ctx0.revision,
      });
      await done;

      const confirm = (conversationId: string, submissionId: string) =>
        client.call('skills.confirmSuccess', { conversationId, submissionId });
      await assert.rejects(confirm('987654321', 'never-submitted'), RpcError);
      await assert.rejects(confirm(conv.id, '99999999'), RpcError);
      await client.call('skills.dismiss', { submissionId: completedSubId });

      // Manual "Save as skill" via skills.confirmSuccess works even with suggestions off
      const manualOffer = await client.call<{ submissionId: string; conversationId: string }>(
        'skills.confirmSuccess',
        { conversationId: conv.id, submissionId: completedSubId },
      );
      assert.equal(manualOffer.submissionId, completedSubId);

      await assert.rejects(confirm('987654321', completedSubId), RpcError);
      const reviewParams = {
        submissionId: completedSubId, evidenceIds: [], contextRevision: ctx0.revision,
      };
      await assert.rejects(client.call('skills.draft', { ...reviewParams, consent: true }), RpcError);
      assert.deepEqual(providersCalled, ['local-prov']);
      const localReview = await client.call<{ reviewId: string }>('skills.draft', reviewParams);

      const switchReview = await other.call<{ token: string }>('models.previewSwitch', {
        conversationId: conv.id, expectedRevision: ctx0.revision,
        destination: { providerId: 'remote-prov', modelId: 'remote-prov-model' },
      });
      const switched = await other.call<{ revision: string }>('models.commitSwitch', { token: switchReview.token });
      providersCalled.length = 0;
      for (const contextRevision of [ctx0.revision, switched.revision]) {
        await assert.rejects(client.call('skills.draft', {
          ...reviewParams, reviewId: localReview.reviewId, contextRevision, consent: true,
        }), RpcError);
      }
      assert.deepEqual(providersCalled, []);
      const remoteReview = await client.call<{ reviewId: string; destination: { providerId: string } }>(
        'skills.draft', { ...reviewParams, contextRevision: switched.revision },
      );
      assert.equal(remoteReview.destination.providerId, 'remote-prov');
      assert.deepEqual(providersCalled, []);

      // Consent model drafting invokes ONE isolated tool-free request
      const draft = await client.call<{
        reviewId: string;
        modelInvoked: boolean;
        name: string;
        text: string;
      }>('skills.draft', {
        submissionId: completedSubId,
        evidenceIds: [],
        contextRevision: switched.revision,
        reviewId: remoteReview.reviewId,
        consent: true,
      });
      assert.deepEqual(providersCalled, ['remote-prov']);
      assert.equal(draft.modelInvoked, true);
      assert.equal(draft.name, 'manual-disk-check');
      assert.equal(draftModelToolCount, 0);
      assert.ok(draftModelPrompt.length > 0);

      // Active custom API key from auth must be blocked by knownSecrets in previewSave
      const secretPreview = await client.call<{ valid: boolean; errors: Array<{ code: string }> }>(
        'skills.previewSave',
        {
          reviewId: draft.reviewId,
          text: `${draft.text}\nUse ${customApiKey}\n`,
        },
      );
      assert.equal(secretPreview.valid, false);
      assert.ok(secretPreview.errors.some((e) => e.code === 'DETECTED_SECRET'));

      // Explicit skills.discard revokes reviewId immediately on daemon
      const discarded = await client.call<{ ok: true; discarded: boolean }>('skills.discard', {
        reviewId: draft.reviewId,
      });
      assert.equal(discarded.discarded, true);
      await assert.rejects(
        () =>
          client.call('skills.previewSave', {
            reviewId: draft.reviewId,
            text: draft.text,
          }),
        RpcError,
      );
    } finally {
      await other.close();
      await client.close();
      await engine.close();
    }
  });

  it('proposes disabled schedules, prepares bindings over socket, and gates arming when dispatch capability is disabled (M4B.3)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      scheduleDispatchEnabled: false,
    });
    await engine.start();
    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();
    const client = await connectRpcClient(paths.socketPath);
    try {
      const proposed = await client.call<{
        id: string;
        revision: string;
        status: string;
        zone: string;
        mountId: string;
        backupBytes: string;
      }>('schedules.propose', {
        definition: {
          hour: 8,
          minute: 0,
          weekdays: [1],
          mountId: '/',
          backupBytes: '1000000',
        },
      });
      assert.equal(proposed.status, 'disabled');
      assert.equal(proposed.mountId, '/');
      assert.equal(proposed.backupBytes, '1000000');

      const prepared = await client.call<{
        binding: { id: string; scheduleId: string; revision: string; installationId: string };
        schedule: { id: string; revision: string };
        nextExpected?: string;
      }>('schedules.prepare', { id: proposed.id });
      assert.equal(prepared.binding.scheduleId, proposed.id);
      assert.equal(prepared.binding.revision, proposed.revision);
      assert.match(prepared.binding.id, /^[a-f0-9]{32}$/);

      // When dispatch capability is disabled, arming must fail closed on the daemon.
      await assert.rejects(
        () =>
          client.call('schedules.arm', {
            binding: prepared.binding,
            revision: proposed.revision,
          }),
        (err: unknown) =>
          err instanceof RpcError && err.message.includes('SCHEDULE_DISPATCH_UNAVAILABLE'),
      );
    } finally {
      await client.close();
      await engine.close();
    }
  });

  it('arms and triggers a scheduled disk report end-to-end with schedules.dispatch capability (M4B.5)', async () => {
    const { paths } = await makeTestEnv();
    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config, env: {} });
    const memory = createMemoryStore(paths.memoryPath);
    const launcher = '/home/example/.local/bin/tilde';
    let liveCrontab = '';
    const monday0800 = new Date('2026-12-21T07:00:00.000Z'); // Mon 08:00 Europe/Rome

    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      scheduleHostZone: () => 'Europe/Rome',
      scheduleReadCrontab: async () => liveCrontab,
      scheduleNow: () => monday0800,
    });
    await engine.start();
    const server = createDaemonServer({ paths, engine, config, auth, memory });
    serversToStop.push(server);
    await server.start();
    const client = await connectRpcClient(paths.socketPath);
    try {
      const health = await client.call<{ capabilities?: string[]; installationId?: string }>(
        'health',
        undefined,
      );
      assert.ok(health.capabilities?.includes('schedules.dispatch'));
      assert.ok(health.installationId);

      const proposed = await client.call<{ id: string; revision: string }>('schedules.propose', {
        definition: {
          zone: 'Europe/Rome',
          hour: 8,
          minute: 0,
          weekdays: [1],
          mountId: '/',
          backupBytes: '1',
        },
      });
      const prepared = await client.call<{
        binding: { id: string; scheduleId: string; revision: string; installationId: string };
      }>('schedules.prepare', { id: proposed.id, launcherPath: launcher });

      liveCrontab = `# tilde schedule ${prepared.binding.id}\n0 8 * * 1 '${launcher}' schedule run ${prepared.binding.id}\n`;
      const armed = await client.call<{ status: string }>('schedules.arm', {
        binding: prepared.binding,
        revision: proposed.revision,
        cronTableText: liveCrontab,
        launcherPath: launcher,
      });
      assert.equal(armed.status, 'armed');
      await client.call('events.subscribe', {});

      const triggered = await client.call<{ status: string; runId?: string }>(
        'schedules.trigger',
        { bindingId: prepared.binding.id },
      );
      assert.equal(triggered.status, 'admitted');
      assert.ok(triggered.runId);
      await engine.getReportRunner().whenIdle();

      const occ = engine.getReportRunner().getOccurrence(triggered.runId);
      assert.equal(occ?.status, 'completed');
      assert.equal(occ?.report?.status, 'ok');

      // Minor #1: live subscribed clients must receive content-free schedule_updated events.
      const schedEvent = await client.waitForEvent(
        'schedule_updated',
        (ev) => ev.scheduleId === proposed.id && ev.status === 'completed',
        2_000,
      );
      assert.equal(schedEvent.runId, triggered.runId);

      // Duplicate trigger on same Monday must be refused and linked to existing runId.
      const dup = await client.call<{ status: string; code?: string; runId?: string }>(
        'schedules.trigger',
        { bindingId: prepared.binding.id },
      );
      assert.equal(dup.status, 'refused');
      assert.equal(dup.code, 'ALREADY_CLAIMED');
      assert.equal(dup.runId, triggered.runId);
    } finally {
      await client.close();
      await engine.close();
    }
  });
});
