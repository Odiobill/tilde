import path from 'node:path';
import { acquireDaemonLock, type DaemonLock } from '@tilde/daemon';
import {
  checkMaintenanceReadiness,
  checkSnapshot,
  PlanStore,
  readWebRestorePending,
  restoreSnapshot,
  SnapshotBusyError,
  SnapshotValidationError,
} from '@tilde/linux';
import { acquireMaintenance } from '@tilde/protocol';
import { acquireWebLock } from '@tilde/web';
import type { CliCommand } from '../args.js';
import { ensureDaemon, getDaemonStatus, probeHealth, stopDaemon } from '../autostart.js';
import { connectDaemon } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import { manageWebService, probeWebService } from '../web-service.js';
import { inspectExistingBridge, runWebCommand } from './web.js';

type RestoreCommand = Extract<CliCommand, { kind: 'restore' }>;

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
 * Runs `tilde restore <directory> [--check] [--json]`.
 *
 * - `--check` validates the snapshot without mutating the snapshot or installation.
 * - Full restore validates first, acquires maintenance exclusion and both writer locks,
 *   restores matched `dataDir` + `configDir` generations, and leaves web serving stopped
 *   (requiring explicit host reconfiguration / fresh owner claim when applicable).
 */
export async function runRestoreCommand(
  ctx: CliContext,
  cmd: RestoreCommand,
): Promise<number> {
  const snapshotDir = path.resolve(cmd.directory);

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
    ctx.stderr.write(
      `${ctx.errStyle.accent('tilde:')} cannot restore while plan ${first.planId} needs attention (${first.reason})\n`,
    );
    return ExitCode.Error;
  }

  const daemonHealthBefore = await probeHealth(ctx.paths.socketPath);
  if (daemonHealthBefore) {
    const activeSubmissions = await countActiveDaemonSubmissions(ctx.paths.socketPath);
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

    // 3. Acquire both writer locks under our maintenance operation ID.
    daemonLock = await acquireDaemonLock(ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });
    releaseWebLock = await acquireWebLock(ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });

    await maint.setPhase('active');

    await restoreSnapshot(snapshotDir, ctx.paths, {
      maintenanceOperationId: maint.operationId,
    });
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
