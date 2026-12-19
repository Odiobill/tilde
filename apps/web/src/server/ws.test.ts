import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { describe, it } from 'node:test';
import {
  WebSocketHandshakeError,
  acceptWebSocketUpgrade,
  type WebSocketConnection,
  type WebSocketUpgradeOptions,
} from './ws.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface ServerFrame {
  fin: boolean;
  rsv: number;
  opcode: number;
  masked: boolean;
  payload: Buffer;
}

function encodeClientFrame(
  opcode: number,
  payload: Buffer,
  options: { fin?: boolean; rsv?: number; masked?: boolean; maskKey?: Buffer } = {},
): Buffer {
  const fin = options.fin ?? true;
  const rsv = options.rsv ?? 0;
  const masked = options.masked ?? true;
  const b0 = (fin ? 0x80 : 0) | (rsv << 4) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0;

  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([b0, maskBit | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }

  if (!masked) {
    return Buffer.concat([header, payload]);
  }

  const maskKey = options.maskKey ?? Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const maskedPayload = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    maskedPayload[i] = payload[i]! ^ maskKey[i & 3]!;
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function parseServerFrames(buf: Buffer): { frames: ServerFrame[]; remainder: Buffer } {
  const frames: ServerFrame[] = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const b0 = buf[offset]!;
    const b1 = buf[offset + 1]!;
    const fin = (b0 & 0x80) !== 0;
    const rsv = (b0 & 0x70) >> 4;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buf.length) break;
      const bigLen = buf.readBigUInt64BE(cursor);
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buf.length) break;

    const maskKey = masked ? buf.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;

    const raw = buf.subarray(cursor, cursor + payloadLen);
    const payload = Buffer.from(raw);
    if (maskKey) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = payload[i]! ^ maskKey[i & 3]!;
      }
    }

    frames.push({ fin, rsv, opcode, masked, payload });
    offset = cursor + payloadLen;
  }

  return { frames, remainder: buf.subarray(offset) };
}

function createMockSocket(): {
  socket: Duplex;
  pushClientBytes: (chunk: Buffer) => void;
  serverOutput: () => Buffer;
} {
  const output: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      output.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  return {
    socket,
    pushClientBytes: (chunk: Buffer) => {
      socket.push(chunk);
    },
    serverOutput: () => Buffer.concat(output),
  };
}

function makeUpgradeRequest(
  headers: http.IncomingHttpHeaders = {},
  method = 'GET',
): http.IncomingMessage {
  const socket = new net.Socket();
  const req = new http.IncomingMessage(socket);
  req.method = method;
  req.url = '/ws';
  req.headers = {
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
    ...headers,
  };
  return req;
}

async function startWsServer(
  onConnection: (ws: WebSocketConnection, req: http.IncomingMessage) => void,
  options?: WebSocketUpgradeOptions,
): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const activeSockets = new Set<net.Socket>();
  server.on('connection', (sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  });
  server.on('upgrade', (req, socket, head) => {
    try {
      const ws = acceptWebSocketUpgrade(req, socket, head, options);
      onConnection(ws, req);
    } catch (err) {
      const status = err instanceof WebSocketHandshakeError ? err.status : 500;
      socket.end(`HTTP/1.1 ${status} Bad Request\r\nConnection: close\r\n\r\n`);
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    port: addr.port,
    close: async () => {
      for (const sock of activeSockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

async function connectRawSocket(
  port: number,
  extraHeaders: Record<string, string> = {},
): Promise<{
  socket: net.Socket;
  readFrames: (count: number) => Promise<ServerFrame[]>;
  waitForEnd: () => Promise<ServerFrame[]>;
}> {
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

  const socket = net.createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });

  const headerLines = [
    'GET /ws HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
    '',
    '',
  ];
  socket.write(headerLines.join('\r\n'));

  let pending: Buffer = Buffer.alloc(0);
  let headerDone = false;
  let ended = false;
  const parsedFrames: ServerFrame[] = [];
  const waiters: Array<() => void> = [];

  const notify = (): void => {
    for (const waiter of waiters.splice(0)) {
      waiter();
    }
  };

  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    if (!headerDone) {
      const idx = pending.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const headText = pending.subarray(0, idx).toString('latin1');
      assert.match(headText, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
      assert.match(headText, new RegExp(`Sec-WebSocket-Accept: ${expectedAccept.replace(/[+/=]/g, '\\$&')}`, 'i'));
      pending = pending.subarray(idx + 4);
      headerDone = true;
    }
    const { frames, remainder } = parseServerFrames(pending);
    pending = remainder;
    parsedFrames.push(...frames);
    notify();
  });

  socket.on('end', () => {
    ended = true;
    notify();
  });
  socket.on('close', () => {
    ended = true;
    notify();
  });

  const waitUntil = async (predicate: () => boolean): Promise<void> => {
    while (!predicate()) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket frame')), 5000);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  return {
    socket,
    readFrames: async (count: number) => {
      await waitUntil(() => headerDone && parsedFrames.length >= count);
      return parsedFrames.slice(0, count);
    },
    waitForEnd: async () => {
      await waitUntil(() => ended);
      return parsedFrames;
    },
  };
}

describe('acceptWebSocketUpgrade', () => {
  it('exchanges text messages with Node native WebSocket client (small, >125B, and >65535B payloads)', async () => {
    let serverClose: { code: number; reason: string } | undefined;
    let resolveServerClose!: () => void;
    const serverClosed = new Promise<void>((resolve) => {
      resolveServerClose = resolve;
    });

    const srv = await startWsServer((ws) => {
      assert.equal(ws.isOpen, true);
      ws.onMessage((text) => {
        ws.send(text);
      });
      ws.onClose((code, reason) => {
        serverClose = { code, reason };
        resolveServerClose();
      });
    });

    try {
      const client = new globalThis.WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
      await new Promise<void>((resolve, reject) => {
        client.addEventListener('open', () => resolve(), { once: true });
        client.addEventListener('error', (event) => reject(event), { once: true });
      });

      const payloads = [
        'hey! 🚀!',
        `CJK-世界-🎉-${'é'.repeat(242)}`,
        `large-${'🚀世界abc'.repeat(10_000)}`,
      ];
      assert.equal(Buffer.byteLength(payloads[0]!, 'utf8'), 10);
      assert.equal(Buffer.byteLength(payloads[1]!, 'utf8'), 500);
      assert.ok(Buffer.byteLength(payloads[2]!, 'utf8') > 65_535);

      for (const expected of payloads) {
        const received = await new Promise<string>((resolve, reject) => {
          const onMsg = (ev: MessageEvent): void => {
            cleanup();
            resolve(String(ev.data));
          };
          const onErr = (ev: Event): void => {
            cleanup();
            reject(ev);
          };
          const cleanup = (): void => {
            client.removeEventListener('message', onMsg);
            client.removeEventListener('error', onErr);
          };
          client.addEventListener('message', onMsg);
          client.addEventListener('error', onErr);
          client.send(expected);
        });
        assert.equal(received, expected);
      }

      const clientCloseEvent = await new Promise<CloseEvent>((resolve) => {
        client.addEventListener('close', (ev) => resolve(ev), { once: true });
        client.close(1000, 'bye');
      });

      await serverClosed;
      assert.equal(clientCloseEvent.code, 1000);
      assert.equal(clientCloseEvent.reason, 'bye');
      assert.deepEqual(serverClose, { code: 1000, reason: 'bye' });
    } finally {
      await srv.close();
    }
  });

  it('handles fragmented client text frames and replies to ping with pong', async () => {
    const messages: string[] = [];
    const srv = await startWsServer((ws) => {
      ws.onMessage((text) => {
        messages.push(text);
        ws.send(`echo:${text}`);
      });
    });

    try {
      const conn = await connectRawSocket(srv.port);
      const emoji = Buffer.from('🚀', 'utf8');
      const frag1 = Buffer.concat([Buffer.from('part1-', 'utf8'), emoji.subarray(0, 2)]);
      const frag2 = Buffer.concat([emoji.subarray(2), Buffer.from('-世界', 'utf8')]);
      const pingPayload = Buffer.from('ping-mid-frag', 'utf8');

      // Interleave a masked ping right in the middle of a fragmented text message
      conn.socket.write(encodeClientFrame(0x1, frag1, { fin: false }));
      conn.socket.write(encodeClientFrame(0x9, pingPayload, { fin: true }));
      conn.socket.write(encodeClientFrame(0x0, frag2, { fin: true }));
      // Pong frame should be ignored cleanly
      conn.socket.write(encodeClientFrame(0xa, Buffer.from('ignored'), { fin: true }));

      const frames = await conn.readFrames(2);
      assert.equal(frames[0]!.opcode, 0xa);
      assert.equal(frames[0]!.masked, false);
      assert.equal(frames[0]!.fin, true);
      assert.deepEqual(frames[0]!.payload, pingPayload);

      assert.equal(frames[1]!.opcode, 0x1);
      assert.equal(frames[1]!.masked, false);
      assert.equal(frames[1]!.payload.toString('utf8'), 'echo:part1-🚀-世界');
      assert.deepEqual(messages, ['part1-🚀-世界']);

      conn.socket.destroy();
    } finally {
      await srv.close();
    }
  });

  it('closes with 1002 on unmasked client frame and 1009 on payload exceeding maxPayloadBytes', async () => {
    const closeCodes: number[] = [];
    const srv = await startWsServer(
      (ws) => {
        ws.onClose((code) => closeCodes.push(code));
      },
      { maxPayloadBytes: 64 },
    );

    try {
      const unmaskedConn = await connectRawSocket(srv.port);
      unmaskedConn.socket.write(encodeClientFrame(0x1, Buffer.from('unmasked'), { masked: false }));
      const unmaskedFrames = await unmaskedConn.waitForEnd();
      assert.equal(unmaskedFrames.length, 1);
      assert.equal(unmaskedFrames[0]!.opcode, 0x8);
      assert.equal(unmaskedFrames[0]!.payload.readUInt16BE(0), 1002);

      const bigConn = await connectRawSocket(srv.port);
      bigConn.socket.write(encodeClientFrame(0x1, Buffer.alloc(65, 0x61), { masked: true }));
      const bigFrames = await bigConn.waitForEnd();
      assert.equal(bigFrames.length, 1);
      assert.equal(bigFrames[0]!.opcode, 0x8);
      assert.equal(bigFrames[0]!.payload.readUInt16BE(0), 1009);

      assert.deepEqual(closeCodes, [1002, 1009]);
    } finally {
      await srv.close();
    }
  });

  it('rejects invalid upgrade headers with WebSocketHandshakeError', () => {
    const cases: Array<{ name: string; req: http.IncomingMessage }> = [
      { name: 'missing Sec-WebSocket-Key', req: makeUpgradeRequest({ 'sec-websocket-key': undefined }) },
      { name: 'short Sec-WebSocket-Key', req: makeUpgradeRequest({ 'sec-websocket-key': Buffer.alloc(8).toString('base64') }) },
      { name: 'non-canonical Sec-WebSocket-Key', req: makeUpgradeRequest({ 'sec-websocket-key': 'not-valid-base64!!!' }) },
      { name: 'wrong Sec-WebSocket-Version', req: makeUpgradeRequest({ 'sec-websocket-version': '12' }) },
      { name: 'missing Upgrade header', req: makeUpgradeRequest({ upgrade: undefined }) },
      { name: 'wrong Upgrade header', req: makeUpgradeRequest({ upgrade: 'h2c' }) },
      { name: 'missing Connection upgrade token', req: makeUpgradeRequest({ connection: 'keep-alive' }) },
      { name: 'non-GET method', req: makeUpgradeRequest({}, 'POST') },
    ];

    for (const tc of cases) {
      const mock = createMockSocket();
      assert.throws(
        () => acceptWebSocketUpgrade(tc.req, mock.socket, Buffer.alloc(0)),
        (err: unknown) => {
          assert.ok(err instanceof WebSocketHandshakeError, `${tc.name}: expected WebSocketHandshakeError`);
          assert.equal(err.status, 400, `${tc.name}: expected status 400`);
          return true;
        },
        tc.name,
      );
      mock.socket.destroy();
    }
  });

  it('consumes initial head buffer and handles byte-by-byte partial TCP chunks', async () => {
    const mock = createMockSocket();
    const headFrame = encodeClientFrame(0x1, Buffer.from('from-head', 'utf8'));
    const chunkFrame = encodeClientFrame(0x1, Buffer.from('chunked-🚀', 'utf8'));
    const head = Buffer.concat([headFrame, chunkFrame.subarray(0, 3)]);
    const remaining = chunkFrame.subarray(3);

    const req = makeUpgradeRequest({ connection: 'keep-alive, Upgrade' });
    const ws = acceptWebSocketUpgrade(req, mock.socket, head);
    const messages: string[] = [];
    ws.onMessage((text) => messages.push(text));

    // Feed remaining bytes one byte at a time
    for (let i = 0; i < remaining.length; i += 1) {
      mock.pushClientBytes(remaining.subarray(i, i + 1));
    }

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(messages, ['from-head', 'chunked-🚀']);
    ws.close(1000, 'done');
    mock.socket.destroy();
  });

  it('closes with 1002 on non-zero RSV bits, fragmented control frame, control frame >125B, or bad framing', async () => {
    const srv = await startWsServer(() => {});
    try {
      const cases: Array<{ name: string; buf: Buffer }> = [
        { name: 'RSV1 set', buf: encodeClientFrame(0x1, Buffer.from('hi'), { rsv: 0x4 }) },
        { name: 'fragmented ping', buf: encodeClientFrame(0x9, Buffer.from('hi'), { fin: false }) },
        { name: 'control frame >125B', buf: encodeClientFrame(0x9, Buffer.alloc(126, 0x41)) },
        { name: 'unexpected continuation', buf: encodeClientFrame(0x0, Buffer.from('orphan')) },
        {
          name: 'new text frame mid-fragment',
          buf: Buffer.concat([
            encodeClientFrame(0x1, Buffer.from('a'), { fin: false }),
            encodeClientFrame(0x1, Buffer.from('b'), { fin: true }),
          ]),
        },
        { name: 'close frame payload length 1', buf: encodeClientFrame(0x8, Buffer.from([0x03])) },
        { name: 'close frame reserved code 1005', buf: encodeClientFrame(0x8, Buffer.from([0x03, 0xed])) },
      ];

      for (const tc of cases) {
        const conn = await connectRawSocket(srv.port);
        conn.socket.write(tc.buf);
        const frames = await conn.waitForEnd();
        assert.equal(frames.length, 1, tc.name);
        assert.equal(frames[0]!.opcode, 0x8, tc.name);
        assert.equal(frames[0]!.payload.readUInt16BE(0), 1002, tc.name);
      }
    } finally {
      await srv.close();
    }
  });

  it('closes with 1003 on binary and unknown opcodes', async () => {
    const srv = await startWsServer(() => {});
    try {
      for (const opcode of [0x2, 0x3, 0xb]) {
        const conn = await connectRawSocket(srv.port);
        conn.socket.write(encodeClientFrame(opcode, Buffer.from('bin')));
        const frames = await conn.waitForEnd();
        assert.equal(frames.length, 1, `opcode ${opcode}`);
        assert.equal(frames[0]!.opcode, 0x8, `opcode ${opcode}`);
        assert.equal(frames[0]!.payload.readUInt16BE(0), 1003, `opcode ${opcode}`);
      }
    } finally {
      await srv.close();
    }
  });

  it('closes with 1007 on invalid UTF-8 text payload and 1009 on oversized fragmented message', async () => {
    const srv = await startWsServer(() => {}, { maxPayloadBytes: 32 });
    try {
      const utf8Conn = await connectRawSocket(srv.port);
      utf8Conn.socket.write(encodeClientFrame(0x1, Buffer.from([0xff, 0xfe])));
      const utf8Frames = await utf8Conn.waitForEnd();
      assert.equal(utf8Frames.length, 1);
      assert.equal(utf8Frames[0]!.opcode, 0x8);
      assert.equal(utf8Frames[0]!.payload.readUInt16BE(0), 1007);

      const fragConn = await connectRawSocket(srv.port);
      fragConn.socket.write(encodeClientFrame(0x1, Buffer.alloc(20, 0x61), { fin: false }));
      fragConn.socket.write(encodeClientFrame(0x0, Buffer.alloc(20, 0x62), { fin: true }));
      const fragFrames = await fragConn.waitForEnd();
      assert.equal(fragFrames.length, 1);
      assert.equal(fragFrames[0]!.opcode, 0x8);
      assert.equal(fragFrames[0]!.payload.readUInt16BE(0), 1009);
    } finally {
      await srv.close();
    }
  });

  it('supports double-close idempotency and listener unsubscription', async () => {
    const mock = createMockSocket();
    const ws = acceptWebSocketUpgrade(makeUpgradeRequest(), mock.socket, Buffer.alloc(0));

    let msgCount = 0;
    const unsubMsg = ws.onMessage(() => {
      msgCount += 1;
    });
    unsubMsg();

    const closeEvents: Array<[number, string]> = [];
    const unsubClose = ws.onClose((code, reason) => closeEvents.push([code, reason]));
    ws.onClose((code, reason) => closeEvents.push([code, reason]));
    unsubClose();

    mock.pushClientBytes(encodeClientFrame(0x1, Buffer.from('after-unsub')));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(msgCount, 0);

    ws.close(1000, 'first');
    ws.close(1001, 'second');
    assert.equal(ws.isOpen, false);
    ws.send('ignored-after-close');

    assert.deepEqual(closeEvents, [[1000, 'first']]);
    mock.socket.destroy();
  });
});
