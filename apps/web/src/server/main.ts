#!/usr/bin/env node
import fs from 'node:fs';
import { validateWebPolicy, type WebPolicy } from './access-policy.js';
import { assertWebRestoreReady, openAccessStore } from './access-store.js';
import { assertAvailable, resolveRuntimePaths } from '@tilde/protocol';
import { createWebBridgeServer, type WebBridgeServer } from './server.js';

interface CliOptions {
  port?: number;
  policy?: WebPolicy;
  notifications: boolean;
  verifyMaintenance: boolean;
  help: boolean;
}

function printHelp(): void {
  process.stdout.write(
    [
      'tilde-web',
      '',
      'Usage: tilde-web [options]',
      '',
      'Options:',
      '  --port <n>            Local port (defaults to saved configuration)',
      '  --no-notifications    Disable best-effort desktop notifications',
      '  --verify-maintenance  Verify web access state without binding any listener',
      '  -h, --help            Print help and exit',
      '',
    ].join('\n'),
  );
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`Invalid --port value: ${raw}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Port must be between 0 and 65535, got ${raw}`);
  }
  return port;
}

function parseArgs(argv: string[]): CliOptions {
  let port: number | undefined;
  let notifications = true;
  let verifyMaintenance = false;
  let help = false;

  let policy: WebPolicy | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const name = arg === '-h' ? '--help' : arg.split('=')[0]!;
    if (seen.has(name)) throw new RangeError('Duplicate web option');
    seen.add(name);
    if (arg === '--expected-policy') {
      try { policy = validateWebPolicy(JSON.parse(argv[++i]!)); }
      catch { throw new RangeError('Invalid expected web policy'); }
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-notifications') {
      notifications = false;
    } else if (arg === '--verify-maintenance') {
      verifyMaintenance = true;
    } else if (arg === '--port') {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new RangeError('--port requires a value');
      }
      port = parsePort(value);
      i += 1;
    } else if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
    } else {
      throw new RangeError(`Unknown argument: ${arg}`);
    }
  }

  return { port, policy, notifications, verifyMaintenance, help };
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    printHelp();
    return;
  }

  const paths = resolveRuntimePaths(process.env);
  if (options.verifyMaintenance) {
    // Maintenance-only verification: validates saved web access DB/policy without binding any socket.
    assertWebRestoreReady(paths);
    const hasDb = Boolean(fs.lstatSync(paths.webAccessPath, { throwIfNoEntry: false }));
    const hasMarker = Boolean(fs.lstatSync(paths.webAccessMarkerPath, { throwIfNoEntry: false }));
    if (hasDb !== hasMarker) {
      throw new Error('Web access database and marker are unpaired');
    }
    let mode: WebPolicy['mode'] = 'local';
    let origin: string | undefined;
    if (hasDb && hasMarker) {
      const store = await openAccessStore(paths);
      try {
        const saved = store.policy;
        mode = saved.mode;
        origin = saved.origin;
        if (
          options.policy &&
          (saved.mode !== options.policy.mode ||
            saved.bind !== options.policy.bind ||
            saved.port !== options.policy.port ||
            saved.origin !== options.policy.origin)
        ) {
          throw new Error('Saved web access policy differs from expected policy');
        }
      } finally {
        store.close();
      }
    }
    process.stdout.write(
      `${JSON.stringify({ ok: true, maintenanceOnly: true, mode, ...(origin ? { origin } : {}) })}\n`,
    );
    return;
  }

  await assertAvailable(paths);
  assertWebRestoreReady(paths);
  const server: WebBridgeServer = createWebBridgeServer({
    paths,
    port: options.port,
    policy: options.policy,
    notifications: options.notifications,
  });

  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await server.stop().catch(() => undefined);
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
    await server.start();
    process.stderr.write(`tilde-web listening on ${server.url}\n`);
  } catch (err) {
    await shutdown();
    throw err;
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`tilde-web failed: ${message}\n`);
  process.exit(1);
});
