import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import type { Style } from './format.js';

export interface PromptIO {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  style: Style;
}

export interface SelectChoice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export interface PromptOptions {
  signal?: AbortSignal;
}

export class PromptCancelledError extends Error {
  readonly code = 'PROMPT_CANCELLED';

  constructor(message = 'Prompt cancelled') {
    super(message);
    this.name = 'PromptCancelledError';
  }
}

interface MaybeTtyInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  readableEnded?: boolean;
  destroyed?: boolean;
}

// Preserves bytes read past the first newline on non-TTY streams (e.g. PassThrough
// pre-filled with multiple lines) so sequential prompts never lose buffered input.
const streamRemainders = new WeakMap<NodeJS.ReadableStream, Buffer>();

function isTtyInput(stream: NodeJS.ReadableStream): stream is MaybeTtyInput {
  return Boolean((stream as MaybeTtyInput).isTTY);
}

function safeWrite(output: NodeJS.WritableStream, text: string): void {
  const writable = output as NodeJS.WritableStream & {
    destroyed?: boolean;
    writableEnded?: boolean;
    writable?: boolean;
  };
  if (writable.destroyed || writable.writableEnded || writable.writable === false) {
    return;
  }
  output.write(text);
}

function formatPromptLabel(question: string): string {
  if (question.length === 0) {
    return '';
  }
  if (/[\s:?]$/.test(question)) {
    return question.endsWith(' ') ? question : `${question} `;
  }
  return `${question}: `;
}

function splitBufferedLine(
  stream: NodeJS.ReadableStream,
  buffer: Buffer,
): { line: string; found: true } | { found: false } {
  const newlineIdx = buffer.indexOf(0x0a);
  if (newlineIdx === -1) {
    return { found: false };
  }

  let lineBuf = buffer.subarray(0, newlineIdx);
  if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
    lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
  }

  const remainder = buffer.subarray(newlineIdx + 1);
  if (remainder.length > 0) {
    streamRemainders.set(stream, Buffer.from(remainder));
  } else {
    streamRemainders.delete(stream);
  }

  return { found: true, line: lineBuf.toString('utf8') };
}

function readLineNonTty(
  io: PromptIO,
  promptText: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(new PromptCancelledError());
  }

  if (promptText.length > 0) {
    safeWrite(io.output, promptText);
  }

  const existing = streamRemainders.get(io.input);
  if (existing && existing.length > 0) {
    const parsed = splitBufferedLine(io.input, existing);
    if (parsed.found) {
      return Promise.resolve(parsed.line);
    }
  }

  const stream = io.input as MaybeTtyInput;
  if (stream.readableEnded || stream.destroyed) {
    if (existing && existing.length > 0) {
      streamRemainders.delete(io.input);
      let lineBuf = existing;
      if (lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }
      return Promise.resolve(lineBuf.toString('utf8'));
    }
    return Promise.reject(new PromptCancelledError('End of input'));
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let buffer: Buffer = existing ? Buffer.from(existing) : Buffer.alloc(0);
    streamRemainders.delete(io.input);

    const cleanup = (): void => {
      io.input.off('data', onData);
      io.input.off('end', onEnd);
      io.input.off('close', onClose);
      io.input.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      stream.pause?.();
    };

    const finishResolve = (line: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(line);
    };

    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string): void => {
      const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
      const parsed = splitBufferedLine(io.input, buffer);
      if (parsed.found) {
        finishResolve(parsed.line);
      }
    };

    const onEnd = (): void => {
      if (buffer.length > 0) {
        let lineBuf = buffer;
        if (lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        finishResolve(lineBuf.toString('utf8'));
        return;
      }
      finishReject(new PromptCancelledError('End of input'));
    };

    const onClose = (): void => {
      if (buffer.length > 0) {
        let lineBuf = buffer;
        if (lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        finishResolve(lineBuf.toString('utf8'));
        return;
      }
      finishReject(new PromptCancelledError('Input closed'));
    };

    const onError = (err: Error): void => {
      finishReject(err);
    };

    const onAbort = (): void => {
      if (buffer.length > 0) {
        streamRemainders.set(io.input, buffer);
      }
      finishReject(new PromptCancelledError());
    };

    io.input.on('data', onData);
    io.input.once('end', onEnd);
    io.input.once('close', onClose);
    io.input.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.resume?.();
  });
}

function readLineTty(
  io: PromptIO,
  promptText: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(new PromptCancelledError());
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const rl = readline.createInterface({
      input: io.input,
      output: io.output,
      terminal: true,
    });

    const cleanup = (): void => {
      rl.off('SIGINT', onSigInt);
      rl.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      rl.close();
      (io.input as MaybeTtyInput).pause?.();
    };

    const finishResolve = (line: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(line);
    };

    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onSigInt = (): void => {
      finishReject(new PromptCancelledError());
    };

    const onClose = (): void => {
      finishReject(new PromptCancelledError('End of input'));
    };

    const onAbort = (): void => {
      finishReject(new PromptCancelledError());
    };

    rl.once('SIGINT', onSigInt);
    rl.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });

    rl.question(promptText, (answer) => {
      finishResolve(answer);
    });
  });
}

function readLine(
  io: PromptIO,
  promptText: string,
  signal?: AbortSignal,
): Promise<string> {
  return isTtyInput(io.input)
    ? readLineTty(io, promptText, signal)
    : readLineNonTty(io, promptText, signal);
}

function readSecretTty(
  io: PromptIO,
  promptText: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(new PromptCancelledError());
  }

  const stream = io.input as MaybeTtyInput;
  if (typeof stream.setRawMode !== 'function') {
    // Never fall back to echoing readline when raw mode is unavailable.
    return readLineNonTty(io, promptText, signal);
  }

  if (promptText.length > 0) {
    safeWrite(io.output, promptText);
  }

  const wasRaw = Boolean(stream.isRaw);
  const decoder = new StringDecoder('utf8');
  stream.setRawMode(true);

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let value = '';

    const cleanup = (writeNewline: boolean): void => {
      io.input.off('data', onData);
      io.input.off('end', onEnd);
      io.input.off('close', onClose);
      io.input.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      try {
        stream.setRawMode?.(wasRaw);
      } catch {
        // Ignore errors if underlying stream closed before restoring raw mode.
      }
      stream.pause?.();
      if (writeNewline) {
        safeWrite(io.output, '\n');
      }
    };

    const finishResolve = (result: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup(true);
      resolve(result);
    };

    const finishReject = (err: Error, writeNewline = true): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup(writeNewline);
      reject(err);
    };

    const handleText = (text: string): void => {
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          finishResolve(value);
          return;
        }
        if (ch === '\x03') {
          finishReject(new PromptCancelledError());
          return;
        }
        if (ch === '\x04') {
          if (value.length === 0) {
            finishReject(new PromptCancelledError('End of input'));
          } else {
            finishResolve(value);
          }
          return;
        }
        if (ch === '\x7f' || ch === '\x08') {
          if (value.length > 0) {
            const chars = [...value];
            chars.pop();
            value = chars.join('');
          }
          continue;
        }
        if (ch === '\x15') {
          value = '';
          continue;
        }
        if (ch >= ' ' || ch === '\t') {
          value += ch;
        }
      }
    };

    const onData = (chunk: Buffer | string): void => {
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
      handleText(text);
    };

    const onEnd = (): void => {
      const tail = decoder.end();
      if (tail.length > 0) {
        handleText(tail);
        if (settled) {
          return;
        }
      }
      if (value.length > 0) {
        finishResolve(value);
        return;
      }
      finishReject(new PromptCancelledError('End of input'));
    };

    const onClose = (): void => {
      if (value.length > 0) {
        finishResolve(value);
        return;
      }
      finishReject(new PromptCancelledError('Input closed'));
    };

    const onError = (err: Error): void => {
      finishReject(err, false);
    };

    const onAbort = (): void => {
      finishReject(new PromptCancelledError());
    };

    io.input.on('data', onData);
    io.input.once('end', onEnd);
    io.input.once('close', onClose);
    io.input.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.resume?.();
  });
}

/**
 * Prompts the user to pick one choice by number. Empty input selects `defaultValue` when provided.
 */
export async function select<T extends string>(
  io: PromptIO,
  question: string,
  choices: Array<SelectChoice<T>>,
  options?: { defaultValue?: T; signal?: AbortSignal },
): Promise<T> {
  if (choices.length === 0) {
    throw new Error('select requires at least one choice');
  }

  const defaultIndex =
    options?.defaultValue !== undefined
      ? choices.findIndex((choice) => choice.value === options.defaultValue)
      : -1;

  safeWrite(io.output, `${io.style.bold(question)}\n`);
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i]!;
    const defaultMark = i === defaultIndex ? ` ${io.style.muted('(default)')}` : '';
    const hint = choice.hint ? ` ${io.style.muted(`— ${choice.hint}`)}` : '';
    safeWrite(
      io.output,
      `  ${io.style.muted(`${i + 1}.`)} ${io.style.ink(choice.label)}${defaultMark}${hint}\n`,
    );
  }

  const defaultHint = defaultIndex >= 0 ? ` (default ${defaultIndex + 1})` : '';
  const promptText = `Choose [1-${choices.length}]${defaultHint}: `;

  while (true) {
    const raw = await readLine(io, promptText, options?.signal);
    const trimmed = raw.trim();
    if (trimmed === '') {
      if (defaultIndex >= 0) {
        return choices[defaultIndex]!.value;
      }
      safeWrite(
        io.output,
        `${io.style.accent(`Please enter a number between 1 and ${choices.length}.`)}\n`,
      );
      continue;
    }

    if (/^[1-9]\d*$/.test(trimmed)) {
      const idx = Number.parseInt(trimmed, 10) - 1;
      if (idx >= 0 && idx < choices.length) {
        return choices[idx]!.value;
      }
    }

    safeWrite(
      io.output,
      `${io.style.accent(`Invalid choice "${trimmed}". Please enter a number between 1 and ${choices.length}.`)}\n`,
    );
  }
}

/**
 * Prompts the user for a yes/no confirmation.
 */
export async function confirm(
  io: PromptIO,
  question: string,
  defaultYes: boolean,
  options?: PromptOptions,
): Promise<boolean> {
  const hint = defaultYes ? '[Y/n]' : '[y/N]';
  const promptText = `${question} ${hint} `;

  while (true) {
    const raw = await readLine(io, promptText, options?.signal);
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === '') {
      return defaultYes;
    }
    if (trimmed === 'y' || trimmed === 'yes') {
      return true;
    }
    if (trimmed === 'n' || trimmed === 'no') {
      return false;
    }
    safeWrite(io.output, `${io.style.accent('Please answer y or n.')}\n`);
  }
}

/**
 * Prompts the user for a single line of text.
 */
export async function input(
  io: PromptIO,
  question: string,
  options?: { defaultValue?: string; signal?: AbortSignal },
): Promise<string> {
  const promptText =
    options?.defaultValue !== undefined
      ? `${question} [${options.defaultValue}]: `
      : formatPromptLabel(question);

  const raw = await readLine(io, promptText, options?.signal);
  const trimmed = raw.trim();
  if (trimmed === '' && options?.defaultValue !== undefined) {
    return options.defaultValue;
  }
  return trimmed;
}

/**
 * Prompts the user for sensitive input without echoing characters to `io.output`.
 */
export async function secret(
  io: PromptIO,
  question: string,
  options?: PromptOptions,
): Promise<string> {
  const promptText = formatPromptLabel(question);
  return isTtyInput(io.input)
    ? readSecretTty(io, promptText, options?.signal)
    : readLineNonTty(io, promptText, options?.signal);
}

/**
 * Returns true only when both input and output are interactive terminals (TTY).
 */
export function hasInteractiveTty(
  inputStream: NodeJS.ReadableStream,
  outputStream: NodeJS.WritableStream & { isTTY?: boolean },
): boolean {
  return isTtyInput(inputStream) && Boolean(outputStream.isTTY);
}

/**
 * Prompts for an explicit interactive host-terminal confirmation; fails closed
 * immediately when either stream is not a TTY.
 */
export async function confirmInteractiveTty(
  io: PromptIO,
  question: string,
  options?: PromptOptions,
): Promise<boolean> {
  if (!hasInteractiveTty(io.input, io.output)) {
    throw new PromptCancelledError('Interactive terminal (TTY) is required for host confirmation');
  }
  return await confirm(io, question, false, options);
}
