import fs, { readFileSync } from 'node:fs';
import tty from 'node:tty';
import { resolveRuntimePaths, type RuntimePaths } from '@tilde/protocol';
import { ensureDaemon } from './autostart.js';
import { connectDaemon, type DaemonClient } from './client.js';
import { createStyle, detectThemeName, shouldUseColor, type Style } from './format.js';

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall back to static package version if package.json cannot be resolved.
  }
  return '0.2.0-alpha.1';
}

export const CLI_VERSION = readPackageVersion();

export const ExitCode = {
  Ok: 0,
  Error: 1,
  Usage: 2,
  AwaitingUser: 3,
  DaemonUnavailable: 4,
  Interrupted: 130,
} as const;

export interface CliContext {
  env: NodeJS.ProcessEnv;
  paths: RuntimePaths;
  stdin: NodeJS.ReadStream | NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  style: Style;
  errStyle: Style;
  connect(options?: { autostart?: boolean }): Promise<DaemonClient>;
}

export function createCliContext(options?: {
  env?: NodeJS.ProcessEnv;
  paths?: RuntimePaths;
  stdin?: NodeJS.ReadStream | NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  stderr?: NodeJS.WritableStream & { isTTY?: boolean };
  connect?: (options?: { autostart?: boolean }) => Promise<DaemonClient>;
}): CliContext {
  const env = options?.env ?? process.env;
  const paths = options?.paths ?? resolveRuntimePaths(env);
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;
  const theme = detectThemeName(env);

  return {
    env,
    paths,
    stdin,
    stdout,
    stderr,
    style: createStyle({ enabled: shouldUseColor(stdout, env), theme }),
    errStyle: createStyle({ enabled: shouldUseColor(stderr, env), theme }),
    connect:
      options?.connect ??
      (async (connectOptions) => {
        if (connectOptions?.autostart ?? true) {
          await ensureDaemon({ paths, env });
        }
        return await connectDaemon(paths.socketPath);
      }),
  };
}

export function openTty():
  | { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; close(): void }
  | undefined {
  let readFd: number | undefined;
  let writeFd: number | undefined;

  try {
    readFd = fs.openSync('/dev/tty', fs.constants.O_RDONLY);
    writeFd = fs.openSync('/dev/tty', fs.constants.O_WRONLY);

    const input: NodeJS.ReadableStream = tty.isatty(readFd)
      ? new tty.ReadStream(readFd)
      : fs.createReadStream('', { fd: readFd, autoClose: true });
    const output: NodeJS.WritableStream = tty.isatty(writeFd)
      ? new tty.WriteStream(writeFd)
      : fs.createWriteStream('', { fd: writeFd, autoClose: true });

    let closed = false;
    return {
      input,
      output,
      close(): void {
        if (closed) {
          return;
        }
        closed = true;
        if ('destroy' in input && typeof input.destroy === 'function') {
          input.destroy();
        }
        if ('destroy' in output && typeof output.destroy === 'function') {
          output.destroy();
        }
      },
    };
  } catch (err) {
    if (readFd !== undefined) {
      try {
        fs.closeSync(readFd);
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (writeFd !== undefined) {
      try {
        fs.closeSync(writeFd);
      } catch {
        // Ignore cleanup errors.
      }
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENXIO' || code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}
