import fs from 'node:fs/promises';
import path from 'node:path';

export interface ReadFileSliceOptions {
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
}

export interface ReadFileSliceResult {
  content: string;
  totalLines: number;
  truncated: boolean;
}

export interface ListDirectoryOptions {
  maxEntries?: number;
}

export interface DirectoryEntry {
  name: string;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Reads a 1-based inclusive line slice of a UTF-8 file, optionally capped at maxBytes.
 */
export async function readFileSlice(
  filePath: string,
  options?: ReadFileSliceOptions,
): Promise<ReadFileSliceResult> {
  const startLine = options?.startLine ?? 1;
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new RangeError(`startLine must be a positive integer, got ${String(startLine)}`);
  }

  if (options?.endLine !== undefined && (!Number.isInteger(options.endLine) || options.endLine < 1)) {
    throw new RangeError(`endLine must be a positive integer, got ${String(options.endLine)}`);
  }

  if (options?.maxBytes !== undefined && (!Number.isInteger(options.maxBytes) || options.maxBytes < 0)) {
    throw new RangeError(`maxBytes must be a non-negative integer, got ${String(options.maxBytes)}`);
  }

  const raw = await fs.readFile(filePath, 'utf8');
  if (raw.length === 0) {
    return { content: '', totalLines: 0, truncated: false };
  }

  const lines = raw.split(/\r?\n/);
  if (raw.endsWith('\n')) {
    lines.pop();
  }

  const totalLines = lines.length;
  const endLine = options?.endLine ?? totalLines;

  if (startLine > totalLines || endLine < startLine) {
    return { content: '', totalLines, truncated: false };
  }

  let content = lines.slice(startLine - 1, endLine).join('\n');
  let truncated = false;

  if (options?.maxBytes !== undefined && Buffer.byteLength(content, 'utf8') > options.maxBytes) {
    content = truncateUtf8ToBytes(content, options.maxBytes);
    truncated = true;
  }

  return { content, totalLines, truncated };
}

/**
 * Writes full UTF-8 content to a file, creating parent directories as needed.
 */
export async function writeFileFull(
  filePath: string,
  content: string,
): Promise<{ bytesWritten: number }> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return { bytesWritten: Buffer.byteLength(content, 'utf8') };
}

/**
 * Applies an exact single-occurrence text replacement to a file.
 * Rejects empty, missing, or ambiguous (multiple-match) oldText.
 */
export async function editFilePatch(
  filePath: string,
  oldText: string,
  newText: string,
): Promise<{ replacements: number }> {
  if (oldText.length === 0) {
    throw new Error('oldText must not be empty');
  }

  const content = await fs.readFile(filePath, 'utf8');
  const firstIdx = content.indexOf(oldText);
  if (firstIdx === -1) {
    throw new Error(`oldText not found in ${filePath}`);
  }

  const secondIdx = content.indexOf(oldText, firstIdx + oldText.length);
  if (secondIdx !== -1) {
    throw new Error(`oldText is ambiguous in ${filePath}: found multiple occurrences`);
  }

  const updated =
    content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length);
  await fs.writeFile(filePath, updated, 'utf8');
  return { replacements: 1 };
}

/**
 * Lists directory entries sorted by name with file kind and byte size.
 */
export async function listDirectory(
  dirPath: string,
  options?: ListDirectoryOptions,
): Promise<DirectoryEntry[]> {
  if (
    options?.maxEntries !== undefined &&
    (!Number.isInteger(options.maxEntries) || options.maxEntries < 0)
  ) {
    throw new RangeError(
      `maxEntries must be a non-negative integer, got ${String(options.maxEntries)}`,
    );
  }

  const dirents = await fs.readdir(dirPath, { withFileTypes: true });
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const limited =
    options?.maxEntries !== undefined ? dirents.slice(0, options.maxEntries) : dirents;

  return await Promise.all(
    limited.map(async (dirent): Promise<DirectoryEntry> => {
      const kind: DirectoryEntry['kind'] = dirent.isSymbolicLink()
        ? 'symlink'
        : dirent.isFile()
          ? 'file'
          : dirent.isDirectory()
            ? 'dir'
            : 'other';

      let size = 0;
      try {
        const stats = await fs.lstat(path.join(dirPath, dirent.name));
        size = stats.size;
      } catch {
        size = 0;
      }

      return { name: dirent.name, kind, size };
    }),
  );
}
