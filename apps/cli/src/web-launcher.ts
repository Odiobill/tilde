import { spawn } from 'node:child_process';
import { findExecutable } from './system.js';

export interface BrowserLaunchResult {
  launched: boolean;
  method: 'app' | 'xdg-open' | 'none';
  browser?: string;
}

export interface OpenWebUrlOptions {
  app: boolean;
  env?: NodeJS.ProcessEnv;
  findExecutableFn?: typeof findExecutable;
  spawnDetachedFn?: (cmd: string, args: string[]) => void;
}

const CHROMIUM_APP_BINARIES = [
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  'brave-browser',
  'brave',
  'microsoft-edge',
  'vivaldi',
] as const;

function hasGraphicalSession(env: NodeJS.ProcessEnv): boolean {
  if (env.SSH_CONNECTION && env.SSH_CONNECTION.trim().length > 0) {
    return false;
  }
  const hasDisplay = Boolean(env.DISPLAY && env.DISPLAY.trim().length > 0);
  const hasWayland = Boolean(env.WAYLAND_DISPLAY && env.WAYLAND_DISPLAY.trim().length > 0);
  return hasDisplay || hasWayland;
}

function createDefaultSpawner(env: NodeJS.ProcessEnv): (cmd: string, args: string[]) => void {
  return (cmd, args) => {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      env,
    });
    child.on('error', () => {
      // Best-effort browser launch; ignore async spawn errors after detaching.
    });
    child.unref();
  };
}

/**
 * Opens a local Tilde web URL in a Chromium-family `--app` window (when `app: true`)
 * or via `xdg-open`. Returns `{ launched: false, method: 'none' }` when headless or over SSH.
 */
export async function openWebUrl(
  url: string,
  options: OpenWebUrlOptions,
): Promise<BrowserLaunchResult> {
  const env = options.env ?? process.env;
  if (!hasGraphicalSession(env)) {
    return { launched: false, method: 'none' };
  }

  const findExec = options.findExecutableFn ?? findExecutable;
  const spawnDetached = options.spawnDetachedFn ?? createDefaultSpawner(env);

  if (options.app) {
    for (const candidate of CHROMIUM_APP_BINARIES) {
      const bin = await findExec(candidate, env);
      if (!bin) {
        continue;
      }
      try {
        spawnDetached(bin, [`--app=${url}`]);
        return { launched: true, method: 'app', browser: candidate };
      } catch {
        // Fall through to next Chromium-family candidate or xdg-open.
      }
    }
  }

  const xdgOpen = await findExec('xdg-open', env);
  if (xdgOpen) {
    try {
      spawnDetached(xdgOpen, [url]);
      return { launched: true, method: 'xdg-open' };
    } catch {
      return { launched: false, method: 'none' };
    }
  }

  return { launched: false, method: 'none' };
}
