#!/usr/bin/env node
/** Local runs use a substitute table. Only the dedicated CI container can run system cron. */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createMemoryStore,
  createSystemCrontabRunner,
  guideCrontabInstall,
  quoteCronLauncher,
  readUserCrontab,
  renderCron,
  validateLauncherExecutable,
  verifyCronEntryRemoved,
} from '../packages/linux/dist/index.js';
import { createAuthManager, createConfigStore, createTildeEngine } from '../packages/core/dist/index.js';
import { connectDaemon, resolveInstallationPaths, resolveRuntimePaths } from '../packages/protocol/dist/index.js';
import { writeScheduleRuntimeMetadata } from '../apps/cli/dist/schedule-runtime.js';
import { createDaemonServer } from '../apps/daemon/dist/index.js';
import { assertDisposableFixtureRoot, redactEvidence } from './qualify.mjs';
import { buildFixtureEnv } from './upgrade-fixture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execute = promisify(execFile);
const BASELINE = 'MAILTO=""\n15 3 * * * /bin/true\n';

async function requireDisposableAccount(fixtureRoot) {
  // HOME, PATH, a user-created fixture and an environment flag cannot establish ownership.
  const account = os.userInfo();
  const marker = '/run/tilde-ci-cron-uid';
  const stats = await fs.lstat(marker).catch(() => undefined);
  if (
    account.username !== 'tilde-cron' || account.uid <= 0 || account.homedir !== '/home/tilde-cron' ||
    fixtureRoot !== '/tmp/tilde-qualify-cron' || await fs.realpath(fixtureRoot) !== fixtureRoot ||
    !stats?.isFile() || stats.uid !== 0 || (stats.mode & 0o022) !== 0 ||
    (await fs.readFile(marker, 'utf8')).trim() !== String(account.uid)
  ) {
    throw new Error('System cron qualification requires the disposable account provisioned by CI');
  }
}

async function makeEditor(root, block, action) {
  const script = path.join(root, action + '.mjs');
  // Work only on the current editor file. Never substitute a saved table for live contents.
  await fs.writeFile(script, `#!${process.execPath}
import fs from 'node:fs';
const target = process.argv[2];
const mtime = fs.statSync(target).mtimeMs;
const original = fs.readFileSync(target);
const text = original.toString('utf8');
if (!original.equals(Buffer.from(text)) || (text && !text.endsWith('\\n'))) {
  throw new Error('Refusing to normalize the crontab');
}
const block = ${JSON.stringify(block + '\n')};
if (${JSON.stringify(action)} === 'insert') {
  if (text.includes(block)) throw new Error('Duplicate qualification entry');
  fs.appendFileSync(target, block);
} else {
  const index = text.indexOf(block);
  if (index < 0 || (index && text[index - 1] !== '\\n') || text.lastIndexOf(block) !== index) {
    throw new Error('Cannot identify the exact qualification block');
  }
  fs.writeFileSync(target, text.slice(0, index) + text.slice(index + block.length));
}
// Some crontab implementations detect edits at whole-second resolution.
const changed = new Date(mtime + 1000);
fs.utimesSync(target, changed, changed);
`, { mode: 0o700, flag: 'wx' });
  return script;
}

function makeTable(root, options) {
  if (options.useDisposableMemoryRunner && !options.cronRunner) {
    let table = BASELINE;
    return {
      list: async () => ({ exitCode: 0, stdout: table, stderr: '' }),
      insert: async (block) => { table += block + '\n'; return { exitCode: 0 }; },
      remove: async (block) => { table = table.replace(block + '\n', ''); return { exitCode: 0 }; },
    };
  }
  const system = (editor) => createSystemCrontabRunner({
    HOME: os.userInfo().homedir, PATH: '/usr/bin:/bin', LC_ALL: 'C', VISUAL: editor, EDITOR: editor,
  });
  const edit = async (block, action) => {
    const editor = await makeEditor(root, block, action);
    return options.cronRunner ? options.cronRunner.edit(editor) : system(editor).edit();
  };
  return {
    list: () => (options.cronRunner ?? system()).list(),
    insert: (block) => edit(block, 'insert'),
    remove: (block) => edit(block, 'remove'),
  };
}

async function restoreTable(table, initial, block, bindingId) {
  const before = await readUserCrontab(table);
  const removal = before.includes(block + '\n') ? await table.remove(block) : undefined;
  const after = await readUserCrontab(table);
  verifyCronEntryRemoved(before, after, block, bindingId);
  if (removal && removal.exitCode !== 0) throw new Error('Qualification block removal failed');
  if (after !== initial) {
    throw new Error('Could not verify the initial crontab after cleanup. Preserved concurrent edits.');
  }
}

// Local qualification runs the compiled CLI at its installed path using the workspace dependencies.
// CI uses the actual launcher and dependencies installed by install.sh.
async function stageLocalLauncher(install) {
  const cli = path.join(install.libDir, 'apps/cli');
  await fs.mkdir(cli, { recursive: true });
  await fs.cp(path.join(REPO_ROOT, 'apps/cli/dist'), path.join(cli, 'dist'), { recursive: true });
  await fs.copyFile(path.join(REPO_ROOT, 'apps/cli/package.json'), path.join(cli, 'package.json'));
  await fs.symlink(path.join(REPO_ROOT, 'node_modules'), path.join(install.libDir, 'node_modules'));
  await fs.mkdir(install.binDir);
  const entry = quoteCronLauncher(path.join(cli, 'dist/main.js'));
  await fs.writeFile(install.tildeBin, `#!/bin/sh\nexec ${quoteCronLauncher(process.execPath)} ${entry} "$@"\n`, { mode: 0o700 });
}

async function launch(command, home, expectedExit) {
  // Keep the command from renderCron verbatim, without interactive PATH or any XDG variables.
  const result = await execute('/bin/sh', ['-c', command], {
    cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000,
  }).then((output) => ({ ...output, code: 0 }), (err) => err);
  if (result.code !== expectedExit) throw new Error(`Schedule launcher returned ${result.code}`);
  const stderr = result.stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use .+--trace-warnings .+ to show where the warning was created\)\n/,
    '',
  );
  if (result.stdout || stderr) throw new Error('Non-silent schedule launcher');
}

async function exerciseSchedule(client, env, install, system, table) {
  // Leave at least one full minute for Debian cron to reload the newly installed table.
  const target = new Date(Date.now() + (system ? 120_000 : 0));
  const schedule = await client.call('schedules.propose', {
    definition: {
      hour: target.getHours(), minute: target.getMinutes(), weekdays: [target.getDay()],
      mountId: '/', backupBytes: '1048576',
    },
  });
  const launcherPath = install.tildeBin;
  const { binding } = await client.call('schedules.prepare', { id: schedule.id, launcherPath });
  const block = renderCron(schedule, binding, launcherPath);
  const command = block.split('\n')[1].split(' ').slice(5).join(' ');
  const initial = await readUserCrontab(table);
  if (system && initial !== BASELINE) throw new Error('Refusing unexpected CI crontab baseline');
  const show = () => client.call('schedules.show', { id: schedule.id });
  try {
    await guideCrontabInstall({
      schedule, binding, launcherPath,
      runner: { list: table.list, edit: () => table.insert(block) },
      onArm: async (cronTableText) => {
        await client.call('schedules.arm', { binding, revision: schedule.revision, launcherPath, cronTableText });
        await writeScheduleRuntimeMetadata({
          prefixDir: install.prefixDir, installationId: binding.installationId, launcherPath, env,
        });
      },
    });

    // In CI only cron may initiate the first delivery. Never substitute a manual trigger on timeout.
    if (!system) await launch(command, env.HOME, 0);
    const deadline = target.getTime() + 30_000;
    let first = await show();
    while (!first.occurrences[0]?.completedAt && Date.now() < deadline) {
      await delay(system ? 1000 : 100);
      first = await show();
    }
    const report = first.occurrences[0];
    if (report?.status !== 'completed' || report.report?.observation?.mountId !== '/' ||
        report.bindingId !== binding.id || report.modelDispatched || report.dispatchIntentAt) {
      throw new Error('Did not receive a completed deterministic report from the schedule launcher');
    }
    await launch(command, env.HOME, 1);
    const { occurrences, attempts } = await show();
    const duplicate = attempts.find((a) => a.outcome === 'refused' && a.linkedRunId === report.runId);
    return {
      unrelatedLineCount: initial.split('\n').filter(Boolean).length,
      completedReports: occurrences.filter((o) => o.status === 'completed').length,
      admissions: attempts.filter((a) => a.outcome === 'admitted').length,
      duplicateCode: duplicate?.code,
      duplicateEffects: occurrences.length - 1,
    };
  } finally {
    await restoreTable(table, initial, block, binding.id);
  }
}

export async function runCronQualification(options) {
  const fixtureRoot = await assertDisposableFixtureRoot(options?.fixtureRoot);
  if (options?.allowIsolatedCron !== true && process.env.TILDE_ALLOW_ISOLATED_CRON !== '1') {
    throw new Error('Refusing cron qualification without explicit isolated host opt-in');
  }
  const system = !options.cronRunner && !options.useDisposableMemoryRunner;
  if (system) await requireDisposableAccount(fixtureRoot);
  const mode = system ? 'system-crontab' : options.cronRunner ? 'substitute-crontab' : 'disposable-memory-runner';
  const { version } = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const platform = `${process.platform}-${process.arch}-node-${process.versions.node}`;
  const root = await fs.mkdtemp(path.join(fixtureRoot, 'cron-'));
  const env = buildFixtureEnv(root);
  await fs.mkdir(env.HOME, { mode: 0o700 });
  const paths = resolveRuntimePaths(env);
  const install = resolveInstallationPaths(path.join(system ? fixtureRoot : root, 'install'));
  if (!system) await stageLocalLauncher(install);
  await validateLauncherExecutable(install.tildeBin);

  let unintendedRequests = 0;
  const table = makeTable(root, options);
  const config = createConfigStore(paths);
  const auth = createAuthManager({ paths, config, env });
  const memory = createMemoryStore(paths.memoryPath);
  const engine = await createTildeEngine({
    paths, config, auth, memory,
    scheduleReadCrontab: () => readUserCrontab(table),
    modelsFactory: async () => {
      unintendedRequests++;
      throw new Error('Deterministic reports must never request a model');
    },
  });
  const server = createDaemonServer({ paths, engine, config, auth, memory });
  let client;
  let evidence;
  try {
    await engine.start();
    await server.start();
    client = await connectDaemon(paths.socketPath);
    evidence = await exerciseSchedule(client, env, install, system, table);
  } finally {
    client?.close();
    await server.stop();
    await engine.close();
  }

  const { duplicateEffects, admissions, completedReports, duplicateCode, unrelatedLineCount } = evidence;
  const passed = completedReports === 1 && admissions === 1 && duplicateCode === 'ALREADY_CLAIMED' &&
    duplicateEffects === 0 && unintendedRequests === 0;
  const results = [
    {
      id: 'cron-unrelated-preserved', scenario: 'Preserve unrelated cron entries',
      evidence: { mode, unrelatedLineCount }, outcome: 'pass',
      reason: 'Verified exact baseline after removing the reviewed block',
    },
    {
      id: 'cron-launcher-socket', scenario: 'Run the CLI launcher through the daemon socket and reject duplicates',
      evidence: { mode, ...evidence, unintendedRequests }, outcome: passed ? 'pass' : 'fail',
      reason: passed ? 'One report, one linked duplicate refusal and no model access' : 'Unexpected dispatch evidence',
    },
    {
      id: 'cron-daemon-delivery', scenario: 'Debian cron launches the installed CLI in a disposable account',
      evidence: { mode }, outcome: system ? 'pass' : 'unrun',
      reason: system ? 'Observed scheduled delivery before any manual invocation' : 'Substitute table, no system cron',
    },
  ].map((row) => ({ ...row, platform, version }));
  return redactEvidence({
    generatedAt: new Date().toISOString(), platform, version, mode,
    metrics: { duplicateEffects, unintendedRequests },
    summary: {
      pass: results.filter((r) => r.outcome === 'pass').length,
      fail: results.filter((r) => r.outcome === 'fail').length,
      unrun: results.filter((r) => r.outcome === 'unrun').length,
      total: results.length,
    },
    results,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const index = process.argv.indexOf('--fixture');
    const report = await runCronQualification({ fixtureRoot: index < 0 ? undefined : process.argv[index + 1] });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.summary.fail > 0) process.exitCode = 1;
  } catch (err) {
    process.stderr.write(`qualify-cron.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
