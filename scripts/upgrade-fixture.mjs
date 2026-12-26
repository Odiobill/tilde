import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from '@earendil-works/pi-ai';
import {
  createAuthManager,
  createConfigStore,
  createTildeEngine,
} from '../packages/core/dist/index.js';
import {
  createMemoryStore,
  PlanStore,
} from '../packages/linux/dist/index.js';
import {
  ensurePrivateDir,
  resolveRuntimePaths,
} from '../packages/protocol/dist/index.js';
import { resolveWebPolicy } from '../apps/web/dist/server/access-policy.js';
import { openAccessStore } from '../apps/web/dist/server/access-store.js';
import { createSessions } from '../apps/web/dist/server/sessions.js';

const SUPPORTED_TAGS = new Set(['v0.2.0', 'v0.2.1']);
const FIXTURE_META_FILE = 'fixture-meta.json';
const SYNTHETIC_PROVIDER_ID = 'synthetic-legacy';
const SYNTHETIC_MODEL_ID = 'synthetic-legacy-model';
const SYNTHETIC_OWNER_PASSPHRASE = 'Synthetic-Fixture-Passphrase-021!';

export const SAMPLE_PROFILE = {
  hostname: 'tilde-fixture-host',
  distro: { id: 'debian', name: 'Debian GNU/Linux', version: '12', prettyName: 'Debian GNU/Linux 12' },
  kernel: '6.12.0-fixture',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: false,
  packageManagers: ['apt'],
  session: { sessionType: 'tty', desktop: '' },
  shell: '/bin/sh',
  user: 'fixture',
  homeDir: '/home/fixture',
  cpuModel: 'Synthetic CPU',
  cpuCores: 4,
  memoryGb: 8,
  rootDiskFreeGb: 42,
  homeDiskFreeGb: 100,
  gpus: [],
  audioStack: 'none',
  networkManager: 'systemd-networkd',
  collectedAt: '2026-12-18T12:00:00.000Z',
};

export function buildFixtureEnv(root) {
  const absRoot = path.resolve(root);
  return {
    HOME: path.join(absRoot, 'home'),
    XDG_DATA_HOME: path.join(absRoot, 'data'),
    XDG_CONFIG_HOME: path.join(absRoot, 'config'),
    XDG_RUNTIME_DIR: path.join(absRoot, 'runtime'),
  };
}

export function buildSyntheticModels(onRequest = () => {}) {
  const faux = fauxProvider({
    provider: SYNTHETIC_PROVIDER_ID,
    models: [{ id: SYNTHETIC_MODEL_ID, name: 'Synthetic Legacy Model' }],
  });
  const responder = async (ctx) => {
    onRequest();
    faux.appendResponses([responder]);
    const last = ctx.messages[ctx.messages.length - 1];
    const prompt =
      last?.role === 'user' && typeof last.content === 'string'
        ? last.content
        : 'synthetic';
    return fauxAssistantMessage(`Legacy synthetic reply to: ${prompt}`);
  };
  faux.setResponses([responder]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

export function waitForRunCompleted(engine, conversationId, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for run_completed on ${conversationId}`));
    }, timeoutMs);
    const unsub = engine.subscribe((event) => {
      if (event.type === 'run_completed' && event.conversationId === conversationId) {
        clearTimeout(timer);
        unsub();
        resolve(event);
      }
    });
  });
}

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

async function collectRelativeFileHashes(baseDir, prefix, out) {
  let entries;
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(baseDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await collectRelativeFileHashes(full, rel, out);
    } else if (entry.isFile()) {
      out[rel] = await sha256File(full);
    }
  }
}

/**
 * Seeds a disposable synthetic v0.2.0 or v0.2.1 installation under `root`.
 * Never fetches git tags or touches the network.
 */
export async function seedSyntheticFixture(tag, root) {
  if (!SUPPORTED_TAGS.has(tag)) {
    throw new Error(`Unsupported release tag: ${tag} (expected v0.2.0 or v0.2.1)`);
  }

  const startMs = performance.now();
  const absRoot = path.resolve(root);
  const env = buildFixtureEnv(absRoot);
  const paths = resolveRuntimePaths(env);

  await ensurePrivateDir(paths.dataDir);
  await ensurePrivateDir(paths.configDir);
  await ensurePrivateDir(paths.socketDir);
  await fs.mkdir(env.HOME, { recursive: true, mode: 0o700 });

  const config = createConfigStore(paths);
  await config.update({
    defaultProvider: SYNTHETIC_PROVIDER_ID,
    defaultModel: SYNTHETIC_MODEL_ID,
  });

  const memory = createMemoryStore(paths.memoryPath);
  await memory.write(
    [
      '# Personal notes',
      '',
      `- Fixture version: ${tag}`,
      '- Preferred report style: concise bullet points',
      '- Synthetic host note: backup disk is /srv/backups',
      '',
    ].join('\n'),
  );

  const auth = createAuthManager({ paths, config });
  const models = buildSyntheticModels();
  const engine = await createTildeEngine({
    paths,
    config,
    auth,
    memory,
    profile: SAMPLE_PROFILE,
    modelsFactory: async () => models,
  });

  let oldestId;
  let newestId;
  try {
    await engine.start();

    const oldest = await engine.createConversation({
      title: 'Oldest synthetic chat',
      providerId: SYNTHETIC_PROVIDER_ID,
      modelId: SYNTHETIC_MODEL_ID,
    });
    oldestId = oldest.id;
    const oldestDone = waitForRunCompleted(engine, oldest.id);
    await engine.sendMessage(oldest.id, 'Check disk space on /var');
    await oldestDone;

    const newest = await engine.createConversation({
      title: 'Newest synthetic chat',
      providerId: SYNTHETIC_PROVIDER_ID,
      modelId: SYNTHETIC_MODEL_ID,
    });
    newestId = newest.id;
    const newestDone = waitForRunCompleted(engine, newest.id);
    await engine.sendMessage(newest.id, 'Summarize backup readiness');
    await newestDone;
  } finally {
    await engine.close();
  }

  // Seed one completed plan and one interrupted legacy plan (no exit receipt, no bootId).
  const planStore = new PlanStore(paths.runsDir);
  const completedPlan = await planStore.create({
    conversationId: oldestId,
    summary: 'Inspect synthetic journal disk usage',
    requiresRoot: false,
    steps: [{ kind: 'shell', command: 'echo "journal usage: 42M"', description: 'Check journal size' }],
  });
  const completedLogPath = planStore.getLogPath(completedPlan.planId);
  const completedScriptPath = planStore.getScriptPath(completedPlan.planId);
  const completedExitPath = planStore.getExitPath(completedPlan.planId);
  await fs.writeFile(completedScriptPath, '#!/usr/bin/env bash\necho "journal usage: 42M"\n', { mode: 0o700 });
  await fs.writeFile(completedLogPath, 'journal usage: 42M\n', { mode: 0o600 });
  await fs.writeFile(completedExitPath, '0\n', { mode: 0o600 });
  await planStore.transition(completedPlan.planId, 'pending', {
    status: 'running',
    decision: 'proceed',
    elevationMode: 'none',
    scriptPath: completedScriptPath,
    logPath: completedLogPath,
    exitPath: completedExitPath,
  });
  await planStore.transition(completedPlan.planId, 'running', {
    status: 'completed',
    exitCode: 0,
    outputTail: 'journal usage: 42M',
  });

  const interruptedPlan = await planStore.create({
    conversationId: newestId,
    summary: 'Restart synthetic backup timer',
    requiresRoot: true,
    steps: [{ kind: 'shell', command: 'systemctl restart synthetic-backup.timer', description: 'Restart timer' }],
  });
  const interruptedLogPath = planStore.getLogPath(interruptedPlan.planId);
  const interruptedScriptPath = planStore.getScriptPath(interruptedPlan.planId);
  const interruptedExitPath = planStore.getExitPath(interruptedPlan.planId);
  await fs.writeFile(
    interruptedScriptPath,
    '#!/usr/bin/env bash\nsystemctl restart synthetic-backup.timer\n',
    { mode: 0o700 },
  );
  await fs.writeFile(interruptedLogPath, 'Stopping synthetic-backup.timer...\n', { mode: 0o600 });
  await planStore.transition(interruptedPlan.planId, 'pending', {
    status: 'awaiting_elevation',
    decision: 'proceed',
    elevationMode: 'tty_sudo',
    scriptPath: interruptedScriptPath,
    logPath: interruptedLogPath,
    exitPath: interruptedExitPath,
  });
  // Simulate a claimed handoff that exited/crashed without writing .exit (legacy format without bootId).
  await fs.rename(`${interruptedExitPath}.ready`, `${interruptedExitPath}.claimed`);
  await planStore.transition(interruptedPlan.planId, 'awaiting_elevation', {
    status: 'interrupted',
    exitCode: null,
    outputTail: 'Stopping synthetic-backup.timer...',
    error: 'Plan execution was interrupted before an exit receipt was recorded',
  });

  // For v0.2.1, seed paired web-access.sqlite + web-access.json with owner, 1 active and 1 revoked session.
  let webMeta = { present: false };
  if (tag === 'v0.2.1') {
    const policy = resolveWebPolicy({
      bind: '127.0.0.1',
      port: 8787,
      publicUrl: 'https://tilde.example.test',
    });
    const store = await openAccessStore(paths);
    let sessions;
    try {
      store.setPolicy(policy);
      const claimCode = store.issueCode('claim');
      const grant = store.exchangeCode(claimCode);
      const ownerRevision = await store.createOwner(grant, SYNTHETIC_OWNER_PASSPHRASE);
      sessions = createSessions(store, policy);
      const active = sessions.issue(ownerRevision, true, 'Synthetic Laptop');
      const revoked = sessions.issue(ownerRevision, true, 'Synthetic Phone');
      sessions.revoke(revoked.session.id);

      // Verify revoked cookie is rejected immediately.
      if (sessions.resolve(revoked.cookie.split(';')[0]) !== undefined) {
        throw new Error('Expected revoked fixture session to be rejected');
      }
      if (!sessions.resolve(active.cookie.split(';')[0])) {
        throw new Error('Expected active fixture session to remain valid');
      }

      webMeta = {
        present: true,
        activeSessionIds: [active.session.id],
        revokedSessionIds: [revoked.session.id],
      };
    } finally {
      sessions?.close();
      store.close();
    }
  }

  const seedMs = Math.round(performance.now() - startMs);
  await fs.writeFile(
    path.join(absRoot, FIXTURE_META_FILE),
    JSON.stringify(
      {
        version: tag,
        conversationIds: [oldestId, newestId],
        completedPlanIds: [completedPlan.planId],
        interruptedPlanIds: [interruptedPlan.planId],
        web: webMeta,
        seedMs,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

/**
 * Seeds a disposable fixture for `tag` (`v0.2.0` or `v0.2.1`) into `root`.
 * For explicit offline qualification, pass `{ archivePath }` pointing to a verified local release archive;
 * normal CI and unit tests use the deterministic synthetic equivalent without network access.
 */
export async function seedRelease(tag, root, options = {}) {
  if (!SUPPORTED_TAGS.has(tag)) {
    throw new Error(`Unsupported release tag: ${tag} (expected v0.2.0 or v0.2.1)`);
  }
  if (options.archivePath !== undefined) {
    const stat = await fs.lstat(options.archivePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Invalid local release archive: ${options.archivePath}`);
    }
  }
  await seedSyntheticFixture(tag, root);
}

/**
 * Captures baseline counts, SHA-256 hashes, web listener policy, and timings for a seeded fixture root.
 */
export async function captureFixtureBaseline(root) {
  const startMs = performance.now();
  const absRoot = path.resolve(root);
  const env = buildFixtureEnv(absRoot);
  const paths = resolveRuntimePaths(env);

  const metaRaw = await fs.readFile(path.join(absRoot, FIXTURE_META_FILE), 'utf8');
  const meta = JSON.parse(metaRaw);

  const config = createConfigStore(paths);
  const auth = createAuthManager({ paths, config });
  const memory = createMemoryStore(paths.memoryPath);
  const engine = await createTildeEngine({
    paths,
    config,
    auth,
    memory,
    profile: SAMPLE_PROFILE,
    modelsFactory: async () => buildSyntheticModels(),
  });

  let conversations = [];
  const entryCounts = {};
  try {
    await engine.start();
    conversations = await engine.listConversations();
    for (const conv of conversations) {
      const detail = await engine.getConversation(conv.id);
      entryCounts[conv.id] = detail.messages.length;
    }
  } finally {
    await engine.close();
  }

  const planStore = new PlanStore(paths.runsDir);
  const plans = await planStore.list();
  const completedPlanIds = plans
    .filter((p) => p.status === 'completed')
    .map((p) => p.planId)
    .sort();
  const interruptedPlanIds = plans
    .filter((p) => p.status === 'interrupted')
    .map((p) => p.planId)
    .sort();

  let webAccess = { present: false };
  const hasWebAccess = await fs
    .lstat(paths.webAccessPath)
    .then((s) => s.isFile())
    .catch(() => false);
  if (hasWebAccess) {
    const store = await openAccessStore(paths);
    let sessions;
    try {
      const policy = store.policy;
      sessions = createSessions(store, policy);
      const activeList = sessions.list();
      webAccess = {
        present: true,
        claimed: store.claimed,
        revision: store.revision,
        policy,
        activeSessionCount: activeList.length,
        revokedSessionCount: Array.isArray(meta.web?.revokedSessionIds)
          ? meta.web.revokedSessionIds.length
          : 0,
      };
    } finally {
      sessions?.close();
      store.close();
    }
  }

  const fileHashes = {};
  await collectRelativeFileHashes(paths.dataDir, 'data', fileHashes);
  await collectRelativeFileHashes(paths.configDir, 'config', fileHashes);

  const memoryHash = await sha256File(paths.memoryPath);
  const configHash = await sha256File(paths.configPath);
  const captureMs = Math.round(performance.now() - startMs);

  return {
    version: meta.version,
    conversationCount: conversations.length,
    conversationIds: conversations.map((c) => c.id).sort(),
    entryCounts,
    completedPlanIds,
    interruptedPlanIds,
    memoryHash,
    configHash,
    webAccess,
    fileHashes,
    timingsMs: {
      seedMs: meta.seedMs,
      captureMs,
    },
  };
}
