import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir } from '@tilde/protocol';

export const DEFAULT_MAX_MEMORY_BYTES = 131_072;

export class MemoryTooLargeError extends Error {
  readonly code = 'MEMORY_TOO_LARGE';

  constructor(byteLength: number, maxBytes: number) {
    super(`MEMORY_TOO_LARGE: content size (${byteLength} bytes) exceeds maxBytes (${maxBytes})`);
    this.name = 'MemoryTooLargeError';
  }
}

export interface MemoryStore {
  read(): Promise<string>;
  write(content: string): Promise<void>;
  append(note: string): Promise<string>;
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);

  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function appendNoteContent(current: string, note: string): string {
  if (note.trim().length === 0) {
    return current;
  }
  const trimmedNote = note.replace(/(?:\r?\n)+$/, '');
  if (current.length === 0) {
    return `${trimmedNote}\n`;
  }
  const separator = current.endsWith('\n') ? '' : '\n';
  return `${current}${separator}${trimmedNote}\n`;
}

/**
 * Creates an atomic, user-editable Markdown memory store bounded by `maxBytes`.
 */
export function createMemoryStore(
  memoryPath: string,
  maxBytes: number = DEFAULT_MAX_MEMORY_BYTES,
): MemoryStore {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`maxBytes must be a positive finite number, got ${maxBytes}`);
  }

  let mutationQueue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = mutationQueue.then(task, task);
    mutationQueue = run.catch(() => undefined);
    return run;
  }

  async function readCurrent(): Promise<string> {
    try {
      return await fs.readFile(memoryPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return '';
      }
      throw err;
    }
  }

  async function writeChecked(content: string): Promise<void> {
    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > maxBytes) {
      throw new MemoryTooLargeError(byteLength, maxBytes);
    }
    await writeFileAtomically(memoryPath, content);
  }

  return {
    read: readCurrent,
    write(content: string): Promise<void> {
      return enqueue(() => writeChecked(content));
    },
    append(note: string): Promise<string> {
      return enqueue(async () => {
        const current = await readCurrent();
        const next = appendNoteContent(current, note);
        if (next === current) {
          return current;
        }
        await writeChecked(next);
        return next;
      });
    },
  };
}
