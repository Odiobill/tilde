import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ElevationBroker, PlanAlreadySettledError, PlanStore, renderPlanShellScript } from '@tilde/linux';
import type { PlanCheckPayload, PlanStep } from '@tilde/protocol';
import {
  buildSudoArgv,
  handoffFromPlan,
  HandoffRejectedError,
  runSudoHandoff,
  verifyHandoffArtifacts,
  type HandoffRequest,
} from './handoff.js';
import { findExecutable } from './system.js';

const realSetsid = await findExecutable('setsid');
const currentUid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    await sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${filePath}`);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

interface HandoffFixture {
  tmpDir: string;
  runsDir: string;
  sudoBin: string;
  argvLogPath: string;
  planId: string;
  request: HandoffRequest;
  pidPath: string;
}

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function createFixture(
  steps: PlanStep[],
  options?: { runsDirName?: string; planId?: string; fakeSudoBody?: string },
): Promise<HandoffFixture> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-handoff-test-'));
  tempDirs.push(tmpDir);

  const runsDir = path.join(tmpDir, options?.runsDirName ?? 'runs');
  await fs.mkdir(runsDir, { mode: 0o700 });

  const planId = options?.planId ?? 'plan_test-1';
  const scriptPath = path.join(runsDir, `${planId}.sh`);
  const logPath = path.join(runsDir, `${planId}.log`);
  const exitPath = path.join(runsDir, `${planId}.exit`);
  const pidPath = path.join(runsDir, `${planId}.pid`);

  await fs.writeFile(scriptPath, renderPlanShellScript(steps), { mode: 0o700 });
  await fs.writeFile(logPath, '', { mode: 0o600 });
  await fs.writeFile(`${exitPath}.ready`, '', { mode: 0o600 });

  const argvLogPath = path.join(tmpDir, 'sudo-argv.log');
  const sudoBin = path.join(tmpDir, 'fake-sudo');
  const sudoScript =
    options?.fakeSudoBody ??
    [
      '#!/bin/sh',
      'if [ "${1:-}" = "--" ]; then',
      '  shift',
      'fi',
      `printf '%s\\n' "$*" >> ${shellQuote(argvLogPath)}`,
      'exec "$@"',
      '',
    ].join('\n');
  await fs.writeFile(sudoBin, sudoScript, { mode: 0o700 });

  const request: HandoffRequest = {
    planId,
    conversationId: 'conv_test',
    summary: 'Test elevated plan',
    steps,
    scriptPath,
    logPath,
    exitPath,
  };

  return { tmpDir, runsDir, sudoBin, argvLogPath, planId, request, pidPath };
}

function makePlanPayload(overrides?: Partial<PlanCheckPayload>): PlanCheckPayload {
  return {
    planId: 'plan_1',
    conversationId: 'conv_1',
    summary: 'Install package',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'echo ok' }],
    status: 'awaiting_elevation',
    elevationMode: 'tty_sudo',
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:00:00.000Z',
    scriptPath: '/tmp/runs/plan_1.sh',
    logPath: '/tmp/runs/plan_1.log',
    exitPath: '/tmp/runs/plan_1.exit',
    ...overrides,
  };
}

afterEach(async () => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('handoffFromPlan', () => {
  it('returns a HandoffRequest only for awaiting_elevation tty_sudo plans with all three paths', () => {
    const plan = makePlanPayload();
    const request = handoffFromPlan(plan);
    assert.deepEqual(request, {
      planId: 'plan_1',
      conversationId: 'conv_1',
      summary: 'Install package',
      steps: [{ kind: 'shell', command: 'echo ok' }],
      scriptPath: '/tmp/runs/plan_1.sh',
      logPath: '/tmp/runs/plan_1.log',
      exitPath: '/tmp/runs/plan_1.exit',
    });

    assert.equal(handoffFromPlan(makePlanPayload({ status: 'pending' })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ status: 'running' })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ elevationMode: 'pkexec' })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ elevationMode: 'none' })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ scriptPath: undefined })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ logPath: undefined })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ exitPath: undefined })), undefined);
    assert.equal(handoffFromPlan(makePlanPayload({ scriptPath: '' })), undefined);
  });
});

describe('verifyHandoffArtifacts and buildSudoArgv', () => {
  it('rejects a tampered script without invoking sudo', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo clean' }]);
    await fs.appendFile(fixture.request.scriptPath, 'rm -rf ~\n');

    const result = await runSudoHandoff(fixture.request, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: fixture.sudoBin,
      setsidBin: realSetsid ?? '/bin/true',
      uid: currentUid,
      hasTty: true,
    });

    assert.equal(result.status, 'rejected');
    assert.equal(await pathExists(fixture.argvLogPath), false);
  });

  it('rejects a symlinked script', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo safe' }]);
    const realScript = path.join(fixture.tmpDir, 'real.sh');
    await fs.rename(fixture.request.scriptPath, realScript);
    await fs.symlink(realScript, fixture.request.scriptPath);

    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );

    const result = await runSudoHandoff(fixture.request, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: fixture.sudoBin,
      setsidBin: realSetsid ?? '/bin/true',
      uid: currentUid,
      hasTty: true,
    });
    assert.equal(result.status, 'rejected');
    assert.equal(await pathExists(fixture.argvLogPath), false);
  });

  it('rejects a script path outside runsDir', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo safe' }]);
    const outsideScript = path.join(fixture.tmpDir, `${fixture.planId}.sh`);
    await fs.copyFile(fixture.request.scriptPath, outsideScript);
    await fs.chmod(outsideScript, 0o700);

    const badRequest: HandoffRequest = {
      ...fixture.request,
      scriptPath: outsideScript,
    };

    await assert.rejects(
      () => verifyHandoffArtifacts(badRequest, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );

    const result = await runSudoHandoff(badRequest, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: fixture.sudoBin,
      setsidBin: realSetsid ?? '/bin/true',
      uid: currentUid,
      hasTty: true,
    });
    assert.equal(result.status, 'rejected');
    assert.equal(await pathExists(fixture.argvLogPath), false);
  });

  it('rejects path traversal in planId and symlinked log/exit/pid paths', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo safe' }]);

    await assert.rejects(
      () =>
        verifyHandoffArtifacts(
          {
            ...fixture.request,
            planId: '../evil',
            scriptPath: path.join(fixture.runsDir, '../evil.sh'),
            logPath: path.join(fixture.runsDir, '../evil.log'),
            exitPath: path.join(fixture.runsDir, '../evil.exit'),
          },
          fixture.runsDir,
          currentUid,
        ),
      HandoffRejectedError,
    );

    const target = path.join(fixture.tmpDir, 'target');
    await fs.writeFile(target, '');
    await fs.unlink(fixture.request.logPath);
    await fs.symlink(target, fixture.request.logPath);
    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );
    await fs.unlink(fixture.request.logPath);
    await fs.writeFile(fixture.request.logPath, '', { mode: 0o600 });

    await fs.symlink(target, fixture.request.exitPath);
    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );
    await fs.unlink(fixture.request.exitPath);

    await fs.symlink(target, fixture.pidPath);
    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );
  });

  it('rejects wrong owner uid and group/world-writable scripts', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo safe' }]);

    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid + 1),
      HandoffRejectedError,
    );

    await fs.chmod(fixture.request.scriptPath, 0o720);
    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );

    await fs.chmod(fixture.request.scriptPath, 0o702);
    await assert.rejects(
      () => verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid),
      HandoffRejectedError,
    );
  });

  it('reports unavailable without a tty or setsid or sudo', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo hi' }]);

    const noTty = await runSudoHandoff(fixture.request, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: fixture.sudoBin,
      setsidBin: realSetsid ?? '/bin/true',
      uid: currentUid,
      hasTty: false,
    });
    assert.equal(noTty.status, 'unavailable');

    const noSetsid = await runSudoHandoff(fixture.request, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: fixture.sudoBin,
      setsidBin: '/nonexistent/setsid',
      uid: currentUid,
      hasTty: true,
    });
    assert.equal(noSetsid.status, 'unavailable');
    assert.match(noSetsid.reason, /setsid/);

    const noSudo = await runSudoHandoff(fixture.request, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: '/nonexistent/sudo',
      setsidBin: realSetsid ?? '/bin/true',
      uid: currentUid,
      hasTty: true,
    });
    assert.equal(noSudo.status, 'unavailable');
    assert.match(noSudo.reason, /sudo/);

    assert.equal(await pathExists(fixture.argvLogPath), false);
  });

  it('reports auth_failed when sudo exits non-zero and restores signal listeners', async () => {
    const fixture = await createFixture([{ kind: 'shell', command: 'echo nope' }], {
      fakeSudoBody: '#!/bin/sh\nexit 1\n',
    });

    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigquit = process.listenerCount('SIGQUIT');
    const beforeSigtstp = process.listenerCount('SIGTSTP');

    const result = await runSudoHandoff(fixture.request, {
      runsDir: fixture.runsDir,
      env: process.env,
      sudoBin: fixture.sudoBin,
      setsidBin: realSetsid ?? '/bin/true',
      uid: currentUid,
      hasTty: true,
    });

    assert.deepEqual(result, { status: 'auth_failed', exitCode: 1 });
    assert.equal(await pathExists(fixture.request.exitPath), false);
    assert.equal(process.listenerCount('SIGINT'), beforeSigint);
    assert.equal(process.listenerCount('SIGQUIT'), beforeSigquit);
    assert.equal(process.listenerCount('SIGTSTP'), beforeSigtstp);
  });

  it('buildSudoArgv keeps hostile paths as single literal arguments', () => {
    const runsDir = '/tmp/tilde runs $(touch pwned)';
    const request: HandoffRequest = {
      planId: 'plan_hostile',
      conversationId: 'conv_1',
      summary: 'Hostile path check',
      steps: [{ kind: 'shell', command: 'echo ok' }],
      scriptPath: path.join(runsDir, 'plan_hostile.sh'),
      logPath: path.join(runsDir, 'plan_hostile.log'),
      exitPath: path.join(runsDir, 'plan_hostile.exit'),
    };
    const pidPath = path.join(runsDir, 'plan_hostile.pid');

    const argv = buildSudoArgv(
      request,
      { sudo: '/usr/bin/sudo', setsid: '/usr/bin/setsid' },
      pidPath,
    );

    assert.equal(argv.length, 12);
    assert.equal(argv[0], '/usr/bin/sudo');
    assert.equal(argv[1], '--');
    assert.equal(argv[2], '/bin/sh');
    assert.equal(argv[3], '-c');
    assert.ok(!argv[4].includes(runsDir));
    assert.equal(argv[5], 'tilde-handoff');
    assert.equal(argv[6], '/usr/bin/setsid');
    assert.equal(
      argv[7],
      'echo $$ >"$4"; "$1" </dev/null >>"$2" 2>&1; rc=$?; printf "%s\\n" "$rc" >"$3.tmp"; chown "${SUDO_UID:-0}:${SUDO_GID:-0}" "$3.tmp" "$4" 2>/dev/null; mv -f "$3.tmp" "$3"',
    );
    assert.equal(argv[8], request.scriptPath);
    assert.equal(argv[9], request.logPath);
    assert.equal(argv[10], request.exitPath);
    assert.equal(argv[11], pidPath);
  });
});

describe(
  'runSudoHandoff detached execution',
  { skip: realSetsid ? false : 'setsid binary not found in PATH' },
  () => {
    async function preparePausedHandoff() {
      const fixture = await createFixture([]);
      const store = new PlanStore(fixture.runsDir);
      const plan = await store.create({
        conversationId: '1',
        summary: 'Test handoff',
        requiresRoot: true,
        steps: [{ kind: 'shell', command: 'echo once; sleep 0.1' }],
      });
      const detach = new AbortController();
      const awaiting = await new ElevationBroker(store).executePlan(plan.planId, {
        mode: 'tty_sudo',
        detachSignal: detach.signal,
        onElevationHandoff: () => detach.abort(),
      });
      const request = handoffFromPlan(awaiting)!;
      const run = (sudoBin = fixture.sudoBin) => runSudoHandoff(request, {
        runsDir: fixture.runsDir,
        env: process.env,
        sudoBin,
        setsidBin: realSetsid!,
        hasTty: true,
      });
      return { store, request, run, argvLogPath: fixture.argvLogPath };
    }

    it('revokes an outstanding launch when the daemon skips a paused plan', async () => {
      const { store, request, run, argvLogPath } = await preparePausedHandoff();
      await store.transition(request.planId, 'awaiting_elevation', { status: 'skipped' });
      assert.equal((await run()).status, 'rejected');
      assert.equal(await pathExists(argvLogPath), false);
    });

    it('executes a shared handoff once across simultaneous terminals and stale retries', async () => {
      const { store, request, run } = await preparePausedHandoff();
      assert.equal((await run('/bin/false')).status, 'auth_failed');
      const results = await Promise.all([run(), run()]);
      assert.deepEqual(results.map((result) => result.status).sort(), ['rejected', 'started']);
      await assert.rejects(
        store.transition(request.planId, 'awaiting_elevation', { status: 'skipped' }),
        PlanAlreadySettledError,
      );
      await assert.rejects(
        store.transition(request.planId, 'awaiting_elevation', { status: 'running', elevationMode: 'pkexec' }),
        PlanAlreadySettledError,
      );
      await waitForFile(request.exitPath, 2000);
      assert.equal(await fs.readFile(request.logPath, 'utf8'), 'once\n');
      const pidPath = path.join(store.runsDir, `${request.planId}.pid`);
      const pid = await fs.readFile(pidPath, 'utf8');
      assert.equal((await run()).status, 'rejected');
      assert.equal(await fs.readFile(pidPath, 'utf8'), pid);
      const settled = await new ElevationBroker(store).watchRunningPlan(request.planId);
      assert.equal(settled.status, 'completed');
    });

    it('runs the frozen script detached and writes log, exit receipt, and pid', async () => {
      const fixture = await createFixture([
        { kind: 'shell', command: 'echo hello-root; exit 3' },
      ]);
      // Write a stale pid file to verify runSudoHandoff clears it before spawning sudo.
      await fs.writeFile(fixture.pidPath, '999999\n');

      const result = await runSudoHandoff(fixture.request, {
        runsDir: fixture.runsDir,
        env: process.env,
        sudoBin: fixture.sudoBin,
        setsidBin: realSetsid!,
        uid: currentUid,
        hasTty: true,
      });

      assert.equal(result.status, 'started');
      assert.equal(typeof result.pid, 'number');
      assert.ok(Number.isInteger(result.pid) && result.pid! > 0);
      assert.notEqual(result.pid, 999999);
      spawnedPids.push(result.pid!);

      const exitContent = await waitForFile(fixture.request.exitPath, 2000);
      assert.equal(exitContent, '3\n');

      const logContent = await fs.readFile(fixture.request.logPath, 'utf8');
      assert.match(logContent, /hello-root/);

      const argvLog = await fs.readFile(fixture.argvLogPath, 'utf8');
      assert.match(argvLog, /tilde-handoff/);
    });

    it('keeps running after the client process is SIGKILLed', async () => {
      const fixture = await createFixture([
        { kind: 'shell', command: 'sleep 1; echo survived' },
      ]);

      const handoffModuleUrl = new URL('./handoff.js', import.meta.url).href;
      const script = [
        `import { runSudoHandoff } from ${JSON.stringify(handoffModuleUrl)};`,
        `const request = ${JSON.stringify(fixture.request)};`,
        `const options = {`,
        `  runsDir: ${JSON.stringify(fixture.runsDir)},`,
        `  env: process.env,`,
        `  sudoBin: ${JSON.stringify(fixture.sudoBin)},`,
        `  setsidBin: ${JSON.stringify(realSetsid!)},`,
        `  uid: ${JSON.stringify(currentUid)},`,
        `  hasTty: true,`,
        `};`,
        `const result = await runSudoHandoff(request, options);`,
        `if (result.status !== 'started' || !result.pid) {`,
        `  console.error('unexpected result:', result);`,
        `  process.exit(2);`,
        `}`,
        `console.log('STARTED ' + result.pid);`,
        `await new Promise((resolve) => setTimeout(resolve, 10000));`,
      ].join('\n');

      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      const detachedPid = await new Promise<number>((resolve, reject) => {
        let stdout = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`Child did not print STARTED in time. stderr=${stderr}`));
        }, 5000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const match = /^STARTED (\d+)\r?$/m.exec(stdout);
          if (match) {
            clearTimeout(timer);
            resolve(Number.parseInt(match[1], 10));
          }
        });

        child.once('exit', (code) => {
          if (!/^STARTED \d+/m.test(stdout)) {
            clearTimeout(timer);
            reject(new Error(`Child exited early with code ${code}. stdout=${stdout} stderr=${stderr}`));
          }
        });
      });

      spawnedPids.push(detachedPid);
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      child.kill('SIGKILL');
      await exited;

      const exitContent = await waitForFile(fixture.request.exitPath, 3000);
      assert.equal(exitContent, '0\n');

      const logContent = await fs.readFile(fixture.request.logPath, 'utf8');
      assert.match(logContent, /survived/);
    });

    it('executes hostile runsDir paths with spaces and command substitution safely', async () => {
      const fixture = await createFixture([{ kind: 'shell', command: 'echo hostile-ok' }], {
        runsDirName: 'runs with space $(touch pwned)',
      });

      const result = await runSudoHandoff(fixture.request, {
        runsDir: fixture.runsDir,
        env: process.env,
        sudoBin: fixture.sudoBin,
        setsidBin: realSetsid!,
        uid: currentUid,
        hasTty: true,
      });

      assert.equal(result.status, 'started');
      if (result.pid) {
        spawnedPids.push(result.pid);
      }

      const exitContent = await waitForFile(fixture.request.exitPath, 2000);
      assert.equal(exitContent, '0\n');

      const logContent = await fs.readFile(fixture.request.logPath, 'utf8');
      assert.match(logContent, /hostile-ok/);

      assert.equal(await pathExists(path.join(process.cwd(), 'pwned')), false);
      assert.equal(await pathExists(path.join(fixture.tmpDir, 'pwned')), false);
      assert.equal(await pathExists(path.join(fixture.runsDir, 'pwned')), false);
    });

    it('accepts and executes plans with write_file (trailing newline) and edit_file steps', async () => {
      const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-handoff-files-'));
      tempDirs.push(targetRoot);
      const targetFile = path.join(targetRoot, 'config.ini');

      const steps: PlanStep[] = [
        { kind: 'write_file', path: targetFile, content: 'mode=old\nkeep=true\n' },
        { kind: 'edit_file', path: targetFile, oldText: 'mode=old', newText: 'mode=new' },
      ];
      const fixture = await createFixture(steps);

      await verifyHandoffArtifacts(fixture.request, fixture.runsDir, currentUid);

      const result = await runSudoHandoff(fixture.request, {
        runsDir: fixture.runsDir,
        env: process.env,
        sudoBin: fixture.sudoBin,
        setsidBin: realSetsid!,
        uid: currentUid,
        hasTty: true,
      });

      assert.equal(result.status, 'started');
      if (result.pid) {
        spawnedPids.push(result.pid);
      }

      const exitContent = await waitForFile(fixture.request.exitPath, 3000);
      assert.equal(exitContent, '0\n');
      assert.equal(await fs.readFile(targetFile, 'utf8'), 'mode=new\nkeep=true\n');
    });

    it('rejects a second launch when .claimed already exists without invoking sudo', async () => {
      const fixture = await createFixture([{ kind: 'shell', command: 'echo once' }]);
      await fs.writeFile(`${fixture.request.exitPath}.claimed`, 'claimed\n', { mode: 0o600 });

      const result = await runSudoHandoff(fixture.request, {
        runsDir: fixture.runsDir,
        env: process.env,
        sudoBin: fixture.sudoBin,
        setsidBin: realSetsid!,
        uid: currentUid,
        hasTty: true,
      });

      assert.equal(result.status, 'rejected');
      assert.equal(await pathExists(fixture.argvLogPath), false);
    });
  },
);
