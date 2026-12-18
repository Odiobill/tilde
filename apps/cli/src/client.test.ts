import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createFrameDecoder,
  encodeFrame,
  type JsonRpcRequest,
  type TildeEvent,
} from '@tilde/protocol';
import {
  connectDaemon,
  DaemonRpcError,
  DaemonUnavailableError,
  type DaemonClient,
} from './client.js';

const tempDirs: string[] = [];
const serversToClose: net.Server[] = [];
const clientsToClose: DaemonClient[] = [];

async function makeSocketPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-cli-client-'));
  tempDirs.push(dir);
  return path.join(dir, 'agentd.sock');
}

async function startTestServer(
  onConnection: (
    socket: net.Socket,
    onRequest: (req: JsonRpcRequest) => void,
  ) => void | ((req: JsonRpcRequest) => void),
): Promise<{ socketPath: string; server: net.Server; sockets: Set<net.Socket> }> {
  const socketPath = await makeSocketPath();
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let reqHandler: ((req: JsonRpcRequest) => void) | undefined;
    const ret = onConnection(socket, (req) => reqHandler?.(req));
    if (typeof ret === 'function') {
      reqHandler = ret;
    }

    const decode = createFrameDecoder(
      (msg) => {
        reqHandler?.(msg as JsonRpcRequest);
      },
      () => undefined,
    );
    socket.on('data', (chunk) => decode(chunk));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  serversToClose.push(server);
  return { socketPath, server, sockets };
}

afterEach(async () => {
  for (const client of clientsToClose.splice(0)) {
    client.close();
  }
  await Promise.all(
    serversToClose.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('DaemonClient', () => {
  it('resolves out-of-order responses by request id', async () => {
    const { socketPath } = await startTestServer((socket) => {
      const received: JsonRpcRequest[] = [];
      return (req) => {
        received.push(req);
        if (received.length === 2) {
          // Reply to the second request first, then the first request
          socket.write(
            encodeFrame({
              jsonrpc: '2.0',
              id: received[1].id,
              result: { content: 'second-response' },
            }),
          );
          socket.write(
            encodeFrame({
              jsonrpc: '2.0',
              id: received[0].id,
              result: { ok: true, pid: 1234, version: '0.2.0-alpha.1' },
            }),
          );
        }
      };
    });

    const client = await connectDaemon(socketPath);
    clientsToClose.push(client);

    const p1 = client.call('health', undefined);
    const p2 = client.call('memory.get', undefined);
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.deepEqual(r1, { ok: true, pid: 1234, version: '0.2.0-alpha.1' });
    assert.deepEqual(r2, { content: 'second-response' });
  });

  it('turns JSON-RPC error responses into DaemonRpcError with rpcCode and code', async () => {
    const { socketPath } = await startTestServer((socket) => {
      return (req) => {
        if (req.method === 'conversations.get') {
          socket.write(
            encodeFrame({
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32000,
                message: 'Conversation 99 not found',
                data: { code: 'NOT_FOUND' },
              },
            }),
          );
          return;
        }
        socket.write(
          encodeFrame({
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32601,
              message: `Method not found: ${req.method}`,
            },
          }),
        );
      };
    });

    const client = await connectDaemon(socketPath);
    clientsToClose.push(client);

    await assert.rejects(
      () => client.call('conversations.get', { conversationId: '99' }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonRpcError);
        assert.equal(err.rpcCode, -32000);
        assert.equal(err.code, 'NOT_FOUND');
        assert.match(err.message, /Conversation 99 not found/);
        return true;
      },
    );

    await assert.rejects(
      () => client.call('health', undefined),
      (err: unknown) => {
        assert.ok(err instanceof DaemonRpcError);
        assert.equal(err.rpcCode, -32601);
        assert.equal(err.code, undefined);
        return true;
      },
    );
  });

  it('delivers event notifications to onEvent listeners and supports unsubscribe', async () => {
    const { socketPath } = await startTestServer((socket) => {
      return (req) => {
        if (req.method === 'events.subscribe') {
          socket.write(
            encodeFrame({
              jsonrpc: '2.0',
              id: req.id,
              result: { ok: true, subscribed: true },
            }),
          );
          socket.write(
            encodeFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                type: 'run_started',
                conversationId: '1',
                submissionId: 'sub-1',
                timestamp: '2026-12-18T12:00:00.000Z',
              },
            }),
          );
          socket.write(
            encodeFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                type: 'text_delta',
                conversationId: '1',
                delta: 'hello',
                timestamp: '2026-12-18T12:00:01.000Z',
              },
            }),
          );
        }
      };
    });

    const client = await connectDaemon(socketPath);
    clientsToClose.push(client);

    const events: TildeEvent[] = [];
    const unsubscribe = client.onEvent((ev) => {
      events.push(ev);
      if (ev.type === 'run_started') {
        unsubscribe();
      }
    });

    const subResult = await client.call('events.subscribe', undefined);
    assert.deepEqual(subResult, { ok: true, subscribed: true });

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, 'run_started');
  });

  it('rejects pending calls with DaemonUnavailableError and fires onClose when server destroys socket', async () => {
    let serverSocket: net.Socket | undefined;
    const { socketPath } = await startTestServer((socket) => {
      serverSocket = socket;
      return () => {
        // Deliberately leave request pending, then destroy socket
        setTimeout(() => {
          serverSocket?.destroy();
        }, 20);
      };
    });

    const client = await connectDaemon(socketPath);
    clientsToClose.push(client);

    let closeCalls = 0;
    const closedPromise = new Promise<Error | undefined>((resolve) => {
      client.onClose((err) => {
        closeCalls += 1;
        resolve(err);
      });
    });

    const pending = client.call('tasks.list', undefined);

    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof DaemonUnavailableError);
      assert.equal(err.code, 'DAEMON_UNAVAILABLE');
      return true;
    });

    await closedPromise;
    assert.equal(closeCalls, 1);

    // Subsequent calls on closed client also reject with DaemonUnavailableError
    await assert.rejects(client.call('health', undefined), DaemonUnavailableError);
  });

  it('rejects with DaemonUnavailableError within 1100 ms when connecting to missing socket', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-cli-missing-'));
    tempDirs.push(dir);
    const missingSocket = path.join(dir, 'does-not-exist.sock');

    const startedAt = Date.now();
    await assert.rejects(
      () => connectDaemon(missingSocket),
      (err: unknown) => {
        assert.ok(err instanceof DaemonUnavailableError);
        assert.equal(err.code, 'DAEMON_UNAVAILABLE');
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1100, `Expected connect failure within 1100 ms, took ${elapsedMs} ms`);
  });

  it('supports optional per-call timeout without imposing a default timeout on other calls', async () => {
    const { socketPath } = await startTestServer((socket) => {
      return (req) => {
        if (req.method === 'health') {
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(
                encodeFrame({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: { ok: true, pid: 1, version: '0.2.0-alpha.1' },
                }),
              );
            }
          }, 80);
        }
        // Leave tasks.list unanswered so its per-call timeout triggers
      };
    });

    const client = await connectDaemon(socketPath);
    clientsToClose.push(client);

    const slowHealth = client.call('health', undefined);
    await assert.rejects(
      () => client.call('tasks.list', undefined, { timeoutMs: 25 }),
      /timed out/i,
    );

    const health = await slowHealth;
    assert.equal(health.ok, true);
  });

  it('swallows async socket error emitted during connect timeout teardown', async () => {
    const fakeSocket = new net.Socket();
    fakeSocket.connect = () => fakeSocket;
    const origDestroy = fakeSocket.destroy.bind(fakeSocket);
    let destroyErrorEmitted = false;
    fakeSocket.destroy = function (err?: Error) {
      const result = origDestroy(err);
      if (!destroyErrorEmitted) {
        destroyErrorEmitted = true;
        fakeSocket.emit('error', new Error('late async socket error'));
      }
      return result;
    };

    const origCreateConnection = net.createConnection;
    net.createConnection = (() => fakeSocket) as unknown as typeof net.createConnection;
    try {
      await assert.rejects(
        () => connectDaemon('/tmp/unused-timeout.sock', { timeoutMs: 10 }),
        (err: unknown) => {
          assert.ok(err instanceof DaemonUnavailableError);
          assert.match(err.message, /Timed out connecting/);
          return true;
        },
      );
      assert.equal(destroyErrorEmitted, true);
    } finally {
      net.createConnection = origCreateConnection;
    }
  });
});
