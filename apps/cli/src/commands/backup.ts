import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireDaemonLock, type DaemonLock } from '@tilde/daemon';
import {
  captureSnapshot,
  checkMaintenanceReadiness,
  PlanStore,
  readHostBootId,
  SnapshotBusyError,
  SnapshotTargetError,
} from '@tilde/linux';
import { acquireMaintenance } from '@tilde/protocol';
import { acquireWebLock, WebBusyError } from '@tilde/web';
import type { CliCommand } from '../args.js';
import { ensureDaemon, getDaemonStatus, probeHealth, stopDaemon } from '../autostart.js';
import { connectDaemon } from '../client.js';
import { CLI_VERSION, ExitCode, type CliContext } from '../context.js';
import { manageWebService, probeWebService } from '../web-service.js';
import { inspectExistingBridge, runWebCommand } from './web.js';

type BackupCommand = Extract<CliCommand, { kind: 'backup' }>;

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

/**
 * Runs `tilde backup <directory>` (or `tilde backup --checkpoint-plan <planId>`) under maintenance
 * exclusion, stopping active daemon/web owners cleanly, capturing a verified private snapshot
 * without login state or credentials, and resuming only services that were running beforehand.
 */
export async function runBackupCommand(
  ctx: CliContext,
  cmd: BackupCommand,
): Promise<number> {
  if (cmd.checkpointPlanId) {
    const bootId = await readHostBootId();
    if (!bootId) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} cannot determine host boot ID to record a quiesced boot checkpoint\n`,
      );
      return ExitCode.Error;
    }
    const planStore = new PlanStore(ctx.paths.runsDir);
    const updated = await planStore.recordQuiescedBootCheckpoint(cmd.checkpointPlanId, bootId);
    if (cmd.json) {
      ctx.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            planId: updated.planId,
            quiescedBootId: updated.launch?.quiescedBootId,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      ctx.stdout.write(
        `Recorded quiesced boot checkpoint for plan ${updated.planId} (boot ${bootId}). Reboot the host before retrying backup/upgrade.\n`,
      );
    }
    return ExitCode.Ok;
  }

  const targetDir = path.resolve(cmd.directory!);

  ctx.stderr.write(
    'Warning: Tilde backups are unencrypted and may contain sensitive transcripts, drafts, and command output. Credentials and web login sessions are excluded.\n',
  );

  // 1. Pre-validate target destination non-existence BEFORE stopping any running service.
  const targetExists = await fs
    .lstat(targetDir)
    .then(() => true)
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
  if (targetExists) {
    ctx.stderr.write(
      `${ctx.errStyle.accent('tilde:')} SNAPSHOT_TARGET_INVALID: Refusing to overwrite existing destination: ${targetDir}\n`,
    );
    return ExitCode.Error;
  }

  // 2. Pre-check plan readiness and active tasks BEFORE stopping any running service.
  const planStore = new PlanStore(ctx.paths.runsDir);
  const preReadiness = await checkMaintenanceReadiness(planStore);
  if (!preReadiness.ready) {
    const first = preReadiness.blockers[0]!;
    const hint = first.needsBootCheckpoint
      ? ` Run 'tilde backup --checkpoint-plan ${first.planId}' and reboot to prove the legacy writer is gone.`
      : '';
    ctx.stderr.write(
      `${ctx.errStyle.accent('tilde:')} cannot back up while plan ${first.planId} needs attention (${first.reason}).${hint}\n`,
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
        `${ctx.errStyle.accent('tilde:')} cannot verify active daemon tasks before backup (failing closed): ${msg}\n`,
      );
      return ExitCode.Error;
    }
    if (activeSubmissions > 0) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} cannot back up while ${activeSubmissions} active task(s) are running or awaiting approval\n`,
      );
      return ExitCode.Error;
    }
  }

  // Record prior running state so we resume only what was running before backup.
  const daemonStatusBefore = await getDaemonStatus(ctx.paths, ctx.env);
  const webStateBefore = await inspectExistingBridge(ctx.paths);
  const webServiceBefore = await probeWebService(ctx.env);
  const webWasRunning = Boolean(webStateBefore || (webServiceBefore.available && webServiceBefore.active));
  const webWasSystemd = Boolean(webServiceBefore.available && webServiceBefore.active);
  const daemonWasRunning = daemonStatusBefore.running;

  const maint = await acquireMaintenance(ctx.paths, {
    reason: 'backup',
    phase: 'draining',
  });

  let daemonLock: DaemonLock | undefined;
  let releaseWebLock: (() => Promise<void>) | undefined;
  let manifest;
  let stoppedAnyService = false;

  const resumePreviousServices = async (): Promise<void> => {
    if (!stoppedAnyService) {
      return;
    }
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
  };

  try {
    // Re-check active daemon tasks under the maintenance fence before stopping daemon.
    if (await probeHealth(ctx.paths.socketPath)) {
      const activeLocked = await countActiveDaemonSubmissions(ctx.paths.socketPath);
      if (activeLocked > 0) {
        ctx.stderr.write(
          `${ctx.errStyle.accent('tilde:')} cannot back up while ${activeLocked} active task(s) are running or awaiting approval\n`,
        );
        return ExitCode.Error;
      }
    }

    // 3. Drain running web gateway and daemon cleanly.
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

    // 4. Acquire both writer locks under our maintenance operation ID to prove zero live writers.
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

    manifest = await captureSnapshot(ctx.paths, targetDir, 'backup', {
      maintenanceOperationId: maint.operationId,
      sourceVersion: CLI_VERSION,
    });
  } catch (err) {
    if (err instanceof SnapshotBusyError || err instanceof SnapshotTargetError) {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${err.message}\n`);
      return ExitCode.Error;
    }
    throw err;
  } finally {
    await releaseWebLock?.().catch(() => undefined);
    await daemonLock?.release().catch(() => undefined);
    await maint.release().catch(() => undefined);
    // Resume previously running services after releasing maintenance exclusion (on both success and pre-mutation failure).
    await resumePreviousServices();
  }

  if (cmd.json) {
    ctx.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          directory: targetDir,
          mode: manifest.mode,
          fileCount: manifest.files.length,
          manifestPath: path.join(targetDir, 'manifest.json'),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    ctx.stdout.write(
      `Backup verified at ${targetDir} (${manifest.files.length} files)\n`,
    );
  }

  return ExitCode.Ok;
}
