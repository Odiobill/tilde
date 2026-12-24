import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireDaemonLock, type DaemonLock } from '@tilde/daemon';
import {
  checkMaintenanceReadiness,
  checkSnapshot,
  PlanStore,
  readWebRestorePending,
  recoverInterruptedRestore,
  restoreJournalPath,
  restoreSnapshot,
  SnapshotBusyError,
  SnapshotValidationError,
} from '@tilde/linux';
import { acquireMaintenance, recoverStaleMaintenance } from '@tilde/protocol';
import { acquireWebLock, WebBusyError } from '@tilde/web';
import type { CliCommand } from '../args.js';
import { ensureDaemon, getDaemonStatus, probeHealth, stopDaemon } from '../autostart.js';
import { connectDaemon } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import { manageWebService, probeWebService } from '../web-service.js';
import { inspectExistingBridge, runWebCommand } from './web.js';

type RestoreCommand = Extract<CliCommand, { kind: 'restore' }>;

async function countActiveDaemonSubmissions(socketPath: string): Promise<number> {
  const client = await connectDaemon(socketPath, { timeoutMs: 1500 });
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
}

async function hasRestoreJournalFile(filePath: string): Promise<boolean> {
  return await fs
    .lstat(filePath)
    .then(() => true)
    .catch(() => false);
}

/**
 * Runs `tilde restore <directory> [--check] [--json]` or `tilde restore --recover [--allow-dirty] [--json]`.
 */
export async function runRestoreCommand(
  ctx: CliContext,
  cmd: RestoreCommand,
): Promise<number> {
  if (cmd.recover) {
    // 1. Clear stale maintenance lock first if present so interrupted restore recovery can acquire maintenance exclusion.
    const maintResult = await recoverStaleMaintenance(ctx.paths, {
      allowDirtyPhase: cmd.allowDirty,
    });
    const restoreResult = await recoverInterruptedRestore(ctx.paths);

    if (cmd.json) {
      ctx.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            maintenanceRecovered: maintResult.recovered,
            restoreRecovered: restoreResult.recovered,
            restoreAction: restoreResult.action,
          },
          null,
          2,
        )}\n`,
      );
    } else if (maintResult.recovered || restoreResult.recovered) {
      ctx.stdout.write(
        `Recovery complete (restore: ${restoreResult.action}, maintenance cleared: ${maintResult.recovered}).\n`,
      );
    } else {
      ctx.stdout.write('No interrupted restore or stale maintenance fence found.\n');
    }
    return ExitCode.Ok;
  }

  const snapshotDir = path.resolve(cmd.directory!);

  let manifest;
  try {
    manifest = await checkSnapshot(snapshotDir, ctx.paths);
  } catch (err) {
    if (err instanceof SnapshotValidationError) {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${err.message}\n`);
      return ExitCode.Error;
    }
    throw err;
  }

  if (cmd.check) {
    if (cmd.json) {
      ctx.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            checked: true,
            directory: snapshotDir,
            mode: manifest.mode,
            sourceVersion: manifest.sourceVersion,
            fileCount: manifest.files.length,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      ctx.stdout.write(
        `Snapshot verified at ${snapshotDir} (${manifest.files.length} files, mode: ${manifest.mode})\n`,
      );
    }
    return ExitCode.Ok;
  }

  // 1. Pre-check current installation readiness and active tasks before stopping anything.
  const planStore = new PlanStore(ctx.paths.runsDir);
  const preReadiness = await checkMaintenanceReadiness(planStore);
  if (!preReadiness.ready) {
    const first = preReadiness.blockers[0]!;
    const hint = first.needsBootCheckpoint
      ? ` Run 'tilde backup --checkpoint-plan ${first.planId}' and reboot first.`
      : '';
    ctx.stderr.write(
      `${ctx.errStyle.accent('tilde:')} cannot restore while plan ${first.planId} needs attention (${first.reason}).${hint}\n`,
    );
    return ExitCode.Error;
  }

  const daemonHealthBefore = await probeHealth(ctx.paths.socketPath);
  if (daemonHealthBefore) {
    let activeSubmissions: number;
    try {
      activeSubmissions = await countActiveDaemonSubmissions(ctx.paths.socketPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} cannot verify active daemon tasks before restore (failing closed): ${msg}\n`,
      );
      return ExitCode.Error;
    }
    if (activeSubmissions > 0) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} cannot restore while ${activeSubmissions} active task(s) are running or awaiting approval\n`,
      );
      return ExitCode.Error;
    }
  }

  const daemonStatusBefore = await getDaemonStatus(ctx.paths, ctx.env);
  const webStateBefore = await inspectExistingBridge(ctx.paths);
  const webServiceBefore = await probeWebService(ctx.env);
  const webWasRunning = Boolean(webStateBefore || (webServiceBefore.available && webServiceBefore.active));
  const webWasSystemd = Boolean(webServiceBefore.available && webServiceBefore.active);
  const daemonWasRunning = daemonStatusBefore.running;

  const maint = await acquireMaintenance(ctx.paths, {
    reason: 'restore',
    phase: 'draining',
  });

  let daemonLock: DaemonLock | undefined;
  let releaseWebLock: (() => Promise<void>) | undefined;
  let stoppedAnyService = false;
  let restoreSucceeded = false;

  try {
    // Re-check active tasks under the maintenance fence before stopping daemon.
    if (await probeHealth(ctx.paths.socketPath)) {
      const activeLocked = await countActiveDaemonSubmissions(ctx.paths.socketPath);
      if (activeLocked > 0) {
        ctx.stderr.write(
          `${ctx.errStyle.accent('tilde:')} cannot restore while ${activeLocked} active task(s) are running or awaiting approval\n`,
        );
        return ExitCode.Error;
      }
    }

    // 2. Drain running web gateway and daemon cleanly.
    if (webWasRunning) {
      stoppedAnyService = true;
      if (webWasSystemd) {
        await manageWebService(ctx.env, 'stop');
      } else {
        await runWebCommand(ctx, {
          kind: 'web',
          action: 'stop',
          foreground: false,
          json: false,
          local: false,
          allowInsecureHttp: false,
        });
      }
    }

    if (daemonWasRunning) {
      stoppedAnyService = true;
    }
    await stopDaemon({ paths: ctx.paths, env: ctx.env });

    // 3. Acquire both writer locks under our maintenance operation ID.
    daemonLock = await acquireDaemonLock(ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });
    try {
      releaseWebLock = await acquireWebLock(ctx.paths, {
        maintenanceOperationId: maint.operationId,
      });
    } catch (err) {
      if (err instanceof WebBusyError) {
        ctx.stderr.write(
          `${ctx.errStyle.accent('tilde:')} ${err.message} (If tilde-web was started under a different XDG_RUNTIME_DIR, stop it there first.)\n`,
        );
        return ExitCode.Error;
      }
      throw err;
    }

    await maint.setPhase('active');

    await restoreSnapshot(snapshotDir, ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });
    restoreSucceeded = true;
  } catch (err) {
    if (err instanceof SnapshotBusyError || err instanceof SnapshotValidationError) {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${err.message}\n`);
      return ExitCode.Error;
    }
    throw err;
  } finally {
    await releaseWebLock?.().catch(() => undefined);
    await daemonLock?.release().catch(() => undefined);
    await maint.release().catch(() => undefined);

    // On pre-mutation failure (no restore journal pending), resume previously running services.
    if (!restoreSucceeded && stoppedAnyService && !(await hasRestoreJournalFile(restoreJournalPath(ctx.paths)))) {
      if (daemonWasRunning) {
        await ensureDaemon({ paths: ctx.paths, env: ctx.env }).catch(() => undefined);
      }
      if (webWasRunning) {
        if (webWasSystemd) {
          await manageWebService(ctx.env, 'start').catch(() => undefined);
        } else {
          await runWebCommand(ctx, {
            kind: 'web',
            action: 'start',
            foreground: false,
            json: false,
            local: false,
            allowInsecureHttp: false,
          }).catch(() => undefined);
        }
      }
    }
  }

  // 4. Explicit restore ALWAYS leaves web serving stopped; restart daemon only if it was running.
  if (daemonWasRunning) {
    await ensureDaemon({ paths: ctx.paths, env: ctx.env });
  }

  const pendingWebClaim = await readWebRestorePending(ctx.paths);

  if (cmd.json) {
    ctx.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          restored: true,
          directory: snapshotDir,
          mode: manifest.mode,
          fileCount: manifest.files.length,
          webStopped: true,
          webClaimRequired: Boolean(pendingWebClaim),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    ctx.stdout.write(
      `Restored snapshot from ${snapshotDir} (${manifest.files.length} files). Web serving remains stopped.\n`,
    );
    if (pendingWebClaim) {
      ctx.stdout.write(
        'Reconfigure web access explicitly (for example: tilde web --public-url ... or tilde web --local) and claim ownership before serving web traffic.\n',
      );
    }
  }

  return ExitCode.Ok;
}
