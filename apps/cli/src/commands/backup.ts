import path from 'node:path';
import { acquireDaemonLock, type DaemonLock } from '@tilde/daemon';
import {
  captureSnapshot,
  checkMaintenanceReadiness,
  PlanStore,
  SnapshotBusyError,
} from '@tilde/linux';
import { acquireMaintenance } from '@tilde/protocol';
import { acquireWebLock } from '@tilde/web';
import type { CliCommand } from '../args.js';
import { ensureDaemon, getDaemonStatus, probeHealth, stopDaemon } from '../autostart.js';
import { connectDaemon } from '../client.js';
import { CLI_VERSION, ExitCode, type CliContext } from '../context.js';
import { manageWebService, probeWebService } from '../web-service.js';
import { inspectExistingBridge, runWebCommand } from './web.js';

type BackupCommand = Extract<CliCommand, { kind: 'backup' }>;

async function countActiveDaemonSubmissions(socketPath: string): Promise<number> {
  let client;
  try {
    client = await connectDaemon(socketPath, { timeoutMs: 500 });
    const tasks = await client.call('tasks.list', undefined, { timeoutMs: 1000 });
    return tasks.filter(
      (t) =>
        t.status === 'running' ||
        t.status === 'awaiting_plan' ||
        t.status === 'awaiting_elevation',
    ).length;
  } catch {
    return 0;
  } finally {
    client?.close();
  }
}

/**
 * Runs `tilde backup <directory>` under maintenance exclusion, stopping active daemon/web
 * owners cleanly, capturing a verified private snapshot without login state or credentials,
 * and resuming only services that were running beforehand.
 */
export async function runBackupCommand(
  ctx: CliContext,
  cmd: BackupCommand,
): Promise<number> {
  const targetDir = path.resolve(cmd.directory);

  ctx.stderr.write(
    'Warning: Tilde backups are unencrypted and may contain sensitive transcripts, drafts, and command output. Credentials and web login sessions are excluded.\n',
  );

  // 1. Pre-check plan readiness and active tasks BEFORE stopping any running service.
  const planStore = new PlanStore(ctx.paths.runsDir);
  const preReadiness = await checkMaintenanceReadiness(planStore);
  if (!preReadiness.ready) {
    const first = preReadiness.blockers[0]!;
    ctx.stderr.write(
      `${ctx.errStyle.accent('tilde:')} cannot back up while plan ${first.planId} needs attention (${first.reason})\n`,
    );
    return ExitCode.Error;
  }

  const daemonHealthBefore = await probeHealth(ctx.paths.socketPath);
  if (daemonHealthBefore) {
    const activeSubmissions = await countActiveDaemonSubmissions(ctx.paths.socketPath);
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

  try {
    // 2. Drain running web gateway and daemon cleanly.
    if (webWasRunning) {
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

    await stopDaemon({ paths: ctx.paths, env: ctx.env });

    // 3. Acquire both writer locks under our maintenance operation ID to prove zero live writers.
    daemonLock = await acquireDaemonLock(ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });
    releaseWebLock = await acquireWebLock(ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });

    await maint.setPhase('active');

    manifest = await captureSnapshot(ctx.paths, targetDir, 'backup', {
      maintenanceOperationId: maint.operationId,
      sourceVersion: CLI_VERSION,
    });
  } catch (err) {
    if (err instanceof SnapshotBusyError) {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${err.message}\n`);
      return ExitCode.Error;
    }
    throw err;
  } finally {
    await releaseWebLock?.().catch(() => undefined);
    await daemonLock?.release().catch(() => undefined);
    await maint.release().catch(() => undefined);
  }

  // 4. Resume only previously running services after releasing maintenance exclusion.
  if (daemonWasRunning) {
    await ensureDaemon({ paths: ctx.paths, env: ctx.env });
  }
  if (webWasRunning) {
    if (webWasSystemd) {
      await manageWebService(ctx.env, 'start');
    } else {
      await runWebCommand(ctx, {
        kind: 'web',
        action: 'start',
        foreground: false,
        json: false,
        local: false,
        allowInsecureHttp: false,
      });
    }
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
