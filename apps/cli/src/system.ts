import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const SYSTEMD_UNIT = 'tilde-agentd.service';
const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const KILL_GRACE_MS = 250;

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SystemdUserProbe {
  available: boolean;
  unitInstalled: boolean;
  unitActive: boolean;
  unitEnabled: boolean;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return false;
    }
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves `name` to an executable file on `env.PATH` (or validates an explicit path).
 */
export async function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!name) {
    return undefined;
  }
  if (name.includes('/')) {
    return (await isExecutableFile(name)) ? name : undefined;
  }
  const pathEnv = env.PATH;
  if (!pathEnv) {
    return undefined;
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, name);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Spawns `file` with `args` and collects stdout/stderr. Never throws on non-zero exit codes.
 */
export function runCommand(
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CommandResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  return new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(file, args, {
      env: options?.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
    };

    const finish = (code: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Process may already have exited.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process may already have exited.
          }
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, timeoutMs);
      timeoutTimer.unref();
    }

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });

    child.once('exit', (code) => {
      if (!timedOut || settled) {
        return;
      }
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, 20);
      drainTimer.unref();
    });

    child.once('close', (code) => {
      finish(code);
    });
  });
}

export async function safeRunSystemctl(
  systemctlBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<CommandResult> {
  try {
    return await runCommand(systemctlBin, ['--user', ...args], { env, timeoutMs });
  } catch {
    return { code: null, stdout: '', stderr: '' };
  }
}

/**
 * Probes `systemctl --user` availability and the state of `tilde-agentd.service`.
 */
export async function probeSystemdUser(
  env: NodeJS.ProcessEnv = process.env,
  options?: { timeoutMs?: number; unit?: string },
): Promise<SystemdUserProbe> {
  const systemctl = await findExecutable('systemctl', env);
  if (!systemctl) {
    return {
      available: false,
      unitInstalled: false,
      unitActive: false,
      unitEnabled: false,
    };
  }

  const unit = options?.unit ?? SYSTEMD_UNIT;
  const [showEnv, catRes, isActiveRes, isEnabledRes] = await Promise.all([
    safeRunSystemctl(systemctl, ['show-environment'], env, options?.timeoutMs),
    safeRunSystemctl(systemctl, ['cat', unit], env, options?.timeoutMs),
    safeRunSystemctl(systemctl, ['is-active', unit], env, options?.timeoutMs),
    safeRunSystemctl(systemctl, ['is-enabled', unit], env, options?.timeoutMs),
  ]);

  return {
    available: showEnv.code === 0,
    unitInstalled: catRes.code === 0,
    unitActive: isActiveRes.code === 0 && isActiveRes.stdout.trim() === 'active',
    unitEnabled: isEnabledRes.code === 0 && isEnabledRes.stdout.trim() === 'enabled',
  };
}
