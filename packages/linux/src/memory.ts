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

export class MemoryDiskChangedError extends Error {
  readonly code = 'MEMORY_DISK_CHANGED';
  readonly actualContent: string;
  readonly actualSha256: string;
  readonly expectedSha256: string;

  constructor(actualContent: string, actualSha256: string, expectedSha256: string) {
    super('MEMORY_DISK_CHANGED: memory.md changed on disk before atomic replacement');
    this.name = 'MemoryDiskChangedError';
    this.actualContent = actualContent;
    this.actualSha256 = actualSha256;
    this.expectedSha256 = expectedSha256;
  }
}

export interface MemoryDiskSnapshot {
  content: string;
  sha256: string;
  byteLength: number;
  exists: boolean;
}

export interface WriteAtomicCheckedOptions {
  /** If provided, the on-disk SHA-256 is re-verified immediately before atomic rename. */
  expectedSha256?: string;
  /** Test-only hook invoked after staging the temp file and immediately before re-checking disk hash. */
  onBeforeHashRecheck?: () => void | Promise<void>;
  /** Test-only hook invoked after disk hash re-check and immediately before atomic rename. */
  onBeforeRename?: () => void | Promise<void>;
}

export interface MemoryStore {
  readonly path: string;
  readonly maxBytes: number;
  read(): Promise<string>;
  readSnapshot(): Promise<MemoryDiskSnapshot>;
  write(content: string): Promise<void>;
  /**
   * Atomically writes `content` to `memory.md` via a private `0600` temp file, fsync,
   * disk-hash re-verification, and `rename(2)`.
   *
   * External-editor race limit: POSIX `rename(2)` does not provide compare-and-swap against
   * unsynchronized external editors (`vim`, `nano`, shell redirects). Re-checking the disk
   * SHA-256 after staging narrows the race window to the single `rename(2)` syscall. Any
   * external edit landing before the re-check fails closed with `MemoryDiskChangedError`
   * without overwriting disk; any edit racing past `rename(2)` is observed as an `external`
   * revision on the next journal operation.
   */
  writeAtomicChecked(
    content: string,
    options?: WriteAtomicCheckedOptions,
  ): Promise<{ sha256: string; byteLength: number }>;
  append(note: string): Promise<string>;
}

export function hashMemoryContent(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

async function fsyncDirBestEffort(dirPath: string): Promise<void> {
  let handle;
  try {
    handle = await fs.open(dirPath, 'r');
    await handle.sync();
  } catch {
    // Ignore on filesystems that do not support directory fsync.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function appendNoteContent(current: string, note: string): string {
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

  async function readSnapshotInternal(): Promise<MemoryDiskSnapshot> {
    try {
      const content = await fs.readFile(memoryPath, 'utf8');
      return {
        content,
        sha256: hashMemoryContent(content),
        byteLength: Buffer.byteLength(content, 'utf8'),
        exists: true,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          content: '',
          sha256: hashMemoryContent(''),
          byteLength: 0,
          exists: false,
        };
      }
      throw err;
    }
  }

  async function readCurrent(): Promise<string> {
    return (await readSnapshotInternal()).content;
  }

  async function writeAtomicInternal(
    content: string,
    options?: WriteAtomicCheckedOptions,
  ): Promise<{ sha256: string; byteLength: number }> {
    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > maxBytes) {
      throw new MemoryTooLargeError(byteLength, maxBytes);
    }

    const dir = path.dirname(memoryPath);
    await ensurePrivateDir(dir);

    const tmpPath = path.join(
      dir,
      `.${path.basename(memoryPath)}.tmp-${process.pid}-${crypto.randomUUID()}`,
    );
    try {
      const handle = await fs.open(tmpPath, 'wx', 0o600);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }

      if (options?.onBeforeHashRecheck) {
        await options.onBeforeHashRecheck();
      }

      if (options?.expectedSha256 !== undefined) {
        const current = await readSnapshotInternal();
        if (current.sha256 !== options.expectedSha256) {
          throw new MemoryDiskChangedError(
            current.content,
            current.sha256,
            options.expectedSha256,
          );
        }
      }

      if (options?.onBeforeRename) {
        await options.onBeforeRename();
      }

      await fs.rename(tmpPath, memoryPath);
      await fsyncDirBestEffort(dir);

      return {
        sha256: hashMemoryContent(content),
        byteLength,
      };
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  return {
    path: memoryPath,
    maxBytes,
    read: readCurrent,
    readSnapshot: readSnapshotInternal,
    async write(content: string): Promise<void> {
      await enqueue(() => writeAtomicInternal(content));
    },
    writeAtomicChecked(
      content: string,
      options?: WriteAtomicCheckedOptions,
    ): Promise<{ sha256: string; byteLength: number }> {
      return enqueue(() => writeAtomicInternal(content, options));
    },
    append(note: string): Promise<string> {
      return enqueue(async () => {
        const current = await readCurrent();
        const next = appendNoteContent(current, note);
        if (next === current) {
          return current;
        }
        await writeAtomicInternal(next);
        return next;
      });
    },
  };
}
