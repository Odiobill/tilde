import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  assertRestoreNotPending,
  captureSnapshot,
  checkMaintenanceReadiness,
  checkSnapshot,
  computeFileSha256,
  inspectInstallation,
  LEGACY_PREFLIGHT_VERIFIED_FILENAME,
  PlanStore,
  recoverInterruptedRestore,
  restoreSnapshot,
  writeInstallationManifest,
  type InstallationFileRecord,
  type InstallationManifest,
  type StagedRelease,
} from '@tilde/linux';
import {
  acquireMaintenance,
  ensurePrivateDir,
  readMaintenanceMarker,
  resolveInstallationPaths,
  type InstallationPaths,
  type RuntimePaths,
} from '@tilde/protocol';
import { ensureDaemon, probeDaemonStatus, stopDaemon } from './autostart.js';
import { connectDaemon } from './client.js';
import { readScheduleRuntimeMetadata } from './schedule-runtime.js';
import { findExecutable, runCommand, SYSTEMD_UNIT } from './system.js';
import {
  inspectWebAccessCompatibility,
  manageWebService,
  probeWebService,
  webServiceOwns,
} from './web-service.js';
import { inspectExistingBridge, runWebCommand } from './commands/web.js';
import { createCliContext } from './context.js';

export interface UpgradeServiceStates {
  daemonRunning: boolean;
  daemonManager: 'systemd' | 'spawned';
  daemonEnabled: boolean;
  webRunning: boolean;
  webManager: 'systemd' | 'spawned';
  webEnabled: boolean;
}

export interface UpgradePreflightSummary {
  prefix: string;
  ownerUid: number;
  currentVersion: string | null;
  targetVersion: string;
  archiveSha256: string;
  installationStatus: string;
  migrationImpact: string;
  expectedDowntime: string;
  recoveryLocation: string;
  serviceStates: UpgradeServiceStates;
  webAccessMode: string;
  webPublicOrigin?: string;
  readinessBlockers: string[];
}

export type UpgradeJournalPhase =
  | 'quiesced'
  | 'preserved'
  | 'prior_saved'
  | 'candidate_placed'
  | 'switched'
  | 'verifying'
  | 'committed'
  | 'rolled_back'
  | 'stopped_manual_recovery';

export interface UpgradeJournal {
  version: 1;
  operationId: string;
  prefix: string;
  uid: number;
  fromVersion: string | null;
  toVersion: string;
  stageId: string;
  rollbackDir: string;
  rollbackStateDir: string;
  prevLibDir: string;
  prevLaunchersDir: string;
  hadPriorLib: boolean;
  hadPriorManifest: boolean;
  proof: GenerationProof;
  serviceStates: UpgradeServiceStates;
  phase: UpgradeJournalPhase;
  admitted: boolean;
  startedAt: string;
  updatedAt: string;
}

export interface UpgradeServiceController {
  probeStates(): Promise<UpgradeServiceStates>;
  stopWeb(): Promise<void>;
  stopDaemon(): Promise<void>;
  startDaemon(manager: 'systemd' | 'spawned'): Promise<void>;
  startWeb(manager: 'systemd' | 'spawned'): Promise<void>;
  verifyCliVersion?(appDir: string, nodeBin: string): Promise<string>;
  verifyDaemonMaintenance(appDir: string, nodeBin: string, operationId: string, version: string): Promise<void>;
  verifyWebMaintenance(appDir: string, nodeBin: string): Promise<void>;
  flushEligibleDrafts?(): Promise<void>;
  checkActiveSubmissions?(): Promise<number>;
}

export interface ApplyUpgradeOptions {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  currentBootId?: string;
  services?: UpgradeServiceController;
  onBeforeSwitch?: () => void | Promise<void>;
  onAfterSwitch?: () => void | Promise<void>;
  onBeforeHealth?: () => void | Promise<void>;
  onBeforeRollbackReopen?: () => void | Promise<void>;
}

export interface UpgradeResult {
  outcome: 'upgraded' | 'rolled_back' | 'stopped_manual_recovery';
  operationId: string;
  admitted: boolean;
  activeVersion: string | null;
  previousVersion: string | null;
  targetVersion: string;
  prefix: string;
  rollbackDir: string;
  serviceStates: UpgradeServiceStates;
  error?: string;
  recoveryCommand?: string;
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
}

function dquoteShell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`');
}

function runProcessChecked(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number = 15_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        reject(new Error(`${bin} ${args.join(' ')} exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function writeJsonAtomicFsync(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomUUID()}`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(tmpPath, 'wx', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.chmod(0o600);
    await fh.sync();
    await fh.close();
    fh = undefined;
    await fs.rename(tmpPath, filePath);
    await syncDirectory(dir);
  } catch (err) {
    if (fh) await fh.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function writeLauncherAtomic(targetPath: string, nodeBin: string, entryPath: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const content = `#!/bin/sh\nexec "${dquoteShell(nodeBin)}" "${dquoteShell(entryPath)}" "$@"\n`;
  const tmpPath = `${targetPath}.new-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const fh = await fs.open(tmpPath, 'wx', 0o755);
  try {
    await fh.writeFile(content, 'utf8');
    await fh.chmod(0o755);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, targetPath);
  await syncDirectory(path.dirname(targetPath));
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

interface GenerationProof {
  dataDir: string;
  configDir: string;
  oldDirectory: string | null;
  newDirectory: string;
  oldFiles: (string | null)[];
  savedFiles: (string | null)[];
  snapshotManifest: string;
}

async function directoryId(dir: string): Promise<string | null> {
  const stat = await fs.lstat(dir, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error(`Expected installation directory at ${dir}`);
  return `${stat.dev}:${stat.ino}`;
}

async function fileId(file: string): Promise<string | null> {
  if (!(await pathExists(file))) return null;
  const { mode, sha256 } = await computeFileSha256(file);
  return `${mode}:${sha256}`;
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function moveDirectory(from: string, to: string): Promise<void> {
  await fs.rename(from, to);
  await syncDirectory(path.dirname(from));
  await syncDirectory(path.dirname(to));
}

async function copyDurably(from: string, to: string): Promise<void> {
  const handle = await fs.open(to, 'wx', 0o600);
  try {
    await handle.writeFile(await fs.readFile(from));
    await handle.chmod((await fs.lstat(from)).mode & 0o777);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function appFiles(dir: string): Promise<(string | null)[]> {
  const files = ['package.json', 'apps/cli/dist/main.js', 'apps/daemon/dist/main.js', 'apps/web/dist/server/main.js'];
  const ids = await Promise.all(files.map((file) => fileId(path.join(dir, file))));
  if (!ids[0]) throw new Error('Prior installation package metadata is missing');
  return ids;
}

function savedFiles(install: InstallationPaths, paths: RuntimePaths, bin: string): [string, string][] {
  return [
    [install.tildeBin, path.join(bin, 'tilde')],
    [install.agentdBin, path.join(bin, 'tilde-agentd')],
    [install.manifestPath, path.join(bin, 'installation.json')],
    [path.join(paths.configDir, LEGACY_PREFLIGHT_VERIFIED_FILENAME), path.join(bin, 'legacy-marker.json')],
  ];
}

async function preserveGeneration(
  install: InstallationPaths, paths: RuntimePaths, staged: StagedRelease, bin: string, snapshotDir: string,
): Promise<GenerationProof> {
  const oldDirectory = await directoryId(install.libDir);
  const newDirectory = await directoryId(staged.appDir);
  const snapshotManifest = await fileId(path.join(snapshotDir, 'manifest.json'));
  if (!newDirectory || !snapshotManifest) throw new Error('Incomplete staged generation or snapshot');
  const ids = [];
  await ensurePrivateDir(bin);
  for (const [source, saved] of savedFiles(install, paths, bin)) {
    const id = await fileId(source);
    if (id) await copyDurably(source, saved);
    if (await fileId(saved) !== id) throw new Error(`Could not preserve ${source}`);
    ids.push(id);
  }
  await syncDirectory(bin);
  await syncDirectory(path.dirname(bin));
  await syncDirectory(path.dirname(snapshotDir));
  await syncDirectory(install.rollbackDir);
  return {
    dataDir: paths.dataDir, configDir: paths.configDir,
    oldDirectory, newDirectory, savedFiles: ids, snapshotManifest,
    oldFiles: oldDirectory ? await appFiles(install.libDir) : [],
  };
}

// A crash can land between a successful rename and its journal update. The two
// directory identities recorded before either move let us reconcile both sides
// without deleting the only copy or trusting the last phase alone.
async function restoreGeneration(
  journal: UpgradeJournal, paths: RuntimePaths, operationId: string, currentBootId?: string,
): Promise<void> {
  const install = resolveInstallationPaths(journal.prefix);
  const proof = journal.proof;
  const files = savedFiles(install, paths, journal.prevLaunchersDir);
  if (!proof || !proof.newDirectory || !proof.snapshotManifest || proof.savedFiles.length !== files.length ||
      Boolean(proof.oldDirectory) !== journal.hadPriorLib || Boolean(proof.savedFiles[2]) !== journal.hadPriorManifest) {
    throw new Error('Incomplete prior generation record');
  }
  const live = await directoryId(install.libDir);
  const saved = await directoryId(journal.prevLibDir);
  const priorInPlace = live === proof.oldDirectory;
  if ((live !== null && !priorInPlace && live !== proof.newDirectory) ||
      saved !== (priorInPlace ? null : proof.oldDirectory)) {
    throw new Error('Cannot identify the prior installation directory');
  }
  const verifyApp = async (dir: string) => {
    if (await directoryId(dir) !== proof.oldDirectory ||
        (proof.oldDirectory && !isDeepStrictEqual(await appFiles(dir), proof.oldFiles))) {
      throw new Error('Prior application verification failed');
    }
  };
  await verifyApp(priorInPlace ? install.libDir : journal.prevLibDir);
  for (const [index, [, backup]] of files.entries()) {
    if (await fileId(backup) !== proof.savedFiles[index]) {
      throw new Error(`Missing or changed rollback file ${backup}`);
    }
  }
  const snapshotDir = journal.rollbackStateDir;
  if (await fileId(path.join(snapshotDir, 'manifest.json')) !== proof.snapshotManifest) {
    throw new Error('Missing or changed rollback snapshot');
  }
  const snapshot = await checkSnapshot(snapshotDir, paths);
  if (snapshot.mode !== 'rollback') throw new Error('Expected a same-installation rollback snapshot');

  if (live === proof.newDirectory) {
    await moveDirectory(install.libDir, path.join(journal.rollbackDir, 'rejected-lib'));
  }
  if (saved) await moveDirectory(journal.prevLibDir, install.libDir);
  await recoverInterruptedRestore(paths, { maintenanceOperationId: operationId });
  await restoreSnapshot(snapshotDir, paths, { maintenanceOperationId: operationId, currentBootId });
  for (const [index, [target, backup]] of files.entries()) {
    const expected = proof.savedFiles[index];
    if (await fileId(target) === expected) continue;
    if (expected) {
      const temp = `${target}.restore-${crypto.randomUUID()}`;
      await copyDurably(backup, temp);
      await fs.rename(temp, target);
    } else {
      await fs.unlink(target);
    }
    await syncDirectory(path.dirname(target));
  }

  await verifyApp(install.libDir);
  for (const [index, [target]] of files.entries()) {
    if (await fileId(target) !== proof.savedFiles[index]) throw new Error(`Rollback mismatch at ${target}`);
  }
  for (const file of snapshot.files) {
    const target = path.join(file.root === 'data' ? paths.dataDir : paths.configDir, file.relativePath);
    if ((await computeFileSha256(target)).sha256 !== file.sha256) throw new Error(`Rollback mismatch at ${target}`);
  }
}

export function createDefaultServiceController(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv,
): UpgradeServiceController {
  return {
    async probeStates(): Promise<UpgradeServiceStates> {
      const [daemon, webSvc, bridge] = await Promise.all([
        probeDaemonStatus({ paths, env }),
        probeWebService(env),
        inspectExistingBridge(paths).catch(() => undefined),
      ]);
      const webOwnedBySystemd =
        bridge && webSvc.available && webSvc.active
          ? await webServiceOwns(env, bridge.pid)
          : false;
      return {
        daemonRunning: daemon.running,
        daemonManager: daemon.unitActive ? 'systemd' : 'spawned',
        daemonEnabled: daemon.unitEnabled,
        webRunning: Boolean(bridge),
        webManager: webOwnedBySystemd ? 'systemd' : 'spawned',
        webEnabled: webSvc.enabled,
      };
    },
    async stopWeb(): Promise<void> {
      const webSvc = await probeWebService(env);
      const bridge = await inspectExistingBridge(paths).catch(() => undefined);
      if (bridge && webSvc.available && webSvc.active && (await webServiceOwns(env, bridge.pid))) {
        await manageWebService(env, 'stop');
        return;
      }
      if (bridge) {
        const ctx = createCliContext({ env, paths });
        await runWebCommand(ctx, { kind: 'web', action: 'stop', foreground: false, json: false });
      }
    },
    async stopDaemon(): Promise<void> {
      await stopDaemon({ paths, env });
    },
    async startDaemon(manager: 'systemd' | 'spawned'): Promise<void> {
      if (manager === 'systemd') {
        const systemctl = await findExecutable('systemctl', env);
        if (systemctl) {
          const res = await runCommand(systemctl, ['--user', 'start', SYSTEMD_UNIT], {
            env,
            timeoutMs: 10_000,
          });
          if (res.code === 0) return;
        }
      }
      await ensureDaemon({ paths, env });
    },
    async startWeb(manager: 'systemd' | 'spawned'): Promise<void> {
      if (manager === 'systemd') {
        await manageWebService(env, 'start');
        return;
      }
      const ctx = createCliContext({ env, paths });
      const code = await runWebCommand(ctx, {
        kind: 'web',
        action: 'start',
        foreground: false,
        json: false,
      });
      if (code !== 0) {
        throw new Error(`Failed to restart web gateway (exit code ${code})`);
      }
    },
    async verifyCliVersion(appDir: string, nodeBin: string): Promise<string> {
      const cliMain = path.join(appDir, 'apps', 'cli', 'dist', 'main.js');
      const res = await runProcessChecked(nodeBin, [cliMain, '--version'], {
        ...env,
        TILDE_NO_AUTOSTART: '1',
      });
      return res.stdout.trim();
    },
    async verifyDaemonMaintenance(appDir: string, nodeBin: string, operationId: string, version: string): Promise<void> {
      // Only the lease owner may migrate. Load the switched release's migration code
      // in this process, then have the installed daemon independently check it read-only.
      await assertRestoreNotPending(paths);
      const moduleUrl = pathToFileURL(path.join(appDir, 'packages/core/dist/workspace.js'));
      moduleUrl.searchParams.set('upgrade', operationId);
      const { openWorkspace } = await import(moduleUrl.href) as typeof import('@tilde/core');
      const hasLegacyState = await pathExists(paths.stateDbPath);
      const owner = await readMaintenanceMarker(paths);
      if (owner.status !== 'live' || owner.marker.reason !== 'upgrade' || owner.marker.phase !== 'active' ||
          owner.marker.operationId !== operationId || owner.marker.pid !== process.pid) {
        throw new Error('Cannot migrate without an active upgrade lease owned by this process');
      }
      const workspace = openWorkspace(paths, {
        maintenanceOperationId: operationId,
        legacyPreflightVerified: hasLegacyState,
      });
      const expected = workspace.status();
      workspace.close();
      const daemonMain = path.join(appDir, 'apps', 'daemon', 'dist', 'main.js');
      const res = await runProcessChecked(nodeBin, [daemonMain, '--verify-maintenance'], {
        ...env,
        TILDE_NO_AUTOSTART: '1',
      });
      const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      if (parsed.ok !== true || parsed.maintenanceOnly !== true || parsed.phase !== 'ready' ||
          parsed.version !== version || parsed.workspaceSchema !== expected.schema ||
          parsed.operationId !== expected.operationId) {
        throw new Error('Daemon maintenance verification returned unexpected payload');
      }
    },
    async verifyWebMaintenance(appDir: string, nodeBin: string): Promise<void> {
      const webMain = path.join(appDir, 'apps', 'web', 'dist', 'server', 'main.js');
      const res = await runProcessChecked(nodeBin, [webMain, '--verify-maintenance'], {
        ...env,
        TILDE_NO_AUTOSTART: '1',
      });
      const parsed = JSON.parse(res.stdout.trim()) as { ok?: unknown; maintenanceOnly?: unknown };
      if (parsed.ok !== true || parsed.maintenanceOnly !== true) {
        throw new Error('Web maintenance verification returned unexpected payload');
      }
    },
    async checkActiveSubmissions(): Promise<number> {
      const status = await probeDaemonStatus({ paths, env });
      if (!status.running) {
        return 0;
      }
      const client = await connectDaemon(paths.socketPath, { timeoutMs: 1500 });
      try {
        const tasks = await client.call('tasks.list', undefined, { timeoutMs: 3000 });
        return tasks.filter(
          (t) =>
            t.status === 'running' ||
            t.status === 'awaiting_plan' ||
            t.status === 'awaiting_elevation',
        ).length;
      } finally {
        client.close();
      }
    },
  };
}

/**
 * Builds a complete, read-only preflight summary showing versions, source digest,
 * owner, migration impact, expected downtime, rollback location, and active blockers.
 */
export async function buildUpgradePreflight(
  staged: StagedRelease,
  paths: RuntimePaths,
  options?: { env?: NodeJS.ProcessEnv; uid?: number; services?: UpgradeServiceController },
): Promise<UpgradePreflightSummary> {
  const env = options?.env ?? process.env;
  const uid = options?.uid ?? currentUid();
  const installPaths = resolveInstallationPaths(staged.prefix);
  const controller = options?.services ?? createDefaultServiceController(paths, env);

  const [installReport, serviceStates, webAccess, readiness, activeSubs] = await Promise.all([
    inspectInstallation(staged.prefix, { expectedUid: uid, paths, env }),
    controller.probeStates(),
    inspectWebAccessCompatibility(paths, uid),
    checkMaintenanceReadiness(new PlanStore(paths.runsDir)),
    controller.checkActiveSubmissions ? controller.checkActiveSubmissions().catch(() => -1) : Promise.resolve(0),
  ]);

  const blockers = readiness.blockers.map((b) => `${b.planId}: ${b.reason}`);
  if (activeSubs > 0) {
    blockers.push(`${activeSubs} active daemon submission(s) in progress`);
  } else if (activeSubs < 0) {
    blockers.push('Running daemon could not be queried for active submissions');
  }

  const isLegacy = installReport.status === 'legacy' || !(await pathExists(paths.workspaceManifestPath));
  const migrationImpact = isLegacy
    ? 'Legacy 0.2.x installation will be adopted into manifest v1 and migrated to workspace schema v12.'
    : 'In-place verified generation switch with additive schema verification; paired web access and paused schedule states preserved.';
  const expectedDowntime =
    serviceStates.daemonRunning || serviceStates.webRunning
      ? 'Brief interruption while running Tilde services stop, snapshot state, switch binaries, and verify health.'
      : 'No running services will be disturbed (stopped services remain stopped after upgrade).';

  return {
    prefix: installPaths.prefixDir,
    ownerUid: uid,
    currentVersion: installReport.version ?? null,
    targetVersion: staged.version,
    archiveSha256: staged.sha256,
    installationStatus: installReport.status,
    migrationImpact,
    expectedDowntime,
    recoveryLocation: installPaths.rollbackDir,
    serviceStates,
    webAccessMode: webAccess.mode,
    ...(webAccess.origin ? { webPublicOrigin: webAccess.origin } : {}),
    readinessBlockers: blockers,
  };
}

/**
 * Switches an installation to `staged` inside an exclusive M1 maintenance fence.
 * Journals and fsyncs every boundary, verifies new CLI/daemon/web versions & schemas
 * in maintenance-only mode before admission, rolls back cleanly on any pre-admission
 * failure, and reopens ONLY previously running services (never starting a stopped gateway).
 */
export async function applyUpgrade(
  staged: StagedRelease,
  paths: RuntimePaths,
  options?: ApplyUpgradeOptions,
): Promise<UpgradeResult> {
  const env = options?.env ?? process.env;
  const uid = options?.uid ?? currentUid();
  const installPaths = resolveInstallationPaths(staged.prefix);
  const controller = options?.services ?? createDefaultServiceController(paths, env);
  const operationId = `upgrade-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

  await ensurePrivateDir(installPaths.privateStateDir, uid);
  await ensurePrivateDir(installPaths.rollbackDir, uid);

  const rollbackDir = path.join(installPaths.rollbackDir, operationId);
  const rollbackStateDir = path.join(rollbackDir, 'state-snapshot');
  const prevInstallDir = path.join(rollbackDir, 'prev-install');
  const prevLibDir = path.join(prevInstallDir, 'lib-tilde');
  const prevLaunchersDir = path.join(prevInstallDir, 'bin');

  // Inspect existing installation BEFORE mutating anything.
  const priorReport = await inspectInstallation(staged.prefix, { expectedUid: uid, paths, env });
  const priorManifest = priorReport.manifest;
  if (priorReport.manifestError) throw new Error(priorReport.manifestError);

  // Acquire exclusive M1 maintenance fence (blocks cron triggers, manual sends, and autostart).
  const lease = await acquireMaintenance(paths, {
    operationId,
    reason: 'upgrade',
  });

  let serviceStates: UpgradeServiceStates;
  let journal: UpgradeJournal | undefined;
  let releaseFence = true;

  const updateJournal = async (phase: UpgradeJournalPhase, admitted: boolean): Promise<void> => {
    if (!journal) return;
    const next = { ...journal, phase, admitted, updatedAt: new Date().toISOString() };
    await writeJsonAtomicFsync(installPaths.upgradeJournalPath, next);
    journal = next;
  };

  try {
    await assertRestoreNotPending(paths);
    if (await pathExists(installPaths.upgradeJournalPath)) {
      throw new Error('Interrupted upgrade found. Recover its journal before starting another upgrade.');
    }
    // 1. Under maintenance fence: flush eligible drafts, verify zero active work/writers.
    if (controller.flushEligibleDrafts) {
      await controller.flushEligibleDrafts();
    }
    if (controller.checkActiveSubmissions) {
      const activeCount = await controller.checkActiveSubmissions();
      if (activeCount > 0) {
        throw new Error(`ACTIVE_WORK: Refusing upgrade while ${activeCount} submission(s) are active`);
      }
    }
    const readiness = await checkMaintenanceReadiness(new PlanStore(paths.runsDir), {
      currentBootId: options?.currentBootId,
    });
    if (!readiness.ready) {
      const ids = readiness.blockers.map((b) => `${b.planId} (${b.reason})`).join(', ');
      throw new Error(`ACTIVE_WORK: Unresolved plan/writer blockers prevent upgrade: ${ids}`);
    }

    // A legacy prefix may already have verified cron metadata but no manifest.
    let installationId = priorManifest?.installationId;
    if (!installationId && (await pathExists(installPaths.runtimeMetaPath))) {
      const runtime = await readScheduleRuntimeMetadata(staged.prefix, uid);
      if (runtime.launcherPath !== installPaths.tildeBin ||
          runtime.configDir !== paths.configDir || runtime.dataDir !== paths.dataDir) {
        throw new Error('Schedule runtime belongs to a different launcher or workspace');
      }
      installationId = runtime.installationId;
    }

    // Re-probe exact service states under the fence before stopping running components.
    serviceStates = await controller.probeStates();
    if (serviceStates.webRunning) {
      await controller.stopWeb();
    }
    if (serviceStates.daemonRunning) {
      await controller.stopDaemon();
    }

    // 2. Capture private same-installation rollback snapshot (preserves paired web access & revocations!).
    await ensurePrivateDir(rollbackDir, uid);
    await ensurePrivateDir(prevInstallDir, uid);
    await captureSnapshot(paths, rollbackStateDir, 'rollback', {
      maintenanceOperationId: operationId,
      currentBootId: options?.currentBootId,
      sourceVersion: priorReport.version ?? '0.2.1',
    });

    const proof = await preserveGeneration(installPaths, paths, staged, prevLaunchersDir, rollbackStateDir);
    const nowIso = new Date().toISOString();
    journal = {
      version: 1,
      operationId,
      prefix: installPaths.prefixDir,
      uid,
      fromVersion: priorReport.version ?? null,
      toVersion: staged.version,
      stageId: staged.stageId,
      rollbackDir,
      rollbackStateDir,
      prevLibDir,
      prevLaunchersDir,
      hadPriorLib: Boolean(proof.oldDirectory),
      hadPriorManifest: Boolean(priorManifest),
      proof,
      serviceStates,
      phase: 'preserved',
      admitted: false,
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    await writeJsonAtomicFsync(installPaths.upgradeJournalPath, journal);

    await lease.setPhase('active');
    if (options?.onBeforeSwitch) {
      await options.onBeforeSwitch();
    }

    // 3. Switch binaries & launchers atomically while holding the maintenance fence.
    if (journal.hadPriorLib) {
      await moveDirectory(installPaths.libDir, prevLibDir);
      await updateJournal('prior_saved', false);
    }
    await moveDirectory(staged.appDir, installPaths.libDir);
    await updateJournal('candidate_placed', false);

    // Preserve user-edited launchers and carry forward their original installed digest so
    // inspectInstallation and planRemoval continue classifying them as modifiedToPreserve!
    const editedSet = new Set(priorReport.modifiedFiles);
    if (!editedSet.has(installPaths.tildeBin)) {
      await writeLauncherAtomic(
        installPaths.tildeBin,
        staged.nodeBin,
        path.join(installPaths.libDir, 'apps', 'cli', 'dist', 'main.js'),
      );
    }
    if (!editedSet.has(installPaths.agentdBin)) {
      await writeLauncherAtomic(
        installPaths.agentdBin,
        staged.nodeBin,
        path.join(installPaths.libDir, 'apps', 'daemon', 'dist', 'main.js'),
      );
    }

    const priorFilesByPath = new Map(
      (priorManifest?.managedFiles ?? []).map((f) => [f.path, f]),
    );
    const managedFiles: InstallationFileRecord[] = [];
    for (const [filePath, kind] of [
      [installPaths.tildeBin, 'launcher'],
      [installPaths.agentdBin, 'launcher'],
      [path.join(installPaths.libDir, 'package.json'), 'app-meta'],
    ] as const) {
      if (editedSet.has(filePath) && priorFilesByPath.has(filePath)) {
        managedFiles.push(priorFilesByPath.get(filePath)!);
      } else if (await pathExists(filePath)) {
        const info = await computeFileSha256(filePath);
        managedFiles.push({ path: filePath, kind, ...info });
      }
    }

    const newManifest: InstallationManifest = {
      manifestVersion: 1,
      installationId: installationId ?? crypto.randomUUID(),
      prefix: installPaths.prefixDir,
      uid,
      version: staged.version,
      installedAt: priorManifest?.installedAt ?? nowIso,
      updatedAt: new Date().toISOString(),
      ownerKind: 'managed',
      runtimeOwned: staged.runtimeOwned || Boolean(priorManifest?.runtimeOwned),
      nodePath: staged.nodeBin,
      nodeVersion: process.versions.node,
      managedFiles,
      ownedDirectories:
        staged.runtimeOwned || priorManifest?.runtimeOwned
          ? [installPaths.libDir, installPaths.portableNodeDir]
          : [installPaths.libDir],
      ownedUnits: priorManifest?.ownedUnits ?? [],
      ...(priorManifest?.desktopResources ? { desktopResources: priorManifest.desktopResources } : {}),
      ...(priorReport.status === 'legacy' ? { adoptedFromLegacy: true } : {}),
    };
    await writeInstallationManifest(newManifest, uid);
    await updateJournal('switched', false);

    if (options?.onAfterSwitch) {
      await options.onAfterSwitch();
    }

    // 4. Maintenance-only verification BEFORE admission (agentd.sock & web ports stay CLOSED!).
    await updateJournal('verifying', false);
    if (options?.onBeforeHealth) {
      await options.onBeforeHealth();
    }

    if (await fileId(path.join(rollbackStateDir, 'manifest.json')) !== proof.snapshotManifest) {
      throw new Error('Rollback snapshot changed before migration');
    }
    await checkSnapshot(rollbackStateDir, paths);
    if (controller.verifyCliVersion) {
      const cliVer = await controller.verifyCliVersion(installPaths.libDir, staged.nodeBin);
      if (cliVer !== staged.version) {
        throw new Error(`Switched CLI version "${cliVer}" does not match expected "${staged.version}"`);
      }
    }
    await controller.verifyDaemonMaintenance(installPaths.libDir, staged.nodeBin, operationId, staged.version);
    await controller.verifyWebMaintenance(installPaths.libDir, staged.nodeBin);

    // 5. Verification passed! Commit journal, clean up previous binary copy and consumed staging dir,
    //    release fence, and reopen ONLY previously running services (never starting a stopped gateway!).
    await lease.setPhase('committing');
    await updateJournal('committed', true);
    await lease.setPhase('draining');
    await fs.rm(prevInstallDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(staged.stageDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.unlink(installPaths.upgradeJournalPath).catch(() => undefined);
    await lease.release();
    releaseFence = false;

    if (serviceStates.daemonRunning) {
      await controller.startDaemon(serviceStates.daemonManager);
    }
    if (serviceStates.webRunning) {
      await controller.startWeb(serviceStates.webManager);
    }

    return {
      outcome: 'upgraded',
      operationId,
      admitted: true,
      activeVersion: staged.version,
      previousVersion: priorReport.version ?? null,
      targetVersion: staged.version,
      prefix: installPaths.prefixDir,
      rollbackDir: rollbackStateDir,
      serviceStates,
    };
  } catch (err) {
    const failureMessage = err instanceof Error ? err.message : String(err);

    // Pre-admission failure: attempt coherent rollback to the matched prior generation.
    if (journal && !journal.admitted) {
      serviceStates = journal.serviceStates;
      let rollbackVerified = false;
      try {
        await lease.setPhase('recovering');
        await restoreGeneration(journal, paths, operationId, options?.currentBootId);
        await updateJournal('rolled_back', false);
        await lease.setPhase('draining');
        await fs.rm(staged.stageDir, { recursive: true, force: true }).catch(() => undefined);
        await fs.unlink(installPaths.upgradeJournalPath);
        await syncDirectory(installPaths.privateStateDir);
        await lease.release();
        releaseFence = false;
        rollbackVerified = true;
      } catch (rollbackErr) {
        // Rollback could not be proved complete: leave execution stopped & fence intact!
        releaseFence = false;
        await updateJournal('stopped_manual_recovery', false).catch(() => undefined);
        const recoveryCommand = `npm ci --ignore-scripts && npm run build && node scripts/recover.mjs --recover --prefix "${dquoteShell(installPaths.prefixDir)}"`;
        return {
          outcome: 'stopped_manual_recovery',
          operationId,
          admitted: false,
          activeVersion: null,
          previousVersion: priorReport.version ?? null,
          targetVersion: staged.version,
          prefix: installPaths.prefixDir,
          rollbackDir: rollbackStateDir,
          serviceStates: {
            ...serviceStates,
            daemonRunning: false,
            webRunning: false,
          },
          error: `${failureMessage}; rollback failed: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          recoveryCommand,
        };
      }

      if (rollbackVerified) {
        if (options?.onBeforeRollbackReopen) {
          await options.onBeforeRollbackReopen();
        }
        // Reopen ONLY services that were running before the upgrade attempt; keep any restart error
        // distinct from rollback state verification so we never misreport the fence as still held.
        const restartErrors: string[] = [];
        const finalStates: UpgradeServiceStates = { ...serviceStates };
        if (serviceStates.daemonRunning) {
          try {
            await controller.startDaemon(serviceStates.daemonManager);
          } catch (startErr) {
            finalStates.daemonRunning = false;
            restartErrors.push(
              `daemon restart failed: ${startErr instanceof Error ? startErr.message : String(startErr)}`,
            );
          }
        }
        if (serviceStates.webRunning) {
          try {
            await controller.startWeb(serviceStates.webManager);
          } catch (startErr) {
            finalStates.webRunning = false;
            restartErrors.push(
              `web restart failed: ${startErr instanceof Error ? startErr.message : String(startErr)}`,
            );
          }
        }

        return {
          outcome: 'rolled_back',
          operationId,
          admitted: false,
          activeVersion: priorReport.version ?? null,
          previousVersion: priorReport.version ?? null,
          targetVersion: staged.version,
          prefix: installPaths.prefixDir,
          rollbackDir: rollbackStateDir,
          serviceStates: finalStates,
          error:
            restartErrors.length > 0
              ? `${failureMessage}; rolled back cleanly but ${restartErrors.join('; ')}`
              : failureMessage,
        };
      }
    }

    if (releaseFence) {
      await lease.release().catch(() => undefined);
    }
    throw err;
  }
}

function isSafeChildPath(candidate: string, parentDir: string): boolean {
  if (!path.posix.isAbsolute(candidate)) return false;
  const rel = path.posix.relative(path.posix.normalize(parentDir), path.posix.normalize(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.posix.isAbsolute(rel);
}

/**
 * Recovers an interrupted upgrade journal left behind by a crash during generation switch.
 * Verifies private journal permissions and path containment under rollbackDir, acquires a
 * fresh maintenance lease, and automatically rolls back ONLY when `journal.admitted === false`.
 */
export async function recoverUpgradeJournal(
  prefix: string,
  paths: RuntimePaths,
  options?: { uid?: number; currentBootId?: string },
): Promise<{ recovered: boolean; action: 'none' | 'rolled_back' | 'requires_explicit_restore'; detail: string }> {
  const uid = options?.uid ?? currentUid();
  const installPaths = resolveInstallationPaths(prefix);
  if (!(await pathExists(installPaths.upgradeJournalPath))) {
    return { recovered: false, action: 'none', detail: 'No interrupted upgrade journal found.' };
  }

  const journalStat = await fs.lstat(installPaths.upgradeJournalPath);
  if (
    journalStat.isSymbolicLink() ||
    !journalStat.isFile() ||
    journalStat.uid !== uid ||
    (journalStat.mode & 0o077) !== 0
  ) {
    throw new Error(
      `UNSAFE_UPGRADE_JOURNAL: Upgrade journal at ${installPaths.upgradeJournalPath} failed ownership or 0600 permission checks`,
    );
  }

  const journal = JSON.parse(
    await fs.readFile(installPaths.upgradeJournalPath, 'utf8'),
  ) as UpgradeJournal;
  if (
    !journal ||
    typeof journal !== 'object' ||
    journal.version !== 1 ||
    typeof journal.operationId !== 'string' ||
    journal.prefix !== installPaths.prefixDir ||
    journal.uid !== uid
  ) {
    throw new Error('INVALID_UPGRADE_JOURNAL: Upgrade journal metadata is corrupt or mismatched');
  }
  if (journal.admitted) {
    return {
      recovered: false,
      action: 'requires_explicit_restore',
      detail: `Upgrade ${journal.operationId} already admitted new work; run explicit restore from ${journal.rollbackStateDir} if you intend to discard post-upgrade changes.`,
    };
  }

  // Enforce strict containment of rollback paths inside <prefix>/lib/tilde-runtime/rollback
  for (const [label, target] of [
    ['prevLibDir', journal.prevLibDir],
    ['prevLaunchersDir', journal.prevLaunchersDir],
    ['rollbackStateDir', journal.rollbackStateDir],
  ] as const) {
    if (!isSafeChildPath(target, installPaths.rollbackDir)) {
      throw new Error(`UNSAFE_UPGRADE_JOURNAL: ${label} escapes rollback directory`);
    }
  }

  if (journal.proof?.dataDir !== paths.dataDir || journal.proof.configDir !== paths.configDir) {
    throw new Error('Upgrade recovery requires the original data and config roots');
  }
  if (journal.admitted !== false || !/^upgrade-[0-9]+-[0-9a-f]{8}$/.test(journal.operationId) ||
      journal.rollbackDir !== path.join(installPaths.rollbackDir, journal.operationId) ||
      journal.prevLibDir !== path.join(journal.rollbackDir, 'prev-install', 'lib-tilde') ||
      journal.prevLaunchersDir !== path.join(journal.rollbackDir, 'prev-install', 'bin') ||
      journal.rollbackStateDir !== path.join(journal.rollbackDir, 'state-snapshot')) {
    throw new Error('INVALID_UPGRADE_JOURNAL: Invalid recovery paths or admission state');
  }
  const lease = await acquireMaintenance(paths, {
    operationId: journal.operationId,
    reason: 'upgrade-recovery',
    phase: 'recovering',
    recoverInterruptedUpgrade: true,
  });

  // Failure must retain both journal and fence until the prior generation is proven.
  await restoreGeneration(journal, paths, lease.operationId, options?.currentBootId);
  await lease.setPhase('draining');
  await fs.unlink(installPaths.upgradeJournalPath);
  await syncDirectory(installPaths.privateStateDir);
  await lease.release();
  return {
    recovered: true,
    action: 'rolled_back',
    detail: `Rolled back interrupted pre-admission upgrade ${journal.operationId} to matched prior generation.`,
  };
}
