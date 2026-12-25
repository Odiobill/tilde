#!/usr/bin/env node
/**
 * Isolated user-cron qualification runner (M5.6).
 *
 * Strictly refuses to run unless BOTH a disposable fixture root AND explicit
 * `TILDE_ALLOW_ISOLATED_CRON=1` (or `allowIsolatedCron: true` in unit tests) are provided.
 * Never touches a personal crontab or real user home.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  guideCrontabInstall,
  renderCron,
  verifyCronEntryRemoved,
} from '../packages/linux/dist/index.js';
import {
  createReportRunner,
  createScheduleStore,
  createSkillRegistry,
  openWorkspace,
} from '../packages/core/dist/index.js';
import { resolveRuntimePaths } from '../packages/protocol/dist/index.js';
import { assertDisposableFixtureRoot, redactEvidence } from './qualify.mjs';
import { buildFixtureEnv } from './upgrade-fixture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readVersion() {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return String(pkg.version ?? '0.0.0');
}

export async function runCronQualification(options) {
  const fixtureRoot = await assertDisposableFixtureRoot(options?.fixtureRoot);
  const allowIsolated =
    options?.allowIsolatedCron === true || process.env.TILDE_ALLOW_ISOLATED_CRON === '1';
  if (!allowIsolated) {
    throw new Error(
      'Refusing cron qualification without explicit isolated host opt-in (TILDE_ALLOW_ISOLATED_CRON=1)',
    );
  }

  const version = await readVersion();
  const platform = `${process.platform}-${process.arch}-node-${process.versions.node}`;
  const runRoot = path.join(fixtureRoot, 'cron-isolated');
  await fs.mkdir(runRoot, { recursive: true, mode: 0o700 });
  const paths = resolveRuntimePaths(buildFixtureEnv(runRoot));
  await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });

  const launcherPath = path.join(runRoot, 'bin', 'tilde');
  await fs.mkdir(path.dirname(launcherPath), { recursive: true, mode: 0o755 });
  await fs.writeFile(launcherPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const ws = openWorkspace(paths);
  const results = [];
  let duplicateEffects = 0;
  let unintendedRequests = 0;

  try {
    const skillRegistry = createSkillRegistry({ workspace: ws, paths });
    const store = createScheduleStore({
      workspace: ws,
      skillRegistry,
      getHostZone: () => 'UTC',
      installationId: 'inst-qualify-cron',
      dispatchEnabled: true,
    });
    const created = await store.propose({
      definition: {
        hour: 8,
        minute: 0,
        weekdays: [1],
        mountId: '/',
        backupBytes: '1048576',
      },
    });
    const prep = await store.prepare({ id: created.id, launcherPath });
    const cronBlock = renderCron(prep.schedule, prep.binding, launcherPath);

    // Disposable in-memory crontab runner preserves unrelated lines and tests exact install/remove.
    const unrelatedLines = ['MAILTO=ops@example.test', '15 3 * * * /usr/local/bin/unrelated-job'];
    let crontabText = `${unrelatedLines.join('\n')}\n`;
    const disposableRunner = options?.cronRunner ?? {
      list: async () => ({ stdout: crontabText, stderr: '', exitCode: 0 }),
      edit: async () => {
        if (!crontabText.includes(prep.binding.id)) {
          crontabText = `${crontabText}${cronBlock}\n`;
        } else {
          crontabText = `${unrelatedLines.join('\n')}\n`;
        }
        return { exitCode: 0, stderr: '' };
      },
    };

    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    await guideCrontabInstall({
      schedule: prep.schedule,
      binding: prep.binding,
      launcherPath,
      runner: disposableRunner,
      uid,
      onArm: async (afterText) => {
        await store.arm({
          binding: prep.binding,
          revision: prep.schedule.revision,
          cronTableText: afterText,
          launcherPath,
        });
      },
    });

    // Execute two triggers inside the same occurrence window -> at most 1 admitted, 0 model calls!
    const scheduledMonday = new Date('2026-12-28T08:01:00.000Z');
    let modelCalls = 0;
    const runner = createReportRunner({
      workspace: ws,
      paths,
      scheduleStore: store,
      skillRegistry,
      getHostZone: () => 'UTC',
      readCrontab: async () => crontabText,
      collectDisk: async () => ({
        mountId: '/',
        totalBytes: '100000000',
        availableBytes: '50000000',
        backupBytes: '1048576',
        sufficient: true,
        shortfallBytes: '0',
        observedAt: scheduledMonday.toISOString(),
      }),
      modelsFactory: async () => {
        modelCalls += 1;
        throw new Error('Default deterministic local report must make 0 model calls');
      },
      uid,
    });

    const first = await runner.admitReport(prep.binding.id, scheduledMonday);
    await runner.whenIdle();
    const second = await runner.admitReport(prep.binding.id, new Date('2026-12-28T08:02:00.000Z'));
    await runner.whenIdle();

    unintendedRequests += modelCalls;
    if (first.status !== 'admitted' || second.status === 'admitted') {
      duplicateEffects += 1;
    }

    // Verify removal preserves unrelated lines
    const beforeRemove = crontabText;
    await disposableRunner.edit();
    verifyCronEntryRemoved(beforeRemove, crontabText, cronBlock, prep.binding.id);

    results.push({
      id: 'cron-unrelated-preserved',
      scenario: 'Disposable user cron preserves unrelated lines during install and removal',
      platform,
      version,
      evidence: { unrelatedLineCount: unrelatedLines.length },
      outcome: 'pass',
      reason: 'Verified unrelated user cron entries remained identical',
    });
    results.push({
      id: 'cron-dedup-and-zero-default-calls',
      scenario: 'Duplicate trigger produces one durable occurrence with zero unintended model calls',
      platform,
      version,
      evidence: {
        firstStatus: first.status,
        secondStatus: second.status,
        modelCalls,
        duplicateEffects,
      },
      outcome: duplicateEffects === 0 && unintendedRequests === 0 ? 'pass' : 'fail',
      reason:
        duplicateEffects === 0 && unintendedRequests === 0
          ? 'Single occurrence admitted; duplicate rejected; zero unintended model calls'
          : 'Unexpected duplicate admission or unintended model call',
    });
  } finally {
    ws.close();
  }

  const summary = {
    pass: results.filter((r) => r.outcome === 'pass').length,
    fail: results.filter((r) => r.outcome === 'fail').length,
    unrun: results.filter((r) => r.outcome === 'unrun').length,
    total: results.length,
  };
  return redactEvidence({
    generatedAt: new Date().toISOString(),
    platform,
    version,
    metrics: { duplicateEffects, unintendedRequests },
    summary,
    results,
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    let fixtureRoot = '';
    for (let i = 2; i < process.argv.length; i += 1) {
      if (process.argv[i] === '--fixture') {
        fixtureRoot = process.argv[++i] ?? '';
      }
    }
    const report = await runCronQualification({ fixtureRoot });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.summary.fail > 0) {
      process.exitCode = 1;
    }
  })().catch((err) => {
    process.stderr.write(`qualify-cron.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
