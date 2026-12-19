import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import type { RuntimePaths } from '@tilde/protocol';
import { resolveDaemonEntry, stopDaemon } from '../autostart.js';
import { SYSTEMD_UNIT } from '../system.js';
import { CLI_VERSION, createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { makeTempPaths } from '../test-helpers.js';
import { runDaemonCommand } from './daemon.js';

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

async function makeTestCtx(extraEnv?: NodeJS.ProcessEnv): Promise<{
  root: string;
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
  ctx: CliContext;
  getStdout: () => string;
  getStderr: () => string;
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

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const getStdout = captureOutput(stdout);
  const getStderr = captureOutput(stderr);
  const ctx = createCliContext({ env, paths, stdout, stderr });

  return { root, paths, env, ctx, getStdout, getStderr };
}

afterEach(async () => {
  for (const entry of cleanups.splice(0)) {
    try {
      await stopDaemon({ paths: entry.paths, env: entry.env, timeoutMs: 3000 });
    } catch {
      // Best-effort graceful stop.
    }
    if (entry.env.XDG_DATA_HOME) {
      await killProcessesForXdgDataHome(entry.env.XDG_DATA_HOME);
    }
    await fs.rm(entry.root, { recursive: true, force: true });
  }
});

describe('tilde daemon commands', () => {
  it('status exits 4 when stopped and 0 with version, pid, manager, and socket when running', async () => {
    const { paths, ctx, getStdout } = await makeTestCtx();

    const stoppedCode = await runCli(['daemon', 'status'], ctx);
    assert.equal(stoppedCode, ExitCode.DaemonUnavailable);
    assert.match(getStdout(), /tilde-agentd is not running/);

    const startCode = await runDaemonCommand(ctx, 'start');
    assert.equal(startCode, ExitCode.Ok);

    const runningOut = new PassThrough();
    const getRunningOut = captureOutput(runningOut);
    const runningCtx = createCliContext({
      env: ctx.env,
      paths,
      stdout: runningOut,
      stderr: new PassThrough(),
    });

    const statusCode = await runCli(['daemon', 'status'], runningCtx);
    assert.equal(statusCode, ExitCode.Ok);
    const statusText = getRunningOut();
    assert.ok(statusText.startsWith(`tilde-agentd ${CLI_VERSION} · running · pid `));
    assert.match(statusText, /pid \d+ · on demand/);
    assert.ok(statusText.includes(paths.socketPath));
  });

  it('status reports systemd manager when unit is active', async () => {
    const { root, paths, env, ctx } = await makeTestCtx();
    const pidFile = path.join(root, 'systemd.pid');
    const daemonEntry = resolveDaemonEntry(env);
    const daemonLog = path.join(paths.dataDir, 'agentd.log');
    const q = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;

    await fs.writeFile(
      path.join(root, 'bin', 'systemctl'),
      `#!/bin/sh
case "$1 $2" in
  "--user show-environment") exit 0 ;;
  "--user cat") [ "$3" = "${SYSTEMD_UNIT}" ] && exit 0; exit 1 ;;
  "--user is-active")
    if [ -f ${q(pidFile)} ] && kill -0 "$(cat ${q(pidFile)})" 2>/dev/null; then
      printf 'active\\n'
      exit 0
    fi
    printf 'inactive\\n'
    exit 3
    ;;
  "--user start")
    mkdir -p ${q(paths.dataDir)}
    chmod 700 ${q(paths.dataDir)}
    ${q(process.execPath)} ${q(daemonEntry)} --foreground </dev/null >>${q(daemonLog)} 2>&1 &
    printf '%s' "$!" > ${q(pidFile)}
    exit 0
    ;;
  "--user stop")
    if [ -f ${q(pidFile)} ]; then
      kill -TERM "$(cat ${q(pidFile)})" 2>/dev/null || true
      rm -f ${q(pidFile)}
    fi
    exit 0
    ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );

    assert.equal(await runDaemonCommand(ctx, 'start'), ExitCode.Ok);

    const statusOut = new PassThrough();
    const getStatusOut = captureOutput(statusOut);
    const statusCtx = createCliContext({ env, paths, stdout: statusOut, stderr: new PassThrough() });
    assert.equal(await runCli(['daemon', 'status'], statusCtx), ExitCode.Ok);
    const statusText = getStatusOut();
    assert.ok(statusText.startsWith(`tilde-agentd ${CLI_VERSION} · running · pid `));
    assert.match(statusText, /pid \d+ · systemd/);
    assert.ok(getStatusOut().includes(paths.socketPath));
  });

  it('start and stop are idempotent and exit 0', async () => {
    const { ctx, getStdout } = await makeTestCtx();

    const stopWhenStopped = await runCli(['daemon', 'stop'], ctx);
    assert.equal(stopWhenStopped, ExitCode.Ok);
    assert.match(getStdout(), /not running/i);

    assert.equal(await runDaemonCommand(ctx, 'start'), ExitCode.Ok);
    assert.equal(await runDaemonCommand(ctx, 'start'), ExitCode.Ok);

    const stopOut = new PassThrough();
    const getStopOut = captureOutput(stopOut);
    const stopCtx = createCliContext({
      env: ctx.env,
      paths: ctx.paths,
      stdout: stopOut,
      stderr: new PassThrough(),
    });
    assert.equal(await runDaemonCommand(stopCtx, 'stop'), ExitCode.Ok);
    assert.match(getStopOut(), /stopped/i);

    const secondStopOut = new PassThrough();
    const getSecondStopOut = captureOutput(secondStopOut);
    const secondStopCtx = createCliContext({
      env: ctx.env,
      paths: ctx.paths,
      stdout: secondStopOut,
      stderr: new PassThrough(),
    });
    assert.equal(await runDaemonCommand(secondStopCtx, 'stop'), ExitCode.Ok);
    assert.match(getSecondStopOut(), /not running/i);
  });

  it('foreground refuses with exit 1 when already running', async () => {
    const { ctx, getStderr } = await makeTestCtx();

    assert.equal(await runDaemonCommand(ctx, 'start'), ExitCode.Ok);

    const fgCode = await runDaemonCommand(ctx, 'foreground');
    assert.equal(fgCode, ExitCode.Error);
    assert.match(getStderr(), /already running/i);
  });

  it('foreground spawns entry, forwards SIGTERM, and exits with child exit code', async () => {
    const { root, env, ctx } = await makeTestCtx();
    const exitEntry = path.join(root, 'exit-42.mjs');
    await fs.writeFile(exitEntry, 'process.exit(42);\n', 'utf8');
    env.TILDE_AGENTD_ENTRY = exitEntry;

    const code = await runDaemonCommand(ctx, 'foreground');
    assert.equal(code, 42);

    // Verify SIGTERM forwarding via CLI main entrypoint
    const sigMarker = path.join(root, 'sigterm.marker');
    const readyMarker = path.join(root, 'ready.marker');
    const sigEntry = path.join(root, 'sig-forward.mjs');
    await fs.writeFile(
      sigEntry,
      [
        "import fs from 'node:fs';",
        `process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(sigMarker)}, 'SIGTERM'); process.exit(0); });`,
        `fs.writeFileSync(${JSON.stringify(readyMarker)}, 'ready');`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const cliMain = path.resolve(import.meta.dirname, '..', 'main.js');
    // Confirm resolveDaemonEntry still resolves the real entry by default when env override isn't set
    assert.ok(resolveDaemonEntry({}).endsWith(path.join('dist', 'main.js')));

    const cliChild = spawn(process.execPath, [cliMain, 'daemon', 'foreground'], {
      env: { ...env, TILDE_AGENTD_ENTRY: sigEntry },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          await fs.access(readyMarker);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      await fs.access(readyMarker);

      cliChild.kill('SIGTERM');

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for foreground exit')), 5000);
        cliChild.once('exit', (c) => {
          clearTimeout(timer);
          resolve(c);
        });
      });

      assert.equal(exitCode, 0);
      assert.equal(await fs.readFile(sigMarker, 'utf8'), 'SIGTERM');
    } finally {
      if (cliChild.exitCode === null) {
        cliChild.kill('SIGKILL');
      }
    }
  });
});
