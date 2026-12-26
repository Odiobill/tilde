#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import {
  createAuthManager,
  createConfigStore,
  createTildeEngine,
  openWorkspace,
  verifyReadyWorkspace,
  type TildeEngine,
  type WorkspaceStore,
} from '@tilde/core';
import {
  assertRestoreNotPending,
  createMemoryStore,
  InstallationError,
  readInstallation,
} from '@tilde/linux';
import { assertAvailable, resolvePrefixFromLauncher, resolveRuntimePaths } from '@tilde/protocol';
import { acquireDaemonLock, type DaemonLock } from './lock.js';
import { DAEMON_VERSION } from './rpc.js';
import {
  assertDaemonSocketAvailable,
  createDaemonServer,
  DaemonAlreadyRunningError,
  type DaemonServer,
} from './server.js';

function isDaemonAlreadyRunningError(err: unknown): err is DaemonAlreadyRunningError {
  return (
    err instanceof DaemonAlreadyRunningError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === 'DAEMON_ALREADY_RUNNING')
  );
}

function reportAlreadyRunning(err: DaemonAlreadyRunningError): void {
  const pidSuffix = typeof err.pid === 'number' ? ` (pid ${err.pid})` : '';
  process.stderr.write(`tilde-agentd is already running${pidSuffix}\n`);
}

function printHelp(): void {
  process.stdout.write(
    [
      `tilde-agentd ${DAEMON_VERSION}`,
      '',
      'Usage: tilde-agentd [options]',
      '',
      'Options:',
      '  --foreground          Run in the foreground (default)',
      '  --verify-maintenance  Verify workspace schema and migrations without opening agentd.sock',
      '  -v, --version         Print version and exit',
      '  -h, --help            Print help and exit',
      '',
    ].join('\n'),
  );
}

// A source checkout must never borrow an unrelated installation from HOME or PATH.
async function installedIdentity(): Promise<string | undefined> {
  const entry = fileURLToPath(import.meta.url);
  if (!entry.endsWith('/lib/tilde/apps/daemon/dist/main.js')) return undefined;
  try {
    return (await readInstallation(resolvePrefixFromLauncher(entry))).installationId;
  } catch (error) {
    // Unmanaged installations can still use a workspace-local identity.
    if (error instanceof InstallationError && error.code === 'MANIFEST_MISSING') return undefined;
    throw error;
  }
}

async function main(): Promise<void> {
  let verifyMaintenance = false;
  for (const arg of process.argv.slice(2)) {
    if (arg === '--help' || arg === '-h') {
      printHelp();
      return;
    }
    if (arg === '--version' || arg === '-v') {
      process.stdout.write(`${DAEMON_VERSION}\n`);
      return;
    }
    if (arg === '--foreground') {
      continue;
    }
    if (arg === '--verify-maintenance') {
      verifyMaintenance = true;
      continue;
    }
    process.stderr.write(`Unknown argument: ${arg}\n`);
    process.exitCode = 1;
    return;
  }

  const paths = resolveRuntimePaths(process.env);
  if (verifyMaintenance) {
    // Maintenance-only verification: never binds agentd.sock and never admits client or cron traffic.
    await assertRestoreNotPending(paths);
    const status = verifyReadyWorkspace(paths);
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        version: DAEMON_VERSION,
        workspaceSchema: status.schema,
        phase: status.phase,
        operationId: status.operationId,
        maintenanceOnly: true,
      })}\n`,
    );
    return;
  }

  await assertAvailable(paths);
  await assertRestoreNotPending(paths);

  let lock: DaemonLock;
  try {
    lock = await acquireDaemonLock(paths);
  } catch (err) {
    if (isDaemonAlreadyRunningError(err)) {
      reportAlreadyRunning(err);
      return;
    }
    throw err;
  }

  let workspace: WorkspaceStore | undefined;
  let engine: TildeEngine | undefined;
  let server: DaemonServer | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await server?.stop().catch(() => undefined);
      await engine?.close().catch(() => undefined);
      try {
        workspace?.close();
      } catch {
        // Ignore close error during shutdown.
      }
      await lock.release().catch(() => undefined);
    })();
    return shutdownPromise;
  };

  const onSignal = (): void => {
    void shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    await assertAvailable(paths);
    await assertRestoreNotPending(paths);
    await assertDaemonSocketAvailable(paths);

    const installationId = await installedIdentity();
    // Check and open versioned workspace store before opening any other writable stores.
    workspace = openWorkspace(paths);

    const config = createConfigStore(paths);
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    engine = await createTildeEngine({ paths, config, auth, memory, workspace, installationId });
    await engine.start();
    server = createDaemonServer({
      paths,
      engine,
      config,
      auth,
      memory,
      memoryJournal: engine.getMemoryJournal(),
    });

    await server.start();

    process.stderr.write(`tilde-agentd ${DAEMON_VERSION} listening on ${server.socketPath}\n`);
  } catch (err) {
    await shutdown();
    if (isDaemonAlreadyRunningError(err)) {
      reportAlreadyRunning(err);
      return;
    }
    throw err;
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`tilde-agentd failed: ${message}\n`);
  process.exit(1);
});
