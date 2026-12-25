import fs from 'node:fs/promises';
import type { RuntimePaths, TildeConfig } from '@tilde/protocol';
import { isPlainObject, writePrivateFileAtomically } from './private-file.js';

const FORBIDDEN_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class InvalidConfigFileError extends Error {
  readonly code = 'INVALID_CONFIG_FILE';

  constructor(configPath: string) {
    super(`INVALID_CONFIG_FILE: invalid JSON or non-object config at ${configPath}`);
    this.name = 'InvalidConfigFileError';
  }
}

export interface ConfigStore {
  load(): Promise<TildeConfig>;
  update(patch: Partial<TildeConfig>): Promise<TildeConfig>;
  onChange?(listener: (config: TildeConfig) => void): () => void;
}

/**
 * Creates an atomic, `0600` XDG `config.json` store backed by `paths.configPath`.
 */
export function createConfigStore(paths: RuntimePaths): ConfigStore {
  let mutationQueue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<(config: TildeConfig) => void>();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = mutationQueue.then(task, task);
    mutationQueue = run.catch(() => undefined);
    return run;
  }

  async function readCurrent(): Promise<TildeConfig> {
    let raw: string;
    try {
      raw = await fs.readFile(paths.configPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {};
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new InvalidConfigFileError(paths.configPath);
    }

    if (!isPlainObject(parsed)) {
      throw new InvalidConfigFileError(paths.configPath);
    }

    return structuredClone(parsed) as TildeConfig;
  }

  return {
    load: readCurrent,
    update(patch: Partial<TildeConfig>): Promise<TildeConfig> {
      return enqueue(async () => {
        const current = await readCurrent();
        const merged: Record<string, unknown> = { ...current };

        for (const [key, value] of Object.entries(patch)) {
          if (FORBIDDEN_PATCH_KEYS.has(key)) {
            continue;
          }
          if (value === undefined) {
            delete merged[key];
          } else {
            merged[key] = value;
          }
        }

        const serialized = `${JSON.stringify(merged, null, 2)}\n`;
        await writePrivateFileAtomically(paths.configPath, serialized, 0o600);
        const snapshot = structuredClone(merged) as TildeConfig;
        for (const listener of listeners) {
          try {
            listener(structuredClone(snapshot));
          } catch {
            // Isolate listener errors.
          }
        }
        return snapshot;
      });
    },
    onChange(listener: (config: TildeConfig) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
