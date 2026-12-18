#!/usr/bin/env node
import { createAuthManager, createConfigStore, createTildeEngine } from '@tilde/core';
import { createMemoryStore } from '@tilde/linux';
import { resolveRuntimePaths } from '@tilde/protocol';
import { DAEMON_VERSION } from './rpc.js';
import {
  assertDaemonSocketAvailable,
  createDaemonServer,
  type DaemonServer,
} from './server.js';

function printHelp(): void {
  process.stdout.write(
    [
      `tilde-agentd ${DAEMON_VERSION}`,
      '',
      'Usage: tilde-agentd [options]',
      '',
      'Options:',
      '  --foreground    Run in the foreground (default)',
      '  -v, --version   Print version and exit',
      '  -h, --help      Print help and exit',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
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
    process.stderr.write(`Unknown argument: ${arg}\n`);
    process.exitCode = 1;
    return;
  }

  const paths = resolveRuntimePaths(process.env);
  await assertDaemonSocketAvailable(paths);

  const config = createConfigStore(paths);
  const auth = createAuthManager({ paths, config });
  const memory = createMemoryStore(paths.memoryPath);
  const engine = await createTildeEngine({ paths, config, auth, memory });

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
      await engine.close().catch(() => undefined);
    })();
    return shutdownPromise;
  };

  const onSignal = (): void => {
    void shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  try {
    await engine.start();
    server = createDaemonServer({ paths, engine, config, auth, memory });
    await server.start();

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.stderr.write(`tilde-agentd ${DAEMON_VERSION} listening on ${server.socketPath}\n`);
  } catch (err) {
    await shutdown();
    throw err;
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`tilde-agentd failed: ${message}\n`);
  process.exit(1);
});
