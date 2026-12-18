import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 250;

export interface ShellOutputChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface ShellRunOptions {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onOutput?: (chunk: ShellOutputChunk) => void;
}

export interface ShellRunResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Executes a shell command in the user's real environment without an attached TTY
 * or askpass prompt, terminating the entire detached process group on timeout or abort.
 */
export async function runUserShell(options: ShellRunOptions): Promise<ShellRunResult> {
  const startedAt = Date.now();

  if (options.signal?.aborted) {
    return {
      exitCode: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 0,
    };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    SUDO_ASKPASS: '/bin/false',
    GIT_TERMINAL_PROMPT: '0',
  };

  const shellBin = env.SHELL && env.SHELL.trim().length > 0 ? env.SHELL : '/bin/bash';
  const maxOutputBytes = Math.max(0, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;

  return await new Promise<ShellRunResult>((resolve, reject) => {
    const child = spawn(shellBin, ['-c', options.command], {
      cwd: options.cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let terminationStarted = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let escalationTimer: NodeJS.Timeout | undefined;

    const sendGroupSignal = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        // Process group may already have exited (ESRCH)
      }
    };

    const terminateGroup = () => {
      if (terminationStarted) return;
      terminationStarted = true;
      sendGroupSignal('SIGTERM');
      escalationTimer = setTimeout(() => {
        sendGroupSignal('SIGKILL');
      }, KILL_GRACE_MS);
      escalationTimer.unref();
    };

    const onAbort = () => {
      terminateGroup();
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (escalationTimer) clearTimeout(escalationTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const handleData = (
      stream: 'stdout' | 'stderr',
      chunk: Buffer,
      chunks: Buffer[],
      decoder: StringDecoder,
    ) => {
      if (chunk.length === 0) return;
      if (totalBytes >= maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = maxOutputBytes - totalBytes;
      let kept = chunk;
      if (chunk.length > remaining) {
        kept = chunk.subarray(0, remaining);
        truncated = true;
      }
      totalBytes += kept.length;
      chunks.push(kept);
      if (options.onOutput && kept.length > 0) {
        const text = decoder.write(kept);
        if (text.length > 0) {
          options.onOutput({ stream, text });
        }
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      handleData('stdout', chunk, stdoutChunks, stdoutDecoder);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      handleData('stderr', chunk, stderrChunks, stderrDecoder);
    });

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateGroup();
      }, timeoutMs);
      timeoutTimer.unref();
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });

    child.on('close', (exitCode, signal) => {
      cleanup();
      if (options.onOutput) {
        const tailOut = stdoutDecoder.end();
        if (tailOut.length > 0) {
          options.onOutput({ stream: 'stdout', text: tailOut });
        }
        const tailErr = stderrDecoder.end();
        if (tailErr.length > 0) {
          options.onOutput({ stream: 'stderr', text: tailErr });
        }
      }
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}
