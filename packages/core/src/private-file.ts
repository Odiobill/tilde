import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir } from '@tilde/protocol';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Atomically writes `content` to `filePath` with `mode` (default `0o600`)
 * inside a `0o700`-verified parent directory.
 */
export async function writePrivateFileAtomically(
  filePath: string,
  content: string,
  mode: number = 0o600,
): Promise<void> {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    const handle = await fs.open(tmpPath, 'wx', mode);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}
