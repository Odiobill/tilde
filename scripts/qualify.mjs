#!/usr/bin/env node
/**
 * Release qualification harness for Tilde 0.3.0 (M5.6).
 *
 * Usage:
 *   node scripts/qualify.mjs --fixture <disposable-root> [--archive <path> --sha256 <hex>] [--out <json-path>]
 *
 * Emits redacted JSON rows with `{ id, scenario, platform, version, evidence, outcome, reason }`.
 * Never counts failed or unrun scenarios as passes, and strictly refuses non-fixture homes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { measureScale } from './qualify-scale.mjs';
import { rehearseUpgrade } from './qualify-upgrades.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PlanStore,
  captureSnapshot,
  checkSnapshot,
  createMemoryStore,
  restoreSnapshot,
  stageRelease,
} from '../packages/linux/dist/index.js';
import {
  createAuthManager,
  createConfigStore,
  createTildeEngine,
} from '../packages/core/dist/index.js';
import { resolveRuntimePaths } from '../packages/protocol/dist/index.js';
import { buildFixtureEnv, buildSyntheticModels, captureFixtureBaseline, SAMPLE_PROFILE, seedRelease, waitForRunCompleted } from './upgrade-fixture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readCandidateVersion() {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return String(pkg.version ?? '0.0.0');
}

/**
 * Refuses non-disposable paths (real `$HOME`, `/`, `/home/<user>`) so qualification
 * can never touch an owner's real data, config, or crontab.
 */
export async function assertDisposableFixtureRoot(fixtureRoot) {
  if (!fixtureRoot || typeof fixtureRoot !== 'string') {
    throw new Error('Refusing qualification: --fixture <disposable-root> is required');
  }
  const resolved = path.resolve(fixtureRoot);
  const realHome = path.resolve(os.homedir());
  const tmpRoot = path.resolve(os.tmpdir());

  if (
    resolved === '/' ||
    resolved === realHome ||
    resolved === path.dirname(realHome) ||
    resolved === REPO_ROOT
  ) {
    throw new Error(`Refusing non-fixture home directory: ${resolved}`);
  }

  const markerPath = path.join(resolved, '.tilde-fixture');
  const hasMarker = await fs
    .lstat(markerPath)
    .then((s) => s.isFile() && !s.isSymbolicLink())
    .catch(() => false);
  const insideTmp =
    resolved.startsWith(`${tmpRoot}${path.sep}`) && resolved.length > tmpRoot.length + 1;

  if (!hasMarker && !insideTmp) {
    throw new Error(
      `Refusing non-fixture path "${resolved}": must be inside ${tmpRoot} or contain a .tilde-fixture marker`,
    );
  }
  return resolved;
}

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\b(adminSecret|apiKey|password|token|cookie)\s*[:=]\s*[^\s,"'}]+/gi,
];

function redactString(value, extraSecrets = []) {
  let out = value;
  const realHome = os.homedir();
  if (realHome && realHome !== '/') {
    out = out.split(realHome).join('<HOME>');
  }
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

export function redactEvidence(value, extraSecrets = []) {
  if (typeof value === 'string') {
    return redactString(value, extraSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidence(item, extraSecrets));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/secret|password|apikey|cookie|verifier|authorization|token/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactEvidence(v, extraSecrets);
      }
    }
    return out;
  }
  return value;
}

function summarizeRows(rows) {
  let pass = 0;
  let fail = 0;
  let unrun = 0;
  for (const row of rows) {
    if (row.outcome === 'pass') pass += 1;
    else if (row.outcome === 'fail') fail += 1;
    else unrun += 1;
  }
  return { pass, fail, unrun, total: rows.length };
}

async function runSyntheticRestore(fixtureRoot, tag, platform, version) {
  const originRoot = path.join(fixtureRoot, `origin-${tag}`);
  const restoredRoot = path.join(fixtureRoot, `restored-${tag}`);
  const backupDir = path.join(fixtureRoot, `backup-${tag}`);
  await fs.mkdir(originRoot, { recursive: true, mode: 0o700 });
  await fs.mkdir(restoredRoot, { recursive: true, mode: 0o700 });

  await seedRelease(tag, originRoot);
  const baseline = await captureFixtureBaseline(originRoot);
  const originPaths = resolveRuntimePaths(buildFixtureEnv(originRoot));

  // Resolve legacy interrupted plan with verified boot checkpoint, then snapshot & restore.
  const planStore = new PlanStore(originPaths.runsDir);
  const interrupted = (await planStore.list()).find((p) => p.status === 'interrupted');
  if (interrupted) {
    await planStore.recordQuiescedBootCheckpoint(interrupted.planId, 'boot-qualify-1');
  }

  const snap = await captureSnapshot(originPaths, backupDir, 'backup', {
    currentBootId: 'boot-qualify-2',
  });
  const restoredPaths = resolveRuntimePaths(buildFixtureEnv(restoredRoot));
  await checkSnapshot(backupDir, restoredPaths);
  await restoreSnapshot(backupDir, restoredPaths, { currentBootId: 'boot-qualify-2' });

  const cfg = createConfigStore(restoredPaths);
  const engine = await createTildeEngine({
    paths: restoredPaths,
    config: cfg,
    auth: createAuthManager({ paths: restoredPaths, config: cfg }),
    memory: createMemoryStore(restoredPaths.memoryPath),
  });
  try {
    await engine.start();
    const convs = await engine.listConversations();
    if (convs.length !== baseline.conversationCount) {
      throw new Error(`Expected ${baseline.conversationCount} conversations, got ${convs.length}`);
    }
    const memAfter = await fs.readFile(restoredPaths.memoryPath, 'utf8');
    const memHash = crypto.createHash('sha256').update(memAfter).digest('hex');
    if (memHash !== baseline.memoryHash) {
      throw new Error('Restored memory.md digest mismatch');
    }
    return {
      id: `restore-fixture-${tag}`,
      scenario: `Snapshot restore using synthetic ${tag} data`,
      platform,
      version,
      evidence: {
        sourceTag: tag,
        conversationsPreserved: convs.length,
        snapshotFiles: snap.files.length,
        webPolicyMode: baseline.webAccess.present ? baseline.webAccess.policy.mode : 'local',
        memoryPreserved: true,
      },
      outcome: 'pass',
      reason: `Verified ${tag} backup, restore, and workspace migration`,
    };
  } finally {
    await engine.close();
  }
}

async function measureReplay(fixtureRoot) {
  const root = await fs.mkdtemp(path.join(fixtureRoot, 'replay-'));
  const paths = resolveRuntimePaths(buildFixtureEnv(root));
  const config = createConfigStore(paths);
  await config.update({ defaultProvider: 'synthetic-legacy', defaultModel: 'synthetic-legacy-model' });
  let observedProviderCalls = 0;
  const models = buildSyntheticModels(() => { observedProviderCalls++; });
  const engine = await createTildeEngine({
    paths, config, auth: createAuthManager({ paths, config }), profile: SAMPLE_PROFILE,
    memory: createMemoryStore(paths.memoryPath), modelsFactory: async () => models,
  });
  try {
    await engine.start();
    const chat = await engine.createConversation({ title: 'Measure retry' });
    const input = {
      conversationId: chat.id, content: 'Single synthetic request', requestId: 'qualification-replay',
      contextRevision: (await engine.getContext(chat.id)).revision,
    };
    const done = waitForRunCompleted(engine, chat.id);
    const first = await engine.admitSend(input);
    await done;
    const second = await engine.admitSend(input);
    const { messages } = await engine.getConversation(chat.id);
    const recorded = messages.filter(m => m.role === 'user' && m.content === input.content).length;
    if (recorded === 0 || first.submissionId !== second.submissionId) {
      throw new Error('Replay lost or changed the submission');
    }
    return {
      expectedProviderCalls: 1, observedProviderCalls, recordedUserMessages: recorded,
      duplicateEffects: recorded - 1, unintendedRequests: Math.max(0, observedProviderCalls - 1),
    };
  } finally { await engine.close(); }
}

async function runRecoveryWithoutLauncherCheck(fixtureRoot, platform, version) {
  const backupDir = path.join(fixtureRoot, 'backup-v0.2.1');
  const recTarget = path.join(fixtureRoot, 'recover-entry-target');
  await fs.mkdir(recTarget, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    ...buildFixtureEnv(recTarget),
    TILDE_CURRENT_BOOT_ID: 'boot-qualify-2',
  };
  const checkRes = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/recover.mjs'), '--check', backupDir, '--json'],
    { encoding: 'utf8', env },
  );
  if (checkRes.status !== 0) {
    throw new Error(`recover.mjs --check failed: ${checkRes.stderr || checkRes.stdout}`);
  }
  const restoreRes = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/recover.mjs'), '--restore', backupDir, '--json'],
    { encoding: 'utf8', env },
  );
  if (restoreRes.status !== 0) {
    throw new Error(`recover.mjs --restore failed: ${restoreRes.stderr || restoreRes.stdout}`);
  }
  return {
    id: 'recovery-without-launcher',
    scenario: 'Extracted-release scripts/recover.mjs check and restore without installed launcher',
    platform,
    version,
    evidence: {
      checkExit: checkRes.status,
      restoreExit: restoreRes.status,
    },
    outcome: 'pass',
    reason: 'Verified standalone recovery entry point independently of installed launchers',
  };
}

export async function runQualification(options) {
  const fixtureRoot = await assertDisposableFixtureRoot(options?.fixtureRoot);
  const version = await readCandidateVersion();
  const platform = `${process.platform}-${process.arch}-node-${process.versions.node}`;
  const secretsToRedact = [...(options?.secretsToRedact ?? [])];
  const results = [];
  let metrics = { duplicateEffects: null, unintendedRequests: null };

  const runCheck = async (id, scenario, fn) => {
    try {
      const row = await fn();
      results.push(row);
    } catch (err) {
      results.push({
        id,
        scenario,
        platform,
        version,
        evidence: { error: err instanceof Error ? err.message : String(err) },
        outcome: 'fail',
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  let baseline, candidate, scaleError;
  for (const tag of ['v0.2.0', 'v0.2.1']) {
    await runCheck('restore-fixture-' + tag, 'Synthetic snapshot restore ' + tag, () =>
      runSyntheticRestore(fixtureRoot, tag, platform, version));
    const id = 'upgrade-' + tag;
    const scenario = 'Real published installer and candidate upgrade from ' + tag;
    if (!options.realUpgrades) {
      results.push({ id, scenario, platform, version, evidence: {}, outcome: 'unrun',
        reason: 'Requires --real-upgrades, marked fixture, published local tags and verified archive' });
      continue;
    }
    await runCheck(id, scenario, async () => {
      const evidence = await rehearseUpgrade({
        tag, fixtureRoot, archivePath: options.archivePath, sha256: options.sha256,
        offline: options.offline ?? true,
        onBaseline: options.scale && tag === 'v0.2.1' ? async dir => {
          // A failed measurement must not short-circuit the actual migration.
          try { baseline = await measureScale(fixtureRoot, dir, true); }
          catch (error) { scaleError = error; }
        } : undefined,
        onCandidate: options.scale && tag === 'v0.2.1' ? async dir => {
          try { candidate = await measureScale(fixtureRoot, dir, false); }
          catch (error) { scaleError = error; }
        } : undefined,
      });
      return { id, scenario, platform, version, evidence, outcome: 'pass',
        reason: 'Installed published tag and verified preserved state using the upgraded daemon' };
    });
  }
  await runCheck('recovery-without-launcher', 'Recovery without installed launcher', () =>
    runRecoveryWithoutLauncherCheck(fixtureRoot, platform, version),
  );
  const scale = { id: 'scale-latency-baseline', scenario: 'Compare engine thread reads against v0.2.1',
    platform, version };
  if (options.scale && ((baseline && candidate) || scaleError)) {
    await runCheck(scale.id, scale.scenario, async () => {
      if (scaleError) throw scaleError;
      return { ...scale, evidence: { baseline, candidate }, outcome: 'pass',
        reason: 'Verified every message in both histories. Latency measures engine reads without inference.' };
    });
  } else {
    results.push({ ...scale, evidence: {}, outcome: 'unrun',
      reason: 'Requires --scale and a successful v0.2.1 installation via --real-upgrades' });
  }

  // Archive staging check (only if --archive + --sha256 supplied)
  if (options?.archivePath && options?.sha256) {
    await runCheck('archive-verify-stage', 'Verify and stage local candidate archive offline', async () => {
      const stagePrefix = path.join(fixtureRoot, 'archive-stage-prefix');
      await fs.mkdir(stagePrefix, { recursive: true, mode: 0o700 });
      const staged = await stageRelease(options.archivePath, options.sha256, stagePrefix, {
        offline: options.offline ?? false,
        ...(options.stageOptions ?? {}),
      });
      return {
        id: 'archive-verify-stage',
        scenario: 'Verify and stage local candidate archive offline',
        platform,
        version,
        evidence: {
          stagedVersion: staged.version,
          sha256: staged.sha256,
          entryCount: staged.entryCount,
        },
        outcome: 'pass',
        reason: `Verified archive digest and staged v${staged.version}`,
      };
    });
  } else {
    results.push({
      id: 'archive-verify-stage',
      scenario: 'Verify and stage local candidate archive offline',
      platform,
      version,
      evidence: {},
      outcome: 'unrun',
      reason: 'No --archive and --sha256 supplied to qualify.mjs',
    });
  }

  const privacy = { id: 'privacy-redaction-check', platform, version,
    scenario: 'Replay one request against a counted fake provider and check evidence redaction' };
  await runCheck(privacy.id, privacy.scenario, async () => {
    metrics = await measureReplay(fixtureRoot);
    const sentinel = options.extraEvidenceSecret || 'sk-synthetic-redaction-test';
    const sample = redactEvidence({ sampleToken: sentinel, message: 'prefix ' + sentinel }, [sentinel]);
    const passed = metrics.observedProviderCalls === 1 && metrics.duplicateEffects === 0 &&
      !JSON.stringify(sample).includes(sentinel);
    return { ...privacy, evidence: { ...metrics, sample }, outcome: passed ? 'pass' : 'fail',
      reason: 'Measured persisted user messages and fake provider calls for one accepted send and retry' };
  });

  // Explicit truthful `unrun` entries for physical, multi-device, and long-duration checks
  const unrunMatrix = [
    {
      id: 'no-phone',
      scenario: 'Installed iPhone WebKit PWA + desktop browser against disposable HTTPS gateway',
      reason: 'Requires physical iPhone WebKit device and disposable HTTPS reverse proxy',
    },
    {
      id: 'soak-24h-arm64',
      scenario: '24-hour resource soak on workstation and low-memory ARM64 host',
      reason: 'Requires 24-hour duration soak and physical ARM64 hardware',
    },
    {
      id: 'desktop-compositors',
      scenario: 'Hyprland, mainstream Wayland, and X11 desktop session shortcut latency',
      reason: 'Requires physical graphical desktop sessions across compositors',
    },
    {
      id: 'real-polkit-sudo',
      scenario: 'Consenting test host real polkit and interactive TTY sudo elevation',
      reason: 'Requires consenting test host with interactive polkit/sudo prompts',
    },
    {
      id: 'daily-use-testers',
      scenario: 'Section 2 daily-use walkthrough with voluntary desktop, phone, and SSH testers',
      reason: 'Requires human testers outside automated qualification',
    },
  ];
  for (const item of unrunMatrix) {
    results.push({
      id: item.id,
      scenario: item.scenario,
      platform,
      version,
      evidence: {},
      outcome: 'unrun',
      reason: item.reason,
    });
  }

  const rawReport = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.versions.node,
    platform,
    version,
    metrics,
    summary: summarizeRows(results),
    results,
  };

  return redactEvidence(rawReport, secretsToRedact);
}

function parseCliArgs(argv) {
  let fixtureRoot = '';
  let archivePath = '';
  let sha256 = '';
  let outPath = '';
  let offline = false, realUpgrades = false, scale = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fixture') {
      fixtureRoot = argv[++i] ?? '';
    } else if (arg === '--archive') {
      archivePath = argv[++i] ?? '';
    } else if (arg === '--sha256') {
      sha256 = argv[++i] ?? '';
    } else if (arg === '--out') {
      outPath = argv[++i] ?? '';
    } else if (arg === '--real-upgrades') {
      realUpgrades = true;
    } else if (arg === '--scale') {
      scale = true;
    } else if (arg === '--offline') {
      offline = true;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { help: false, fixtureRoot, archivePath, sha256, outPath, offline, realUpgrades, scale };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(
        'Usage: node scripts/qualify.mjs --fixture <disposable-root> [--archive <path> --sha256 <hex>] [--offline] [--real-upgrades] [--scale] [--out <file>]\n',
      );
      return;
    }
    const report = await runQualification({
      fixtureRoot: parsed.fixtureRoot,
      archivePath: parsed.archivePath || undefined,
      sha256: parsed.sha256 || undefined,
      offline: parsed.offline,
      realUpgrades: parsed.realUpgrades,
      scale: parsed.scale,
    });
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (parsed.outPath) {
      await fs.writeFile(parsed.outPath, text, { mode: 0o600 });
    }
    process.stdout.write(text);
    if (report.summary.fail > 0) {
      process.exitCode = 1;
    }
  })().catch((err) => {
    process.stderr.write(`qualify.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
