import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFrameDecoder, encodeFrame } from './framing.js';
import type { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from './types.js';

describe('encodeFrame', () => {
  it('encodes JSON-RPC messages as newline-delimited JSON', () => {
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'health',
      params: { ping: true },
    };
    const res: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true },
    };
    const note: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'event',
      params: { type: 'run_started' },
    };

    assert.equal(encodeFrame(req), `${JSON.stringify(req)}\n`);
    assert.equal(encodeFrame(res), `${JSON.stringify(res)}\n`);
    assert.equal(encodeFrame(note), `${JSON.stringify(note)}\n`);
  });
});

describe('createFrameDecoder', () => {
  it('reassembles chunked UTF-8 multi-byte lines across Buffer splits', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decode = createFrameDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const payload = { jsonrpc: '2.0', id: 'u1', result: { text: 'Hello 🚀 世界 €!' } };
    const fullBytes = Buffer.from(encodeFrame(payload as JsonRpcResponse), 'utf8');

    // Split intentionally right inside the 4-byte UTF-8 sequence for 🚀
    const emojiOffset = fullBytes.indexOf(Buffer.from('🚀', 'utf8'));
    assert.ok(emojiOffset > 0);
    const splitPoint = emojiOffset + 2;

    decode(fullBytes.subarray(0, splitPoint));
    assert.equal(messages.length, 0);

    decode(fullBytes.subarray(splitPoint));
    assert.equal(errors.length, 0);
    assert.deepEqual(messages, [payload]);
  });

  it('ignores empty lines and trailing newlines including CRLF', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decode = createFrameDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    decode('\n\n  \r\n{"jsonrpc":"2.0","id":1,"result":"a"}\r\n\n{"jsonrpc":"2.0","id":2,"result":"b"}\n\n');

    assert.equal(errors.length, 0);
    assert.deepEqual(messages, [
      { jsonrpc: '2.0', id: 1, result: 'a' },
      { jsonrpc: '2.0', id: 2, result: 'b' },
    ]);
  });

  it('reports malformed JSON via onError without crashing subsequent frames', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decode = createFrameDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    decode('{"jsonrpc":"2.0","id":1,"result":"before"}\n{not valid json\n{"jsonrpc":"2.0","id":2,"result":"after"}\n');

    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof Error);
    assert.deepEqual(messages, [
      { jsonrpc: '2.0', id: 1, result: 'before' },
      { jsonrpc: '2.0', id: 2, result: 'after' },
    ]);
  });

  it('rejects lines exceeding maxLineBytes and recovers on the next newline', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decode = createFrameDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
      64,
    );

    const oversized = `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'x'.repeat(100) })}\n`;
    const valid = `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: 'ok' })}\n`;

    // Feed oversized line in two chunks followed by a valid frame
    decode(oversized.slice(0, 40));
    decode(oversized.slice(40) + valid);

    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /maxLineBytes|FRAME_TOO_LARGE|exceed/i);
    assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 2, result: 'ok' }]);
  });

  it('rejects lines exceeding default 16 MiB limit', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decode = createFrameDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const justOver16MiB = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61);
    decode(justOver16MiB);
    decode('\n{"jsonrpc":"2.0","id":3,"result":"recovered"}\n');

    assert.equal(errors.length, 1);
    assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 3, result: 'recovered' }]);
  });

  it('rejects non-positive maxLineBytes', () => {
    assert.throws(
      () => createFrameDecoder(() => {}, () => {}, 0),
      RangeError,
    );
    assert.throws(
      () => createFrameDecoder(() => {}, () => {}, -10),
      RangeError,
    );
  });
});
