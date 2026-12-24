import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isPidAlive } from '@tilde/linux';
import { assertAvailable, ensurePrivateDir, type RuntimePaths } from '@tilde/protocol';
import {
  clearWebRestorePendingFile,
  createWebBridgeServer,
  hasWebRestorePending,
  resolveWebPolicy,
  type WebPolicy,
  withStoppedWebStore,
  WebBusyError,
  readWebState,
  removeWebState,
  type WebRuntimeState,
} from '@tilde/web';
import { manageWebService, probeWebService, SERVICE_HINT, webServiceOwns } from '../web-service.js';
import type { CliCommand } from '../args.js';
import { ensureDaemon, probeHealth } from '../autostart.js';
import { ExitCode, type CliContext } from '../context.js';

const LOOPBACK_HOST = '127.0.0.1';
const HEALTH_PROBE_TIMEOUT_MS = 500;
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

async function probeWebHealth(
  port: number,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const res = await loopbackHttpRequest({
      port,
      method: 'GET',
      path: '/api/health',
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
      (parsed as Record<string, unknown>).ok === true
    );
  } catch {
    return false;
  }
}

export async function issueWebCode(paths: RuntimePaths, purpose: 'claim' | 'reset'): Promise<string> {
  try {
    return await withStoppedWebStore(paths, store => store.issueCode(purpose));
  } catch (error) {
    if (!(error instanceof WebBusyError)) throw error;
  }
  const state = await readWebState(paths);
  if (!state?.controlPort || !await isWebPidAlive(state.pid)) {
    throw new Error('Web gateway busy or unavailable');
  }
  const result = await loopbackHttpRequest({
    port: state.controlPort,
    method: 'POST',
    path: purpose === 'claim' ? '/api/internal/setup-code' : '/api/internal/reset-password',
    headers: { Authorization: `Bearer ${state.adminSecret}` },
    timeoutMs: SHUTDOWN_REQUEST_TIMEOUT_MS,
  });
  if (result.statusCode === 200) {
    try {
      const { code } = JSON.parse(result.body);
      if (typeof code === 'string' && /^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/.test(code)) return code;
    } catch { /* Never include control responses in diagnostics. */ }
  }
  throw new Error('Cannot issue code for current owner state');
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
  policy: WebPolicy,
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
    args.push('--expected-policy', JSON.stringify(policy));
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
  policy: WebPolicy,
  port: number | undefined,
  timeoutMs: number,
): Promise<WebRuntimeState> {
  const deadline = Date.now() + timeoutMs;
  const logPath = path.join(paths.dataDir, 'web.log');
  const spawned = await spawnDetachedWebBridge(paths, env, policy, port);

  try {
    while (true) {
      const state = await readWebState(paths);
      if (state && state.pid === spawned.child.pid && (await isWebPidAlive(state.pid))) {
        const remaining = deadline - Date.now();
        const probeTimeout = Math.min(HEALTH_PROBE_TIMEOUT_MS, Math.max(50, remaining));
        if (await probeWebHealth(state.controlPort ?? state.port, probeTimeout)) {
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

export async function inspectExistingBridge(
  paths: RuntimePaths,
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

  const reachable = await probeWebHealth(state.controlPort ?? state.port);
  if (!reachable) {
    // Startup checks for a live legacy listener under the web lock.
    return undefined;
  }

  return state;
}

function writeStartOutput(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'web' }>,
  details: {
    pid: number;
    url: string;
    started: boolean;
  },
): void {
  if (cmd.json) {
    ctx.stdout.write(
      `${JSON.stringify(
        {
          running: true,
          pid: details.pid,
          url: details.url,
          started: details.started,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  ctx.stdout.write(`${details.url}\n`);
}

async function runStatus(ctx: CliContext, json: boolean): Promise<number> {
  const state = await inspectExistingBridge(ctx.paths);
  const service = await probeWebService(ctx.env);
  const metadata = service.available && service.installed ? { service } : {};
  if (!json && service.available && service.installed) {
    ctx.stdout.write(`tilde-web.service ${service.enabled ? 'enabled' : 'disabled'}, ${service.active ? 'active' : 'inactive'}\n`);
  }
  if (!state) {
    if (json) {
      ctx.stdout.write(`${JSON.stringify({ running: false, ...metadata }, null, 2)}\n`);
    } else {
      ctx.stdout.write(`${ctx.style.muted('tilde-web is not running')}\n`);
    }
    return ExitCode.Error;
  }

  if (state.mode === 'direct') ctx.stderr.write(HTTP_WARNING);
  const url = state.url ?? bridgeBaseUrl(state.port);
  if (json) {
    ctx.stdout.write(`${JSON.stringify({ running: true, pid: state.pid, url, ...metadata }, null, 2)}\n`);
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
    state.controlPort ?? state.port,
    state.adminSecret,
    Math.min(SHUTDOWN_REQUEST_TIMEOUT_MS, timeoutMs),
  );
  let sentTerm = false;
  if (shutdownResult === 'failed' && state.mode) {
    throw new Error('Authenticated web shutdown failed');
  }
  if (shutdownResult === 'failed' && state.pid !== process.pid) {
    sendSigterm(state.pid);
    sentTerm = true;
  }

  const deadline = Date.now() + timeoutMs;
  const graceDeadline = Math.min(deadline, Date.now() + SHUTDOWN_GRACE_MS);

  while (true) {
    const stillRunning =
      state.pid === process.pid
        ? await probeWebHealth(state.controlPort ?? state.port, Math.min(200, Math.max(50, deadline - Date.now())))
        : await isPidAlive(state.pid);

    if (!stillRunning) {
      await removeWebState(ctx.paths, state.pid);
      ctx.stdout.write('tilde-web stopped\n');
      return ExitCode.Ok;
    }

    if (!state.mode && !sentTerm && state.pid !== process.pid && Date.now() >= graceDeadline) {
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

const HTTP_WARNING = 'This connection is unencrypted. Anyone able to intercept traffic can read passwords, API keys, chats and session tokens or change commands. Use a unique Tilde password. Prefer HTTPS or an encrypted VPN.\n';

type WebCommand = Extract<CliCommand, { kind: 'web' }>;
export interface WebStart {
  policy: WebPolicy;
  code?: string;
  pending?: 'setup-code' | 'reset-password';
}

function interactive(ctx: CliContext): boolean {
  return 'isTTY' in ctx.stdin && !!ctx.stdin.isTTY && !!ctx.stdout.isTTY && !!ctx.stderr.isTTY;
}

function displayCode(ctx: CliContext, code: string): void {
  ctx.stderr.write(`One-time web code (expires in 15 minutes): ${code}\n`);
  ctx.stderr.write('When switching between HTTPS and HTTP, choose a different password.\n');
}

export function showClaimInstructions(ctx: CliContext, start: WebStart): void {
  if (start.code) displayCode(ctx, start.code);
  else if (start.pending) {
    ctx.stderr.write(`For a new code, run tilde web ${start.pending} in an interactive terminal.\n`);
  }
}

// The child asserts this policy again under its own lock to catch intervening changes.
export async function prepareWebStart(ctx: CliContext, cmd: WebCommand, managed = cmd.action === 'enable'): Promise<WebStart> {
  const requested = resolveWebPolicy(cmd);
  const restorePending = hasWebRestorePending(ctx.paths);
  const explicitPolicyChoice = Boolean(
    cmd.local || cmd.publicUrl !== undefined || cmd.bind !== undefined,
  );
  if (restorePending && !explicitPolicyChoice) {
    throw new Error(
      'WEB_RESTORE_CLAIM_REQUIRED: Web access was cleared by restore. Reconfigure explicitly with --public-url, --bind --allow-insecure-http, or --local and claim ownership before starting.',
    );
  }
  if (cmd.local) ctx.stderr.write('Warning: remove any previous proxy before switching to local mode. Local access has no login.\n');
  return withStoppedWebStore(
    ctx.paths,
    store => {
      const revision = store.revision;
      if (managed && requested.mode === 'local' && (cmd.local || store.policy.mode === 'local')) {
        const port = cmd.port ?? (store.policy.port || 8787);
        if (!port) throw new Error('Web service requires a stable port');
        store.setPolicy(resolveWebPolicy({ port }));
      } else if (cmd.local || requested.mode !== 'local') {
        store.setPolicy(requested);
      } else if (store.policy.mode !== 'local' &&
        (cmd.bind !== undefined || (cmd.port !== undefined && cmd.port !== store.policy.port))) {
        throw new Error('Options conflict with saved network settings. Supply full network options or explicitly use --local.');
      }
      if (restorePending) {
        clearWebRestorePendingFile(ctx.paths);
      }
      const policy = store.policy;
      if (policy.mode === 'direct') ctx.stderr.write(HTTP_WARNING);
      if (policy.mode === 'local' || store.claimed) return { policy };
      if (store.recovering) return { policy, pending: 'reset-password' };
      if ((store.revision !== revision || restorePending) && !cmd.json && interactive(ctx)) {
        return { policy, code: store.issueCode('claim') };
      }
      return { policy, pending: 'setup-code' };
    },
    restorePending ? { allowRestoreReconfigure: true } : undefined,
  );
}

async function runForeground(
  ctx: CliContext,
  cmd: WebCommand,
  start: WebStart,
): Promise<number> {
  const server = createWebBridgeServer({
    paths: ctx.paths,
    port: cmd.port,
    policy: start.policy,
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
    writeStartOutput(ctx, cmd, {
      pid: process.pid,
      url: server.url,
      started: true,
    });

    showClaimInstructions(ctx, start);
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
 * Runs web lifecycle and owner recovery commands.
 */
export async function runWebCommand(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'web' }>,
  options?: RunWebCommandOptions,
): Promise<number> {
  const ensureDaemonFn = options?.ensureDaemonFn ?? ensureDaemon;
  const startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const stopTimeoutMs = options?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  if (cmd.action === 'status') {
    return await runStatus(ctx, cmd.json);
  }

  if (cmd.action !== 'stop' && cmd.action !== 'disable') {
    await assertAvailable(ctx.paths);
  }

  if (cmd.action === 'setup-code' || cmd.action === 'reset-password') {
    if (!interactive(ctx)) throw new Error(`Run tilde web ${cmd.action} in an interactive terminal.`);
    const code = await issueWebCode(ctx.paths, cmd.action === 'setup-code' ? 'claim' : 'reset');
    displayCode(ctx, code);
    return ExitCode.Ok;
  }

  // The unit invokes --foreground itself. Never delegate it back to the manager.
  const service = cmd.foreground ? undefined : await probeWebService(ctx.env);
  const installed = service?.available && service.installed;
  if ((cmd.action === 'enable' || cmd.action === 'disable') && !installed) {
    throw new Error(SERVICE_HINT);
  }
  if (cmd.action === 'stop' || cmd.action === 'disable') {
    if (cmd.action === 'disable' || (installed && (service.active || service.enabled))) {
      const before = service?.active ? await readWebState(ctx.paths) : undefined;
      await manageWebService(ctx.env, cmd.action);
      if (cmd.action === 'disable') ctx.stdout.write('tilde-web.service disabled\n');
      if (service?.active || cmd.action === 'disable') {
        const deadline = Date.now() + stopTimeoutMs;
        while (before && (await readWebState(ctx.paths))?.pid === before.pid && await isWebPidAlive(before.pid)) {
          if (Date.now() >= deadline) throw new Error('Timed out waiting for tilde-web.service to stop');
          await sleep(POLL_INTERVAL_MS);
        }
        if (service?.active) ctx.stdout.write('tilde-web.service stopped\n');
        return ExitCode.Ok;
      }
    }
    return await runStop(ctx, stopTimeoutMs);
  }

  const managed = cmd.action === 'enable' || !!(installed && (service.enabled || service.active));
  if (cmd.foreground && ctx.env.TILDE_WEB_SERVICE === '1') {
    // The unit orders daemon startup. Fail for Restart=on-failure without starting a second job.
    if (!await probeHealth(ctx.paths.socketPath)) throw new Error('Tilde daemon unavailable');
  } else if (!managed) {
    await ensureDaemonFn({ paths: ctx.paths, env: ctx.env });
  }

  const existing = await inspectExistingBridge(ctx.paths);
  if (existing) {
    if (cmd.action === 'enable') {
      throw new Error('Gateway already running. Run tilde web stop before enabling the service.');
    }
    const address = existing.mode === 'direct' ? existing.url : `${LOOPBACK_HOST}:${existing.port}`;
    if (existing.mode === 'direct') ctx.stderr.write(HTTP_WARNING);
    const requested = resolveWebPolicy(cmd);
    if ((cmd.local || cmd.bind !== undefined || requested.mode !== 'local') &&
        (requested.mode !== (existing.mode ?? 'local') ||
         (requested.mode !== 'local' && requested.origin !== existing.url))) {
      throw new Error('Web gateway already running with different settings. Run tilde web stop first.');
    }
    if (cmd.port !== undefined && cmd.port !== existing.port) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} tilde web is already running on ${address}; stop it first to bind port ${cmd.port}\n`,
      );
      return ExitCode.Error;
    }
    if (cmd.foreground) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} tilde web is already running on ${address} (pid ${existing.pid})\n`,
      );
      return ExitCode.Error;
    }

    writeStartOutput(ctx, cmd, {
      pid: existing.pid,
      url: existing.url ?? bridgeBaseUrl(existing.port),
      started: false,
    });
    return ExitCode.Ok;
  }

  const start = await prepareWebStart(ctx, cmd, managed);
  if (cmd.foreground) {
    if (ctx.env.TILDE_WEB_SERVICE === '1' && !start.policy.port) {
      throw new Error('No stable web service settings found. Run tilde web enable.');
    }
    return await runForeground(ctx, cmd, start);
  }

  let state: WebRuntimeState | undefined;
  if (managed) {
    await manageWebService(ctx.env, cmd.action === 'enable' ? 'enable' : 'start');
    const deadline = Date.now() + startTimeoutMs;
    do {
      state = await inspectExistingBridge(ctx.paths);
      if (state && state.port === start.policy.port && state.mode === start.policy.mode &&
          state.url === start.policy.origin && await webServiceOwns(ctx.env, state.pid)) break;
      if (Date.now() >= deadline) {
        throw new Error(`tilde-web.service not ready. Check ${start.policy.bind}:${start.policy.port} and systemctl --user status tilde-web.service. Run tilde web stop before changing settings.`);
      }
      await sleep(POLL_INTERVAL_MS);
    } while (true);
    if (cmd.action === 'enable' && !(await probeWebService(ctx.env)).enabled) {
      throw new Error('Gateway is running but tilde-web.service was not enabled.');
    }
    if (!cmd.json) ctx.stdout.write(`tilde-web.service ${cmd.action === 'enable' ? 'enabled and ' : ''}running\n`);
  } else {
    state = await startDetachedAndWait(ctx.paths, ctx.env, start.policy, cmd.port, startTimeoutMs);
  }
  writeStartOutput(ctx, cmd, {
    pid: state.pid,
    url: state.url ?? bridgeBaseUrl(state.port),
    started: true,
  });
  showClaimInstructions(ctx, start);
  return ExitCode.Ok;
}
