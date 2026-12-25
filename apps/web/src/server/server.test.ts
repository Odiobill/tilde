import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DaemonRpcError,
  resolveRuntimePaths,
  type DaemonClient,
  type RuntimePaths,
  type TildeEvent,
  type TildeRpcMethod,
  type TildeRpcMethods,
} from '@tilde/protocol';
import { createWebBridgeServer, type WebBridgeServer } from './server.js';

interface FakeDaemonConnection {
  id: number;
  closed: boolean;
  calls: Array<{ method: string; params: unknown }>;
  emitEvent(event: TildeEvent): void;
  simulateDisconnect(error?: Error): void;
}

function createFakeDaemonFactory(
  handler?: (
    conn: FakeDaemonConnection,
    method: TildeRpcMethod,
    params: unknown,
  ) => Promise<unknown>,
) {
  let nextId = 1;
  const connections: FakeDaemonConnection[] = [];

  const connectDaemonFn = async (): Promise<DaemonClient> => {
    const eventListeners = new Set<(event: TildeEvent) => void>();
    const closeListeners = new Set<(error?: Error) => void>();

    const conn: FakeDaemonConnection = {
      id: nextId++,
      closed: false,
      calls: [],
      emitEvent(event: TildeEvent) {
        for (const listener of [...eventListeners]) {
          listener(event);
        }
      },
      simulateDisconnect(error?: Error) {
        if (conn.closed) {
          return;
        }
        conn.closed = true;
        for (const listener of [...closeListeners]) {
          listener(error);
        }
      },
    };
    connections.push(conn);

    return {
      async call<M extends TildeRpcMethod>(
        method: M,
        params: TildeRpcMethods[M]['params'],
      ): Promise<TildeRpcMethods[M]['result']> {
        conn.calls.push({ method, params });
        if (handler) {
          return (await handler(conn, method, params)) as TildeRpcMethods[M]['result'];
        }
        if (method === 'health') {
          return { ok: true, pid: 100, version: '0.2.0' } as TildeRpcMethods[M]['result'];
        }
        return { ok: true } as TildeRpcMethods[M]['result'];
      },
      onEvent(listener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      close() {
        conn.closed = true;
        eventListeners.clear();
        closeListeners.clear();
      },
    };
  };

  return { connectDaemonFn, connections };
}

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawHttpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function encodeClientTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const maskKey = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i]! ^ maskKey[i & 3]!;
  }
  return Buffer.concat([header, maskKey, masked]);
}

function encodeClientCloseFrame(code = 1000): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.from([payload[0]! ^ maskKey[0]!, payload[1]! ^ maskKey[1]!]);
  return Buffer.concat([Buffer.from([0x88, 0x82]), maskKey, masked]);
}

interface TestWsClient {
  sendJson(value: unknown): void;
  nextJson(): Promise<Record<string, unknown>>;
  waitClose(): Promise<number>;
  close(): void;
}

async function openRawWs(
  port: number,
  headers: Record<string, string>,
): Promise<{ statusLine: string; closedWithoutResponse: boolean; ws?: TestWsClient }> {
  const key = crypto.randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let headerBuf = Buffer.alloc(0);
    let handshakeDone = false;

    const onHandshakeError = (err: Error) => {
      if (!handshakeDone) {
        reject(err);
      }
    };
    socket.on('error', onHandshakeError);

    socket.on('connect', () => {
      const lines = [
        'GET /ws HTTP/1.1',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });

    const onHandshakeData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const marker = headerBuf.indexOf('\r\n\r\n');
      if (marker === -1) {
        return;
      }
      handshakeDone = true;
      socket.off('data', onHandshakeData);
      socket.off('error', onHandshakeError);
      const headerText = headerBuf.subarray(0, marker).toString('utf8');
      const statusLine = headerText.split('\r\n')[0] ?? '';
      let frameBuf = headerBuf.subarray(marker + 4);

      if (!statusLine.startsWith('HTTP/1.1 101 ')) {
        socket.destroy();
        resolve({ statusLine, closedWithoutResponse: false });
        return;
      }

      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];
      let closeCode = 1006;
      let closeResolved = false;
      const closeWaiters: Array<(code: number) => void> = [];

      const emitClose = (code: number) => {
        if (closeResolved) {
          return;
        }
        closeResolved = true;
        closeCode = code;
        for (const fn of closeWaiters.splice(0)) {
          fn(code);
        }
      };

      const parseFrames = () => {
        while (frameBuf.length >= 2) {
          const b0 = frameBuf[0]!;
          const b1 = frameBuf[1]!;
          const opcode = b0 & 0x0f;
          let len = b1 & 0x7f;
          let cursor = 2;
          if (len === 126) {
            if (frameBuf.length < 4) return;
            len = frameBuf.readUInt16BE(2);
            cursor = 4;
          } else if (len === 127) {
            if (frameBuf.length < 10) return;
            len = Number(frameBuf.readBigUInt64BE(2));
            cursor = 10;
          }
          if (frameBuf.length < cursor + len) return;
          const payload = frameBuf.subarray(cursor, cursor + len);
          frameBuf = frameBuf.subarray(cursor + len);

          if (opcode === 0x1) {
            const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
            const waiter = waiters.shift();
            if (waiter) {
              waiter(parsed);
            } else {
              messages.push(parsed);
            }
          } else if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            emitClose(code);
          }
        }
      };

      socket.on('data', (data: Buffer) => {
        frameBuf = Buffer.concat([frameBuf, data]);
        parseFrames();
      });
      socket.on('close', () => emitClose(closeCode));
      socket.on('error', () => emitClose(closeCode));

      parseFrames();

      resolve({
        statusLine,
        closedWithoutResponse: false,
        ws: {
          sendJson(value: unknown) {
            socket.write(encodeClientTextFrame(JSON.stringify(value)));
          },
          nextJson() {
            const buffered = messages.shift();
            if (buffered) {
              return Promise.resolve(buffered);
            }
            return new Promise((res) => waiters.push(res));
          },
          waitClose() {
            if (closeResolved) {
              return Promise.resolve(closeCode);
            }
            return new Promise((res) => closeWaiters.push(res));
          },
          close() {
            if (!socket.destroyed) {
              socket.write(encodeClientCloseFrame(1000));
              socket.end();
            }
          },
        },
      });
    };

    socket.on('data', onHandshakeData);
    socket.on('close', () => {
      if (!handshakeDone) {
        handshakeDone = true;
        resolve({ statusLine: '', closedWithoutResponse: true });
      }
    });
  });
}

const cleanupFns: Array<() => Promise<void>> = [];

async function setupServer(options?: {
  version?: string;
  handler?: (
    conn: FakeDaemonConnection,
    method: TildeRpcMethod,
    params: unknown,
  ) => Promise<unknown>;
}): Promise<{
  server: WebBridgeServer;
  paths: RuntimePaths;
  root: string;
  publicDir: string;
  clientDistDir: string;
  daemon: ReturnType<typeof createFakeDaemonFactory>;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-web-server-test-'));
  const publicDir = path.join(root, 'public');
  const clientDistDir = path.join(root, 'client');
  await fs.mkdir(publicDir, { recursive: true });
  await fs.mkdir(clientDistDir, { recursive: true });
  await fs.writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>Tilde</title>');
  await fs.writeFile(path.join(publicDir, 'styles.css'), 'body { color: white; }');
  await fs.writeFile(path.join(publicDir, 'tilde.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  await fs.writeFile(path.join(clientDistDir, 'app.js'), 'export const ok = true;\n');
  await fs.writeFile(path.join(root, 'secret-outside.js'), 'export const leaked = true;\n');

  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });

  const daemon = createFakeDaemonFactory(options?.handler);
  const server = createWebBridgeServer({
    paths,
    publicDir,
    clientDistDir,
    version: options?.version,
    notifications: false,
    connectDaemonFn: daemon.connectDaemonFn,
  });

  await server.start();
  cleanupFns.push(async () => {
    await server.stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  return { server, paths, root, publicDir, clientDistDir, daemon };
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn();
  }
});

describe('createWebBridgeServer', () => {
  it('serves only allowlisted installation assets with no-store and checks symlinks', async () => {
    const { server, publicDir, root } = await setupServer();
    const get = (name: string) => rawHttpRequest(server.port, {
      path: '/' + name, headers: { Host: `127.0.0.1:${server.port}` },
    });
    for (const name of ['manifest.webmanifest', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png']) {
      const file = path.join(publicDir, name);
      await fs.copyFile(new URL('../../public/' + name, import.meta.url), file);
      const response = await get(name);
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.headers['content-type'], name.endsWith('.png') ? 'image/png' : 'application/manifest+json');
    }
    await fs.writeFile(path.join(publicDir, 'other.png'), 'secret');
    assert.equal((await get('other.png')).status, 404);
    await fs.unlink(path.join(publicDir, 'icon-192.png'));
    await fs.symlink(path.join(root, 'secret-outside.js'), path.join(publicDir, 'icon-192.png'));
    assert.ok([403, 404].includes((await get('icon-192.png')).status));
  });

  it('rejects DNS rebinding Host header with 421 on HTTP and closes TCP on WS upgrade', async () => {
    const { server } = await setupServer();

    const httpRes = await rawHttpRequest(server.port, {
      path: '/api/health',
      headers: { Host: `evil.com:${server.port}` },
    });
    assert.equal(httpRes.status, 421);

    const localhostRes = await rawHttpRequest(server.port, {
      path: '/',
      headers: { Host: `localhost:${server.port}` },
    });
    assert.equal(localhostRes.status, 421);

    const wsRes = await openRawWs(server.port, {
      Host: `evil.com:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
    });
    assert.equal(wsRes.closedWithoutResponse, true);
    assert.equal(wsRes.statusLine, '');
  });

  it('serves GET /api/health with exact Host check and returns 404 for removed auth/bootstrap routes', async () => {
    const { server } = await setupServer({ version: '9.9.9-test' });

    const healthRes = await rawHttpRequest(server.port, {
      path: '/api/health',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.body.includes(server.adminSecret), false);
    assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(healthRes.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(healthRes.body), {
      ok: true,
      pid: process.pid,
      version: '9.9.9-test',
    });

    const healthPost = await rawHttpRequest(server.port, {
      method: 'POST',
      path: '/api/health',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.equal(healthPost.status, 405);

    for (const [method, route] of [
      ['GET', '/api/auth/status'],
      ['POST', '/api/auth/session'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/internal/bootstrap'],
    ] as const) {
      const removedRes = await rawHttpRequest(server.port, {
        method,
        path: route,
        headers: {
          Host: `127.0.0.1:${server.port}`,
          Authorization: `Bearer ${server.adminSecret}`,
        },
      });
      assert.equal(removedRes.status, 404, `Expected 404 for ${method} ${route}`);
    }
  });

  it('rejects /ws with missing/mismatched Origin or cross-site Sec-Fetch-Site (403) and guards /api/internal/shutdown', async () => {
    const { server } = await setupServer();

    for (const badOrigin of [undefined, 'https://127.0.0.1:' + server.port, 'http://evil.com']) {
      const wsHeaders: Record<string, string> = {
        Host: `127.0.0.1:${server.port}`,
      };
      if (badOrigin !== undefined) {
        wsHeaders.Origin = badOrigin;
      }
      const wsRes = await openRawWs(server.port, wsHeaders);
      assert.match(wsRes.statusLine, /^HTTP\/1\.1 403 /);
    }

    // Sec-Fetch-Site cross-site rejection on /ws
    const crossSiteWs = await openRawWs(server.port, {
      Host: `127.0.0.1:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
      'Sec-Fetch-Site': 'cross-site',
    });
    assert.match(crossSiteWs.statusLine, /^HTTP\/1\.1 403 /);

    // Internal shutdown route MUST reject any Origin header with 403.
    const internalWithOrigin = await rawHttpRequest(server.port, {
      method: 'POST',
      path: '/api/internal/shutdown',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: `http://127.0.0.1:${server.port}`,
        Authorization: `Bearer ${server.adminSecret}`,
      },
    });
    assert.equal(internalWithOrigin.status, 403);

    // Missing or wrong Bearer token returns 401.
    const internalNoAuth = await rawHttpRequest(server.port, {
      method: 'POST',
      path: '/api/internal/shutdown',
      headers: {
        Host: `127.0.0.1:${server.port}`,
      },
    });
    assert.equal(internalNoAuth.status, 401);

    const internalWrongAuth = await rawHttpRequest(server.port, {
      method: 'POST',
      path: '/api/internal/shutdown',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Authorization: 'Bearer wrong-token',
      },
    });
    assert.equal(internalWrongAuth.status, 401);
  });

  it('upgrades /ws directly with valid Host/Origin/Sec-Fetch-Site (no cookie) and bridges 1:1 RPC + streaming events', async () => {
    const { server, daemon } = await setupServer();

    const { statusLine, ws } = await openRawWs(server.port, {
      Host: `127.0.0.1:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
      'Sec-Fetch-Site': 'same-origin',
    });
    assert.match(statusLine, /^HTTP\/1\.1 101 /);
    assert.ok(ws);

    // Internal control notification is NOT forwarded to daemon.
    ws.sendJson({ jsonrpc: '2.0', method: 'bridge.visibility', params: { visible: true } });

    // Allowed RPC method forwards to daemon.
    ws.sendJson({ jsonrpc: '2.0', id: 1, method: 'health' });
    const healthResp = await ws.nextJson();
    assert.deepEqual(healthResp, {
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true, pid: 100, version: '0.2.0' },
    });

    // Disallowed RPC method is blocked by allowlist.
    ws.sendJson({ jsonrpc: '2.0', id: 2, method: 'system.exec' });
    const blockedResp = await ws.nextJson();
    assert.equal(blockedResp.id, 2);
    assert.equal((blockedResp.error as { code: number }).code, -32601);

    assert.equal(daemon.connections.length, 1);
    assert.deepEqual(
      daemon.connections[0]!.calls.map((c) => c.method),
      ['health'],
    );

    // Streaming event forwards from daemon to WS.
    daemon.connections[0]!.emitEvent({
      type: 'text_delta',
      conversationId: 'conv-1',
      delta: 'hi',
      timestamp: '2026-12-19T00:00:00.000Z',
    });
    const eventMsg = await ws.nextJson();
    assert.equal(eventMsg.method, 'event');
    assert.equal((eventMsg.params as { type: string; delta: string }).delta, 'hi');

    ws.close();
  });

  it('closing a WebSocket immediately closes its dedicated daemon connection and isolates connection-scoped oauth_completed events between two concurrent WS clients', async () => {
    const { server, daemon } = await setupServer();

    const client1 = await openRawWs(server.port, {
      Host: `127.0.0.1:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
    });
    const client2 = await openRawWs(server.port, {
      Host: `127.0.0.1:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
    });
    assert.ok(client1.ws && client2.ws);

    // Wait for both daemon connections via health ping.
    client1.ws.sendJson({ jsonrpc: '2.0', id: 1, method: 'health' });
    client2.ws.sendJson({ jsonrpc: '2.0', id: 2, method: 'health' });
    await client1.ws.nextJson();
    await client2.ws.nextJson();

    assert.equal(daemon.connections.length, 2);
    const [conn1, conn2] = daemon.connections;
    assert.ok(conn1 && conn2);

    // Emit oauth_completed only on conn1; client2 receives a sentinel text_delta instead.
    conn1.emitEvent({
      type: 'oauth_completed',
      sessionId: 'sess-1',
      providerId: 'openai',
      timestamp: '2026-12-19T00:00:00.000Z',
    });
    conn2.emitEvent({
      type: 'text_delta',
      conversationId: 'conv-2',
      delta: 'only-for-client-2',
      timestamp: '2026-12-19T00:00:00.000Z',
    });

    const msg1 = await client1.ws.nextJson();
    const msg2 = await client2.ws.nextJson();
    assert.equal((msg1.params as { type: string }).type, 'oauth_completed');
    assert.equal((msg2.params as { type: string; delta: string }).delta, 'only-for-client-2');

    // Closing client1 immediately closes conn1 while conn2 stays open.
    client1.ws.close();
    const deadline = Date.now() + 1000;
    while (!conn1.closed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(conn1.closed, true);
    assert.equal(conn2.closed, false);

    // Daemon disconnect closes client2 WS with 1001 or 1011.
    conn2.simulateDisconnect(new Error('daemon crashed'));
    const code = await client2.ws.waitClose();
    assert.ok(code === 1001 || code === 1011, `Expected 1001 or 1011, got ${code}`);
  });

  it('blocks static path traversal (/assets/../../package.json -> 403/404) and serves strict CSP + no-referrer headers', async () => {
    const { server, root, clientDistDir } = await setupServer();

    // Symlink escape inside clientDistDir must be blocked.
    await fs.symlink(path.join(root, 'secret-outside.js'), path.join(clientDistDir, 'escape.js'));

    const indexRes = await rawHttpRequest(server.port, {
      path: '/',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers['content-type'] ?? '', /text\/html/);
    assert.equal(indexRes.headers['referrer-policy'], 'no-referrer');
    assert.equal(indexRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(indexRes.headers['x-frame-options'], 'DENY');
    assert.equal(indexRes.headers['cache-control'], 'no-store');
    assert.equal(
      indexRes.headers['content-security-policy'],
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:${server.port}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );

    const jsRes = await rawHttpRequest(server.port, {
      path: '/assets/app.js',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers['content-type'] ?? '', /javascript/);

    const traversalRes = await rawHttpRequest(server.port, {
      path: '/assets/../../package.json',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

    const encodedTraversalRes = await rawHttpRequest(server.port, {
      path: '/assets/%2e%2e/secret-outside.js',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.ok(encodedTraversalRes.status === 403 || encodedTraversalRes.status === 404);

    const symlinkRes = await rawHttpRequest(server.port, {
      path: '/assets/escape.js',
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    assert.equal(symlinkRes.status, 403);
  });

  it('redacts secrets in RPC error responses and never exposes adminSecret in HTTP responses', async () => {
    let capturedAdminSecret = '';
    const { server } = await setupServer({
      handler: async (_conn, method, params) => {
        if (method === 'auth.checkProvider') return { status: 'unverified' };
        if (method === 'auth.setApiKey') {
          const p = params as { apiKey: string };
          throw new DaemonRpcError(
            `Rejected key ${p.apiKey} with admin=${capturedAdminSecret}`,
            -32000,
          );
        }
        if (method === 'auth.submitOAuthCode') {
          const p = params as { code: string };
          throw new Error(`OAuth code failed: ${p.code}`);
        }
        return { ok: true };
      },
    });
    capturedAdminSecret = server.adminSecret;

    const { ws } = await openRawWs(server.port, {
      Host: `127.0.0.1:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
    });
    assert.ok(ws);

    ws.sendJson({ jsonrpc: '2.0', id: 9, method: 'auth.checkProvider', params: { providerId: 'other' } });
    assert.deepEqual((await ws.nextJson()).result, { status: 'unverified' });
    const apiKey = 'sk-leak-me-12345';
    ws.sendJson({
      jsonrpc: '2.0',
      id: 10,
      method: 'auth.setApiKey',
      params: { providerId: 'openai', apiKey },
    });
    const apiErr = await ws.nextJson();
    const apiErrMsg = (apiErr.error as { message: string }).message;
    assert.equal(apiErrMsg.includes(apiKey), false);
    assert.equal(apiErrMsg.includes(server.adminSecret), false);
    assert.match(apiErrMsg, /\[REDACTED\]/);

    const oauthCode = 'oauth-secret-code-987';
    ws.sendJson({
      jsonrpc: '2.0',
      id: 11,
      method: 'auth.submitOAuthCode',
      params: { sessionId: 's1', code: oauthCode },
    });
    const oauthErr = await ws.nextJson();
    const oauthErrMsg = (oauthErr.error as { message: string }).message;
    assert.equal(oauthErrMsg.includes(oauthCode), false);
    assert.match(oauthErrMsg, /\[REDACTED\]/);

    ws.close();

    // Shutdown endpoint works with Bearer adminSecret and never echoes adminSecret.
    const shutdownRes = await rawHttpRequest(server.port, {
      method: 'POST',
      path: '/api/internal/shutdown',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Authorization: `Bearer ${server.adminSecret}`,
      },
    });
    assert.equal(shutdownRes.status, 200);
    assert.deepEqual(JSON.parse(shutdownRes.body), { ok: true });
    assert.equal(shutdownRes.body.includes(server.adminSecret), false);
  });

  it('delivers desktop notifications via bridge observer when zero WS clients are connected and does not double-notify with a hidden WS client', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-web-notify-test-'));
    const publicDir = path.join(root, 'public');
    const clientDistDir = path.join(root, 'client');
    await fs.mkdir(publicDir, { recursive: true });
    await fs.mkdir(clientDistDir, { recursive: true });
    await fs.writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>Tilde</title>');
    const paths = resolveRuntimePaths({
      HOME: path.join(root, 'home'),
      XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    });

    const daemon = createFakeDaemonFactory();
    const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
    let connectAttempts = 0;
    const flakyConnectDaemon: typeof daemon.connectDaemonFn = async () => {
      connectAttempts += 1;
      if (connectAttempts === 1) {
        throw new Error('daemon not started yet');
      }
      return daemon.connectDaemonFn();
    };

    const server = createWebBridgeServer({
      paths,
      publicDir,
      clientDistDir,
      notifications: true,
      env: { DISPLAY: ':0' },
      notificationSpawnFn: (command, args) => {
        spawnCalls.push({ command, args });
        return {
          on: () => undefined,
          unref: () => undefined,
        };
      },
      connectDaemonFn: flakyConnectDaemon,
    });

    // Bridge starts cleanly even if daemon observer connection initially fails.
    await server.start();
    cleanupFns.push(async () => {
      await server.stop();
      await fs.rm(root, { recursive: true, force: true });
    });

    const deadline = Date.now() + 2000;
    while (
      (daemon.connections.length === 0 ||
        !daemon.connections[0]!.calls.some((c) => c.method === 'events.subscribe')) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(connectAttempts, 2);
    assert.equal(daemon.connections.length, 1);
    const observerConn = daemon.connections[0]!;
    assert.ok(observerConn.calls.some((c) => c.method === 'events.subscribe'));

    const planEvent: TildeEvent = {
      type: 'plan_pending',
      conversationId: 'conv-bg',
      timestamp: '2026-12-19T08:00:00.000Z',
      plan: {
        planId: 'plan-bg-1',
        conversationId: 'conv-bg',
        summary: 'Restart nginx',
        requiresRoot: true,
        steps: [{ kind: 'shell', command: 'systemctl restart nginx' }],
        status: 'pending',
        createdAt: '2026-12-19T08:00:00.000Z',
        updatedAt: '2026-12-19T08:00:00.000Z',
      },
    };
    observerConn.emitEvent(planEvent);
    observerConn.emitEvent({
      type: 'run_completed',
      conversationId: 'conv-bg',
      submissionId: 'sub-bg-1',
      timestamp: '2026-12-19T08:00:05.000Z',
      message: {
        id: 'msg-bg-1',
        conversationId: 'conv-bg',
        role: 'assistant',
        content: 'Nginx restarted cleanly.',
        createdAt: '2026-12-19T08:00:05.000Z',
      },
    });

    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[0]!.command, 'notify-send');
    assert.ok(spawnCalls[0]!.args.some((arg) => /approval needed/i.test(arg)));
    assert.equal(spawnCalls[0]!.args.some((arg) => arg.includes('Restart nginx')), false);
    assert.equal(spawnCalls[1]!.command, 'notify-send');
    assert.ok(spawnCalls[1]!.args.some((arg) => /task completed/i.test(arg)));
    assert.equal(spawnCalls[1]!.args.some((arg) => arg.includes('Nginx restarted cleanly.')), false);

    // Connect a hidden WS client and emit a new event on BOTH observer and WS daemon connections:
    // notify-send must fire exactly once (observer only, not per-WS).
    const { ws } = await openRawWs(server.port, {
      Host: `127.0.0.1:${server.port}`,
      Origin: `http://127.0.0.1:${server.port}`,
    });
    assert.ok(ws);
    ws.sendJson({ jsonrpc: '2.0', method: 'bridge.visibility', params: { visible: false } });
    ws.sendJson({ jsonrpc: '2.0', id: 1, method: 'health' });
    await ws.nextJson();
    assert.equal(daemon.connections.length, 2);
    const wsConn = daemon.connections[1]!;

    const secondPlanEvent: TildeEvent = {
      ...planEvent,
      plan: { ...planEvent.plan, planId: 'plan-bg-2', summary: 'Reload sshd' },
    };
    wsConn.emitEvent(secondPlanEvent);
    assert.equal(spawnCalls.length, 2, 'WS connection itself must not trigger desktop notifier');
    observerConn.emitEvent(secondPlanEvent);
    assert.equal(spawnCalls.length, 3, 'observer connection must trigger desktop notifier once');

    ws.close();
  });
});

it('authorizes before daemon connection and disconnects only invalidated devices', async t => {
  const { openAccessStore } = await import('./access-store.js');
  const { resolveWebPolicy } = await import('./access-policy.js');
  const HOME = await fs.mkdtemp('/tmp/tilde-remote-ws-');
  const paths = resolveRuntimePaths({ HOME });
  const accessStore = await openAccessStore(paths);
  const Host = 'example.test';
  const Origin = 'https://' + Host;
  const policy = resolveWebPolicy({ port: 8787, publicUrl: Origin });
  accessStore.setPolicy(policy);
  const fake = createFakeDaemonFactory();
  const pending = Promise.withResolvers<void>();
  const server = createWebBridgeServer({
    paths, policy, accessStore, writeState: false, notifications: false,
    async connectDaemonFn() {
      const client = await fake.connectDaemonFn();
      if (fake.connections.length === 3) await pending.promise;
      return client;
    },
  });
  t.after(async () => { await server.stop(); accessStore.close(); await fs.rm(HOME, { recursive: true }); });
  await server.start();
  const port = server.port;
  const post = (name: string, data: unknown, Cookie = '') => rawHttpRequest(port, {
    method: 'POST', path: '/api/session/' + name,
    headers: { Host, Origin, Cookie, 'Content-Type': 'application/json', 'X-Tilde-Request': '1' }, body: JSON.stringify(data),
  });
  const cookie = (res: RawHttpResponse) => res.headers['set-cookie']![0]!.split(';')[0]!;
  const grant = cookie(await post('claim', { code: accessStore.issueCode('claim') }));
  assert.match((await openRawWs(port, { Host, Origin, Cookie: grant })).statusLine, /401/);
  assert.ok((await openRawWs(port, { Host, host: Host, Origin })).closedWithoutResponse);
  const password = 'Synthetic-password!';
  const a = cookie(await post('create', { password }, grant));
  const b = cookie(await post('login', { password }));
  assert.match((await openRawWs(port, { Host, Origin, origin: Origin, Cookie: a })).statusLine, /403/);
  assert.equal(fake.connections.length, 0);
  const open = (Cookie: string) => openRawWs(port, { Host, Origin, Cookie });
  const first = (await open(a)).ws!;
  const second = (await open(b)).ws!;
  assert.equal(fake.connections.length, 2);
  assert.equal((await post('logout', {}, a)).status, 200);
  assert.equal(await first.waitClose(), 1008);
  assert.deepEqual(fake.connections.map(c => c.closed), [true, false]);
  assert.match((await open(a)).statusLine, /401/);
  const third = (await open(b)).ws!;
  third.sendJson({ jsonrpc: '2.0', id: 1, method: 'health', params: {} });
  accessStore.issueCode('reset');
  assert.equal(await third.waitClose(), 1008);
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fake.connections[2]!.calls, []);
  assert.equal(await second.waitClose(), 1008);
  assert.ok(fake.connections.every(c => c.closed));
  assert.match((await open(b)).statusLine, /401/);
});

it('serializes competing starts, reaps stale locks and refuses corrupt storage', async () => {
  const { paths, server } = await setupServer();
  await server.stop();
  await fs.writeFile(paths.webLockPath, JSON.stringify({ pid: process.pid, starttime: '0' }), { mode: 0o600 });
  const other = createWebBridgeServer({ paths, notifications: false });
  cleanupFns.push(() => other.stop());
  const results = await Promise.allSettled([server.start(), other.start()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await Promise.all([server.stop(), other.stop()]);
  await fs.unlink(paths.webAccessMarkerPath);
  await assert.rejects(server.start());
  await assert.rejects(fs.stat(paths.webStatePath), { code: 'ENOENT' });
});

it('honors saved policy and isolates control even on spoofed loopback requests', async () => {
  const { server, paths } = await setupServer();
  const port = server.port;
  await server.stop();
  const { withStoppedWebStore, resolveWebPolicy, readWebState } = await import('./index.js');
  const Host = 'owner.example';
  await withStoppedWebStore(paths, store => store.setPolicy(resolveWebPolicy({ port, publicUrl: 'https://' + Host })));
  await server.start();
  assert.equal(server.port, port);
  const control = (await readWebState(paths))!.controlPort!;
  assert.ok(control && control !== port);
  await assert.rejects(withStoppedWebStore(paths, () => undefined));
  const path = '/api/internal/shutdown';
  const Authorization = 'Bearer ' + server.adminSecret;
  assert.equal((await rawHttpRequest(port, { path, method: 'POST', headers: { Authorization } })).status, 421);
  assert.equal((await rawHttpRequest(port, { path, method: 'POST', headers: { Host, Authorization } })).status, 404);
  assert.equal((await rawHttpRequest(control, { path: '/' })).status, 404);
  assert.equal((await rawHttpRequest(control, { path, method: 'POST', headers: { Authorization, Origin: 'https://' + Host } })).status, 403);
  assert.equal((await rawHttpRequest(control, { path: '/api/health' })).status, 200);
  await server.stop();
  await assert.rejects(rawHttpRequest(control, { path: '/' }));
  const blocker = http.createServer();
  await new Promise<void>(resolve => blocker.listen(port, '127.0.0.1', resolve));
  try {
    await assert.rejects(server.start(), { code: 'EADDRINUSE' });
    assert.equal(await readWebState(paths), undefined);
  } finally { blocker.close(); }
  await withStoppedWebStore(paths, store => store.setPolicy(resolveWebPolicy({
    port, bind: '192.0.2.77', allowInsecureHttp: true,
  })));
  const missing = createWebBridgeServer({ paths, networkInterfaces: () => ({}) });
  await assert.rejects(missing.start(), /unavailable/);
  assert.equal(await readWebState(paths), undefined);
});

it('shares a single lock for identical XDG roots across offline changes and competing starts', async t => {
  const HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-shared-lock-'));
  const paths = resolveRuntimePaths({ HOME, XDG_RUNTIME_DIR: HOME, XDG_DATA_HOME: HOME, XDG_CONFIG_HOME: HOME });
  const { withStoppedWebStore, resolveWebPolicy, WebBusyError } = await import('./index.js');
  const servers = [0, 1].map(() => createWebBridgeServer({ paths, notifications: false }));
  t.after(async () => {
    await Promise.all(servers.map(server => server.stop()));
    await fs.rm(HOME, { recursive: true });
  });
  const results = await Promise.allSettled(servers.map(server => server.start()));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  await assert.rejects(withStoppedWebStore(paths, () => undefined), WebBusyError);
  await Promise.all(servers.map(server => server.stop()));
  await withStoppedWebStore(paths, store => {
    store.setPolicy(resolveWebPolicy({ port: 8787, publicUrl: 'https://owner.example' }));
    assert.ok(store.issueCode('claim'));
  });
});

it('preserves a live legacy gateway and control state during startup and offline administration', async () => {
  const { paths, server } = await setupServer();
  await server.stop();
  const { writeWebState, readWebState, withStoppedWebStore, WebBusyError } = await import('./index.js');
  const legacy = http.createServer((_req, res) => res.end(JSON.stringify({ ok: true, pid: process.pid })));
  await new Promise<void>(resolve => legacy.listen(server.port, '127.0.0.1', resolve));
  const state = {
    port: server.port, pid: process.pid, version: '0.2.0',
    adminSecret: 'legacy-test-secret', startedAt: new Date().toISOString(),
  };
  try {
    await writeWebState(paths, state);
    await assert.rejects(server.start(), WebBusyError);
    await assert.rejects(withStoppedWebStore(paths, () => undefined), WebBusyError);
    assert.deepEqual(await readWebState(paths), state);
    assert.equal((await rawHttpRequest(state.port, { path: '/api/health' })).status, 200);
  } finally { await new Promise<void>(resolve => legacy.close(() => resolve())); }
  await server.start();
  assert.notEqual((await readWebState(paths))!.adminSecret, state.adminSecret);
});

it('missing migrated workspace fails closed and private methods stay local', async () => {
  const { server, daemon } = await setupServer();
  const { ws } = await openRawWs(server.port, {
    Host: `127.0.0.1:${server.port}`,
    Origin: `http://127.0.0.1:${server.port}`,
    'Sec-Fetch-Site': 'same-origin',
  });
  assert.ok(ws, `Expected WebSocket at ${server.url}`);

  // Wait for 1:1 daemon connection to attach.
  ws.sendJson({ jsonrpc: '2.0', id: 1, method: 'health' });
  const healthReply = (await ws.nextJson()) as { id: number; result?: { ok: boolean } };
  assert.equal(healthReply.id, 1);
  assert.equal(healthReply.result?.ok, true);

  const callsBefore = daemon.connections[0]!.calls.length;

  // Forged browser calls to socket-only and unknown methods must be denied locally.
  for (const [idx, method] of ['workspace.status', 'backup.create', 'restore.apply', '__proto__'].entries()) {
    ws.sendJson({ jsonrpc: '2.0', id: 100 + idx, method, params: {} });
    const reply = (await ws.nextJson()) as { id: number; error?: { code: number; message: string } };
    assert.equal(reply.id, 100 + idx);
    assert.equal(reply.error?.code, -32601);
  }

  const webForwardedPrivateCalls = daemon.connections[0]!.calls.length - callsBefore;
  assert.equal(webForwardedPrivateCalls, 0);

  // New bounded paging & draft RPCs are allowlisted for browsers.
  for (const [idx, method] of [
    'messages.page',
    'plans.page',
    'content.read',
    'conversations.update',
    'drafts.get',
    'drafts.save',
    'drafts.discard',
  ].entries()) {
    ws.sendJson({ jsonrpc: '2.0', id: 200 + idx, method, params: {} });
    const reply = (await ws.nextJson()) as { id: number; error?: { code: number } };
    assert.equal(reply.id, 200 + idx);
    assert.notEqual(reply.error?.code, -32601, `${method} must be forwarded to daemon`);
  }

  // M3.3 model switch preview/commit are allowlisted and commit token is redacted from errors.
  for (const [idx, method] of ['models.previewSwitch', 'models.commitSwitch'].entries()) {
    ws.sendJson({
      jsonrpc: '2.0',
      id: 300 + idx,
      method,
      params: method === 'models.commitSwitch' ? { token: 'secret-review-token-99999' } : {},
    });
    const reply = (await ws.nextJson()) as { id: number; error?: { code: number; message: string } };
    assert.equal(reply.id, 300 + idx);
    assert.notEqual(reply.error?.code, -32601, `${method} must be forwarded to daemon`);
    if (reply.error?.message) {
      assert.equal(reply.error.message.includes('secret-review-token-99999'), false);
    }
  }

  ws.close();
});

it('preserves memory REVISION_CONFLICT currentContent and proposedContent across the WebSocket gateway (Review #1)', async () => {
  const { server } = await setupServer({
    handler: async (_conn, method) => {
      if (method === 'memory.set') {
        throw new DaemonRpcError(
          'REVISION_CONFLICT: memory.md changed externally',
          -32000,
          'REVISION_CONFLICT',
          {
            code: 'REVISION_CONFLICT',
            currentRevision: 'mem:9:ext',
            currentContent: '# External disk text\n',
            proposedContent: '',
            origin: 'external',
            observedAt: '2026-12-25T08:10:00.000Z',
          },
        );
      }
      return { ok: true };
    },
  });
  const { ws } = await openRawWs(server.port, {
    Host: `127.0.0.1:${server.port}`,
    Origin: `http://127.0.0.1:${server.port}`,
    'Sec-Fetch-Site': 'same-origin',
  });
  assert.ok(ws);

  ws.sendJson({
    jsonrpc: '2.0',
    id: 401,
    method: 'memory.set',
    params: { content: '', expectedRevision: 'mem:8:old' },
  });
  const reply = (await ws.nextJson()) as {
    id: number;
    error?: { data?: Record<string, string> };
  };
  assert.equal(reply.id, 401);
  assert.equal(reply.error?.data?.code, 'REVISION_CONFLICT');
  assert.equal(reply.error?.data?.currentRevision, 'mem:9:ext');
  assert.equal(reply.error?.data?.currentContent, '# External disk text\n');
  assert.equal(reply.error?.data?.proposedContent, '');
  assert.equal(reply.error?.data?.origin, 'external');
  assert.equal(reply.error?.data?.observedAt, '2026-12-25T08:10:00.000Z');
  ws.close();
});

it('allows browser skill RPCs and rejects socket-only skills.addRoot over WebSocket (M4A.2)', async () => {
  let webRootRegistrations = 0;
  const { server } = await setupServer({
    handler: async (_conn, method) => {
      if (method === 'skills.addRoot') {
        webRootRegistrations += 1;
        return { id: 'bad', label: 'bad', kind: 'external', addedAt: '' };
      }
      return { ok: true };
    },
  });
  const { ws } = await openRawWs(server.port, {
    Host: `127.0.0.1:${server.port}`,
    Origin: `http://127.0.0.1:${server.port}`,
    'Sec-Fetch-Site': 'same-origin',
  });
  assert.ok(ws);

  // Socket-only skills.addRoot must be rejected at the gateway before reaching the daemon.
  ws.sendJson({
    jsonrpc: '2.0',
    id: 500,
    method: 'skills.addRoot',
    params: { path: '/tmp/untrusted' },
  });
  const denied = (await ws.nextJson()) as { id: number; error?: { code: number } };
  assert.equal(denied.id, 500);
  assert.equal(denied.error?.code, -32601);
  assert.equal(webRootRegistrations, 0);

  for (const [idx, method] of ['skills.list', 'skills.show', 'skills.validate', 'skills.setEnabled'].entries()) {
    ws.sendJson({ jsonrpc: '2.0', id: 510 + idx, method, params: {} });
    const reply = (await ws.nextJson()) as { id: number; error?: { code: number } };
    assert.equal(reply.id, 510 + idx);
    assert.notEqual(reply.error?.code, -32601, `${method} must be forwarded to daemon`);
  }

  ws.close();
});

it('rejects socket-only schedule binding RPCs over WebSocket while allowing schedules.propose (M4B.3)', async () => {
  let daemonBindingCalls = 0;
  const { server } = await setupServer({
    handler: async (_conn, method) => {
      if (
        method === 'schedules.prepare' ||
        method === 'schedules.arm' ||
        method === 'schedules.trigger'
      ) {
        daemonBindingCalls += 1;
      }
      return { ok: true };
    },
  });
  const { ws } = await openRawWs(server.port, {
    Host: `127.0.0.1:${server.port}`,
    Origin: `http://127.0.0.1:${server.port}`,
    'Sec-Fetch-Site': 'same-origin',
  });
  assert.ok(ws);

  for (const [idx, method] of ['schedules.prepare', 'schedules.arm', 'schedules.trigger'].entries()) {
    ws.sendJson({ jsonrpc: '2.0', id: 600 + idx, method, params: {} });
    const denied = (await ws.nextJson()) as { id: number; error?: { code: number } };
    assert.equal(denied.id, 600 + idx);
    assert.equal(denied.error?.code, -32601, `${method} must be rejected at browser gateway`);
  }
  assert.equal(daemonBindingCalls, 0);

  ws.sendJson({ jsonrpc: '2.0', id: 610, method: 'schedules.propose', params: {} });
  const allowed = (await ws.nextJson()) as { id: number; error?: { code: number } };
  assert.equal(allowed.id, 610);
  assert.notEqual(allowed.error?.code, -32601, 'schedules.propose must be forwarded to daemon');

  ws.close();
});
