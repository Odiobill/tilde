import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createFrameDecoder,
  encodeFrame,
  resolveRuntimePaths,
  type ConversationSummary,
  type MachineProfile,
  type PlanCheckPayload,
  type RuntimePaths,
  type TildeConfig,
  type TildeEvent,
} from '@tilde/protocol';
import { createWebBridgeServer, type WebBridgeServer } from './server.js';

interface TestDaemonServer {
  close(): Promise<void>;
  emitEvent(event: TildeEvent): void;
  getCalls(): Array<{ method: string; params: unknown }>;
}

async function startTestDaemonServer(paths: RuntimePaths): Promise<TestDaemonServer> {
  await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });

  const sockets = new Set<net.Socket>();
  const subscribers = new Set<net.Socket>();
  const calls: Array<{ method: string; params: unknown }> = [];

  let memoryContent = '# Machine notes\n';
  const config: TildeConfig = {
    defaultProvider: 'anthropic',
    defaultModel: 'claude-sonnet-4-5',
  };
  const profile: MachineProfile = {
    hostname: 'e2e-host',
    distro: { id: 'arch', name: 'Arch Linux', version: 'rolling', prettyName: 'Arch Linux' },
    kernel: '6.12.0',
    arch: 'x86_64',
    initSystem: 'systemd',
    systemdUserActive: true,
    packageManagers: ['pacman'],
    session: { sessionType: 'wayland', desktop: 'hyprland' },
    shell: '/bin/bash',
    cpuModel: 'AMD Ryzen',
    cpuCores: 8,
    memoryGb: 16,
    collectedAt: '2026-12-19T07:00:00.000Z',
  };
  const conversations = new Map<string, ConversationSummary>();
  const drafts = new Map<string, { text: string; revision: string; seq: number; contextRevision: string; editedAt: string }>();
  const plans = new Map<string, PlanCheckPayload>();

  const sendEventToSubscribers = (event: TildeEvent): void => {
    const frame = encodeFrame({ jsonrpc: '2.0', method: 'event', params: event });
    for (const sock of subscribers) {
      if (!sock.destroyed && sock.writable) {
        sock.write(frame);
      }
    }
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    const decodeFrame = createFrameDecoder(
      (raw) => {
        if (typeof raw !== 'object' || raw === null) {
          return;
        }
        const req = raw as { id?: string | number; method?: string; params?: unknown };
        if (req.id === undefined || typeof req.method !== 'string') {
          return;
        }
        calls.push({ method: req.method, params: req.params });

        let result: unknown = { ok: true };
        const p = (req.params ?? {}) as Record<string, unknown>;

        switch (req.method) {
          case 'health':
            result = { ok: true, pid: process.pid, version: '0.2.0' };
            break;
          case 'config.get':
            result = config;
            break;
          case 'profile.get':
            result = profile;
            break;
          case 'memory.get':
            result = { content: memoryContent, revision: 'mem:e2e:1' };
            break;
          case 'memory.set':
            memoryContent = typeof p.content === 'string' ? p.content : '';
            result = { ok: true, revision: 'mem:e2e:2' };
            break;
          case 'conversations.create': {
            const id = `conv-${conversations.size + 1}`;
            const now = new Date().toISOString();
            const summary: ConversationSummary = {
              id,
              title: typeof p.title === 'string' ? p.title : 'E2E conversation',
              status: 'idle',
              providerId: config.defaultProvider,
              modelId: config.defaultModel,
              createdAt: now,
              updatedAt: now,
            };
            conversations.set(id, summary);
            result = summary;
            break;
          }
          case 'conversations.list':
            result = [...conversations.values()];
            break;
          case 'conversations.page':
            result = {
              items: [...conversations.values()],
              revision: 'gen:e2e',
              stamp: { epoch: 'e2e-epoch', sequence: 1 },
            };
            break;
          case 'tasks.page':
            result = {
              items: [],
              revision: 'gen:e2e',
              stamp: { epoch: 'e2e-epoch', sequence: 1 },
            };
            break;
          case 'tasks.acknowledge':
            result = {
              taskKey: `${String(p.conversationId ?? '')}:${String(p.submissionId ?? '')}`,
              conversationId: String(p.conversationId ?? ''),
              submissionId: String(p.submissionId ?? ''),
              title: 'E2E task',
              state: 'completed',
              needsAttention: false,
              planIds: [],
              acknowledgedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            break;
          case 'exports.page':
            result = {
              text: JSON.stringify({
                schemaVersion: 1,
                conversation: { id: String(p.conversationId ?? '') },
                messages: [],
                plans: [],
              }),
              revision: 'exp:e2e',
            };
            break;
          case 'conversations.get': {
            const convId = String(p.conversationId ?? '');
            const summary = conversations.get(convId);
            result = {
              summary,
              messages: [],
              pendingPlans: [...plans.values()].filter((pl) => pl.conversationId === convId),
            };
            break;
          }
          case 'tasks.list':
            result = [];
            break;
          case 'drafts.get': {
            const convId = String(p.conversationId ?? '');
            const existing = drafts.get(convId);
            result = existing
              ? {
                  draft: {
                    conversationId: convId,
                    text: existing.text,
                    revision: existing.revision,
                    contextRevision: existing.contextRevision,
                    editedAt: existing.editedAt,
                  },
                  revision: existing.revision,
                }
              : { draft: null, revision: `draft:${convId}:0` };
            break;
          }
          case 'drafts.save': {
            const convId = String(p.conversationId ?? '');
            const expectedRevision = String(p.expectedRevision ?? '');
            const existing = drafts.get(convId);
            const currentRev = existing?.revision ?? `draft:${convId}:0`;
            if (currentRev !== expectedRevision) {
              socket.write(
                encodeFrame({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: {
                    code: -32000,
                    message: 'REVISION_CONFLICT',
                    data: { code: 'REVISION_CONFLICT', currentRevision: currentRev },
                  },
                }),
              );
              return;
            }
            const nextSeq = (existing?.seq ?? 0) + 1;
            const nextRev = `draft:${convId}:${nextSeq}`;
            const now = new Date().toISOString();
            const saved = {
              text: String(p.text ?? ''),
              revision: nextRev,
              seq: nextSeq,
              contextRevision: String(p.contextRevision ?? 'ctx:1'),
              editedAt: now,
            };
            drafts.set(convId, saved);
            result = {
              conversationId: convId,
              text: saved.text,
              revision: saved.revision,
              contextRevision: saved.contextRevision,
              editedAt: saved.editedAt,
            };
            break;
          }
          case 'events.subscribe':
            subscribers.add(socket);
            result = { ok: true, subscribed: true };
            break;
          case 'plans.decide': {
            const planId = String(p.planId ?? '');
            const existing = plans.get(planId);
            if (existing) {
              const updated: PlanCheckPayload = {
                ...existing,
                decision: p.decision === 'skip' ? 'skip' : 'proceed',
                elevationMode:
                  p.elevationMode === 'pkexec' || p.elevationMode === 'tty_sudo' || p.elevationMode === 'none'
                    ? p.elevationMode
                    : undefined,
                status: p.decision === 'skip' ? 'skipped' : 'awaiting_elevation',
                updatedAt: new Date().toISOString(),
              };
              plans.set(planId, updated);
              result = updated;
              sendEventToSubscribers({
                type: 'plan_updated',
                conversationId: updated.conversationId,
                plan: updated,
                timestamp: updated.updatedAt,
              });
            } else {
              socket.write(
                encodeFrame({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: { code: -32004, message: 'Plan not found' },
                }),
              );
              return;
            }
            break;
          }
          default:
            socket.write(
              encodeFrame({
                jsonrpc: '2.0',
                id: req.id,
                error: { code: -32601, message: `Method not found: ${req.method}` },
              }),
            );
            return;
        }

        socket.write(encodeFrame({ jsonrpc: '2.0', id: req.id, result }));
      },
      (err) => {
        socket.write(
          encodeFrame({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: err.message },
          }),
        );
      },
    );

    socket.on('data', (chunk) => {
      decodeFrame(chunk);
    });
    socket.on('close', () => {
      sockets.delete(socket);
      subscribers.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    emitEvent(event: TildeEvent): void {
      if (event.type === 'plan_pending') {
        plans.set(event.plan.planId, event.plan);
      }
      sendEventToSubscribers(event);
    },
    getCalls: () => calls,
    async close(): Promise<void> {
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      subscribers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function listJsFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsFilesRecursive(full)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('Web Bridge E2E', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupStack(): Promise<{
    paths: RuntimePaths;
    bridge: WebBridgeServer;
    daemon: TestDaemonServer;
  }> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-web-e2e-'));
    const paths = resolveRuntimePaths({
      XDG_RUNTIME_DIR: path.join(tempDir, 'run'),
      XDG_CONFIG_HOME: path.join(tempDir, 'cfg'),
      XDG_DATA_HOME: path.join(tempDir, 'data'),
    });
    const daemon = await startTestDaemonServer(paths);
    const bridge = createWebBridgeServer({
      paths,
      port: 0,
      writeState: false,
      notifications: false,
    });
    await bridge.start();
    cleanups.push(async () => {
      await bridge.stop();
      await daemon.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    });
    return { paths, bridge, daemon };
  }

  it('gates conversations behind ownership and rejects a revoked browser', { timeout: 15000 }, async () => {
    const { bridge, paths, daemon } = await setupStack();
    const port = bridge.port;
    await bridge.stop();
    const { withStoppedWebStore, resolveWebPolicy } = await import('./index.js');
    const host = `127.0.0.1:${port}`;
    const Origin = 'https://' + host;
    const code = await withStoppedWebStore(paths, store => {
      store.setPolicy(resolveWebPolicy({ port, publicUrl: Origin }));
      return store.issueCode('claim');
    });
    const gateway = createWebBridgeServer({ paths, notifications: false });
    cleanups.push(() => gateway.stop());
    await gateway.start();

    // Simulate the proxy's plaintext upstream connection with the public HTTPS Origin.
    const request = async (route: string, data?: unknown, Cookie = '', status = 200) => {
      const response = await fetch('http://' + host + '/api/session/' + route, {
        method: data ? 'POST' : 'GET',
        headers: { Origin, Cookie, 'Content-Type': 'application/json', 'X-Tilde-Request': '1' },
        body: JSON.stringify(data),
      });
      assert.equal(response.status, status);
      const body = await response.text();
      return { body, cookie: response.headers.getSetCookie()[0]?.split(';')[0] ?? '' };
    };
    const connect = (Cookie: string) => new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket('ws://' + host + '/ws', { headers: { Origin, Cookie } } as unknown as string);
      socket.onopen = () => resolve(socket);
      socket.onerror = () => reject(new Error('Upgrade denied'));
    });
    const denied = await request('devices', undefined, '', 401);
    const grant = (await request('claim', { code })).cookie;
    await assert.rejects(connect(grant), /Upgrade denied/);
    assert.deepEqual(daemon.getCalls(), []);
    const password = 'Synthetic-password!';
    const owner = (await request('create', { password }, grant)).cookie;
    const device = (await request('login', { password, remember: true })).cookie;
    const socket = await connect(device);
    const reply = new Promise<string>(resolve => { socket.onmessage = event => resolve(String(event.data)); });
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'conversations.create', params: { title: 'Private chat' } }));
    assert.equal(JSON.parse(await reply).result.title, 'Private chat');
    const closed = new Promise<number>(resolve => { socket.onclose = event => resolve(event.code); });
    await request('revoke-others', {}, owner);
    assert.equal(await closed, 1008);
    await assert.rejects(connect(device), /Upgrade denied/);
    const error = await request('login', { password: password + 'wrong' }, '', 401);
    const cli = fileURLToPath(new URL('../../../cli/dist/main.js', import.meta.url));
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, 'web', 'status', '--json'], {
      env: { PATH: '', HOME: path.dirname(paths.dataDir), XDG_RUNTIME_DIR: path.dirname(paths.socketDir),
        XDG_CONFIG_HOME: path.dirname(paths.configDir), XDG_DATA_HOME: path.dirname(paths.dataDir) },
    });
    assert.equal(JSON.parse(stdout).running, true);
    const diagnostics = stdout + stderr + denied.body + error.body;
    for (const secret of [password, code, gateway.adminSecret, 'e2e-host', 'Private chat',
      ...[grant, owner, device].map(cookie => cookie.split('=')[1]!)]) {
      assert.ok(secret && !diagnostics.includes(secret));
    }
  });

  it('requires a new password across HTTP, local and HTTPS restarts', async () => {
    const { bridge, paths } = await setupStack();
    const port = bridge.port;
    await bridge.stop();
    const { withStoppedWebStore, resolveWebPolicy } = await import('./index.js');
    const old = 'synthetic HTTP password';
    await withStoppedWebStore(paths, async store => {
      store.setPolicy(resolveWebPolicy({ port, bind: '192.168.1.50', allowInsecureHttp: true }));
      await store.createOwner(store.exchangeCode(store.issueCode('claim')), old);
    });
    await withStoppedWebStore(paths, store => store.setPolicy(resolveWebPolicy({ local: true })));
    await withStoppedWebStore(paths, async store => {
      store.setPolicy(resolveWebPolicy({ port, publicUrl: 'https://tilde.example.com' }));
      await assert.rejects(store.verifyOwner(old));
      const grant = store.exchangeCode(store.issueCode('claim'));
      await assert.rejects(store.createOwner(grant, old), /different password/);
      await store.createOwner(grant, 'synthetic HTTPS password');
    });
  });

  it('closes the private control listener when the browser port is occupied', async t => {
    const { bridge, paths } = await setupStack();
    const port = bridge.port;
    await bridge.stop();
    const blocker = net.createServer();
    await new Promise<void>(resolve => blocker.listen(port, '127.0.0.1', resolve));
    t.after(() => { blocker.close(); });
    const { withStoppedWebStore, resolveWebPolicy } = await import('./index.js');
    await withStoppedWebStore(paths, store => store.setPolicy(resolveWebPolicy({
      port, publicUrl: 'https://owner.example',
    })));
    const spy = t.mock.method(http.Server.prototype, 'listen');
    const gateway = createWebBridgeServer({ paths, notifications: false });
    t.after(() => gateway.stop());
    await assert.rejects(gateway.start(), { code: 'EADDRINUSE' });
    assert.equal(spy.mock.calls.length, 2);
    for (const call of spy.mock.calls) assert.equal((call.this as http.Server).listening, false);
    await assert.rejects(fs.stat(paths.webStatePath), { code: 'ENOENT' });
    await assert.rejects(fs.stat(paths.webLockPath), { code: 'ENOENT' });
  });

  it('serves /api/health, index.html, styles.css, tilde.svg, and compiled /assets/main.js with strict CSP and no-referrer headers', async () => {
    const { bridge } = await setupStack();
    const healthRes = await fetch(`${bridge.url}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json() as { ok: boolean }).ok, true);

    const expectedAssets: Array<{ path: string; contentType: RegExp; bodyMatch: RegExp }> = [
      { path: '/', contentType: /text\/html/, bodyMatch: /id="app"/ },
      { path: '/styles.css', contentType: /text\/css/, bodyMatch: /--color-canvas/ },
      { path: '/tilde.svg', contentType: /image\/svg\+xml/, bodyMatch: /<svg/ },
      { path: '/assets/main.js', contentType: /application\/javascript/, bodyMatch: /mountTildeWebApp/ },
    ];

    for (const asset of expectedAssets) {
      const res = await fetch(`${bridge.url}${asset.path}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset.path}`);
      assert.match(res.headers.get('content-type') ?? '', asset.contentType);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, new RegExp(`ws://127\\.0\\.0\\.1:${bridge.port}`));
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = await res.text();
      assert.match(body, asset.bodyMatch);
    }
  });

  it('executes full direct /ws -> conversations.create -> profile.get -> memory.set/get -> plan_pending -> plans.decide(pkexec) flow', async () => {
    const { bridge, daemon } = await setupStack();

    // Connect directly to /ws with exact loopback Host and Origin headers.
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, {
      headers: {
        Host: `127.0.0.1:${bridge.port}`,
        Origin: bridge.url,
        'Sec-Fetch-Site': 'same-origin',
      },
    } as unknown as string);

    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const events: TildeEvent[] = [];
    let nextId = 1;

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
    });

    ws.addEventListener('message', (msg) => {
      const data = JSON.parse(String(msg.data)) as {
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: { message: string };
      };
      if (data.method === 'event' && data.params) {
        events.push(data.params as TildeEvent);
        return;
      }
      if (typeof data.id === 'number') {
        const entry = pending.get(data.id);
        if (!entry) {
          return;
        }
        pending.delete(data.id);
        if (data.error) {
          entry.reject(new Error(data.error.message));
        } else {
          entry.resolve(data.result);
        }
      }
    });

    const rpc = <T>(method: string, params?: unknown): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    };

    try {
      await rpc('events.subscribe', {});
      const conv = await rpc<ConversationSummary>('conversations.create', { title: 'Fix audio' });
      assert.equal(conv.title, 'Fix audio');

      const profile = await rpc<MachineProfile>('profile.get', {});
      assert.equal(profile.distro.id, 'arch');
      assert.equal(profile.session.sessionType, 'wayland');

      const memBefore = await rpc<{ content: string; revision: string }>('memory.get');
      await rpc('memory.set', {
        content: '# Saved via E2E\n',
        expectedRevision: memBefore.revision,
      });
      const memory = await rpc<{ content: string; revision: string }>('memory.get');
      assert.equal(memory.content, '# Saved via E2E\n');

      const plan: PlanCheckPayload = {
        planId: 'plan-e2e-1',
        conversationId: conv.id,
        summary: 'Restart PipeWire service',
        requiresRoot: true,
        steps: [{ kind: 'shell', command: 'systemctl restart pipewire' }],
        status: 'pending',
        createdAt: '2026-12-19T07:05:00.000Z',
        updatedAt: '2026-12-19T07:05:00.000Z',
      };
      daemon.emitEvent({
        type: 'plan_pending',
        conversationId: conv.id,
        plan,
        timestamp: plan.createdAt,
      });

      const receivedPending = await new Promise<TildeEvent>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('Timed out waiting for plan_pending')), 3000);
        const check = (): void => {
          const hit = events.find((e) => e.type === 'plan_pending' && e.plan.planId === plan.planId);
          if (hit) {
            clearTimeout(deadline);
            resolve(hit);
          } else {
            setTimeout(check, 20);
          }
        };
        check();
      });
      assert.equal(receivedPending.type, 'plan_pending');

      const decided = await rpc<PlanCheckPayload>('plans.decide', {
        planId: plan.planId,
        decision: 'proceed',
        elevationMode: 'pkexec',
      });
      assert.equal(decided.decision, 'proceed');
      assert.equal(decided.elevationMode, 'pkexec');
      assert.equal(decided.status, 'awaiting_elevation');

      const receivedUpdated = await new Promise<TildeEvent>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('Timed out waiting for plan_updated')), 3000);
        const check = (): void => {
          const hit = events.find((e) => e.type === 'plan_updated' && e.plan.planId === plan.planId);
          if (hit) {
            clearTimeout(deadline);
            resolve(hit);
          } else {
            setTimeout(check, 20);
          }
        };
        check();
      });
      assert.equal(receivedUpdated.type, 'plan_updated');
    } finally {
      ws.close();
    }
  });

  it('forwards conversations.page and tasks.page over WebSocket', async () => {
    const { bridge } = await setupStack();
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, {
      headers: {
        Host: `127.0.0.1:${bridge.port}`,
        Origin: `http://127.0.0.1:${bridge.port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    } as unknown as string);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
    });

    const call = (id: number, method: string, params: unknown) =>
      new Promise<{ id: number; result?: unknown; error?: { message: string } }>((resolve) => {
        const handler = (msg: MessageEvent) => {
          const data = JSON.parse(String(msg.data)) as { id?: number; result?: unknown; error?: { message: string } };
          if (data.id === id) {
            ws.removeEventListener('message', handler);
            resolve(data as { id: number; result?: unknown; error?: { message: string } });
          }
        };
        ws.addEventListener('message', handler);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });

    try {
      const convPage = await call(1, 'conversations.page', { filter: 'all' });
      assert.equal(convPage.error, undefined);
      assert.ok(Array.isArray((convPage.result as { items?: unknown[] })?.items));

      const taskPage = await call(2, 'tasks.page', { filter: 'all' });
      assert.equal(taskPage.error, undefined);
      assert.ok(Array.isArray((taskPage.result as { items?: unknown[] })?.items));

      // Two concurrent WebSocket clients editing drafts on the same conversation detect REVISION_CONFLICT.
      const ws2 = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, {
        headers: {
          Host: `127.0.0.1:${bridge.port}`,
          Origin: bridge.url,
          'Sec-Fetch-Site': 'same-origin',
        },
      } as unknown as string);
      await new Promise<void>((resolve, reject) => {
        ws2.addEventListener('open', () => resolve());
        ws2.addEventListener('error', () => reject(new Error('ws2 failed to open')));
      });
      try {
        const ws2Call = (method: string, params: unknown): Promise<{ result?: unknown; error?: { code: number; data?: Record<string, unknown> } }> =>
          new Promise((resolve) => {
            const id = Math.floor(Math.random() * 100000) + 1000;
            const onMsg = (ev: MessageEvent) => {
              const parsed = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { code: number; data?: Record<string, unknown> } };
              if (parsed.id === id) {
                ws2.removeEventListener('message', onMsg);
                resolve(parsed);
              }
            };
            ws2.addEventListener('message', onMsg);
            ws2.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
          });

        const createdRes = await call(3, 'conversations.create', { title: 'Draft E2E' });
        const created = createdRes.result as { id: string; contextRevision?: string };
        const g1 = (await call(4, 'drafts.get', { conversationId: created.id })).result as { revision: string };
        const s1 = (
          await call(5, 'drafts.save', {
            conversationId: created.id,
            expectedRevision: g1.revision,
            text: 'from client 1',
            contextRevision: created.contextRevision ?? 'ctx:1',
          })
        ).result as { revision: string; text: string };
        assert.equal(s1.text, 'from client 1');

        const s2 = await ws2Call('drafts.save', {
          conversationId: created.id,
          expectedRevision: g1.revision,
          text: 'from client 2',
          contextRevision: created.contextRevision ?? 'ctx:1',
        });
        assert.equal(s2.error?.data?.code, 'REVISION_CONFLICT');
        assert.equal(s2.error?.data?.currentRevision, s1.revision);

        // Finding #4: short draft text like "I" or "1" must NEVER corrupt REVISION_CONFLICT or currentRevision!
        const s3 = await ws2Call('drafts.save', {
          conversationId: created.id,
          expectedRevision: g1.revision,
          text: 'I',
          contextRevision: created.contextRevision ?? 'ctx:1',
        });
        assert.equal(s3.error?.data?.code, 'REVISION_CONFLICT');
        assert.equal(s3.error?.data?.currentRevision, s1.revision);

        // Browser gateway forwards tasks.acknowledge (not rejected as unknown method).
        const ackRes = await call(6, 'tasks.acknowledge', {
          conversationId: created.id,
          submissionId: 's1',
          expectedRevision: 'task:rev-1',
        });
        assert.equal(ackRes.error, undefined);
        assert.equal((ackRes.result as { needsAttention?: boolean })?.needsAttention, false);

        // Browser gateway forwards valid exports.page and rejects destination path fields.
        const badExport = await call(7, 'exports.page', {
          conversationId: created.id,
          format: 'json',
          includeTools: false,
          destination: '/tmp/evil.json',
        });
        assert.equal((badExport.error as { code?: number } | undefined)?.code, -32602);

        const okExport = await call(8, 'exports.page', {
          conversationId: created.id,
          format: 'json',
          includeTools: false,
        });
        assert.equal(okExport.error, undefined);
        assert.equal(JSON.parse((okExport.result as { text: string }).text).schemaVersion, 1);
      } finally {
        ws2.close();
      }
    } finally {
      ws.close();
    }
  });

  it('confirms dist/client/*.js contains zero node:* imports and zero innerHTML assignments', async () => {
    const clientDistDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../client');
    const jsFiles = await listJsFilesRecursive(clientDistDir);
    assert.ok(jsFiles.length > 0, 'Expected compiled client JS files');

    const staticImportRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    const forbiddenDomRe =
      /(?:\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]|\.\s*outerHTML\b|\[\s*['"]outerHTML['"]\s*\]|\.\s*insertAdjacentHTML\b|\[\s*['"]insertAdjacentHTML['"]\s*\])/;

    for (const file of jsFiles) {
      const content = await fs.readFile(file, 'utf8');
      const rel = path.relative(clientDistDir, file);

      for (const pattern of [staticImportRe, dynamicImportRe, requireRe]) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(content)) !== null) {
          const specifier = match[1]!;
          assert.ok(
            !specifier.startsWith('node:'),
            `Forbidden node: import "${specifier}" in ${rel}`,
          );
          assert.ok(
            specifier.startsWith('./') || specifier.startsWith('../'),
            `Forbidden bare-specifier runtime import "${specifier}" in ${rel}`,
          );
        }
      }

      assert.equal(
        forbiddenDomRe.test(content),
        false,
        `Forbidden unsafe DOM API usage detected in ${rel}`,
      );
    }
  });

  it('allows browser schedule read/pause/propose while blocking prepare/arm/trigger/remove over WebSocket (M4B.6)', async () => {
    const { bridge, daemon } = await setupStack();
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, {
      headers: {
        Host: `127.0.0.1:${bridge.port}`,
        Origin: `http://127.0.0.1:${bridge.port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    } as unknown as string);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('WS failed'));
    });

    const call = (id: number, method: string, params: unknown = {}) =>
      new Promise<{ id: number; result?: unknown; error?: { code: number; message: string } }>(
        (resolve) => {
          const onMsg = (ev: MessageEvent) => {
            const parsed = JSON.parse(String(ev.data)) as { id?: number };
            if (parsed.id === id) {
              ws.removeEventListener('message', onMsg);
              resolve(parsed as { id: number; result?: unknown; error?: { code: number; message: string } });
            }
          };
          ws.addEventListener('message', onMsg);
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        },
      );

    try {
      for (const [idx, blocked] of [
        'schedules.prepare',
        'schedules.arm',
        'schedules.trigger',
        'schedules.remove',
      ].entries()) {
        const res = await call(700 + idx, blocked, { id: 'sched-1' });
        assert.equal(res.error?.code, -32601, `${blocked} must be blocked at browser gateway`);
      }
      assert.equal(
        daemon.getCalls().some((c) =>
          ['schedules.prepare', 'schedules.arm', 'schedules.trigger', 'schedules.remove'].includes(
            c.method,
          ),
        ),
        false,
      );

      for (const [idx, allowed] of [
        'schedules.list',
        'schedules.show',
        'schedules.pause',
        'schedules.propose',
      ].entries()) {
        await call(710 + idx, allowed, {});
        assert.equal(
          daemon.getCalls().some((c) => c.method === allowed),
          true,
          `${allowed} must be forwarded past browser gateway to daemon`,
        );
      }
    } finally {
      ws.close();
    }
  });
});
