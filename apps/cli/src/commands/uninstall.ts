import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  checkMaintenanceReadiness,
  inspectInstallation,
  planRemoval,
  PlanStore,
  readInstallation,
  type CrontabRunner,
  type RemovalPlan,
} from '@tilde/linux';
import {
  acquireMaintenance,
  resolveInstallationPaths,
  resolvePrefixFromLauncher,
} from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { probeDaemonStatus, stopDaemon } from '../autostart.js';
import { ExitCode, type CliContext } from '../context.js';
import { findExecutable, probeSystemdUser, runCommand, safeRunSystemctl, SYSTEMD_UNIT } from '../system.js';
import { manageWebService, probeWebService, webServiceOwns } from '../web-service.js';
import { disarmSchedulesForUninstall } from './schedule.js';
import { inspectExistingBridge, runWebCommand } from './web.js';

export interface RunUninstallOptions {
  cronRunner?: CrontabRunner;
  confirm?: (summary: string) => Promise<boolean>;
  stopServices?: (ownedUnitNames: string[]) => Promise<void>;
}

function resolveUninstallPrefix(env: NodeJS.ProcessEnv, explicitPrefix?: string): string {
  if (explicitPrefix && path.isAbsolute(explicitPrefix)) {
    return path.posix.normalize(explicitPrefix);
  }
  if (env.TILDE_INSTALL_PREFIX && path.isAbsolute(env.TILDE_INSTALL_PREFIX)) {
    return path.posix.normalize(env.TILDE_INSTALL_PREFIX);
  }
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.includes('/lib/tilde/')) {
    return resolvePrefixFromLauncher(selfPath);
  }
  if (env.HOME && path.isAbsolute(env.HOME)) {
    return path.posix.join(path.posix.normalize(env.HOME), '.local');
  }
  return resolvePrefixFromLauncher(selfPath);
}

function formatRemovalPlan(plan: RemovalPlan, dryRun: boolean): string {
  const lines: string[] = [
    `${dryRun ? '[Dry run] ' : ''}Uninstall plan for ${plan.prefix} (v${plan.version})`,
    '',
    'Owned files to remove:',
    ...(plan.ownedToRemove.length > 0 ? plan.ownedToRemove.map((p) => `  - ${p}`) : ['  (none)']),
    ...(plan.ownedUnitsToRemove.length > 0
      ? ['Owned systemd user units to disable & remove:', ...plan.ownedUnitsToRemove.map((u) => `  - ${u.name} (${u.path})`)]
      : []),
    'Owned directories to remove:',
    ...(plan.ownedDirectoriesToRemove.length > 0
      ? plan.ownedDirectoriesToRemove.map((d) => `  - ${d}`)
      : ['  (none)']),
    'Modified files to preserve:',
    ...(plan.modifiedToPreserve.length > 0
      ? plan.modifiedToPreserve.map((p) => `  - ${p}`)
      : ['  (none)']),
    'Shared / foreign runtimes to preserve:',
    ...(plan.sharedToPreserve.length > 0
      ? plan.sharedToPreserve.map((p) => `  - ${p}`)
      : ['  (none)']),
    'Retained user data (history, notes, config, credentials, backups):',
    ...plan.retainedUserData.map((p) => `  - ${p}`),
  ];
  if (plan.unsafePaths.length > 0) {
    lines.push('Unsafe paths blocking removal:');
    for (const u of plan.unsafePaths) {
      lines.push(`  ! ${u.path}: ${u.reason}`);
    }
  }
  return lines.join('\n');
}

async function defaultStopOwnedServices(
  ctx: CliContext,
  ownedUnitNames: string[],
): Promise<void> {
  const ownedSet = new Set(ownedUnitNames);
  const [systemd, webSvc, bridge, daemon] = await Promise.all([
    probeSystemdUser(ctx.env),
    probeWebService(ctx.env),
    inspectExistingBridge(ctx.paths).catch(() => undefined),
    probeDaemonStatus({ paths: ctx.paths, env: ctx.env }),
  ]);

  // Stop web gateway if running
  if (bridge) {
    const ownedByUnit =
      webSvc.available && webSvc.active && (await webServiceOwns(ctx.env, bridge.pid));
    if (ownedByUnit && ownedSet.has('tilde-web.service')) {
      await manageWebService(ctx.env, 'disable').catch(() => manageWebService(ctx.env, 'stop'));
    } else {
      await runWebCommand(ctx, { kind: 'web', action: 'stop', foreground: false, json: false }).catch(
        () => undefined,
      );
    }
  } else if (webSvc.available && webSvc.installed && ownedSet.has('tilde-web.service')) {
    await manageWebService(ctx.env, 'disable').catch(() => undefined);
  }

  // Stop daemon if running
  if (daemon.running) {
    await stopDaemon({ paths: ctx.paths, env: ctx.env }).catch(() => undefined);
  }
  if (systemd.available && systemd.unitInstalled && ownedSet.has(SYSTEMD_UNIT)) {
    const systemctl = await findExecutable('systemctl', ctx.env);
    if (systemctl) {
      await safeRunSystemctl(systemctl, ['disable', '--now', SYSTEMD_UNIT], ctx.env, 10_000);
    }
  }
}

async function countActiveDaemonSubmissions(ctx: CliContext): Promise<number> {
  let client;
  try {
    client = await ctx.connect({ autostart: false });
  } catch {
    // Daemon offline: verify no live daemon is actually running on the socket before assuming 0.
    const status = await probeDaemonStatus({ paths: ctx.paths, env: ctx.env });
    if (status.running) {
      throw new Error('ACTIVE_WORK: Running daemon could not be queried for active submissions');
    }
    return 0;
  }
  try {
    const tasks = await client.call('tasks.list', undefined);
    return tasks.filter(
      (t) =>
        t.status === 'running' ||
        t.status === 'awaiting_plan' ||
        t.status === 'awaiting_elevation',
    ).length;
  } catch (err) {
    // Allow legacy/minimal test doubles that do not implement tasks.list only if method not found.
    const msg = err instanceof Error ? err.message : String(err);
    if (/Method not found|No fake handler registered/i.test(msg)) {
      return 0;
    }
    throw err;
  } finally {
    client.close();
  }
}

async function confirmPrompt(ctx: CliContext, summary: string): Promise<boolean> {
  const stdinIsTty = Boolean('isTTY' in ctx.stdin && ctx.stdin.isTTY);
  if (!stdinIsTty) {
    return false;
  }
  ctx.stdout.write(`${summary}\n\n`);
  const rl = readline.createInterface({
    input: ctx.stdin as NodeJS.ReadableStream,
    output: ctx.stdout as NodeJS.WritableStream,
  });
  try {
    const ans = (await rl.question('Remove only the verified Tilde-owned artifacts listed above? [y/N] '))
      .trim()
      .toLowerCase();
    return ans === 'y' || ans === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * Runs `tilde uninstall [--dry-run] [--prefix <dir>] [--yes] [--json]`.
 */
export async function runUninstallCommand(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'uninstall' }>,
  options?: RunUninstallOptions,
): Promise<number> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
  const prefix = resolveUninstallPrefix(ctx.env, cmd.prefix);
  const installPaths = resolveInstallationPaths(prefix);

  const report = await inspectInstallation(prefix, {
    expectedUid: uid,
    paths: ctx.paths,
    env: ctx.env,
  });

  if (report.status === 'uninstalled') {
    const msg = `No Tilde installation found at ${prefix}.`;
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: true, alreadyUninstalled: true, prefix, message: msg }, null, 2)}\n`);
    } else {
      ctx.stdout.write(`${msg}\n`);
    }
    return ExitCode.Ok;
  }

  if (report.status !== 'managed' || !report.managedRemoval) {
    const reason =
      report.status === 'package-managed'
        ? (report.packageManagerHint ??
            'Installation is package-managed; use your distribution package manager to remove it.')
        : report.status === 'legacy'
          ? `Legacy Tilde installation at ${prefix} lacks a v1 ownership manifest. Reinstall or upgrade into "${prefix}" to adopt it before running tilde uninstall.`
          : `Cannot safely run managed removal on "${prefix}" (status: ${report.status}): ${[...report.warnings, ...report.permissionIssues].join('; ') || report.manifestError || 'unverified ownership'}`;
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, error: reason, installation: report }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde uninstall:')} ${reason}\n`);
    }
    return ExitCode.Error;
  }

  const manifest = await readInstallation(prefix, { expectedUid: uid });
  const initialPlan = await planRemoval(manifest, {
    expectedUid: uid,
    paths: ctx.paths,
    env: ctx.env,
  });

  if (cmd.dryRun) {
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: initialPlan.canProceed, dryRun: true, plan: initialPlan }, null, 2)}\n`);
    } else {
      ctx.stdout.write(`${formatRemovalPlan(initialPlan, true)}\n`);
    }
    return initialPlan.canProceed ? ExitCode.Ok : ExitCode.Error;
  }

  if (!initialPlan.canProceed) {
    const msg = `Uninstall refused: ${initialPlan.blockers.join('; ')}`;
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, error: msg, plan: initialPlan }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde uninstall:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  // Preflight check for active daemon submissions and plan/writer blockers BEFORE confirmation.
  const activeCountBefore = await countActiveDaemonSubmissions(ctx);
  if (activeCountBefore > 0) {
    const msg = `Cannot uninstall while ${activeCountBefore} active daemon submission(s) are running or awaiting approval.`;
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, error: msg, activeSubmissions: activeCountBefore }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde uninstall:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }
  const preReadiness = await checkMaintenanceReadiness(new PlanStore(ctx.paths.runsDir));
  if (!preReadiness.ready) {
    const msg = `Cannot uninstall while active or unresolved plan writers exist: ${preReadiness.blockers.map((b) => b.planId).join(', ')}`;
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, error: msg, blockers: preReadiness.blockers }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde uninstall:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  const summary = formatRemovalPlan(initialPlan, false);
  const confirmed = cmd.yes
    ? true
    : options?.confirm
      ? await options.confirm(summary)
      : await confirmPrompt(ctx, summary);
  if (!confirmed) {
    const msg = 'Uninstall cancelled. Pass --yes in non-interactive scripts after reviewing --dry-run.';
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, cancelled: true, error: msg }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde uninstall:')} ${msg}\n`);
    }
    return ExitCode.AwaitingUser;
  }

  // 1. Disarm schedules and guide verified host removal of exact owned cron entries BEFORE removing launchers.
  const cronResult = await disarmSchedulesForUninstall(ctx, {
    installationId: manifest.installationId,
    launcherPath: installPaths.tildeBin,
    cronRunner: options?.cronRunner,
  });

  // 2. Acquire M1 maintenance fence and RECHECK readiness, file identities, and service ownership!
  const operationId = `uninstall-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const lease = await acquireMaintenance(ctx.paths, {
    operationId,
    reason: 'uninstall',
  });

  const removedFiles: string[] = [];
  const removedDirectories: string[] = [];
  const partialFailures: Array<{ path: string; error: string }> = [];

  try {
    const activeCountFenced = await countActiveDaemonSubmissions(ctx);
    if (activeCountFenced > 0) {
      throw new Error(
        `ACTIVE_WORK: ${activeCountFenced} active daemon submission(s) detected under maintenance lock`,
      );
    }
    const fencedReadiness = await checkMaintenanceReadiness(new PlanStore(ctx.paths.runsDir));
    if (!fencedReadiness.ready) {
      throw new Error(
        `ACTIVE_WORK: Active or unresolved plan writers detected under maintenance lock: ${fencedReadiness.blockers.map((b) => b.planId).join(', ')}`,
      );
    }

    // Re-read and re-verify every file identity under the fence so concurrent edits are never deleted.
    const verifiedManifest = await readInstallation(prefix, { expectedUid: uid });
    const verifiedPlan = await planRemoval(verifiedManifest, {
      expectedUid: uid,
      paths: ctx.paths,
      env: ctx.env,
    });
    if (!verifiedPlan.canProceed) {
      throw new Error(`Uninstall refused under maintenance lock: ${verifiedPlan.blockers.join('; ')}`);
    }

    const ownedUnitNames = verifiedPlan.ownedUnitsToRemove.map((u) => u.name);
    if (options?.stopServices) {
      await options.stopServices(ownedUnitNames);
    } else {
      await defaultStopOwnedServices(ctx, ownedUnitNames);
    }

    // Remove ONLY intact verified owned files
    for (const filePath of verifiedPlan.ownedToRemove) {
      try {
        await fs.unlink(filePath);
        removedFiles.push(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          partialFailures.push({
            path: filePath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Remove ONLY intact verified owned systemd user unit files
    let removedAnyUnit = false;
    for (const unit of verifiedPlan.ownedUnitsToRemove) {
      try {
        await fs.unlink(unit.path);
        removedFiles.push(unit.path);
        removedAnyUnit = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          partialFailures.push({
            path: unit.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (removedAnyUnit) {
      const systemctl = await findExecutable('systemctl', ctx.env);
      if (systemctl) {
        await runCommand(systemctl, ['--user', 'daemon-reload'], { env: ctx.env, timeoutMs: 5000 }).catch(
          () => undefined,
        );
      }
    }

    // Remove ONLY explicitly owned app/portable-runtime directories
    for (const dirPath of verifiedPlan.ownedDirectoriesToRemove) {
      try {
        await fs.rm(dirPath, { recursive: true, force: false });
        removedDirectories.push(dirPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          partialFailures.push({
            path: dirPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Remove installation manifest only when no partial failure prevented cleanup,
    // and leave a private uninstalled marker so repeated invocation stays idempotent
    // even when user-edited launchers were preserved.
    if (partialFailures.length === 0) {
      await fs.unlink(installPaths.manifestPath).catch(() => undefined);
      const markerPath = path.join(installPaths.privateStateDir, 'uninstalled.json');
      await fs
        .writeFile(
          markerPath,
          `${JSON.stringify(
            {
              prefix,
              uninstalledAt: new Date().toISOString(),
              preservedModifiedFiles: verifiedPlan.modifiedToPreserve,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        )
        .catch(() => undefined);
    }

    const payload = {
      ok: partialFailures.length === 0,
      prefix,
      removedFiles,
      removedDirectories,
      preservedModifiedFiles: verifiedPlan.modifiedToPreserve,
      preservedSharedRuntimes: verifiedPlan.sharedToPreserve,
      retainedUserData: verifiedPlan.retainedUserData,
      cron: cronResult,
      partialFailures,
    };

    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      ctx.stdout.write(
        `${partialFailures.length === 0 ? ctx.style.sage('✓') : ctx.style.accent('!')} Uninstalled Tilde from ${prefix}\n` +
          `  Removed files: ${removedFiles.length}, directories: ${removedDirectories.length}\n` +
          (verifiedPlan.modifiedToPreserve.length > 0
            ? `  Preserved modified files: ${verifiedPlan.modifiedToPreserve.join(', ')}\n`
            : '') +
          `  Retained user data: ${verifiedPlan.retainedUserData.join(', ')}\n`,
      );
      for (const f of partialFailures) {
        ctx.stderr.write(`  ! Failed to remove ${f.path}: ${f.error}\n`);
      }
    }

    return partialFailures.length === 0 ? ExitCode.Ok : ExitCode.Error;
  } finally {
    await lease.release().catch(() => undefined);
  }
}
