import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  acquireMaintenance,
  resolveRuntimePaths,
  type RuntimePaths,
} from '@tilde/protocol';
import { withStoppedWebStore } from '@tilde/web';
import {
  ensureDaemon,
  getDaemonStatus,
  resolveDaemonEntry,
  stopDaemon,
} from './autostart.js';
import { runWebCommand } from './commands/web.js';
import { connectDaemon, DaemonUnavailableError } from './client.js';
import { createCliContext } from './context.js';
import { findExecutable, probeSystemdUser, runCommand, SYSTEMD_UNIT } from './system.js';
import { makeTempPaths } from './test-helpers.js';

interface CleanupEntry {
  root: string;
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
}

const cleanups: CleanupEntry[] = [];

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function findDaemonPidsForXdgDataHome(
  xdgDataHome: string,
  entryNeedle: string,
): Promise<number[]> {
  const entries = await fs.readdir('/proc');
  const matches: number[] = [];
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
      const [cmdlineBuf, environBuf] = await Promise.all([
        fs.readFile(`/proc/${pid}/cmdline`),
        fs.readFile(`/proc/${pid}/environ`),
      ]);
      const cmdline = cmdlineBuf.toString('utf8');
      const envVars = environBuf.toString('utf8').split('\0');
      if (cmdline.includes(entryNeedle) && envVars.includes(expectedEnv)) {
        matches.push(pid);
      }
    } catch {
      // Process may have exited or belong to another user.
    }
  }
  return matches;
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

async function setupEnv(options?: {
  systemctlScript?: string;
  includeSystemPath?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
}): Promise<{ root: string; paths: RuntimePaths; env: NodeJS.ProcessEnv; binDir: string }> {
  const { root, paths, env: baseEnv } = await makeTempPaths();
  const binDir = path.join(root, 'bin');
  await fs.mkdir(binDir, { recursive: true });

  if (options?.systemctlScript !== undefined) {
    const systemctlPath = path.join(binDir, 'systemctl');
    await fs.writeFile(systemctlPath, options.systemctlScript, { mode: 0o755 });
  }

  const includeSystemPath = options?.includeSystemPath ?? true;
  const pathValue = includeSystemPath
    ? `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`
    : binDir;

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: pathValue,
    ...options?.extraEnv,
  };

  cleanups.push({ root, paths, env });
  return { root, paths, env, binDir };
}

afterEach(async () => {
  for (const entry of cleanups.splice(0)) {
    try {
      await stopDaemon({ paths: entry.paths, env: entry.env, timeoutMs: 3000 });
    } catch {
      // Best-effort graceful stop before fallback kill.
    }
    if (entry.env.XDG_DATA_HOME) {
      await killProcessesForXdgDataHome(entry.env.XDG_DATA_HOME);
    }
    await fs.rm(entry.root, { recursive: true, force: true });
  }
});

describe('system helpers', () => {
  it('finds executables on PATH and returns undefined when absent', async () => {
    const { env, binDir } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 0\n',
      includeSystemPath: false,
    });
    const found = await findExecutable('systemctl', env);
    assert.equal(found, path.join(binDir, 'systemctl'));
    assert.equal(await findExecutable('definitely-not-installed-xyz', env), undefined);
  });

  it('runCommand never throws on non-zero exit codes and captures stdout/stderr', async () => {
    const res = await runCommand(process.execPath, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err"); process.exit(7);',
    ]);
    assert.equal(res.code, 7);
    assert.equal(res.stdout, 'out');
    assert.equal(res.stderr, 'err');
  });

  it('runCommand terminates commands that exceed timeoutMs', async () => {
    const res = await runCommand(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000);'],
      { timeoutMs: 50 },
    );
    assert.equal(res.code, null);
  });

  it('probeSystemdUser returns all false when systemctl is missing', async () => {
    const { env } = await setupEnv({ includeSystemPath: false });
    const probe = await probeSystemdUser(env);
    assert.deepEqual(probe, {
      available: false,
      unitInstalled: false,
      unitActive: false,
      unitEnabled: false,
    });
  });
});

describe('daemon autostart', () => {
  it('spawns a detached daemon when no systemd unit is installed', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });

    const started = await ensureDaemon({ paths, env });
    assert.equal(started.running, true);
    assert.equal(started.started, true);
    assert.equal(started.manager, 'spawned');
    assert.equal(started.socketPath, paths.socketPath);
    assert.equal(typeof started.pid, 'number');
    assert.notEqual(started.pid, process.pid);

    const client = await connectDaemon(paths.socketPath);
    try {
      const health = await client.call('health', undefined);
      assert.equal(health.ok, true);
      assert.equal(health.pid, started.pid);
    } finally {
      client.close();
    }

    const logStat = await fs.stat(path.join(paths.dataDir, 'agentd.log'));
    assert.equal(logStat.mode & 0o777, 0o600);
  });

  it('returns immediately when the daemon is already running', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });

    const first = await ensureDaemon({ paths, env });
    assert.equal(first.started, true);

    const second = await ensureDaemon({ paths, env });
    assert.equal(second.running, true);
    assert.equal(second.started, false);
    assert.equal(second.pid, first.pid);
  });

  it('concurrent ensureDaemon calls converge on one daemon', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });

    const results = await Promise.all([
      ensureDaemon({ paths, env }),
      ensureDaemon({ paths, env }),
      ensureDaemon({ paths, env }),
    ]);

    assert.equal(results.length, 3);
    assert.equal(results.filter((r) => r.started).length, 1);
    const pid = results[0].pid;
    assert.equal(typeof pid, 'number');
    assert.equal(results[1].pid, pid);
    assert.equal(results[2].pid, pid);

    await new Promise((resolve) => setTimeout(resolve, 500));

    const entry = resolveDaemonEntry(env);
    const livePids = await findDaemonPidsForXdgDataHome(env.XDG_DATA_HOME!, entry);
    assert.deepEqual(livePids, [pid]);
  });

  it('concurrent ensureDaemon calls propagate fast startup crash without respawn-looping', async () => {
    const { root, paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });
    const countFile = path.join(root, 'spawn-count.log');
    const crashingEntry = path.join(root, 'crash-once.mjs');
    await fs.writeFile(
      crashingEntry,
      [
        "import fs from 'node:fs';",
        `fs.appendFileSync(${JSON.stringify(countFile)}, 'spawn\\n');`,
        'console.error("boom: fatal init");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    env.TILDE_AGENTD_ENTRY = crashingEntry;

    const startedAt = Date.now();
    const settled = await Promise.allSettled([
      ensureDaemon({ paths, env, timeoutMs: 4000 }),
      ensureDaemon({ paths, env, timeoutMs: 4000 }),
      ensureDaemon({ paths, env, timeoutMs: 4000 }),
    ]);
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 1500, `Expected fast propagation (<1500 ms), took ${elapsedMs} ms`);
    for (const outcome of settled) {
      assert.equal(outcome.status, 'rejected');
      assert.ok(outcome.reason instanceof DaemonUnavailableError);
      assert.match(outcome.reason.message, /boom: fatal init/);
    }

    const spawns = (await fs.readFile(countFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(spawns.length, 1);
  });

  it('concurrent waiter with longer budget succeeds when short-timeout leader expires', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });

    const [shortOutcome, longOutcome] = await Promise.allSettled([
      ensureDaemon({ paths, env, timeoutMs: 60 }),
      ensureDaemon({ paths, env, timeoutMs: 6000 }),
    ]);

    assert.equal(shortOutcome.status, 'rejected');
    assert.ok(shortOutcome.reason instanceof DaemonUnavailableError);
    assert.equal(longOutcome.status, 'fulfilled');
    assert.equal(longOutcome.value.running, true);
  });

  it('uses systemctl --user start when the unit is installed', async () => {
    const { root, paths, env } = await setupEnv();
    const argvLog = path.join(root, 'systemctl-argv.log');
    const pidFile = path.join(root, 'systemd-daemon.pid');
    const daemonEntry = resolveDaemonEntry(env);
    const daemonLog = path.join(paths.dataDir, 'agentd.log');

    const fakeSystemctl = `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(argvLog)}
case "$1 $2" in
  "--user show-environment")
    exit 0
    ;;
  "--user cat")
    if [ "$3" = "${SYSTEMD_UNIT}" ]; then
      exit 0
    fi
    exit 1
    ;;
  "--user is-active")
    if [ -f ${shellQuote(pidFile)} ] && kill -0 "$(cat ${shellQuote(pidFile)})" 2>/dev/null; then
      printf 'active\\n'
      exit 0
    fi
    printf 'inactive\\n'
    exit 3
    ;;
  "--user is-enabled")
    printf 'enabled\\n'
    exit 0
    ;;
  "--user start")
    mkdir -p ${shellQuote(paths.dataDir)}
    chmod 700 ${shellQuote(paths.dataDir)}
    ${shellQuote(process.execPath)} ${shellQuote(daemonEntry)} --foreground </dev/null >>${shellQuote(daemonLog)} 2>&1 &
    printf '%s' "$!" > ${shellQuote(pidFile)}
    exit 0
    ;;
  "--user stop")
    if [ -f ${shellQuote(pidFile)} ]; then
      kill -TERM "$(cat ${shellQuote(pidFile)})" 2>/dev/null || true
      rm -f ${shellQuote(pidFile)}
    fi
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`;
    await fs.writeFile(path.join(root, 'bin', 'systemctl'), fakeSystemctl, { mode: 0o755 });

    const started = await ensureDaemon({ paths, env });
    assert.equal(started.running, true);
    assert.equal(started.started, true);
    assert.equal(started.manager, 'systemd');

    const logContent = await fs.readFile(argvLog, 'utf8');
    assert.ok(
      logContent.includes(`--user start ${SYSTEMD_UNIT}`),
      `Expected log to contain "--user start ${SYSTEMD_UNIT}", got:\n${logContent}`,
    );

    const status = await getDaemonStatus(paths, env);
    assert.equal(status.running, true);
    assert.equal(status.manager, 'systemd');

    const stopped = await stopDaemon({ paths, env });
    assert.equal(stopped.wasRunning, true);
    const stopLogContent = await fs.readFile(argvLog, 'utf8');
    assert.ok(stopLogContent.includes(`--user stop ${SYSTEMD_UNIT}`));
  });

  it('surfaces the daemon log tail on startup failure', async () => {
    const { root, paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });
    const failingEntry = path.join(root, 'failing-daemon.mjs');
    await fs.writeFile(
      failingEntry,
      'console.error("boom: cannot open state");\nprocess.exit(1);\n',
      'utf8',
    );
    env.TILDE_AGENTD_ENTRY = failingEntry;

    await assert.rejects(
      () => ensureDaemon({ paths, env, timeoutMs: 1500 }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonUnavailableError);
        assert.ok(
          err.message.includes('boom: cannot open state'),
          `Expected error message to contain log line, got: ${err.message}`,
        );
        assert.ok(
          err.message.trimEnd().endsWith('boom: cannot open state'),
          `Expected error message to end with log tail, got: ${err.message}`,
        );
        return true;
      },
    );
  });

  it('falls back to detached spawn when systemctl --user start exits non-zero', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: `#!/bin/sh
case "$1 $2" in
  "--user show-environment"|"--user cat")
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`,
    });

    const started = await ensureDaemon({ paths, env });
    assert.equal(started.running, true);
    assert.equal(started.started, true);
    assert.equal(started.manager, 'spawned');
  });

  it('caps hung systemctl --user start to reserve budget for fallback spawn', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: `#!/bin/sh
case "$1 $2" in
  "--user show-environment"|"--user cat")
    exit 0
    ;;
  "--user start")
    sleep 10
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`,
    });

    const started = await ensureDaemon({ paths, env, timeoutMs: 2500 });
    assert.equal(started.running, true);
    assert.equal(started.started, true);
    assert.equal(started.manager, 'spawned');
  });

  it('does not spawn an orphan daemon when systemd probe/start exhausts a tiny deadline', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: `#!/bin/sh
case "$1 $2" in
  "--user show-environment"|"--user cat")
    exit 0
    ;;
  "--user start")
    sleep 10
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`,
    });

    await assert.rejects(
      () => ensureDaemon({ paths, env, timeoutMs: 120 }),
      DaemonUnavailableError,
    );

    await new Promise((resolve) => setTimeout(resolve, 200));
    const entry = resolveDaemonEntry(env);
    const livePids = await findDaemonPidsForXdgDataHome(env.XDG_DATA_HOME!, entry);
    assert.deepEqual(livePids, []);
  });

  it('surfaces only the last 20 lines of agentd.log on timeout', async () => {
    const { root, paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });
    const noisyHangEntry = path.join(root, 'noisy-hang-daemon.mjs');
    await fs.writeFile(
      noisyHangEntry,
      [
        'for (let i = 1; i <= 25; i += 1) {',
        '  console.error(`log-line-${i}`);',
        '}',
        'setTimeout(() => {}, 10000);',
      ].join('\n'),
      'utf8',
    );
    env.TILDE_AGENTD_ENTRY = noisyHangEntry;

    await assert.rejects(
      () => ensureDaemon({ paths, env, timeoutMs: 300 }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonUnavailableError);
        assert.equal(err.message.includes('log-line-5\n'), false);
        assert.ok(err.message.includes('log-line-6'));
        assert.ok(err.message.trimEnd().endsWith('log-line-25'));
        return true;
      },
    );
  });

  it('TILDE_NO_AUTOSTART=1 never spawns', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
      extraEnv: { TILDE_NO_AUTOSTART: '1' },
    });

    await assert.rejects(
      () => ensureDaemon({ paths, env }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonUnavailableError);
        assert.match(err.message, /auto-start disabled/i);
        return true;
      },
    );

    await assert.rejects(() => fs.lstat(path.join(paths.dataDir, 'agentd.log')), {
      code: 'ENOENT',
    });
    await assert.rejects(() => fs.lstat(paths.socketPath), { code: 'ENOENT' });

    const ctx = createCliContext({ env, paths });
    await assert.rejects(() => ctx.connect(), DaemonUnavailableError);
  });

  it('CliContext.connect auto-starts daemon by default and skips autostart when false', async () => {
    const { paths, env } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });

    const ctx = createCliContext({ env, paths });
    await assert.rejects(() => ctx.connect({ autostart: false }), DaemonUnavailableError);

    const client = await ctx.connect();
    try {
      const health = await client.call('health', undefined);
      assert.equal(health.ok, true);
    } finally {
      client.close();
    }
  });

  it('one data root blocks two runtime directories during maintenance', async () => {
    const { root, paths: pathsA, env: envA } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });
    const spawnLog = path.join(root, 'spawned.log');
    const spyEntry = path.join(root, 'spy-daemon.mjs');
    await fs.writeFile(
      spyEntry,
      `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n'); process.exit(0);\n`,
      'utf8',
    );

    const runtimeB = path.join(root, 'runtime-other');
    const envB: NodeJS.ProcessEnv = {
      ...envA,
      XDG_RUNTIME_DIR: runtimeB,
      TILDE_AGENTD_ENTRY: spyEntry,
    };
    const pathsB = resolveRuntimePaths(envB);

    const maint = await acquireMaintenance(pathsA, { reason: 'backup' });
    try {
      const startWithOtherRuntime = () => ensureDaemon({ paths: pathsB, env: envB });
      await assert.rejects(startWithOtherRuntime(), { code: 'MAINTENANCE' });
      const spawned = await fs
        .readFile(spawnLog, 'utf8')
        .then((raw) => raw.trim().split('\n').filter(Boolean))
        .catch(() => [] as string[]);
      assert.equal(spawned.length, 0);
    } finally {
      await maint.release();
    }
  });

  it('maintenance drain path stops a running daemon owned via another runtime directory', async () => {
    const { root, paths: pathsA, env: envA } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });

    const started = await ensureDaemon({ paths: pathsA, env: envA });
    assert.equal(started.running, true);

    const runtimeB = path.join(root, 'runtime-maint');
    const envB: NodeJS.ProcessEnv = {
      ...envA,
      XDG_RUNTIME_DIR: runtimeB,
    };
    const pathsB = resolveRuntimePaths(envB);

    const maint = await acquireMaintenance(pathsB, { reason: 'drain-test' });
    try {
      const stopped = await stopDaemon({ paths: pathsB, env: envB });
      assert.equal(stopped.wasRunning, true);
      const statusA = await getDaemonStatus(pathsA, envA);
      assert.equal(statusA.running, false);
    } finally {
      await maint.release();
    }
  });

  it('blocks web startup and web store lock across runtime directories during maintenance', async () => {
    const { root, paths: pathsA, env: envA } = await setupEnv({
      systemctlScript: '#!/bin/sh\nexit 1\n',
    });
    const envB: NodeJS.ProcessEnv = {
      ...envA,
      XDG_RUNTIME_DIR: path.join(root, 'runtime-web-other'),
    };
    const pathsB = resolveRuntimePaths(envB);

    const maint = await acquireMaintenance(pathsA, { reason: 'web-fence-test' });
    try {
      await assert.rejects(
        () => withStoppedWebStore(pathsB, () => 'should-not-run'),
        { code: 'MAINTENANCE' },
      );

      let daemonCalls = 0;
      const ctx = createCliContext({ env: envB, paths: pathsB });
      await assert.rejects(
        () =>
          runWebCommand(
            ctx,
            { kind: 'web', action: 'start', foreground: false, json: false, local: false, allowInsecureHttp: false },
            {
              ensureDaemonFn: async () => {
                daemonCalls += 1;
                throw new Error('should not be called');
              },
            },
          ),
        { code: 'MAINTENANCE' },
      );
      assert.equal(daemonCalls, 0);
    } finally {
      await maint.release();
    }
  });
});
