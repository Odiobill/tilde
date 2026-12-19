import { createHash } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { DEFAULT_MAX_LINE_BYTES } from '@tilde/protocol';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const BASE64_16_BYTES_RE = /^[A-Za-z0-9+/]{22}==$/;
const MAX_CONTROL_PAYLOAD_BYTES = 125;
const MAX_CLOSE_REASON_BYTES = 123;
const CLOSE_DESTROY_TIMEOUT_MS = 5000;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface WebSocketConnection {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (text: string) => void): () => void;
  onClose(listener: (code: number, reason: string) => void): () => void;
  readonly isOpen: boolean;
}

export interface WebSocketUpgradeOptions {
  maxPayloadBytes?: number;
}

export class WebSocketHandshakeError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'WebSocketHandshakeError';
  }
}

class ByteQueue {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  peekByte(offset: number): number {
    let remaining = offset + this.headOffset;
    for (let i = 0; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i]!;
      if (remaining < chunk.length) {
        return chunk[remaining]!;
      }
      remaining -= chunk.length;
    }
    throw new RangeError(`ByteQueue offset ${offset} out of range (length ${this.totalBytes})`);
  }

  peekBytes(offset: number, length: number): Buffer {
    const out = Buffer.allocUnsafe(length);
    let remainingOffset = offset + this.headOffset;
    let written = 0;
    for (let i = 0; i < this.chunks.length && written < length; i += 1) {
      const chunk = this.chunks[i]!;
      if (remainingOffset >= chunk.length) {
        remainingOffset -= chunk.length;
        continue;
      }
      const copyLen = Math.min(chunk.length - remainingOffset, length - written);
      chunk.copy(out, written, remainingOffset, remainingOffset + copyLen);
      written += copyLen;
      remainingOffset = 0;
    }
    if (written < length) {
      throw new RangeError(`ByteQueue read past end (wanted ${length}, got ${written})`);
    }
    return out;
  }

  discard(length: number): void {
    let remaining = length;
    while (remaining > 0 && this.chunks.length > 0) {
      const chunk = this.chunks[0]!;
      const available = chunk.length - this.headOffset;
      if (remaining < available) {
        this.headOffset += remaining;
        this.totalBytes -= remaining;
        return;
      }
      this.chunks.shift();
      this.headOffset = 0;
      this.totalBytes -= available;
      remaining -= available;
    }
    if (remaining > 0) {
      throw new RangeError(`ByteQueue discard past end (${length})`);
    }
  }

  consumeUnmasked(length: number, maskKey: Buffer): Buffer {
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length && this.chunks.length > 0) {
      const chunk = this.chunks[0]!;
      const available = chunk.length - this.headOffset;
      const take = Math.min(available, length - written);
      for (let i = 0; i < take; i += 1) {
        const outIdx = written + i;
        out[outIdx] = chunk[this.headOffset + i]! ^ maskKey[outIdx & 3]!;
      }
      written += take;
      this.totalBytes -= take;
      if (take < available) {
        this.headOffset += take;
      } else {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    if (written < length) {
      throw new RangeError(`ByteQueue consume past end (wanted ${length}, got ${written})`);
    }
    return out;
  }

  consume(length: number): Buffer {
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length && this.chunks.length > 0) {
      const chunk = this.chunks[0]!;
      const available = chunk.length - this.headOffset;
      const take = Math.min(available, length - written);
      chunk.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.totalBytes -= take;
      if (take < available) {
        this.headOffset += take;
      } else {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    if (written < length) {
      throw new RangeError(`ByteQueue consume past end (wanted ${length}, got ${written})`);
    }
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }
}

function headerHasToken(value: string | string[] | undefined, token: string): boolean {
  if (value === undefined) {
    return false;
  }
  const combined = Array.isArray(value) ? value.join(',') : value;
  const target = token.toLowerCase();
  return combined
    .split(',')
    .some((part) => part.trim().toLowerCase() === target);
}

function singleHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  return value.trim();
}

function validateUpgradeRequest(req: http.IncomingMessage): string {
  if (req.method !== 'GET') {
    throw new WebSocketHandshakeError('WebSocket upgrade requires GET method');
  }
  if (!headerHasToken(req.headers.upgrade, 'websocket')) {
    throw new WebSocketHandshakeError('Missing or invalid Upgrade: websocket header');
  }
  if (!headerHasToken(req.headers.connection, 'upgrade')) {
    throw new WebSocketHandshakeError('Missing or invalid Connection: Upgrade header');
  }
  const version = singleHeaderValue(req.headers['sec-websocket-version']);
  if (version !== '13') {
    throw new WebSocketHandshakeError('Unsupported or missing Sec-WebSocket-Version (expected 13)');
  }
  const key = singleHeaderValue(req.headers['sec-websocket-key']);
  if (!key || !BASE64_16_BYTES_RE.test(key)) {
    throw new WebSocketHandshakeError('Missing or invalid Sec-WebSocket-Key');
  }
  const decoded = Buffer.from(key, 'base64');
  if (decoded.length !== 16 || decoded.toString('base64') !== key) {
    throw new WebSocketHandshakeError('Sec-WebSocket-Key must be canonical base64 encoding of 16 bytes');
  }
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

function isValidWireCloseCode(code: number): boolean {
  if (code >= 3000 && code <= 4999) {
    return true;
  }
  return code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; bytes: Buffer } {
  const full = Buffer.from(text, 'utf8');
  if (full.length <= maxBytes) {
    return { text, bytes: full };
  }
  let end = maxBytes;
  // Walk back while pointing at a UTF-8 continuation byte (10xxxxxx).
  while (end > 0 && (full[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = full.subarray(0, end);
  return { text: sliced.toString('utf8'), bytes: sliced };
}

function encodeServerFrameHeader(opcode: number, payloadLength: number): Buffer {
  const b0 = 0x80 | (opcode & 0x0f);
  if (payloadLength < 126) {
    return Buffer.from([b0, payloadLength]);
  }
  if (payloadLength <= 0xffff) {
    const header = Buffer.allocUnsafe(4);
    header[0] = b0;
    header[1] = 126;
    header.writeUInt16BE(payloadLength, 2);
    return header;
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = b0;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payloadLength), 2);
  return header;
}

function buildClosePayload(code: number, reason: string): { code: number; reason: string; payload: Buffer } {
  const normalizedCode = isValidWireCloseCode(code) ? code : 1000;
  const truncated = truncateUtf8(reason, MAX_CLOSE_REASON_BYTES);
  const payload = Buffer.allocUnsafe(2 + truncated.bytes.length);
  payload.writeUInt16BE(normalizedCode, 0);
  truncated.bytes.copy(payload, 2);
  return { code: normalizedCode, reason: truncated.text, payload };
}

/**
 * Validates an HTTP Upgrade request against RFC 6455, writes the 101 Switching
 * Protocols response, and attaches an incremental text-only frame parser.
 */
export function acceptWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: WebSocketUpgradeOptions = {},
): WebSocketConnection {
  const limit = Math.floor(options.maxPayloadBytes ?? DEFAULT_MAX_LINE_BYTES);
  if (!Number.isFinite(options.maxPayloadBytes ?? DEFAULT_MAX_LINE_BYTES) || limit <= 0) {
    throw new RangeError(`maxPayloadBytes must be a positive finite number, got ${options.maxPayloadBytes}`);
  }
  const maxPayloadBytesBigInt = BigInt(limit);

  const acceptValue = validateUpgradeRequest(req);

  if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }

  const response =
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptValue}\r\n` +
    '\r\n';
  socket.write(response);

  const queue = new ByteQueue();
  if (head.length > 0) {
    queue.push(Buffer.from(head));
  }

  const messageListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();

  let headFlushed = false;
  let closeSent = false;
  let closed = false;
  let destroyTimer: ReturnType<typeof setTimeout> | undefined;

  let fragmenting = false;
  let fragmentChunks: Buffer[] = [];
  let fragmentBytes = 0;

  const clearFragmentState = (): void => {
    fragmenting = false;
    fragmentChunks = [];
    fragmentBytes = 0;
  };

  const writeFrame = (opcode: number, payload: Buffer, endAfter = false): void => {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    const header = encodeServerFrameHeader(opcode, payload.length);
    if (endAfter) {
      const frame = payload.length > 0 ? Buffer.concat([header, payload]) : header;
      socket.end(frame);
      return;
    }
    if (payload.length === 0) {
      socket.write(header);
      return;
    }
    const canCork = typeof socket.cork === 'function' && typeof socket.uncork === 'function';
    if (canCork) {
      socket.cork();
    }
    try {
      socket.write(header);
      socket.write(payload);
    } finally {
      if (canCork) {
        socket.uncork();
      }
    }
  };

  const scheduleDestroyFallback = (): void => {
    if (destroyTimer !== undefined || socket.destroyed) {
      return;
    }
    destroyTimer = setTimeout(() => {
      destroyTimer = undefined;
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, CLOSE_DESTROY_TIMEOUT_MS);
    destroyTimer.unref();
  };

  const finalize = (code: number, reason: string): void => {
    if (closed) {
      return;
    }
    closed = true;
    queue.clear();
    clearFragmentState();
    for (const listener of Array.from(closeListeners)) {
      listener(code, reason);
    }
    closeListeners.clear();
    messageListeners.clear();
  };

  const emitMessage = (text: string): void => {
    for (const listener of Array.from(messageListeners)) {
      listener(text);
    }
  };

  const initiateClose = (code: number, reason: string): void => {
    if (closeSent || closed) {
      return;
    }
    closeSent = true;
    queue.clear();
    clearFragmentState();
    const built = buildClosePayload(code, reason);
    writeFrame(OPCODE_CLOSE, built.payload, true);
    scheduleDestroyFallback();
    finalize(built.code, built.reason);
  };

  const handleCloseFrame = (payload: Buffer): void => {
    if (payload.length === 1) {
      initiateClose(1002, 'Invalid close frame payload length');
      return;
    }
    if (payload.length === 0) {
      closeSent = true;
      writeFrame(OPCODE_CLOSE, Buffer.alloc(0), true);
      scheduleDestroyFallback();
      finalize(1005, '');
      return;
    }
    const code = payload.readUInt16BE(0);
    if (!isValidWireCloseCode(code)) {
      initiateClose(1002, 'Invalid close status code');
      return;
    }
    let reason: string;
    try {
      reason = utf8Decoder.decode(payload.subarray(2));
    } catch {
      initiateClose(1007, 'Invalid UTF-8 in close reason');
      return;
    }
    closeSent = true;
    writeFrame(OPCODE_CLOSE, payload, true);
    scheduleDestroyFallback();
    finalize(code, reason);
  };

  const decodeAndEmitText = (buf: Buffer): boolean => {
    let text: string;
    try {
      text = utf8Decoder.decode(buf);
    } catch {
      initiateClose(1007, 'Invalid UTF-8 payload');
      return false;
    }
    emitMessage(text);
    return true;
  };

  const drainBuffer = (): void => {
    while (!closeSent && !closed && !socket.destroyed) {
      if (queue.length < 2) {
        return;
      }
      const b0 = queue.peekByte(0);
      const b1 = queue.peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        initiateClose(1002, 'Non-zero RSV bits');
        return;
      }
      if (!masked) {
        initiateClose(1002, 'Client frame must be masked');
        return;
      }

      const isControl = (opcode & 0x8) !== 0;
      const isSupportedOpcode =
        opcode === OPCODE_CONTINUATION ||
        opcode === OPCODE_TEXT ||
        opcode === OPCODE_CLOSE ||
        opcode === OPCODE_PING ||
        opcode === OPCODE_PONG;
      if (!isSupportedOpcode) {
        initiateClose(1003, 'Unsupported opcode');
        return;
      }
      if (isControl && (!fin || len7 > MAX_CONTROL_PAYLOAD_BYTES)) {
        initiateClose(1002, 'Invalid control frame');
        return;
      }

      let headerLen = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (queue.length < 4) {
          return;
        }
        payloadLen = queue.peekBytes(2, 2).readUInt16BE(0);
        if (payloadLen < 126) {
          initiateClose(1002, 'Non-minimal 16-bit payload length');
          return;
        }
        headerLen = 4;
      } else if (len7 === 127) {
        if (queue.length < 10) {
          return;
        }
        const bigLen = queue.peekBytes(2, 8).readBigUInt64BE(0);
        if ((bigLen & 0x8000000000000000n) !== 0n || bigLen < 65536n) {
          initiateClose(1002, 'Invalid 64-bit payload length');
          return;
        }
        if (bigLen > maxPayloadBytesBigInt) {
          initiateClose(1009, 'Payload exceeds maximum allowed size');
          return;
        }
        payloadLen = Number(bigLen);
        headerLen = 10;
      }

      if (!isControl) {
        if (opcode === OPCODE_CONTINUATION) {
          if (!fragmenting) {
            initiateClose(1002, 'Unexpected continuation frame');
            return;
          }
          if (fragmentBytes + payloadLen > limit) {
            initiateClose(1009, 'Payload exceeds maximum allowed size');
            return;
          }
        } else {
          if (fragmenting) {
            initiateClose(1002, 'Data frame received during fragmented message');
            return;
          }
          if (payloadLen > limit) {
            initiateClose(1009, 'Payload exceeds maximum allowed size');
            return;
          }
        }
      }

      if (queue.length - headerLen - 4 < payloadLen) {
        return;
      }

      queue.discard(headerLen);
      const maskKey = queue.consume(4);
      const payload = queue.consumeUnmasked(payloadLen, maskKey);

      if (opcode === OPCODE_PING) {
        writeFrame(OPCODE_PONG, payload);
        continue;
      }
      if (opcode === OPCODE_PONG) {
        continue;
      }
      if (opcode === OPCODE_CLOSE) {
        handleCloseFrame(payload);
        return;
      }
      if (opcode === OPCODE_TEXT) {
        if (fin) {
          if (!decodeAndEmitText(payload)) {
            return;
          }
        } else {
          fragmenting = true;
          fragmentChunks = payload.length > 0 ? [payload] : [];
          fragmentBytes = payload.length;
        }
        continue;
      }
      // OPCODE_CONTINUATION
      if (payload.length > 0) {
        fragmentChunks.push(payload);
        fragmentBytes += payload.length;
      }
      if (fin) {
        const assembled =
          fragmentChunks.length === 0
            ? Buffer.alloc(0)
            : fragmentChunks.length === 1
              ? fragmentChunks[0]!
              : Buffer.concat(fragmentChunks, fragmentBytes);
        clearFragmentState();
        if (!decodeAndEmitText(assembled)) {
          return;
        }
      }
    }
  };

  const onData = (chunk: Buffer | string): void => {
    if (closeSent || closed) {
      return;
    }
    queue.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (headFlushed) {
      drainBuffer();
    }
  };

  const onEnd = (): void => {
    if (!headFlushed) {
      headFlushed = true;
      drainBuffer();
    }
    if (!closeSent && !closed) {
      finalize(1006, '');
      if (!socket.destroyed) {
        socket.end();
      }
    }
  };

  const onError = (): void => {
    if (!closed) {
      finalize(1006, '');
    }
  };

  const onClose = (): void => {
    if (destroyTimer !== undefined) {
      clearTimeout(destroyTimer);
      destroyTimer = undefined;
    }
    if (!headFlushed) {
      headFlushed = true;
      drainBuffer();
    }
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    if (!closed) {
      finalize(1006, '');
    }
  };

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);
  socket.on('close', onClose);

  // Defer initial head flush by one microtask so callers can register onMessage/onClose synchronously.
  queueMicrotask(() => {
    headFlushed = true;
    if (!closeSent && !closed) {
      drainBuffer();
    }
  });

  return {
    get isOpen(): boolean {
      return !closeSent && !closed && !socket.destroyed && socket.writable;
    },
    send(text: string): void {
      if (closeSent || closed || socket.destroyed || !socket.writable) {
        return;
      }
      writeFrame(OPCODE_TEXT, Buffer.from(text, 'utf8'));
    },
    close(code = 1000, reason = ''): void {
      initiateClose(code, reason);
    },
    onMessage(listener: (text: string) => void): () => void {
      if (closed) {
        return () => {};
      }
      messageListeners.add(listener);
      return () => {
        messageListeners.delete(listener);
      };
    },
    onClose(listener: (code: number, reason: string) => void): () => void {
      if (closed) {
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
  };
}
