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
import { ensureDaemon, stopDaemon } from '../autostart.js';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { makeTempPaths } from '../test-helpers.js';
import { prepareWebStart, resolveWebBridgeEntry, runWebCommand } from './web.js';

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

async function fetchHealth(baseUrl: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = new URL(baseUrl);
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(parsed.port),
        path: '/api/health',
        method: 'GET',
        agent: false,
        headers: {
          Host: parsed.host,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.once('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          });
        });
      },
    );
    req.once('error', reject);
    req.end();
  });
}

afterEach(async () => {
  for (const entry of cleanups.splice(0)) {
    try {
      const { ctx } = makeCtx(entry.env, entry.paths);
      await runWebCommand(ctx, {
        kind: 'web',
        action: 'stop',
        foreground: false,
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

describe('tilde web command', () => {
  it('resolveWebBridgeEntry honors TILDE_WEB_ENTRY and defaults to @tilde/web dist/server/main.js', () => {
    assert.equal(resolveWebBridgeEntry({ TILDE_WEB_ENTRY: '/tmp/custom-web.mjs' }), '/tmp/custom-web.mjs');
    const resolved = resolveWebBridgeEntry({});
    assert.ok(resolved.endsWith(path.join('dist', 'server', 'main.js')));
  });

  it('tilde web starts bridge, reuses running bridge on second invocation, serves /api/health, and stops cleanly', async () => {
    const { paths, env } = await makeTestEnv();

    // First start
    const first = makeCtx(env, paths);
    const firstCode = await runCli(['web', '--json'], first.ctx);
    assert.equal(firstCode, ExitCode.Ok, first.getStderr());

    const firstPayload = JSON.parse(first.getStdout()) as {
      running: boolean;
      pid: number;
      url: string;
      started: boolean;
    };
    assert.deepEqual(Object.keys(firstPayload).sort(), ['pid', 'running', 'started', 'url']);
    assert.equal(firstPayload.running, true);
    assert.equal(firstPayload.started, true);
    assert.match(firstPayload.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const state = await readWebState(paths);
    assert.ok(state);
    assert.equal(state.pid, firstPayload.pid);
    assert.equal(await isPidAlive(state.pid), true);
    assert.equal(first.getStdout().includes(state.adminSecret), false);
    assert.equal(first.getStderr().includes(state.adminSecret), false);

    const logStat = await fs.stat(path.join(paths.dataDir, 'web.log'));
    assert.equal(logStat.mode & 0o777, 0o600);

    const health = await fetchHealth(firstPayload.url);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.pid, firstPayload.pid);

    // Second invocation reuses running bridge and prints started: false
    const second = makeCtx(env, paths);
    const secondCode = await runCli(['web', '--json'], second.ctx);
    assert.equal(secondCode, ExitCode.Ok, second.getStderr());

    const secondPayload = JSON.parse(second.getStdout()) as typeof firstPayload;
    assert.deepEqual(secondPayload, {
      running: true,
      pid: firstPayload.pid,
      url: firstPayload.url,
      started: false,
    });
    assert.equal(second.getStdout().includes(state.adminSecret), false);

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

  it('tilde web prints the plain URL on start and reuse without launching a browser', async () => {
    const { paths, env } = await makeTestEnv();

    const first = makeCtx(env, paths);
    assert.equal(await runCli(['web'], first.ctx), ExitCode.Ok, first.getStderr());
    const firstOut = first.getStdout();
    assert.match(firstOut, /^http:\/\/127\.0\.0\.1:\d+\n$/);

    const second = makeCtx(env, paths);
    assert.equal(await runCli(['web'], second.ctx), ExitCode.Ok, second.getStderr());
    assert.equal(second.getStdout(), firstOut);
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
      version: '0.2.0',
    });

    // status cleans stale web.json and never prints adminSecret
    const status = makeCtx(env, paths);
    const statusExit = await runCli(['web', 'status', '--json'], status.ctx);
    assert.equal(statusExit, ExitCode.Error);
    assert.deepEqual(JSON.parse(status.getStdout()), { running: false });
    assert.equal(status.getStdout().includes(staleSecret), false);
    assert.equal(await readWebState(paths), undefined);

    // start also recovers cleanly from dead PID web.json
    await writeWebState(paths, {
      pid: deadPid,
      port: 49124,
      adminSecret: staleSecret,
      startedAt: new Date().toISOString(),
      version: '0.2.0',
    });

    const start = makeCtx(env, paths);
    const startExit = await runCli(['web', '--json'], start.ctx);
    assert.equal(startExit, ExitCode.Ok, start.getStderr());

    const payload = JSON.parse(start.getStdout()) as {
      running: boolean;
      pid: number;
      url: string;
      started: boolean;
    };
    assert.equal(payload.running, true);
    assert.equal(payload.started, true);
    assert.notEqual(payload.pid, deadPid);
    assert.match(payload.url, /^http:\/\/127\.0\.0\.1:\d+$/);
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
        version: '0.2.0',
      });

      const start = makeCtx(env, paths);
      const startExit = await runCli(['web', '--json'], start.ctx);
      assert.equal(startExit, ExitCode.Ok, start.getStderr());

      const payload = JSON.parse(start.getStdout()) as {
        running: boolean;
        pid: number;
        started: boolean;
      };
      assert.equal(payload.running, true);
      assert.equal(payload.started, true);
      assert.notEqual(payload.pid, sleeper.pid);
    } finally {
      sleeper.kill('SIGKILL');
    }
  });

  it('tilde web rejects conflicting explicit --port when a bridge is already running on another port', async () => {
    const { paths, env } = await makeTestEnv();

    const first = makeCtx(env, paths);
    assert.equal(await runCli(['web', '--json'], first.ctx), ExitCode.Ok, first.getStderr());
    const firstPayload = JSON.parse(first.getStdout()) as { pid: number; url: string };
    const runningPort = Number(new URL(firstPayload.url).port);
    const conflictingPort = runningPort === 45678 ? 45679 : 45678;

    const conflict = makeCtx(env, paths);
    const conflictExit = await runCli(['web', '--port', String(conflictingPort)], conflict.ctx);
    assert.equal(conflictExit, ExitCode.Error);
    assert.ok(
      conflict.getStderr().includes(
        `tilde web is already running on 127.0.0.1:${runningPort}; stop it first to bind port ${conflictingPort}`,
      ),
      `Unexpected stderr: ${conflict.getStderr()}`,
    );

    // Matching explicit --port reuses cleanly
    const samePort = makeCtx(env, paths);
    const sameExit = await runCli(['web', '--port', String(runningPort), '--json'], samePort.ctx);
    assert.equal(sameExit, ExitCode.Ok, samePort.getStderr());
    const samePayload = JSON.parse(samePort.getStdout()) as { pid: number; started: boolean };
    assert.equal(samePayload.pid, firstPayload.pid);
    assert.equal(samePayload.started, false);

    // --foreground also refuses when already running
    const fg = makeCtx(env, paths);
    const fgExit = await runCli(['web', 'start', '--foreground'], fg.ctx);
    assert.equal(fgExit, ExitCode.Error);
    assert.match(fg.getStderr(), /already running/i);
  });

  it('tilde web status and status --json never print adminSecret', async () => {
    const { paths, env } = await makeTestEnv();

    const start = makeCtx(env, paths);
    assert.equal(await runCli(['web', '--json'], start.ctx), ExitCode.Ok, start.getStderr());
    const startPayload = JSON.parse(start.getStdout()) as { url: string; pid: number };

    const state = await readWebState(paths);
    assert.ok(state);

    const statusText = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'status'], statusText.ctx), ExitCode.Ok);
    assert.equal(statusText.getStdout().includes(state.adminSecret), false);
    assert.equal(statusText.getStderr().includes(state.adminSecret), false);
    assert.ok(statusText.getStdout().includes(startPayload.url));

    const statusJson = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'status', '--json'], statusJson.ctx), ExitCode.Ok);
    const rawJson = statusJson.getStdout();
    assert.equal(rawJson.includes(state.adminSecret), false);

    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ['pid', 'running', 'url']);
    assert.deepEqual(parsed, {
      running: true,
      pid: startPayload.pid,
      url: startPayload.url,
    });
  });

  it('tilde web start --foreground serves in-process, prints plain URL, and stops cleanly on SIGTERM', async () => {
    const { paths, env } = await makeTestEnv();
    const cliMain = path.resolve(import.meta.dirname, '..', 'main.js');
    const child = spawn(process.execPath, [cliMain, 'web', 'start', '--foreground'], {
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
        if (/^http:\/\/127\.0\.0\.1:\d+\n$/.test(stdout)) {
          break;
        }
        if (child.exitCode !== null) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.match(stdout, /^http:\/\/127\.0\.0\.1:\d+\n$/);
      assert.equal(stdout.includes('#code='), false);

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

it('uses private control for live owner administration, status and stop', async () => {
  const { paths, env } = await makeTestEnv();
  const { createWebBridgeServer, resolveWebPolicy, withStoppedWebStore } = await import('@tilde/web');
  const { issueWebCode } = await import('./web.js');
  const server = createWebBridgeServer({ paths, notifications: false });
  await server.start();
  await server.stop();
  const publicUrl = 'https://owner.example';
  await withStoppedWebStore(paths, store => store.setPolicy(resolveWebPolicy({ port: server.port, publicUrl })));
  const previous = await issueWebCode(paths, 'claim');
  await server.start();
  try {
    const code = await issueWebCode(paths, 'claim');
    assert.notEqual(code, previous);
    const status = makeCtx(env, paths);
    assert.equal(await runCli(['web', 'status', '--json'], status.ctx), ExitCode.Ok);
    assert.equal(JSON.parse(status.getStdout()).url, publicUrl);
    assert.ok(!status.getStdout().includes(server.adminSecret));
    assert.equal(await runCli(['web', 'stop'], makeCtx(env, paths).ctx), ExitCode.Ok);
  } finally { await server.stop(); }
  await withStoppedWebStore(paths, async store => {
    assert.throws(() => store.exchangeCode(previous));
    const grant = store.exchangeCode(store.issueCode('claim'));
    await store.createOwner(grant, 'synthetic owner password');
  });
  await server.start();
  try {
    await assert.rejects(issueWebCode(paths, 'claim'));
    const reset = await issueWebCode(paths, 'reset');
    await server.stop();
    await withStoppedWebStore(paths, store => {
      assert.ok(store.recovering);
      assert.ok(store.exchangeCode(reset));
    });
  } finally { await server.stop(); }
});

it('keeps proxy settings, displays initial code once and restricts recovery to terminals', async () => {
  const { paths, env } = await makeTestEnv();
  const { createWebBridgeServer, withStoppedWebStore } = await import('@tilde/web');
  const server = createWebBridgeServer({ paths, notifications: false });
  await server.start();
  await server.stop();
  const run = async (args: string[], tty = false, ok = true) => {
    const output = makeCtx(env, paths);
    const { ctx } = output;
    ctx.stdin = Object.assign(new PassThrough(), { isTTY: tty });
    ctx.stdout.isTTY = ctx.stderr.isTTY = tty;
    const result = await runCli(['web', ...args], ctx);
    assert.equal(result === 0, ok);
    assert.doesNotMatch(output.getStdout(), /[A-Z2-9]{4}(-[A-Z2-9]{4}){2}/);
    return output;
  };
  const proxy = ['--port', String(server.port), '--public-url', 'https://tilde.example.com'];
  const codes = /[A-Z2-9]{4}(-[A-Z2-9]{4}){2}/;
  const initial = (await run(proxy, true)).getStderr();
  assert.match(initial, /15 minutes/);
  const claims = initial.match(new RegExp(codes, 'g'));
  assert.equal(claims?.length, 1);
  await run(['--local'], false, false);
  await run(['setup-code'], false, false);
  await run(['stop']);
  await run(['--bind', '127.0.0.1'], false, false);
  const again = await run(['--json']);
  assert.equal(JSON.parse(again.getStdout()).url, 'https://tilde.example.com');
  assert.match(again.getStderr(), /tilde web setup-code/);
  assert.doesNotMatch(again.getStderr(), codes);
  await run(['stop']);
  await withStoppedWebStore(paths, store => store.createOwner(store.exchangeCode(claims![0]!), 'synthetic owner password'));
  await run(['setup-code'], true, false);
  await run(['reset-password'], false, false);
  await run([]);
  await run(['reset-password'], false, false);
  assert.match((await run(['reset-password'], true)).getStderr(), codes);
  await run(['stop']);
  assert.match((await run(['reset-password'], true)).getStderr(), codes);
  assert.doesNotMatch(await fs.readFile(path.join(paths.dataDir, 'web.log'), 'utf8'), codes);
  assert.match((await run(['--local'])).getStderr(), /proxy/);
  await run(['stop']);
});

it('warns about direct HTTP on stderr without issuing a code for noninteractive starts', async () => {
  const { paths, env } = await makeTestEnv();
  const output = makeCtx(env, paths);
  const start = await prepareWebStart(output.ctx, {
    kind: 'web', action: 'start', foreground: false, json: false,
    port: 8787, bind: '192.168.1.50', allowInsecureHttp: true,
  });
  assert.equal(start.code, undefined);
  assert.equal(start.pending, 'setup-code');
  assert.match(output.getStderr(), /This connection is unencrypted/);
  assert.equal(output.getStdout(), '');
});

it('requires a manager for enable, retaining manual foreground support', async () => {
  const { paths, env } = await makeTestEnv();
  const { ctx } = makeCtx(env, paths);
  await assert.rejects(runWebCommand(ctx, {kind:'web', action:'enable', foreground:false, json:false}), /--foreground/);
});

it('lets the service manager retry when the daemon is unavailable without attempting autostart', async () => {
  const { paths, env } = await makeTestEnv({ TILDE_WEB_SERVICE: '1' });
  const { ctx } = makeCtx(env, paths);
  await assert.rejects(runWebCommand(ctx, {
    kind: 'web', action: 'start', foreground: true, json: false,
  }, { ensureDaemonFn: async () => assert.fail('service attempted daemon autostart') }), /daemon.*unavailable/i);
  assert.equal(await readWebState(paths), undefined);
});

it('checks actual health after enabling, starts and stops through the manager and retains policy', async () => {
  const { root, paths, env } = await makeTestEnv();
  const { ctx } = makeCtx(env, paths);
  await ensureDaemon({ paths, env });
  const control = path.join(root, 'bin/systemctl');
  const log = path.join(root, 'calls');
  await fs.writeFile(control, `#!/bin/sh
echo "$*" >> "${log}"
case "$2" in show-environment) exit 0;; esac
case "$*" in *tilde-web.service) ;; *) exit 1;; esac
cd "${root}"
case "$2" in
  cat) exit 0;;
  show) cat pid;;
  is-enabled) [ -f enabled ] && echo enabled;;
  is-active) [ -f pid ] && echo active;;
  enable|start)
    touch enabled
    [ "$FAIL" = yes ] && { echo secret >&2; exit 1; }
    [ "$UNHEALTHY" = yes ] && exit 0
    if [ "$RETRY" = yes ]; then
      TILDE_WEB_SERVICE=1 "${process.execPath}" "${path.resolve('apps/cli/dist/main.js')}" web --foreground > failed.log 2>&1 || touch failed
      [ -f failed ] || exit 1
      while [ ! -f retry ]; do sleep 0.05; done
    fi
    TILDE_WEB_SERVICE=1 "${process.execPath}" "${path.resolve('apps/cli/dist/main.js')}" web --foreground > service.log 2>&1 &
    echo $! > pid;;
  stop|disable)
    if [ -f pid ]; then kill "$(cat pid)"; rm pid; fi
    if [ "$2" = disable ]; then rm -f enabled; fi;;
esac
`);
  const reservation = http.createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  reservation.unref();
  const base = { kind: 'web', foreground: false, json: false } as const;
  const run = (action: 'enable' | 'start' | 'stop' | 'disable', startTimeoutMs = 8000) =>
    runWebCommand(ctx, {
      ...base, action,
      ...(action === 'enable' && !ctx.env.FAIL ? { port, publicUrl: 'https://owner.example' } : {}),
    }, { startTimeoutMs });
  ctx.env.FAIL = 'yes';
  await assert.rejects(run('enable'), error => /enable/.test(String(error)) && !String(error).includes('secret'));
  assert.equal((await prepareWebStart(ctx, { ...base, action: 'start' })).policy.port, 8787);
  delete ctx.env.FAIL;
  ctx.env.UNHEALTHY = 'yes';
  await assert.rejects(runWebCommand(ctx, {
    ...base, action: 'enable', bind: '192.0.2.77', allowInsecureHttp: true, port,
  }, { startTimeoutMs: 100 }), /not ready.*192\.0\.2\.77/);
  assert.equal((await prepareWebStart(ctx, { ...base, action: 'start' })).policy.mode, 'direct');
  assert.equal(await readWebState(paths), undefined);
  delete ctx.env.UNHEALTHY;
  // Hold the saved loopback address through the first real foreground attempt.
  ctx.env.RETRY = 'yes';
  const enabling = run('enable');
  const failed = path.join(root, 'failed');
  try {
    const deadline = Date.now() + 5000;
    while (!await fs.stat(failed).catch(() => undefined) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(await fs.readFile(path.join(root, 'failed.log'), 'utf8'), /EADDRINUSE|address already in use/i);
    assert.equal(await readWebState(paths), undefined);
  } finally {
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    await fs.writeFile(path.join(root, 'retry'), '');
  }
  assert.equal(await enabling, 0);
  delete ctx.env.RETRY;
  assert.equal((await readWebState(paths))?.url, 'https://owner.example');
  assert.equal((await readWebState(paths))?.port, port);
  assert.equal(await run('stop'), 0);
  assert.equal(await run('start'), 0);
  assert.equal((await readWebState(paths))?.url, 'https://owner.example');
  assert.equal(await run('disable'), 0);
  const calls = await fs.readFile(log, 'utf8');
  assert.match(calls, /--user stop tilde-web.service/);
  assert.equal(calls.match(/--user start tilde-web.service/g)?.length, 1);
  assert.match(calls, /--user disable --now tilde-web.service/);
  assert.doesNotMatch(calls, /linger|tilde-agentd/);
  assert.equal((await prepareWebStart(ctx, { ...base, action: 'start' })).policy.port, port);
});
