import crypto from 'node:crypto';
import {
  MAX_CONTENT_CHUNK_BYTES,
  type ContentRef,
  type Revision,
} from '@tilde/protocol';

const DEFAULT_TOKEN_TTL_MS = 30 * 60 * 1000;
const TOKEN_PREFIX = 'v1.';

export class InvalidContentRefError extends Error {
  readonly code = 'INVALID_CONTENT_REF';

  constructor(message: string) {
    super(`INVALID_CONTENT_REF: ${message}`);
    this.name = 'InvalidContentRefError';
  }
}

export class InvalidContentOffsetError extends Error {
  readonly code = 'INVALID_OFFSET';

  constructor(message: string) {
    super(`INVALID_OFFSET: ${message}`);
    this.name = 'InvalidContentOffsetError';
  }
}

export class StaleCursorError extends Error {
  readonly code = 'STALE_CURSOR';

  constructor(message: string) {
    super(`STALE_CURSOR: ${message}`);
    this.name = 'StaleCursorError';
  }
}

export type ContentSourceKind =
  | 'entry_text'
  | 'entry_tool_result'
  | 'plan_output'
  | 'plan_step'
  | 'plan_steps';

export type PlanStepField = 'command' | 'content' | 'oldText' | 'newText';

export interface ContentTokenPayload {
  kind: 'content';
  epoch: string;
  conversationId: string;
  source: ContentSourceKind;
  sourceId: string;
  /** Ordered earlier entry IDs whose commentary text precedes `sourceId` (joined with '\n'). */
  extraSourceIds?: string[];
  stepIndex?: number;
  field?: PlanStepField;
  revision: Revision;
  exp: number;
}

export interface OpaqueTokenCodec {
  readonly epoch: string;
  sign<T extends { kind: string; epoch: string; exp: number }>(
    payload: Omit<T, 'epoch' | 'exp'>,
    ttlMs?: number,
  ): string;
  verify<T extends { kind: string; epoch: string; exp: number }>(
    token: string,
    expectedKind: T['kind'],
    onError: (message: string) => Error,
  ): T;
}

/**
 * Creates a process-scoped HMAC-SHA256 codec for opaque cursors and content references.
 * Tokens are bound to the daemon epoch and expire automatically; raw paths are always rejected.
 */
export function createOpaqueTokenCodec(
  epoch: string,
  secretKey: Buffer = crypto.randomBytes(32),
): OpaqueTokenCodec {
  const computeSig = (body: string): string =>
    crypto.createHmac('sha256', secretKey).update(body).digest('base64url');

  return {
    epoch,
    sign<T extends { kind: string; epoch: string; exp: number }>(
      payload: Omit<T, 'epoch' | 'exp'>,
      ttlMs: number = DEFAULT_TOKEN_TTL_MS,
    ): string {
      const full = {
        ...payload,
        epoch,
        exp: Date.now() + ttlMs,
      };
      const encoded = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
      const sig = computeSig(encoded);
      return `${TOKEN_PREFIX}${encoded}.${sig}`;
    },
    verify<T extends { kind: string; epoch: string; exp: number }>(
      token: string,
      expectedKind: T['kind'],
      onError: (message: string) => Error,
    ): T {
      if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) {
        throw onError('Malformed opaque token');
      }
      const rest = token.slice(TOKEN_PREFIX.length);
      const dotIdx = rest.indexOf('.');
      if (dotIdx <= 0 || dotIdx !== rest.lastIndexOf('.')) {
        throw onError('Malformed opaque token structure');
      }
      const encoded = rest.slice(0, dotIdx);
      const sig = rest.slice(dotIdx + 1);
      if (encoded.length === 0 || sig.length === 0) {
        throw onError('Empty opaque token component');
      }

      const expectedSig = computeSig(encoded);
      const sigBuf = Buffer.from(sig, 'utf8');
      const expectedBuf = Buffer.from(expectedSig, 'utf8');
      if (
        sigBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(sigBuf, expectedBuf)
      ) {
        throw onError('Invalid or tampered opaque token');
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      } catch {
        throw onError('Unparseable opaque token payload');
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw onError('Opaque token payload must be an object');
      }
      const record = parsed as Record<string, unknown>;
      if (record.kind !== expectedKind) {
        throw onError(`Opaque token kind mismatch (expected ${expectedKind})`);
      }
      if (record.epoch !== epoch) {
        throw onError('Opaque token belongs to a previous daemon epoch');
      }
      if (typeof record.exp !== 'number' || !Number.isFinite(record.exp) || Date.now() > record.exp) {
        throw onError('Opaque token has expired');
      }
      return parsed as T;
    },
  };
}

export function buildContentRef(
  codec: OpaqueTokenCodec,
  descriptor: {
    conversationId: string;
    source: ContentSourceKind;
    sourceId: string;
    extraSourceIds?: string[];
    stepIndex?: number;
    field?: PlanStepField;
    revision: Revision;
    totalBytes: number;
  },
): ContentRef {
  const ref = codec.sign<ContentTokenPayload>({
    kind: 'content',
    conversationId: descriptor.conversationId,
    source: descriptor.source,
    sourceId: descriptor.sourceId,
    ...(descriptor.extraSourceIds && descriptor.extraSourceIds.length > 0
      ? { extraSourceIds: descriptor.extraSourceIds }
      : {}),
    ...(descriptor.stepIndex !== undefined ? { stepIndex: descriptor.stepIndex } : {}),
    ...(descriptor.field !== undefined ? { field: descriptor.field } : {}),
    revision: descriptor.revision,
  });
  return {
    ref,
    totalBytes: descriptor.totalBytes,
    revision: descriptor.revision,
  };
}

export function verifyContentRefToken(
  codec: OpaqueTokenCodec,
  ref: string,
  expectedConversationId: string,
): ContentTokenPayload {
  const payload = codec.verify<ContentTokenPayload>(
    ref,
    'content',
    (msg) => new InvalidContentRefError(msg),
  );
  if (payload.conversationId !== expectedConversationId) {
    throw new InvalidContentRefError('Content reference does not belong to this conversation');
  }
  return payload;
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

function utf8CodePointLength(leadByte: number): number {
  if ((leadByte & 0b1000_0000) === 0) return 1;
  if ((leadByte & 0b1110_0000) === 0b1100_0000) return 2;
  if ((leadByte & 0b1111_0000) === 0b1110_0000) return 3;
  if ((leadByte & 0b1111_1000) === 0b1111_0000) return 4;
  return 1;
}

/**
 * Reads a UTF-8 code-point-aligned chunk starting at `offset` of at most `limit` raw bytes
 * (clamped to `MAX_CONTENT_CHUNK_BYTES = 64 KiB`). Rejects negative, out-of-range, or
 * mid-codepoint continuation offsets with `INVALID_OFFSET`.
 */
export function readUtf8Chunk(
  buf: Buffer,
  offset: number,
  limit: number = MAX_CONTENT_CHUNK_BYTES,
): { text: string; nextOffset: number; eof: boolean } {
  if (!Number.isInteger(offset) || offset < 0 || offset > buf.length) {
    throw new InvalidContentOffsetError(
      `Offset ${offset} is out of bounds for content of ${buf.length} bytes`,
    );
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new InvalidContentOffsetError(`Limit must be a positive integer, got ${limit}`);
  }
  if (offset === buf.length) {
    return { text: '', nextOffset: buf.length, eof: true };
  }
  if (isUtf8ContinuationByte(buf[offset]!)) {
    throw new InvalidContentOffsetError(
      `Offset ${offset} lands inside a multibyte UTF-8 sequence`,
    );
  }

  const maxBytes = Math.min(limit, MAX_CONTENT_CHUNK_BYTES);
  let end = Math.min(buf.length, offset + maxBytes);

  if (end < buf.length) {
    while (end > offset && isUtf8ContinuationByte(buf[end]!)) {
      end -= 1;
    }
    // Guarantee forward progress if a tiny limit (< 4 bytes) falls inside a single multibyte char.
    if (end === offset) {
      const charLen = utf8CodePointLength(buf[offset]!);
      end = Math.min(buf.length, offset + charLen);
    }
  }

  return {
    text: buf.subarray(offset, end).toString('utf8'),
    nextOffset: end,
    eof: end >= buf.length,
  };
}

/**
 * Produces a UTF-8-safe prefix of `text` fitting within both `maxRawBytes` and `maxJsonBytes`.
 */
export function truncateUtf8Preview(
  text: string,
  maxRawBytes: number,
  maxJsonBytes: number = maxRawBytes * 2,
): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxRawBytes && Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxJsonBytes) {
    return text;
  }

  let limit = Math.min(buf.length, Math.max(0, maxRawBytes));
  while (limit > 0) {
    const chunk = readUtf8Chunk(buf, 0, limit).text;
    if (Buffer.byteLength(JSON.stringify(chunk), 'utf8') <= maxJsonBytes) {
      return chunk;
    }
    limit = Math.floor(limit / 2);
  }
  return '';
}
