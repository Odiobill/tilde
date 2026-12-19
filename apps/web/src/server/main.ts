#!/usr/bin/env node
import { resolveRuntimePaths } from '@tilde/protocol';
import { createWebBridgeServer, type WebBridgeServer } from './server.js';

interface CliOptions {
  port: number;
  notifications: boolean;
  printBootstrap: boolean;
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
      '  --port <n>          Port on 127.0.0.1 to listen on (default: 0)',
      '  --no-notifications  Disable best-effort desktop notifications',
      '  --print-bootstrap   Print JSON { port, url } with a one-time bootstrap URL',
      '  -h, --help          Print help and exit',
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
  let port = 0;
  let notifications = true;
  let printBootstrap = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-notifications') {
      notifications = false;
    } else if (arg === '--print-bootstrap') {
      printBootstrap = true;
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

  return { port, notifications, printBootstrap, help };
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
  const server: WebBridgeServer = createWebBridgeServer({
    paths,
    port: options.port,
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
    if (options.printBootstrap) {
      process.stdout.write(
        `${JSON.stringify({ port: server.port, url: server.mintBootstrapUrl() })}\n`,
      );
    } else {
      process.stderr.write(`tilde-web listening on ${server.url}\n`);
    }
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
