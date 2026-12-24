import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TildeEvent } from '@tilde/protocol';
import { createWebSocketTransport, type TransportStatus } from '../client/transport.js';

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

function createFakeLocation(protocol = 'http:', host = '127.0.0.1:4173'): Location {
  return {
    protocol,
    host,
    pathname: '/',
    hash: '',
  } as unknown as Location;
}

describe('client transport', () => {
  it('connects directly to ws://<host>/ws on http and wss://<host>/ws on https', async () => {
    FakeWebSocket.instances = [];
    const statuses: TransportStatus[] = [];
    const transport = createWebSocketTransport({
      location: createFakeLocation('http:', '127.0.0.1:4173'),
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));

    const connectPromise = transport.connect();
    assert.deepEqual(statuses, ['connecting']);
    assert.equal(FakeWebSocket.instances.length, 1);
    const ws = FakeWebSocket.instances[0]!;
    assert.equal(ws.url, 'ws://127.0.0.1:4173/ws');

    ws.open();
    await connectPromise;
    assert.deepEqual(statuses, ['connecting', 'connected']);
    transport.close();
    assert.equal(statuses.at(-1), 'disconnected');

    FakeWebSocket.instances = [];
    const tlsTransport = createWebSocketTransport({
      location: createFakeLocation('https:', '127.0.0.1:8443'),
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    const tlsConnect = tlsTransport.connect();
    assert.equal(FakeWebSocket.instances.length, 1);
    assert.equal(FakeWebSocket.instances[0]!.url, 'wss://127.0.0.1:8443/ws');
    FakeWebSocket.instances[0]!.open();
    await tlsConnect;
    tlsTransport.close();
  });

  it('correlates concurrent RPC calls, dispatches TildeEvent notifications, and sends bridge.visibility', async () => {
    FakeWebSocket.instances = [];
    const transport = createWebSocketTransport({
      location: createFakeLocation(),
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    const events: TildeEvent[] = [];
    transport.onEvent((event) => events.push(event));

    const connectPromise = transport.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await connectPromise;

    transport.setVisible(false);
    const visMsg = JSON.parse(ws.sent.at(-1)!) as {
      jsonrpc: string;
      method: string;
      params: { visible: boolean };
    };
    assert.deepEqual(visMsg, {
      jsonrpc: '2.0',
      method: 'bridge.visibility',
      params: { visible: false },
    });

    const p1 = transport.call('health', undefined);
    const p2 = transport.call('conversations.list', undefined);

    const req1 = JSON.parse(ws.sent.at(-2)!) as { id: number; method: string };
    const req2 = JSON.parse(ws.sent.at(-1)!) as { id: number; method: string };
    assert.equal(req1.method, 'health');
    assert.equal(req2.method, 'conversations.list');
    assert.notEqual(req1.id, req2.id);

    // Reply out of order to verify ID correlation.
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

  it('rejects pending RPC calls on unexpected close, reconnects with backoff, and replays visibility', async () => {
    FakeWebSocket.instances = [];
    const statuses: TransportStatus[] = [];
    const events: TildeEvent[] = [];

    const transport = createWebSocketTransport({
      location: createFakeLocation(),
      reconnectDelaysMs: [10],
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));
    transport.onEvent((event) => events.push(event));

    const connectPromise = transport.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    await connectPromise;
    transport.setVisible(false);

    const pending = transport.call('plans.decide', { planId: 'one', decision: 'proceed' });
    ws1.close(1011, 'Bridge restarted');
    await assert.rejects(pending, /closed/i);
    assert.equal(statuses.at(-1), 'reconnecting');

    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(FakeWebSocket.instances.length, 2);

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    assert.equal(ws2.sent.some(frame => frame.includes('plans.decide')), false);
    assert.equal(statuses.at(-1), 'connected');
    assert.deepEqual(JSON.parse(ws2.sent.at(-1)!), {
      jsonrpc: '2.0',
      method: 'bridge.visibility',
      params: { visible: false },
    });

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

  it('allows connect() immediately after close() while a previous connect attempt is still in flight', async () => {
    FakeWebSocket.instances = [];
    const statuses: TransportStatus[] = [];

    const transport = createWebSocketTransport({
      location: createFakeLocation(),
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));

    const p1 = transport.connect();
    assert.equal(FakeWebSocket.instances.length, 1);
    const ws1 = FakeWebSocket.instances[0]!;

    transport.close();
    assert.equal(statuses.at(-1), 'disconnected');

    const p2 = transport.connect();
    assert.equal(FakeWebSocket.instances.length, 2);
    const ws2 = FakeWebSocket.instances[1]!;

    // Late open on the superseded socket must not flip status to connected.
    ws1.open();
    await p1;
    assert.notEqual(statuses.at(-1), 'connected');

    // Second socket opens cleanly and transitions to connected.
    ws2.open();
    await p2;
    assert.equal(statuses.at(-1), 'connected');

    transport.close();
  });

  it('coalesces connect() with an in-flight scheduled reconnect without opening duplicate WebSockets', async () => {
    FakeWebSocket.instances = [];
    const statuses: TransportStatus[] = [];
    const events: TildeEvent[] = [];

    const transport = createWebSocketTransport({
      location: createFakeLocation(),
      reconnectDelaysMs: [10],
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    transport.onStatus((status) => statuses.push(status));
    transport.onEvent((event) => events.push(event));

    const p1 = transport.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    await p1;

    // Unexpected close triggers reconnect timer; wait until reconnect WebSocket is opening.
    ws1.close(1011, 'Dropped');
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(FakeWebSocket.instances.length, 2);

    // Calling connect() while reconnect socket is pending must not open a third socket.
    const p2 = transport.connect();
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

it('uses same-origin JSON mutations and suppresses sensitive response errors', async () => {
  const transport = createWebSocketTransport({
    fetch: async (url, init) => {
      assert.equal(url, '/api/session/login');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.mode, 'same-origin');
      assert.equal(init?.referrerPolicy, 'strict-origin');
      assert.equal(new Headers(init?.headers).get('X-Tilde-Request'), '1');
      assert.equal(init?.redirect, 'error');
      return new Response('private', { status: 401 });
    },
  });
  await assert.rejects(transport.sessionAction('login', { password: 'synthetic' }), /denied/);
});

it('stops reconnecting when the socket closes and the session is gone', async () => {
  const { createFakeDocument } = await import('./fake-dom.js');
  const { mountTildeWebApp } = await import('../client/main.js');
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  FakeWebSocket.instances = [];
  let checks = 0;
  const transport = createWebSocketTransport({
    location: createFakeLocation(),
    WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    reconnectDelaysMs: [1],
    fetch: async () => Response.json({
      mode: 'direct', stableUrl: true, phase: ++checks === 1 ? 'ready' : 'login',
    }),
  });
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport });
  await new Promise(resolve => setImmediate(resolve));
  const ws = FakeWebSocket.instances[0]!;
  ws.open();
  ws.close(1008);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(checks, 2);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.match(root.textContent, /Sign in/);
  assert.equal(root.querySelector('.workspace'), null);
  app.destroy();
});

it('preserves structured RPC conflict metadata on TransportRpcError', async () => {
  FakeWebSocket.instances = [];
  const transport = createWebSocketTransport({
    location: createFakeLocation(),
    WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
  });
  const p = transport.connect();
  const ws = FakeWebSocket.instances[0]!;
  ws.open();
  await p;

  const callP = transport.call('conversations.update', {
    conversationId: '1',
    expectedRevision: 'pref:1:0',
    patch: { pinned: true },
  });
  const req = JSON.parse(ws.sent.at(-1)!) as { id: number };
  ws.receiveJson({
    jsonrpc: '2.0',
    id: req.id,
    error: {
      code: -32000,
      message: 'REVISION_CONFLICT: mismatch',
      data: { code: 'REVISION_CONFLICT', currentRevision: 'pref:1:2' },
    },
  });

  await assert.rejects(callP, (err: unknown) => {
    const e = err as { code?: string; data?: Record<string, unknown> };
    assert.equal(e.code, 'REVISION_CONFLICT');
    assert.equal(e.data?.currentRevision, 'pref:1:2');
    return true;
  });
  transport.close();
});
