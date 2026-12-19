import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { isPidAlive } from '@tilde/linux';
import type { RuntimePaths } from '@tilde/protocol';
import { readWebState, writeWebState } from '@tilde/web';
import { stopDaemon } from '../autostart.js';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { makeTempPaths } from '../test-helpers.js';
import { openWebUrl } from '../web-launcher.js';
import { resolveWebBridgeEntry, runWebCommand } from './web.js';

interface CleanupEntry {
  root: string;
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
}

const cleanups: CleanupEntry[] = [];

function captureOutput(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

async function killProcessesForXdgDataHome(xdgDataHome: string): Promise<void> {
  const entries = await fs.readdir('/proc').catch(() => [] as string[]);
  const expectedEnv = `XDG_DATA_HOME=${xdgDataHome}`;
  for (const name of entries) {
    if (!/^[0-9]+$/.test(name)) {
      continue;
    }
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      continue;
    }
    try {
      const environBuf = await fs.readFile(`/proc/${pid}/environ`);
      const envVars = environBuf.toString('utf8').split('\0');
      if (envVars.includes(expectedEnv)) {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // Ignore exited or inaccessible processes.
    }
  }
}

async function makeTestEnv(extraEnv?: NodeJS.ProcessEnv): Promise<{
  root: string;
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
}> {
  const { root, paths, env: baseEnv } = await makeTempPaths();
  const binDir = path.join(root, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    ...extraEnv,
  };
  cleanups.push({ root, paths, env });
  return { root, paths, env };
}

function makeCtx(
  env: NodeJS.ProcessEnv,
  paths: RuntimePaths,
): {
  ctx: CliContext;
  getStdout: () => string;
  getStderr: () => string;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return {
    ctx: createCliContext({ env, paths, stdout, stderr }),
    getStdout: captureOutput(stdout),
    getStderr: captureOutput(stderr),
  };
}

async function createDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  });
  const pid = child.pid;
  assert.ok(pid !== undefined && pid > 0);
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && (await isPidAlive(pid))) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(await isPidAlive(pid), false);
  return pid;
}

async function exchangeBootstrapCode(baseUrl: string, code: string): Promise<number> {
  const parsed = new URL(baseUrl);
  const body = JSON.stringify({ code });
  return await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(parsed.port),
        path: '/api/auth/session',
        method: 'POST',
        agent: false,
        headers: {
          Host: parsed.host,
          Origin: `http://${parsed.host}`,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.once('error', reject);
    req.end(body);
  });
}

afterEach(async () => {
  for (const entry of cleanups.splice(0)) {
    try {
      const { ctx } = makeCtx(entry.env, entry.paths);
      await runWebCommand(ctx, {
        kind: 'web',
        action: 'stop',
        app: false,
        foreground: false,
        noOpen: false,
        json: false,
      });
    } catch {
      // Best-effort bridge stop.
    }
    try {
      await stopDaemon({ paths: entry.paths, env: entry.env, timeoutMs: 3000 });
    } catch {
      // Best-effort daemon stop.
    }
    if (entry.env.XDG_DATA_HOME) {
      await killProcessesForXdgDataHome(entry.env.XDG_DATA_HOME);
    }
    await fs.rm(entry.root, { recursive: true, force: true });
  }
});

describe('openWebUrl', () => {
  it('openWebUrl prefers Chromium-family --app flag, falls back to xdg-open, and returns none over SSH or headless', async () => {
    const url = 'http://127.0.0.1:4321/#code=secret-code';
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    // Headless: neither DISPLAY nor WAYLAND_DISPLAY
    const headlessResult = await openWebUrl(url, {
      app: true,
      env: {},
      findExecutableFn: async () => '/usr/bin/chromium',
      spawnDetachedFn: (cmd, args) => {
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(headlessResult, { launched: false, method: 'none' });
    assert.equal(spawned.length, 0);

    // SSH session even when DISPLAY is present
    const sshResult = await openWebUrl(url, {
      app: true,
      env: { DISPLAY: ':0', SSH_CONNECTION: '10.0.0.1 54321 10.0.0.2 22' },
      findExecutableFn: async () => '/usr/bin/chromium',
      spawnDetachedFn: (cmd, args) => {
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(sshResult, { launched: false, method: 'none' });
    assert.equal(spawned.length, 0);

    // Chromium-family preference order (WAYLAND_DISPLAY only)
    const chromeResult = await openWebUrl(url, {
      app: true,
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutableFn: async (name) => {
        if (name === 'google-chrome' || name === 'vivaldi' || name === 'xdg-open') {
          return `/usr/bin/${name}`;
        }
        return undefined;
      },
      spawnDetachedFn: (cmd, args) => {
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(chromeResult, {
      launched: true,
      method: 'app',
      browser: 'google-chrome',
    });
    assert.deepEqual(spawned.pop(), {
      cmd: '/usr/bin/google-chrome',
      args: [`--app=${url}`],
    });

    // Fallback to xdg-open when no Chromium-family browser is installed
    const fallbackResult = await openWebUrl(url, {
      app: true,
      env: { DISPLAY: ':0' },
      findExecutableFn: async (name) => (name === 'xdg-open' ? '/usr/bin/xdg-open' : undefined),
      spawnDetachedFn: (cmd, args) => {
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(fallbackResult, { launched: true, method: 'xdg-open' });
    assert.deepEqual(spawned.pop(), {
      cmd: '/usr/bin/xdg-open',
      args: [url],
    });

    // app: false uses xdg-open directly
    const plainOpenResult = await openWebUrl(url, {
      app: false,
      env: { DISPLAY: ':0' },
      findExecutableFn: async (name) => `/usr/bin/${name}`,
      spawnDetachedFn: (cmd, args) => {
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(plainOpenResult, { launched: true, method: 'xdg-open' });
    assert.deepEqual(spawned.pop(), {
      cmd: '/usr/bin/xdg-open',
      args: [url],
    });

    // Fallback to xdg-open when browser spawn throws synchronously
    const throwFallbackResult = await openWebUrl(url, {
      app: true,
      env: { DISPLAY: ':0' },
      findExecutableFn: async (name) => {
        if (name === 'chromium' || name === 'xdg-open') {
          return `/usr/bin/${name}`;
        }
        return undefined;
      },
      spawnDetachedFn: (cmd, args) => {
        if (cmd.endsWith('/chromium')) {
          throw new Error('ENOEXEC');
        }
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(throwFallbackResult, { launched: true, method: 'xdg-open' });
    assert.deepEqual(spawned.pop(), {
      cmd: '/usr/bin/xdg-open',
      args: [url],
    });

    // Returns none when nothing is available
    const noneResult = await openWebUrl(url, {
      app: true,
      env: { DISPLAY: ':0' },
      findExecutableFn: async () => undefined,
      spawnDetachedFn: (cmd, args) => {
        spawned.push({ cmd, args });
      },
    });
    assert.deepEqual(noneResult, { launched: false, method: 'none' });
    assert.equal(spawned.length, 0);
  });
});

describe('tilde web command', () => {
  it('resolveWebBridgeEntry honors TILDE_WEB_ENTRY and defaults to @tilde/web dist/server/main.js', () => {
    assert.equal(resolveWebBridgeEntry({ TILDE_WEB_ENTRY: '/tmp/custom-web.mjs' }), '/tmp/custom-web.mjs');
    const resolved = resolveWebBridgeEntry({});
    assert.ok(resolved.endsWith(path.join('dist', 'server', 'main.js')));
  });

  it('tilde web starts bridge, reuses running bridge on second invocation minting a new bootstrap code, and stops cleanly', async () => {
    const { paths, env } = await makeTestEnv();

    // First start
    const first = makeCtx(env, paths);
    const firstCode = await runCli(['web', '--no-open', '--json'], first.ctx);
    assert.equal(firstCode, ExitCode.Ok, first.getStderr());

    const firstPayload = JSON.parse(first.getStdout()) as {
      running: boolean;
      pid: number;
      url: string;
      bootstrapUrl: string;
      reused: boolean;
      launched: boolean;
      method: string;
    };
    assert.equal(firstPayload.running, true);
    assert.equal(firstPayload.reused, false);
    assert.equal(firstPayload.launched, false);
    assert.equal(firstPayload.method, 'none');
    assert.match(firstPayload.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const state = await readWebState(paths);
    assert.ok(state);
    assert.equal(state.pid, firstPayload.pid);
    assert.equal(await isPidAlive(state.pid), true);
    assert.equal(first.getStdout().includes(state.adminSecret), false);
    assert.equal(first.getStderr().includes(state.adminSecret), false);

    const logStat = await fs.stat(path.join(paths.dataDir, 'web.log'));
    assert.equal(logStat.mode & 0o777, 0o600);

    const code1 = new URL(firstPayload.bootstrapUrl).hash.replace(/^#code=/, '');
    assert.ok(code1.length > 0);
    assert.equal(await exchangeBootstrapCode(firstPayload.url, code1), 200);

    // Second invocation reuses running bridge and mints a distinct bootstrap code
    const second = makeCtx(env, paths);
    const secondCode = await runCli(['web', '--no-open', '--json'], second.ctx);
    assert.equal(secondCode, ExitCode.Ok, second.getStderr());

    const secondPayload = JSON.parse(second.getStdout()) as typeof firstPayload;
    assert.equal(secondPayload.running, true);
    assert.equal(secondPayload.reused, true);
    assert.equal(secondPayload.pid, firstPayload.pid);
    assert.equal(secondPayload.url, firstPayload.url);
    assert.equal(second.getStdout().includes(state.adminSecret), false);

    const code2 = new URL(secondPayload.bootstrapUrl).hash.replace(/^#code=/, '');
    assert.ok(code2.length > 0);
    assert.notEqual(code2, code1);
    assert.equal(await exchangeBootstrapCode(secondPayload.url, code2), 200);

    // Stop cleanly
    const stop = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'stop'], stop.ctx), ExitCode.Ok, stop.getStderr());
    assert.match(stop.getStdout(), /stopped/i);
    assert.equal(await readWebState(paths), undefined);

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (await isPidAlive(state.pid))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(await isPidAlive(state.pid), false);

    // Idempotent second stop
    const stopAgain = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'stop'], stopAgain.ctx), ExitCode.Ok);
    assert.match(stopAgain.getStdout(), /not running/i);
  });

  it('tilde web recovers cleanly when web.json points to a dead PID (stale state)', async () => {
    const { paths, env } = await makeTestEnv();
    const deadPid = await createDeadPid();
    const staleSecret = 'stale-admin-secret-value';

    await writeWebState(paths, {
      pid: deadPid,
      port: 49123,
      adminSecret: staleSecret,
      startedAt: new Date().toISOString(),
      version: '0.2.0-alpha.1',
    });

    // status cleans stale web.json and never prints adminSecret
    const status = makeCtx(env, paths);
    const statusExit = await runCli(['web', 'status', '--json'], status.ctx);
    assert.equal(statusExit, ExitCode.Error);
    assert.deepEqual(JSON.parse(status.getStdout()), { running: false });
    assert.equal(status.getStdout().includes(staleSecret), false);
    assert.equal(await readWebState(paths), undefined);

    // open/start also recovers cleanly from dead PID web.json
    await writeWebState(paths, {
      pid: deadPid,
      port: 49124,
      adminSecret: staleSecret,
      startedAt: new Date().toISOString(),
      version: '0.2.0-alpha.1',
    });

    const start = makeCtx(env, paths);
    const startExit = await runCli(['web', '--no-open', '--json'], start.ctx);
    assert.equal(startExit, ExitCode.Ok, start.getStderr());

    const payload = JSON.parse(start.getStdout()) as {
      running: boolean;
      pid: number;
      reused: boolean;
      bootstrapUrl: string;
    };
    assert.equal(payload.running, true);
    assert.equal(payload.reused, false);
    assert.notEqual(payload.pid, deadPid);
    assert.ok(payload.bootstrapUrl.includes('#code='));
    assert.equal(start.getStdout().includes(staleSecret), false);
  });

  it('tilde web recovers cleanly when web.json points to a live PID on an unreachable port', async () => {
    const { paths, env } = await makeTestEnv();
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    assert.ok(sleeper.pid);

    try {
      await writeWebState(paths, {
        pid: sleeper.pid,
        port: 49125,
        adminSecret: 'unreachable-secret',
        startedAt: new Date().toISOString(),
        version: '0.2.0-alpha.1',
      });

      const start = makeCtx(env, paths);
      const startExit = await runCli(['web', '--no-open', '--json'], start.ctx);
      assert.equal(startExit, ExitCode.Ok, start.getStderr());

      const payload = JSON.parse(start.getStdout()) as {
        running: boolean;
        pid: number;
        reused: boolean;
      };
      assert.equal(payload.running, true);
      assert.equal(payload.reused, false);
      assert.notEqual(payload.pid, sleeper.pid);
    } finally {
      sleeper.kill('SIGKILL');
    }
  });

  it('tilde web rejects conflicting explicit --port when a bridge is already running on another port', async () => {
    const { paths, env } = await makeTestEnv();

    const first = makeCtx(env, paths);
    assert.equal(await runCli(['web', '--no-open', '--json'], first.ctx), ExitCode.Ok, first.getStderr());
    const firstPayload = JSON.parse(first.getStdout()) as { pid: number; url: string };
    const runningPort = Number(new URL(firstPayload.url).port);
    const conflictingPort = runningPort === 45678 ? 45679 : 45678;

    const conflict = makeCtx(env, paths);
    const conflictExit = await runCli(['web', '--no-open', '--port', String(conflictingPort)], conflict.ctx);
    assert.equal(conflictExit, ExitCode.Error);
    assert.ok(
      conflict.getStderr().includes(
        `tilde web is already running on 127.0.0.1:${runningPort}; stop it first to bind port ${conflictingPort}`,
      ),
      `Unexpected stderr: ${conflict.getStderr()}`,
    );

    // Matching explicit --port reuses cleanly
    const samePort = makeCtx(env, paths);
    const sameExit = await runCli(['web', '--no-open', '--port', String(runningPort), '--json'], samePort.ctx);
    assert.equal(sameExit, ExitCode.Ok, samePort.getStderr());
    const samePayload = JSON.parse(samePort.getStdout()) as { pid: number; reused: boolean };
    assert.equal(samePayload.pid, firstPayload.pid);
    assert.equal(samePayload.reused, true);

    // --foreground also refuses when already running
    const fg = makeCtx(env, paths);
    const fgExit = await runCli(['web', 'start', '--foreground'], fg.ctx);
    assert.equal(fgExit, ExitCode.Error);
    assert.match(fg.getStderr(), /already running/i);
  });

  it('tilde web status and status --json never print adminSecret or any bootstrap token', async () => {
    const { paths, env } = await makeTestEnv();

    const start = makeCtx(env, paths);
    assert.equal(await runCli(['web', '--no-open', '--json'], start.ctx), ExitCode.Ok, start.getStderr());
    const startPayload = JSON.parse(start.getStdout()) as { bootstrapUrl: string; url: string; pid: number };
    const bootstrapCode = new URL(startPayload.bootstrapUrl).hash.replace(/^#code=/, '');

    const state = await readWebState(paths);
    assert.ok(state);

    const statusText = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'status'], statusText.ctx), ExitCode.Ok);
    assert.equal(statusText.getStdout().includes(state.adminSecret), false);
    assert.equal(statusText.getStdout().includes(bootstrapCode), false);
    assert.equal(statusText.getStdout().includes('#code='), false);
    assert.equal(statusText.getStderr().includes(state.adminSecret), false);
    assert.ok(statusText.getStdout().includes(startPayload.url));

    const statusJson = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'status', '--json'], statusJson.ctx), ExitCode.Ok);
    const rawJson = statusJson.getStdout();
    assert.equal(rawJson.includes(state.adminSecret), false);
    assert.equal(rawJson.includes(bootstrapCode), false);
    assert.equal(rawJson.includes('#code='), false);

    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ['pid', 'running', 'url']);
    assert.deepEqual(parsed, {
      running: true,
      pid: startPayload.pid,
      url: startPayload.url,
    });
  });

  it('tilde web prints URL when headless and suppresses raw bootstrap URL when browser launched', async () => {
    const { paths, env } = await makeTestEnv();

    // Headless (no DISPLAY/WAYLAND_DISPLAY) always prints the URL
    const headless = makeCtx(env, paths);
    const headlessCode = await runWebCommand(headless.ctx, {
      kind: 'web',
      action: 'open',
      app: true,
      foreground: false,
      noOpen: false,
      json: false,
    });
    assert.equal(headlessCode, ExitCode.Ok, headless.getStderr());
    assert.match(headless.getStdout(), /http:\/\/127\.0\.0\.1:\d+\/#code=[A-Za-z0-9_-]+/);

    // When browser launch succeeds (and not --no-open / --foreground), prints clean summary without token
    const launched = makeCtx(env, paths);
    const launchedCode = await runWebCommand(
      launched.ctx,
      {
        kind: 'web',
        action: 'open',
        app: true,
        foreground: false,
        noOpen: false,
        json: false,
      },
      {
        openWebUrlFn: async () => ({ launched: true, method: 'app', browser: 'chromium' }),
      },
    );
    assert.equal(launchedCode, ExitCode.Ok, launched.getStderr());
    assert.match(launched.getStdout(), /chromium/i);
    assert.equal(launched.getStdout().includes('#code='), false);
  });

  it('tilde web start --foreground serves in-process and stops cleanly on SIGTERM', async () => {
    const { paths, env } = await makeTestEnv();
    const cliMain = path.resolve(import.meta.dirname, '..', 'main.js');
    const child = spawn(process.execPath, [cliMain, 'web', 'start', '--foreground', '--no-open'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    try {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (stdout.includes('#code=')) {
          break;
        }
        if (child.exitCode !== null) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.match(stdout, /http:\/\/127\.0\.0\.1:\d+\/#code=[A-Za-z0-9_-]+/);

      const state = await readWebState(paths);
      assert.ok(state);
      assert.equal(state.pid, child.pid);

      child.kill('SIGTERM');
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for foreground web exit')), 5000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      assert.equal(exitCode, 0);
      assert.equal(await readWebState(paths), undefined);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
