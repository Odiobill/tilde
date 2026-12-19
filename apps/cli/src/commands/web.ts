import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isPidAlive } from '@tilde/linux';
import { ensurePrivateDir, type RuntimePaths } from '@tilde/protocol';
import {
  createWebBridgeServer,
  readWebState,
  removeWebState,
  type WebRuntimeState,
} from '@tilde/web';
import type { CliCommand } from '../args.js';
import { ensureDaemon } from '../autostart.js';
import { ExitCode, type CliContext } from '../context.js';
import { openWebUrl, type BrowserLaunchResult, type OpenWebUrlOptions } from '../web-launcher.js';

const LOOPBACK_HOST = '127.0.0.1';
const HEALTH_PROBE_TIMEOUT_MS = 500;
const BOOTSTRAP_TIMEOUT_MS = 3000;
const SHUTDOWN_REQUEST_TIMEOUT_MS = 2000;
const SHUTDOWN_GRACE_MS = 2000;
const DEFAULT_START_TIMEOUT_MS = 8000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 100;
const MAX_HTTP_RESPONSE_BYTES = 64 * 1024;
const LOG_TAIL_LINES = 20;
const MAX_LOG_TAIL_READ_BYTES = 64 * 1024;

export interface RunWebCommandOptions {
  ensureDaemonFn?: typeof ensureDaemon;
  openWebUrlFn?: (url: string, options: OpenWebUrlOptions) => Promise<BrowserLaunchResult>;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
}

interface HttpResponseResult {
  statusCode: number;
  body: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bridgeBaseUrl(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}`;
}

/**
 * Resolves the `tilde-web` server entrypoint from `TILDE_WEB_ENTRY` or `@tilde/web`.
 */
export function resolveWebBridgeEntry(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.TILDE_WEB_ENTRY;
  if (override && override.trim().length > 0) {
    return override;
  }
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('@tilde/web/package.json');
  return path.join(path.dirname(pkgPath), 'dist', 'server', 'main.js');
}

async function isWebPidAlive(pid: number): Promise<boolean> {
  if (pid === process.pid) {
    return true;
  }
  return await isPidAlive(pid);
}

function loopbackHttpRequest(options: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  timeoutMs: number;
}): Promise<HttpResponseResult> {
  return new Promise<HttpResponseResult>((resolve, reject) => {
    let settled = false;
    const finishResolve = (result: HttpResponseResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    const finishReject = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    const req = http.request(
      {
        hostname: LOOPBACK_HOST,
        port: options.port,
        path: options.path,
        method: options.method,
        agent: false,
        timeout: options.timeoutMs,
        headers: {
          Host: `${LOOPBACK_HOST}:${options.port}`,
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
            res.destroy();
            finishReject(new Error('HTTP response exceeded maximum size'));
            return;
          }
          chunks.push(buf);
        });
        res.once('error', finishReject);
        res.once('end', () => {
          finishResolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks, totalBytes).toString('utf8'),
          });
        });
      },
    );

    req.once('timeout', () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs} ms`));
    });
    req.once('error', finishReject);
    req.end();
  });
}

async function probeWebStatus(
  port: number,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const res = await loopbackHttpRequest({
      port,
      method: 'GET',
      path: '/api/auth/status',
      timeoutMs,
    });
    if (res.statusCode !== 200) {
      return false;
    }
    const parsed = JSON.parse(res.body) as unknown;
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).authenticated === 'boolean'
    );
  } catch {
    return false;
  }
}

async function mintBootstrapUrl(
  port: number,
  adminSecret: string,
  timeoutMs: number = BOOTSTRAP_TIMEOUT_MS,
): Promise<string> {
  const res = await loopbackHttpRequest({
    port,
    method: 'POST',
    path: '/api/internal/bootstrap',
    timeoutMs,
    headers: {
      Authorization: `Bearer ${adminSecret}`,
    },
  });
  if (res.statusCode !== 200) {
    throw new Error(`Failed to mint web bootstrap URL (HTTP ${res.statusCode})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new Error('Invalid JSON response from web bridge bootstrap endpoint');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>).url !== 'string' ||
    ((parsed as Record<string, unknown>).url as string).length === 0
  ) {
    throw new Error('Web bridge bootstrap response did not include a valid URL');
  }
  return (parsed as { url: string }).url;
}

async function requestShutdown(
  port: number,
  adminSecret: string,
  timeoutMs: number = SHUTDOWN_REQUEST_TIMEOUT_MS,
): Promise<'accepted' | 'reset' | 'failed'> {
  try {
    const res = await loopbackHttpRequest({
      port,
      method: 'POST',
      path: '/api/internal/shutdown',
      timeoutMs,
      headers: {
        Authorization: `Bearer ${adminSecret}`,
      },
    });
    return res.statusCode === 200 ? 'accepted' : 'failed';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ECONNRESET' || code === 'EPIPE') {
      return 'reset';
    }
    return 'failed';
  }
}

function sendSigterm(pid: number): void {
  if (pid === process.pid) {
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw err;
    }
  }
}

async function readLogTail(logPath: string, maxLines: number = LOG_TAIL_LINES): Promise<string> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(logPath, 'r');
    const stat = await handle.stat();
    if (stat.size <= 0) {
      return '';
    }
    const readSize = Math.min(stat.size, MAX_LOG_TAIL_READ_BYTES);
    const startOffset = stat.size - readSize;
    const buffer = Buffer.alloc(readSize);
    let offset = 0;
    while (offset < readSize) {
      const { bytesRead } = await handle.read(buffer, offset, readSize - offset, startOffset + offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const raw = buffer.subarray(0, offset).toString('utf8').replace(/(?:\r?\n)+$/, '');
    if (raw.length === 0) {
      return '';
    }
    return raw.split(/\r?\n/).slice(-maxLines).join('\n');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function buildStartFailureError(logPath: string, headline: string): Promise<Error> {
  const tail = await readLogTail(logPath, LOG_TAIL_LINES);
  return new Error(tail.length > 0 ? `${headline}\n${tail}` : headline);
}

async function spawnDetachedWebBridge(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv,
  port?: number,
): Promise<{
  child: ChildProcess;
  getFailure: () => { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;
  cleanup: () => void;
}> {
  await ensurePrivateDir(paths.dataDir);
  const entry = resolveWebBridgeEntry(env);
  const logPath = path.join(paths.dataDir, 'web.log');
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    (fsConstants.O_NOFOLLOW ?? 0);

  const logHandle = await fs.open(logPath, openFlags, 0o600);
  let child: ChildProcess;
  try {
    await logHandle.chmod(0o600);
    const args = port !== undefined ? [entry, '--port', String(port)] : [entry];
    child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      env,
    });
  } finally {
    await logHandle.close().catch(() => undefined);
  }

  let failure: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (code !== 0 || signal !== null) {
      failure = { code, signal };
    }
  };
  const onError = (error: Error): void => {
    failure = { code: null, signal: null, error };
  };

  child.once('exit', onExit);
  child.once('error', onError);
  child.unref();

  return {
    child,
    getFailure: () => failure,
    cleanup: () => {
      child.off('exit', onExit);
      child.off('error', onError);
    },
  };
}

async function startDetachedAndWait(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv,
  port: number | undefined,
  timeoutMs: number,
): Promise<WebRuntimeState> {
  const deadline = Date.now() + timeoutMs;
  const logPath = path.join(paths.dataDir, 'web.log');
  const spawned = await spawnDetachedWebBridge(paths, env, port);

  try {
    while (true) {
      const state = await readWebState(paths);
      if (state && (await isWebPidAlive(state.pid))) {
        const remaining = deadline - Date.now();
        const probeTimeout = Math.min(HEALTH_PROBE_TIMEOUT_MS, Math.max(50, remaining));
        if (await probeWebStatus(state.port, probeTimeout)) {
          return state;
        }
      }

      const failure = spawned.getFailure();
      if (failure !== undefined) {
        const headline = failure.error
          ? `Failed to spawn tilde-web: ${failure.error.message}`
          : `tilde-web exited before becoming ready (code ${failure.code ?? 'null'}, signal ${failure.signal ?? 'none'})`;
        throw await buildStartFailureError(logPath, headline);
      }

      if (Date.now() >= deadline) {
        throw await buildStartFailureError(
          logPath,
          `Timed out waiting for tilde-web to start (${timeoutMs} ms)`,
        );
      }

      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
  } finally {
    spawned.cleanup();
  }
}

async function inspectExistingBridge(
  paths: RuntimePaths,
  cleanUnreachable: boolean,
): Promise<WebRuntimeState | undefined> {
  const state = await readWebState(paths);
  if (!state) {
    return undefined;
  }

  const alive = await isWebPidAlive(state.pid);
  if (!alive) {
    await removeWebState(paths, state.pid);
    return undefined;
  }

  const reachable = await probeWebStatus(state.port);
  if (!reachable) {
    if (cleanUnreachable) {
      await removeWebState(paths, state.pid);
    }
    return undefined;
  }

  return state;
}

function writeOpenOutput(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'web' }>,
  details: {
    pid: number;
    url: string;
    bootstrapUrl: string;
    reused: boolean;
    launchResult: BrowserLaunchResult;
  },
): void {
  if (cmd.json) {
    ctx.stdout.write(
      `${JSON.stringify(
        {
          running: true,
          pid: details.pid,
          url: details.url,
          bootstrapUrl: details.bootstrapUrl,
          reused: details.reused,
          launched: details.launchResult.launched,
          method: details.launchResult.method,
          ...(details.launchResult.browser !== undefined
            ? { browser: details.launchResult.browser }
            : {}),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const verb = details.reused ? 'reused' : 'started';
  ctx.stdout.write(`tilde-web ${verb} on ${details.url} (pid ${details.pid})\n`);
  if (cmd.noOpen || cmd.foreground || !details.launchResult.launched) {
    ctx.stdout.write(`${details.bootstrapUrl}\n`);
  } else {
    const target =
      details.launchResult.method === 'app' && details.launchResult.browser
        ? details.launchResult.browser
        : 'default browser';
    ctx.stdout.write(`Opened in ${target}\n`);
  }
}

async function runStatus(ctx: CliContext, json: boolean): Promise<number> {
  const state = await inspectExistingBridge(ctx.paths, false);
  if (!state) {
    if (json) {
      ctx.stdout.write(`${JSON.stringify({ running: false }, null, 2)}\n`);
    } else {
      ctx.stdout.write(`${ctx.style.muted('tilde-web is not running')}\n`);
    }
    return ExitCode.Error;
  }

  const url = bridgeBaseUrl(state.port);
  if (json) {
    ctx.stdout.write(`${JSON.stringify({ running: true, pid: state.pid, url }, null, 2)}\n`);
  } else {
    ctx.stdout.write(
      `${ctx.style.bold('tilde-web')} · ${ctx.style.sage('running')} · pid ${state.pid}\n`,
    );
    ctx.stdout.write(`${ctx.style.muted('url:')} ${url}\n`);
  }
  return ExitCode.Ok;
}

async function runStop(ctx: CliContext, timeoutMs: number): Promise<number> {
  const state = await readWebState(ctx.paths);
  if (!state) {
    ctx.stdout.write('tilde-web is not running\n');
    return ExitCode.Ok;
  }

  const alive = await isWebPidAlive(state.pid);
  if (!alive) {
    await removeWebState(ctx.paths, state.pid);
    ctx.stdout.write('tilde-web is not running\n');
    return ExitCode.Ok;
  }

  const shutdownResult = await requestShutdown(
    state.port,
    state.adminSecret,
    Math.min(SHUTDOWN_REQUEST_TIMEOUT_MS, timeoutMs),
  );
  let sentTerm = false;
  if (shutdownResult === 'failed' && state.pid !== process.pid) {
    sendSigterm(state.pid);
    sentTerm = true;
  }

  const deadline = Date.now() + timeoutMs;
  const graceDeadline = Math.min(deadline, Date.now() + SHUTDOWN_GRACE_MS);

  while (true) {
    const stillRunning =
      state.pid === process.pid
        ? await probeWebStatus(state.port, Math.min(200, Math.max(50, deadline - Date.now())))
        : await isPidAlive(state.pid);

    if (!stillRunning) {
      await removeWebState(ctx.paths, state.pid);
      ctx.stdout.write('tilde-web stopped\n');
      return ExitCode.Ok;
    }

    if (!sentTerm && state.pid !== process.pid && Date.now() >= graceDeadline) {
      sendSigterm(state.pid);
      sentTerm = true;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for tilde-web (pid ${state.pid}) to stop after ${timeoutMs} ms`,
      );
    }

    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  }
}

async function runForeground(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'web' }>,
  openWebUrlFn: (url: string, options: OpenWebUrlOptions) => Promise<BrowserLaunchResult>,
): Promise<number> {
  const server = createWebBridgeServer({
    paths: ctx.paths,
    port: cmd.port ?? 0,
    env: ctx.env,
  });

  let resolveSignal: (() => void) | undefined;
  let signaled = false;
  const signalPromise = new Promise<void>((resolve) => {
    resolveSignal = resolve;
  });

  const onSignal = (): void => {
    if (signaled) {
      return;
    }
    signaled = true;
    resolveSignal?.();
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    await server.start();
    const bootstrapUrl = server.mintBootstrapUrl();
    const launchResult = cmd.noOpen
      ? { launched: false, method: 'none' as const }
      : await openWebUrlFn(bootstrapUrl, { app: cmd.app, env: ctx.env });

    writeOpenOutput(ctx, cmd, {
      pid: process.pid,
      url: server.url,
      bootstrapUrl,
      reused: false,
      launchResult,
    });

    if (!signaled) {
      await signalPromise;
    }
    return ExitCode.Ok;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await server.stop().catch(() => undefined);
  }
}

/**
 * Runs `tilde web [open|start|stop|status] [--app] [--foreground] [--no-open] [--port <n>] [--json]`.
 */
export async function runWebCommand(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'web' }>,
  options?: RunWebCommandOptions,
): Promise<number> {
  const ensureDaemonFn = options?.ensureDaemonFn ?? ensureDaemon;
  const openWebUrlFn = options?.openWebUrlFn ?? openWebUrl;
  const startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const stopTimeoutMs = options?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  if (cmd.action === 'status') {
    return await runStatus(ctx, cmd.json);
  }
  if (cmd.action === 'stop') {
    return await runStop(ctx, stopTimeoutMs);
  }

  await ensureDaemonFn({ paths: ctx.paths, env: ctx.env });

  const existing = await inspectExistingBridge(ctx.paths, true);
  if (existing) {
    if (cmd.port !== undefined && cmd.port !== existing.port) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} tilde web is already running on ${LOOPBACK_HOST}:${existing.port}; stop it first to bind port ${cmd.port}\n`,
      );
      return ExitCode.Error;
    }
    if (cmd.foreground) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} tilde web is already running on ${LOOPBACK_HOST}:${existing.port} (pid ${existing.pid})\n`,
      );
      return ExitCode.Error;
    }

    const bootstrapUrl = await mintBootstrapUrl(existing.port, existing.adminSecret);
    const launchResult = cmd.noOpen
      ? { launched: false, method: 'none' as const }
      : await openWebUrlFn(bootstrapUrl, { app: cmd.app, env: ctx.env });

    writeOpenOutput(ctx, cmd, {
      pid: existing.pid,
      url: bridgeBaseUrl(existing.port),
      bootstrapUrl,
      reused: true,
      launchResult,
    });
    return ExitCode.Ok;
  }

  if (cmd.foreground) {
    return await runForeground(ctx, cmd, openWebUrlFn);
  }

  const state = await startDetachedAndWait(ctx.paths, ctx.env, cmd.port, startTimeoutMs);
  const bootstrapUrl = await mintBootstrapUrl(state.port, state.adminSecret);
  const launchResult = cmd.noOpen
    ? { launched: false, method: 'none' as const }
    : await openWebUrlFn(bootstrapUrl, { app: cmd.app, env: ctx.env });

  writeOpenOutput(ctx, cmd, {
    pid: state.pid,
    url: bridgeBaseUrl(state.port),
    bootstrapUrl,
    reused: false,
    launchResult,
  });
  return ExitCode.Ok;
}
