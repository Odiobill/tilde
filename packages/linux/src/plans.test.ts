import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { PlanStep } from '@tilde/protocol';
import {
  checkMaintenanceReadiness,
  reconcileExecution,
} from './execution-evidence.js';
import {
  PlanAlreadySettledError,
  PlanNotFoundError,
  PlanStore,
  renderPlanShellScript,
} from './plans.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-linux-plans-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop();
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('PlanStore', () => {
  it('filters pending evidence by conversation and refreshes the index after a file changes', async () => {
    const store = new PlanStore(await makeTempDir());
    const p = await store.create({conversationId:'a',summary:'A',requiresRoot:false,steps:[]});
    const q = await store.create({conversationId:'b',summary:'B',requiresRoot:false,steps:[]});
    assert.deepEqual((await store.list('a', ['pending'])).map(v => v.planId), [p.planId]);
    await fs.writeFile(store.getPlanPath(p.planId), JSON.stringify({...p,status:'completed'}));
    assert.deepEqual(await store.list('a', ['pending']), []);
    assert.deepEqual((await store.list('b', ['pending'])).map(v => v.planId), [q.planId]);
  });
  it('creates and persists a frozen PlanCheckPayload atomically with 0600 mode', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);

    const steps: PlanStep[] = [
      { kind: 'write_file', path: path.join(root, 'out.txt'), content: 'hello\n' },
      { kind: 'shell', command: 'echo ok' },
    ];

    const created = await store.create({
      conversationId: 'conv-1',
      summary: 'Write config and check output',
      warning: 'Modifies sample output file',
      requiresRoot: false,
      steps,
    });

    // Mutating caller input afterwards must not affect the stored frozen payload
    steps.push({ kind: 'shell', command: 'echo mutated' });

    assert.equal(created.status, 'pending');
    assert.equal(created.conversationId, 'conv-1');
    assert.equal(created.summary, 'Write config and check output');
    assert.equal(created.warning, 'Modifies sample output file');
    assert.equal(created.requiresRoot, false);
    assert.equal(created.steps.length, 2);

    const planFile = path.join(runsDir, `${created.planId}.json`);
    const fileStat = await fs.stat(planFile);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const dirStat = await fs.stat(runsDir);
    assert.equal(dirStat.mode & 0o777, 0o700);

    const entries = await fs.readdir(runsDir);
    assert.deepEqual(entries, [`${created.planId}.json`]);

    const loaded = await store.get(created.planId);
    assert.deepEqual(loaded, created);

    const listed = await store.list('conv-1');
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], created);

    const otherList = await store.list('conv-other');
    assert.deepEqual(otherList, []);
  });

  it('rejects double transitions and frozen field mutation with PLAN_ALREADY_SETTLED', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);

    const created = await store.create({
      conversationId: 'conv-2',
      summary: 'Skip or complete check',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo initial' }],
    });

    // Concurrent approval race: only one transition from pending -> running may succeed
    const results = await Promise.allSettled([
      store.transition(created.planId, 'pending', { status: 'running', decision: 'proceed' }),
      store.transition(created.planId, 'pending', { status: 'running', decision: 'proceed' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof PlanAlreadySettledError);
    assert.equal((rejected[0].reason as { code?: string }).code, 'PLAN_ALREADY_SETTLED');

    // Attempt to mutate frozen fields during transition must be ignored
    const completed = await store.transition(created.planId, 'running', {
      status: 'completed',
      exitCode: 0,
      steps: [{ kind: 'shell', command: 'rm -rf /' }],
      summary: 'Tampered summary',
    });
    assert.equal(completed.summary, 'Skip or complete check');
    assert.deepEqual(completed.steps, [{ kind: 'shell', command: 'echo initial' }]);

    // Cannot approve an already completed plan
    await assert.rejects(
      () => store.transition(created.planId, 'pending', { status: 'running', decision: 'proceed' }),
      (err: unknown) =>
        err instanceof PlanAlreadySettledError &&
        err.code === 'PLAN_ALREADY_SETTLED' &&
        err.message.includes('PLAN_ALREADY_SETTLED'),
    );

    // Cannot approve an already skipped plan
    const skippedPlan = await store.create({
      conversationId: 'conv-2',
      summary: 'To skip',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo skip' }],
    });
    await store.transition(skippedPlan.planId, 'pending', { status: 'skipped', decision: 'skip' });
    await assert.rejects(
      () => store.transition(skippedPlan.planId, 'pending', { status: 'running', decision: 'proceed' }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === 'PLAN_ALREADY_SETTLED',
    );

    await assert.rejects(
      () => store.transition('missing-plan', 'pending', { status: 'running' }),
      (err: unknown) =>
        err instanceof PlanNotFoundError &&
        err.code === 'PLAN_NOT_FOUND',
    );
  });

  it('reconcileInterrupted settles running plans with .exit and marks dead/zombie PIDs without .exit as interrupted', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);

    // 1. Running plan with .exit = 0 and log file
    const okPlan = await store.create({
      conversationId: 'conv-rec',
      summary: 'Completed before crash',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo done' }],
    });
    const okLogPath = path.join(runsDir, `${okPlan.planId}.log`);
    const okExitPath = path.join(runsDir, `${okPlan.planId}.exit`);
    await fs.writeFile(okLogPath, 'step 1\nok output\n', { mode: 0o600 });
    await fs.writeFile(okExitPath, '0\n', { mode: 0o600 });
    await store.transition(okPlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: 999_999_99,
      logPath: okLogPath,
      exitPath: okExitPath,
    });

    // 2. Running plan with .exit = 7
    const failPlan = await store.create({
      conversationId: 'conv-rec',
      summary: 'Failed before crash',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'exit 7' }],
    });
    const failLogPath = path.join(runsDir, `${failPlan.planId}.log`);
    const failExitPath = path.join(runsDir, `${failPlan.planId}.exit`);
    await fs.writeFile(failLogPath, 'fatal error line\n', { mode: 0o600 });
    await fs.writeFile(failExitPath, '7\n', { mode: 0o600 });
    await store.transition(failPlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: 999_999_98,
      logPath: failLogPath,
      exitPath: failExitPath,
    });

    // 3. Running plan with dead PID (reaped exited child) and NO .exit file
    const deadChild = await import('node:child_process').then(({ spawn }) =>
      spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' }),
    );
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolve) => deadChild.once('close', () => resolve()));

    const deadPlan = await store.create({
      conversationId: 'conv-rec',
      summary: 'Died mid-run',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo never-rerun' }],
    });
    const deadLogPath = path.join(runsDir, `${deadPlan.planId}.log`);
    await fs.writeFile(deadLogPath, 'partial log before crash\n', { mode: 0o600 });
    await store.transition(deadPlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: deadPid,
      logPath: deadLogPath,
    });

    // 4. Running plan with a genuine zombie child (Z state in /proc/<pid>/stat) and NO .exit file
    const { spawn } = await import('node:child_process');
    const zombieParent = spawn(
      '/bin/sh',
      ['-c', 'sleep 0.05 & zpid=$!; echo "$zpid"; exec sleep 10'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    if (zombieParent.pid !== undefined) {
      spawnedPids.push(zombieParent.pid);
    }
    const zombiePid = await new Promise<number>((resolve, reject) => {
      let out = '';
      zombieParent.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        const trimmed = out.trim();
        if (/^\d+$/.test(trimmed)) {
          resolve(Number(trimmed));
        }
      });
      zombieParent.once('error', reject);
    });
    // Wait briefly until the grandchild exits and enters genuine Z state under sleep
    let sawZombieState = false;
    for (let i = 0; i < 40; i++) {
      try {
        const stat = await fs.readFile(`/proc/${zombiePid}/stat`, 'utf8');
        const idx = stat.lastIndexOf(')');
        const state = idx >= 0 ? stat.slice(idx + 2, idx + 3) : '';
        if (state === 'Z') {
          sawZombieState = true;
          break;
        }
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(sawZombieState, true);
    const zombiePlan = await store.create({
      conversationId: 'conv-rec',
      summary: 'Zombie child with no .exit',
      requiresRoot: false,
      steps: [{ kind: 'shell', command: 'echo zombie' }],
    });
    await store.transition(zombiePlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: zombiePid,
    });

    // 5. Running plan with a LIVE PID and NO .exit file must remain 'running'
    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const livePid = liveChild.pid!;
    spawnedPids.push(livePid);

    const livePlan = await store.create({
      conversationId: 'conv-rec',
      summary: 'Still actively running',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'sleep 30' }],
    });
    await store.transition(livePlan.planId, 'pending', {
      status: 'running',
      decision: 'proceed',
      pid: livePid,
    });

    const reconciled = await store.reconcileInterrupted();
    const reconciledIds = reconciled.map((p) => p.planId).sort();
    assert.deepEqual(
      reconciledIds,
      [deadPlan.planId, failPlan.planId, okPlan.planId, zombiePlan.planId].sort(),
    );

    const zombieAfter = await store.get(zombiePlan.planId);
    assert.equal(zombieAfter?.status, 'interrupted');

    const okAfter = await store.get(okPlan.planId);
    assert.equal(okAfter?.status, 'completed');
    assert.equal(okAfter?.exitCode, 0);
    assert.match(okAfter?.outputTail ?? '', /ok output/);

    const failAfter = await store.get(failPlan.planId);
    assert.equal(failAfter?.status, 'failed');
    assert.equal(failAfter?.exitCode, 7);
    assert.match(failAfter?.outputTail ?? '', /fatal error line/);

    const deadAfter = await store.get(deadPlan.planId);
    assert.equal(deadAfter?.status, 'interrupted');
    assert.match(deadAfter?.outputTail ?? '', /partial log before crash/);

    const liveAfter = await store.get(livePlan.planId);
    assert.equal(liveAfter?.status, 'running');
  });
});

describe('renderPlanShellScript', () => {
  it('compiles shell, write_file, and edit_file into a safe set -euo pipefail script with exact fidelity', async () => {
    const root = await makeTempDir();
    const targetDir = path.join(root, 'nested', 'cfg');
    const fileWithNewline = path.join(targetDir, 'with-nl.conf');
    const fileWithoutNewline = path.join(targetDir, 'no-nl.txt');
    const emptyFile = path.join(targetDir, 'empty.txt');
    const editTarget = path.join(root, 'editable.conf');
    const cwdMarker = path.join(targetDir, 'cwd-check.txt');
    const rootCwdMarker = path.join(root, 'root-cwd-check.txt');

    await fs.writeFile(
      editTarget,
      'before\nline="keep"\nTARGET_BLOCK=\'a\\b$1$&\'end\nafter\n',
      'utf8',
    );

    const trickyContent = [
      '#!/bin/sh',
      'EOF',
      '__TILDE_EOF__',
      "single='quote' double=\"quote\" dollar=$HOME $(uname)",
      'backslash=\\n\\t\\\\',
      '',
    ].join('\n');

    const steps: PlanStep[] = [
      { kind: 'write_file', path: fileWithNewline, content: trickyContent },
      { kind: 'write_file', path: fileWithoutNewline, content: 'no-trailing-nl\\$HOME' },
      { kind: 'write_file', path: emptyFile, content: '' },
      {
        kind: 'edit_file',
        path: editTarget,
        oldText: "TARGET_BLOCK='a\\b$1$&'end",
        newText: 'REPLACED="x\\y"\nMULTI=\'line2\' $2 $&',
      },
      { kind: 'shell', command: 'pwd > cwd-check.txt', cwd: targetDir },
      { kind: 'shell', command: 'pwd > root-cwd-check.txt; printf "shell-done\\n"' },
    ];

    const script = renderPlanShellScript(steps);
    assert.match(script, /set -euo pipefail/);

    const scriptPath = path.join(root, 'plan.sh');
    await fs.writeFile(scriptPath, script, { mode: 0o700 });

    const { stdout } = await execFileAsync('/bin/sh', [scriptPath], { cwd: root });
    assert.equal(stdout, 'shell-done\n');

    assert.equal(await fs.readFile(fileWithNewline, 'utf8'), trickyContent);
    assert.equal(await fs.readFile(fileWithoutNewline, 'utf8'), 'no-trailing-nl\\$HOME');
    assert.equal(await fs.readFile(emptyFile, 'utf8'), '');
    assert.equal(
      await fs.readFile(editTarget, 'utf8'),
      'before\nline="keep"\nREPLACED="x\\y"\nMULTI=\'line2\' $2 $&\nafter\n',
    );
    // Scoped cwd in step 5 ran in targetDir without mutating step 6's cwd
    assert.equal((await fs.readFile(cwdMarker, 'utf8')).trim(), targetDir);
    assert.equal((await fs.readFile(rootCwdMarker, 'utf8')).trim(), root);
  });

  it('preserves CR/LF and NUL bytes in write_file and aborts on ambiguous edit_file', async () => {
    const root = await makeTempDir();
    const crlfFile = path.join(root, 'crlf.txt');
    const nulFile = path.join(root, 'nul.bin');
    const ambigFile = path.join(root, 'ambig.txt');

    await fs.writeFile(ambigFile, 'dup\ndup\n', 'utf8');

    const okScript = renderPlanShellScript([
      { kind: 'write_file', path: crlfFile, content: 'a\r\nb\r\n' },
      { kind: 'write_file', path: nulFile, content: 'left\0right' },
    ]);
    const okPath = path.join(root, 'ok-bytes.sh');
    await fs.writeFile(okPath, okScript, { mode: 0o700 });
    await execFileAsync('/bin/sh', [okPath], { cwd: root });

    assert.equal(await fs.readFile(crlfFile, 'utf8'), 'a\r\nb\r\n');
    assert.equal(await fs.readFile(nulFile, 'utf8'), 'left\0right');

    const failScript = renderPlanShellScript([
      { kind: 'edit_file', path: ambigFile, oldText: 'dup', newText: 'one' },
    ]);
    const failPath = path.join(root, 'ambig.sh');
    await fs.writeFile(failPath, failScript, { mode: 0o700 });
    await assert.rejects(() => execFileAsync('/bin/sh', [failPath], { cwd: root }));
    assert.equal(await fs.readFile(ambigFile, 'utf8'), 'dup\ndup\n');
  });

  it('aborts on first failing step due to set -e', async () => {
    const root = await makeTempDir();
    const sentinel = path.join(root, 'should-not-exist.txt');

    const script = renderPlanShellScript([
      { kind: 'shell', command: 'exit 23' },
      { kind: 'write_file', path: sentinel, content: 'oops\n' },
    ]);
    const scriptPath = path.join(root, 'fail.sh');
    await fs.writeFile(scriptPath, script, { mode: 0o700 });

    await assert.rejects(
      () => execFileAsync('/bin/sh', [scriptPath], { cwd: root }),
      (err: unknown) => (err as { code?: number }).code === 23,
    );
    await assert.rejects(() => fs.stat(sentinel), { code: 'ENOENT' });
  });

  it('produces identical scripts across calls for write_file and edit_file steps', () => {
    const steps: PlanStep[] = [
      { kind: 'write_file', path: '/tmp/example.conf', content: 'alpha=1\nbeta=2\n' },
      { kind: 'edit_file', path: '/tmp/example.conf', oldText: 'alpha=1', newText: 'alpha=3' },
      { kind: 'shell', command: 'cat /tmp/example.conf' },
    ];

    const first = renderPlanShellScript(steps);
    const second = renderPlanShellScript(steps);
    assert.equal(second, first);

    const writeHash = crypto
      .createHash('sha256')
      .update('TILDE_EOF')
      .update('\0')
      .update('alpha=1\nbeta=2\n')
      .digest('hex')
      .slice(0, 16);
    assert.match(first, new RegExp(`cat <<'__TILDE_EOF_${writeHash}__'`));
  });

  it('deterministically avoids collision when content contains the first candidate delimiter', async (t) => {
    const root = await makeTempDir();
    const targetPath = path.join(root, 'collision.txt');
    const collidingDigest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const collidingDelimiter = '__TILDE_EOF_0123456789abcdef__';
    const content = `before\n${collidingDelimiter}\nafter\n`;
    const steps: PlanStep[] = [{ kind: 'write_file', path: targetPath, content }];

    const origCreateHash = crypto.createHash.bind(crypto);
    const renderWithForcedFirstCollision = (): string => {
      let callCount = 0;
      const hashMock = t.mock.method(crypto, 'createHash', (algorithm: string) => {
        callCount += 1;
        if (callCount === 1) {
          const fakeHash = {
            update() {
              return fakeHash;
            },
            digest() {
              return collidingDigest;
            },
          };
          return fakeHash as unknown as crypto.Hash;
        }
        return origCreateHash(algorithm);
      });
      try {
        return renderPlanShellScript(steps);
      } finally {
        hashMock.mock.restore();
      }
    };

    const first = renderWithForcedFirstCollision();
    const second = renderWithForcedFirstCollision();

    assert.equal(second, first);
    const expectedRetryHash = origCreateHash('sha256')
      .update('TILDE_EOF')
      .update('\0')
      .update('1')
      .update('\0')
      .update(content)
      .digest('hex')
      .slice(0, 16);
    assert.match(first, new RegExp(`cat <<'__TILDE_EOF_${expectedRetryHash}__'`));

    const scriptPath = path.join(root, 'collision.sh');
    await fs.writeFile(scriptPath, first, { mode: 0o700 });
    await execFileAsync('/bin/sh', [scriptPath], { cwd: root });
    assert.equal(await fs.readFile(targetPath, 'utf8'), content);
  });

  it('unknown exit stays unknown after boot and a late receipt wins', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);

    const plan = await store.create({
      conversationId: 'conv-uncertain',
      summary: 'Restart privileged service',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo done' }],
    });
    const exitPath = store.getExitPath(plan.planId);
    const logPath = store.getLogPath(plan.planId);
    await fs.writeFile(logPath, 'starting...\n', { mode: 0o600 });

    const awaiting = await store.transition(plan.planId, 'pending', {
      status: 'awaiting_elevation',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
      logPath,
      exitPath,
      launch: {
        launchId: 'launch-1',
        bootId: 'boot-old-111',
        claimId: 'claim-1',
        launchedAt: '2026-12-20T00:00:00.000Z',
        wholeLaunchTracked: false,
      },
    });
    // Claim permit (simulating handoff claimed without PID or exit receipt).
    await fs.rename(`${exitPath}.ready`, `${exitPath}.claimed`);
    const interrupted = await store.transition(awaiting.planId, 'awaiting_elevation', {
      status: 'interrupted',
      exitCode: null,
      launch: {
        ...awaiting.launch!,
        cancelledAt: '2026-12-20T00:01:00.000Z',
      },
    });

    // 1. Same boot, no PID, no exit receipt, even if acknowledged -> unproven writer & unknown outcome.
    const noPid = reconcileExecution(interrupted, {
      currentBootId: 'boot-old-111',
      hasReadyPermit: false,
      hasClaimedMarker: true,
      acknowledged: true,
    });
    assert.equal(noPid.writer, 'unproven');
    assert.equal(noPid.outcome, 'unknown');

    // Maintenance readiness is non-mutating and blocks on unproven writer.
    const blockedReadiness = await checkMaintenanceReadiness(store, {
      currentBootId: 'boot-old-111',
    });
    assert.equal(blockedReadiness.ready, false);
    assert.equal(blockedReadiness.blockers[0]?.planId, plan.planId);
    assert.equal(blockedReadiness.blockers[0]?.reason, 'unproven_writer');

    // 2. After verified boot change -> writer is gone, outcome STAYS unknown.
    const afterBoot = reconcileExecution(interrupted, {
      currentBootId: 'boot-new-222',
      hasReadyPermit: false,
      hasClaimedMarker: true,
    });
    assert.deepEqual(afterBoot, { outcome: 'unknown', writer: 'gone' });

    const readyAfterBoot = await checkMaintenanceReadiness(store, {
      currentBootId: 'boot-new-222',
    });
    assert.equal(readyAfterBoot.ready, true);

    // 3. Refuses a second permit on a claimed/interrupted plan.
    let secondLaunchCount = 0;
    await assert.rejects(
      async () => {
        await store.transition(interrupted.planId, 'interrupted', {
          status: 'awaiting_elevation',
          elevationMode: 'tty_sudo',
        });
        secondLaunchCount += 1;
      },
      PlanAlreadySettledError,
    );
    assert.equal(secondLaunchCount, 0);

    // 4. Late validated receipt wins and keeps cancellation separate.
    await fs.writeFile(logPath, 'starting...\nfinished ok\n', { mode: 0o600 });
    await fs.writeFile(exitPath, '0\n', { mode: 0o600 });
    const reconciled = await store.reconcileInterrupted({ currentBootId: 'boot-new-222' });
    const late = reconciled.find((p) => p.planId === plan.planId);
    assert.ok(late, 'Expected late receipt to reconcile');
    assert.equal(late.exitCode, 0);
    assert.equal(late.status, 'completed');
    assert.equal(late.launch?.cancelledAt, '2026-12-20T00:01:00.000Z');
  });

  it('legacy plan without bootId requires quiesced boot checkpoint and verified boot change', async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, 'runs');
    const store = new PlanStore(runsDir);

    const legacy = await store.create({
      conversationId: 'conv-legacy',
      summary: 'Legacy 0.2.x interrupted root command',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo legacy' }],
    });
    const exitPath = store.getExitPath(legacy.planId);
    await store.transition(legacy.planId, 'pending', {
      status: 'awaiting_elevation',
      decision: 'proceed',
      elevationMode: 'tty_sudo',
      exitPath,
    });
    await fs.rename(`${exitPath}.ready`, `${exitPath}.claimed`);
    await store.transition(legacy.planId, 'awaiting_elevation', {
      status: 'interrupted',
      exitCode: null,
    });

    // Without bootId, still unproven on current boot.
    const beforeCheckpoint = await checkMaintenanceReadiness(store, {
      currentBootId: 'boot-A',
    });
    assert.equal(beforeCheckpoint.ready, false);
    assert.equal(beforeCheckpoint.blockers[0]?.needsBootCheckpoint, true);

    // Persisting quiesced boot checkpoint on boot-A still blocks on boot-A.
    await store.recordQuiescedBootCheckpoint(legacy.planId, 'boot-A');
    const sameBoot = await checkMaintenanceReadiness(store, {
      currentBootId: 'boot-A',
    });
    assert.equal(sameBoot.ready, false);

    // After verified boot change to boot-B, readiness unblocks while outcome stays unknown.
    const nextBoot = await checkMaintenanceReadiness(store, {
      currentBootId: 'boot-B',
    });
    assert.equal(nextBoot.ready, true);
    const updated = await store.get(legacy.planId);
    assert.equal(updated?.status, 'interrupted');
    assert.equal(updated?.exitCode, null);
  });
});
