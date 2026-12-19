import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TildeEvent } from '@tilde/protocol';
import {
  createWebSocketTransport,
  extractBootstrapCode,
  type TransportStatus,
} from '../client/transport.js';

type WsListener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, WsListener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: WsListener): void {
    const list = this.listeners.get(type);
    if (list) {
      list.push(listener);
    } else {
      this.listeners.set(type, [listener]);
    }
  }

  removeEventListener(type: string, listener: WsListener): void {
    const list = this.listeners.get(type);
    if (!list) {
      return;
    }
    const idx = list.indexOf(listener);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', { code, reason });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open', {});
  }

  receiveJson(payload: unknown): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  private emit(type: string, event: { data?: unknown; code?: number; reason?: string }): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

function createFakeLocation(hash: string, pathname = '/'): Location {
  return {
    protocol: 'http:',
    host: '127.0.0.1:4173',
    pathname,
    hash,
  } as unknown as Location;
}

function createFakeHistory(): { history: History; calls: Array<{ url: string | URL | null | undefined }> } {
  const calls: Array<{ url: string | URL | null | undefined }> = [];
  const history = {
    replaceState(_data: unknown, _unused: string, url?: string | URL | null): void {
      calls.push({ url });
    },
  } as unknown as History;
  return { history, calls };
}

describe('client transport', () => {
  it('extracts #code fragment, immediately clears URL hash via replaceState, exchanges cookie via POST /api/auth/session, and connects WebSocket', async () => {
    FakeWebSocket.instances = [];
    assert.equal(extractBootstrapCode('#code=secret_abc-123'), 'secret_abc-123');
    assert.equal(extractBootstrapCode('#foo=bar&code=tok_9'), 'tok_9');
    assert.equal(extractBootstrapCode('#code='), undefined);
    assert.equal(extractBootstrapCode(''), undefined);

    const loc = createFakeLocation('#code=boot-123', '/app');
    const { history, calls } = createFakeHistory();
    const fetchCalls: Array<{ input: string; init?: RequestInit }> = [];

    const transport = createWebSocketTransport({
      location: loc,
      history,
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        // Hash must already be stripped before fetch completes.
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.url, '/app');
        fetchCalls.push({ input: String(input), init });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    const statuses: TransportStatus[] = [];
    transport.onStatus((status) => statuses.push(status));

    const connectPromise = transport.connect();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0]!.input, '/api/auth/session');
    assert.equal(fetchCalls[0]!.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(fetchCalls[0]!.init?.body)), { code: 'boot-123' });

    assert.equal(FakeWebSocket.instances.length, 1);
    const ws = FakeWebSocket.instances[0]!;
    assert.equal(ws.url, 'ws://127.0.0.1:4173/ws');

    ws.open();
    await connectPromise;
    assert.equal(statuses.at(-1), 'connected');

    transport.close();
  });

  it('enters auth_required status when session exchange returns 401 or /api/auth/status reports unauthenticated', async () => {
    FakeWebSocket.instances = [];

    const statuses1: TransportStatus[] = [];
    const { history: hist1 } = createFakeHistory();
    const t1 = createWebSocketTransport({
      location: createFakeLocation('#code=expired-code'),
      history: hist1,
      fetchFn: (async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    t1.onStatus((status) => statuses1.push(status));
    await t1.connect();
    assert.equal(statuses1.at(-1), 'auth_required');
    assert.equal(FakeWebSocket.instances.length, 0);

    const statuses2: TransportStatus[] = [];
    const { history: hist2 } = createFakeHistory();
    const t2 = createWebSocketTransport({
      location: createFakeLocation(''),
      history: hist2,
      fetchFn: (async () => new Response(JSON.stringify({ authenticated: false }), { status: 200 })) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    t2.onStatus((status) => statuses2.push(status));
    await t2.connect();
    assert.equal(statuses2.at(-1), 'auth_required');
    assert.equal(FakeWebSocket.instances.length, 0);
  });

  it('correlates concurrent RPC calls, dispatches TildeEvent notifications, and sends bridge.visibility', async () => {
    FakeWebSocket.instances = [];
    const { history } = createFakeHistory();
    const transport = createWebSocketTransport({
      location: createFakeLocation(''),
      history,
      fetchFn: (async () => new Response(JSON.stringify({ authenticated: true }), { status: 200 })) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    const events: TildeEvent[] = [];
    transport.onEvent((event) => events.push(event));

    const connectPromise = transport.connect();
    await new Promise((resolve) => setImmediate(resolve));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await connectPromise;

    transport.setVisible(false);
    const visMsg = JSON.parse(ws.sent.at(-1)!) as { jsonrpc: string; method: string; params: { visible: boolean } };
    assert.deepEqual(visMsg, { jsonrpc: '2.0', method: 'bridge.visibility', params: { visible: false } });

    const p1 = transport.call('health', undefined);
    const p2 = transport.call('conversations.list', undefined);

    const req1 = JSON.parse(ws.sent.at(-2)!) as { id: number; method: string };
    const req2 = JSON.parse(ws.sent.at(-1)!) as { id: number; method: string };
    assert.equal(req1.method, 'health');
    assert.equal(req2.method, 'conversations.list');
    assert.notEqual(req1.id, req2.id);

    // Reply out of order to verify ID correlation
    ws.receiveJson({ jsonrpc: '2.0', id: req2.id, result: [] });
    ws.receiveJson({ jsonrpc: '2.0', id: req1.id, result: { ok: true, pid: 42, version: '0.2.0' } });

    assert.deepEqual(await p1, { ok: true, pid: 42, version: '0.2.0' });
    assert.deepEqual(await p2, []);

    const sampleEvent: TildeEvent = {
      type: 'text_delta',
      conversationId: 'conv-1',
      delta: 'hello',
      timestamp: '2026-12-19T00:00:00.000Z',
    };
    ws.receiveJson({ jsonrpc: '2.0', method: 'event', params: sampleEvent });
    assert.deepEqual(events, [sampleEvent]);

    transport.close();
  });

  it('checks /api/auth/status on unexpected close and transitions to auth_required if session expired', async () => {
    FakeWebSocket.instances = [];
    let authCalls = 0;
    const { history } = createFakeHistory();
    const statuses: TransportStatus[] = [];

    const transport = createWebSocketTransport({
      location: createFakeLocation(''),
      history,
      reconnectDelaysMs: [10],
      fetchFn: (async () => {
        authCalls += 1;
        return new Response(JSON.stringify({ authenticated: authCalls === 1 }), { status: 200 });
      }) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));

    const connectPromise = transport.connect();
    await new Promise((resolve) => setImmediate(resolve));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await connectPromise;

    const pending = transport.call('health', undefined);
    ws.close(1011, 'Bridge restarted');
    await assert.rejects(pending, /closed/i);

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(authCalls, 2);
    assert.equal(statuses.at(-1), 'auth_required');
  });

  it('allows connect() immediately after close() while a previous connect attempt is still in flight', async () => {
    FakeWebSocket.instances = [];
    const deferreds: Array<(response: Response) => void> = [];
    const { history } = createFakeHistory();
    const statuses: TransportStatus[] = [];

    const transport = createWebSocketTransport({
      location: createFakeLocation(''),
      history,
      fetchFn: (() =>
        new Promise<Response>((resolve) => {
          deferreds.push(resolve);
        })) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));

    const p1 = transport.connect();
    assert.equal(deferreds.length, 1);

    transport.close();
    assert.equal(statuses.at(-1), 'disconnected');

    const p2 = transport.connect();
    assert.equal(deferreds.length, 2);

    // Late resolution of the superseded connect attempt must not open a socket.
    deferreds[0]!(new Response(JSON.stringify({ authenticated: true }), { status: 200 }));
    await p1;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.notEqual(statuses.at(-1), 'connected');

    // Second attempt opens cleanly and transitions to connected.
    deferreds[1]!(new Response(JSON.stringify({ authenticated: true }), { status: 200 }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeWebSocket.instances.length, 1);

    FakeWebSocket.instances[0]!.open();
    await p2;
    assert.equal(statuses.at(-1), 'connected');

    transport.close();
  });

  it('coalesces connect() with an in-flight scheduled reconnect without opening duplicate WebSockets', async () => {
    FakeWebSocket.instances = [];
    let authCalls = 0;
    let resolveReconnectAuth: ((response: Response) => void) | undefined;
    const { history } = createFakeHistory();
    const statuses: TransportStatus[] = [];
    const events: TildeEvent[] = [];

    const transport = createWebSocketTransport({
      location: createFakeLocation(''),
      history,
      reconnectDelaysMs: [10],
      fetchFn: (() => {
        authCalls += 1;
        if (authCalls === 1) {
          return Promise.resolve(new Response(JSON.stringify({ authenticated: true }), { status: 200 }));
        }
        return new Promise<Response>((resolve) => {
          resolveReconnectAuth = resolve;
        });
      }) as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));
    transport.onEvent((event) => events.push(event));

    const p1 = transport.connect();
    await new Promise((resolve) => setImmediate(resolve));
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    await p1;

    // Unexpected close triggers reconnect timer; wait until /api/auth/status is in flight.
    ws1.close(1011, 'Dropped');
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(authCalls, 2);
    assert.ok(resolveReconnectAuth);

    // Calling connect() while reconnect auth check is pending must not open a second concurrent socket.
    const p2 = transport.connect();
    assert.equal(authCalls, 2);

    resolveReconnectAuth(new Response(JSON.stringify({ authenticated: true }), { status: 200 }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeWebSocket.instances.length, 2);

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    await p2;
    assert.equal(statuses.at(-1), 'connected');

    const sampleEvent: TildeEvent = {
      type: 'text_delta',
      conversationId: 'conv-1',
      delta: 'reconnected',
      timestamp: '2026-12-19T00:00:01.000Z',
    };
    ws2.receiveJson({ jsonrpc: '2.0', method: 'event', params: sampleEvent });
    assert.deepEqual(events, [sampleEvent]);

    transport.close();
  });
});
