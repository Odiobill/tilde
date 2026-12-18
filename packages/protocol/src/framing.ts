import type { JsonRpcMessage } from './types.js';

export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export class FrameTooLargeError extends Error {
  readonly code = 'FRAME_TOO_LARGE';

  constructor(maxLineBytes: number) {
    super(`FRAME_TOO_LARGE: line exceeds maxLineBytes (${maxLineBytes})`);
    this.name = 'FrameTooLargeError';
  }
}

/**
 * Encodes a JSON-RPC 2.0 message as a single newline-delimited JSON frame.
 */
export function encodeFrame(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Creates a stateful NDJSON line decoder safe for arbitrary UTF-8 chunk splits.
 * Empty/whitespace-only lines are ignored; malformed JSON and oversized lines
 * are reported via `onError` without corrupting subsequent frames.
 */
export function createFrameDecoder(
  onMessage: (msg: unknown) => void,
  onError: (err: Error) => void,
  maxLineBytes: number = DEFAULT_MAX_LINE_BYTES,
): (chunk: Buffer | string) => void {
  if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
    throw new RangeError(`maxLineBytes must be a positive finite number, got ${maxLineBytes}`);
  }

  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let discardingUntilNewline = false;

  const resetPending = (): void => {
    pendingChunks = [];
    pendingBytes = 0;
  };

  const emitLine = (lineBuf: Buffer): void => {
    const trimmed = lineBuf.toString('utf8').trim();
    if (trimmed.length === 0) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      onMessage(parsed);
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  return (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let offset = 0;

    while (offset < buf.length) {
      const nlIndex = buf.indexOf(0x0a, offset);

      if (nlIndex === -1) {
        const remaining = buf.subarray(offset);
        if (!discardingUntilNewline) {
          if (pendingBytes + remaining.length > maxLineBytes) {
            resetPending();
            discardingUntilNewline = true;
            onError(new FrameTooLargeError(maxLineBytes));
          } else if (remaining.length > 0) {
            pendingChunks.push(Buffer.from(remaining));
            pendingBytes += remaining.length;
          }
        }
        break;
      }

      if (discardingUntilNewline) {
        discardingUntilNewline = false;
        resetPending();
        offset = nlIndex + 1;
        continue;
      }

      const segment = buf.subarray(offset, nlIndex);
      if (pendingBytes + segment.length > maxLineBytes) {
        resetPending();
        onError(new FrameTooLargeError(maxLineBytes));
        offset = nlIndex + 1;
        continue;
      }

      const lineBuf =
        pendingChunks.length === 0
          ? segment
          : Buffer.concat([...pendingChunks, segment], pendingBytes + segment.length);
      resetPending();
      offset = nlIndex + 1;

      emitLine(lineBuf);
    }
  };
}
