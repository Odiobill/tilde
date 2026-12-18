import fs from 'node:fs/promises';
import net from 'node:net';
import type { AuthManager, ConfigStore, TildeEngine } from '@tilde/core';
import type { MemoryStore } from '@tilde/linux';
import {
  createFrameDecoder,
  encodeFrame,
  ensurePrivateDir,
  UnsafePrivateDirError,
  type RuntimePaths,
} from '@tilde/protocol';
import { createRpcDispatcher } from './rpc.js';

const SOCKET_PROBE_TIMEOUT_MS = 200;

export class DaemonAlreadyRunningError extends Error {
  readonly code = 'DAEMON_ALREADY_RUNNING';

  constructor(socketPath: string) {
    super(
      `DAEMON_ALREADY_RUNNING: another tilde-agentd instance is already listening at ${socketPath}`,
    );
    this.name = 'DaemonAlreadyRunningError';
  }
}

export interface DaemonServer {
  socketPath: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateDaemonServerOptions {
  paths: RuntimePaths;
  engine: TildeEngine;
  config: ConfigStore;
  auth: AuthManager;
  memory: MemoryStore;
  version?: string;
}

async function probeSocket(
  socketPath: string,
  timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS,
): Promise<'live' | 'stale' | 'missing'> {
  return await new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.createConnection(socketPath);

    const finish = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners();
      sock.destroy();
      action();
    };

    const timer = setTimeout(() => {
      // Treat an existing socket that blocks beyond the probe timeout as live
      // so we never unlink a busy daemon's socket.
      finish(() => resolve('live'));
    }, timeoutMs);

    sock.once('connect', () => {
      finish(() => resolve('live'));
    });

    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        finish(() => resolve('missing'));
        return;
      }
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOTSOCK') {
        finish(() => resolve('stale'));
        return;
      }
      finish(() => reject(err));
    });
  });
}

/**
 * Verifies the `0700` socket directory and probes `paths.socketPath`.
 * Throws `DaemonAlreadyRunningError` if a live daemon is listening;
 * unlinks a stale unreferenced socket (`ECONNREFUSED`) if present.
 */
export async function assertDaemonSocketAvailable(paths: RuntimePaths): Promise<void> {
  await ensurePrivateDir(paths.socketDir);

  let stats;
  try {
    stats = await fs.lstat(paths.socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateDirError(`Refusing symlinked socket path: ${paths.socketPath}`);
  }
  if (stats.isDirectory()) {
    throw new UnsafePrivateDirError(`Socket path exists and is a directory: ${paths.socketPath}`);
  }

  const probe = await probeSocket(paths.socketPath, SOCKET_PROBE_TIMEOUT_MS);
  if (probe === 'live') {
    throw new DaemonAlreadyRunningError(paths.socketPath);
  }
  if (probe === 'stale') {
    await fs.unlink(paths.socketPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') {
        throw err;
      }
    });
  }
}

interface TrackedClient {
  socket: net.Socket;
  dispose: () => void;
}

/**
 * Creates the `tilde-agentd` Unix domain socket JSON-RPC server (`0700` dir, `0600` socket).
 */
export function createDaemonServer(options: CreateDaemonServerOptions): DaemonServer {
  const dispatcher = createRpcDispatcher({
    engine: options.engine,
    config: options.config,
    auth: options.auth,
    memory: options.memory,
    version: options.version,
  });

  const clients = new Set<TrackedClient>();
  let netServer: net.Server | undefined;
  let ownsSocket = false;
  let listening = false;
  let stopping = false;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  function attachSocket(socket: net.Socket): void {
    if (stopping) {
      socket.destroy();
      return;
    }

    let cleaned = false;
    const handler = dispatcher.attachConnection({
      send(message) {
        if (cleaned || stopping || socket.destroyed || !socket.writable) {
          return;
        }
        try {
          socket.write(encodeFrame(message));
        } catch {
          // Ignore synchronous write races on closing sockets.
        }
      },
    });

    const entry: TrackedClient = {
      socket,
      dispose: () => {
        if (cleaned) {
          return;
        }
        cleaned = true;
        clients.delete(entry);
        handler.dispose();
      },
    };
    clients.add(entry);

    const decode = createFrameDecoder(
      (msg) => handler.handleMessage(msg),
      (err) => handler.handleDecodeError(err),
    );

    socket.on('data', (chunk) => {
      decode(chunk);
    });
    socket.on('error', () => {
      entry.dispose();
    });
    socket.on('close', () => {
      entry.dispose();
    });
  }

  return {
    socketPath: options.paths.socketPath,

    start(): Promise<void> {
      if (listening) {
        return Promise.resolve();
      }
      if (startPromise) {
        return startPromise;
      }

      const run = (async () => {
        if (stopPromise) {
          await stopPromise.catch(() => undefined);
        }
        stopping = false;
        await assertDaemonSocketAvailable(options.paths);

        const server = net.createServer((socket) => {
          attachSocket(socket);
        });
        netServer = server;

        await new Promise<void>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException): void => {
            server.off('listening', onListening);
            if (err.code === 'EADDRINUSE') {
              reject(new DaemonAlreadyRunningError(options.paths.socketPath));
              return;
            }
            reject(err);
          };

          const onListening = (): void => {
            server.off('error', onError);
            ownsSocket = true;
            resolve();
          };

          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(options.paths.socketPath);
        });

        try {
          await fs.chmod(options.paths.socketPath, 0o600);
        } catch (err) {
          ownsSocket = false;
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
          });
          await fs.unlink(options.paths.socketPath).catch(() => undefined);
          netServer = undefined;
          throw err;
        }

        // Prevent unhandled runtime error events on the listening socket after startup.
        server.on('error', () => undefined);
        listening = true;
      })();

      startPromise = run.finally(() => {
        startPromise = undefined;
      });
      return startPromise;
    },

    stop(): Promise<void> {
      if (stopPromise) {
        return stopPromise;
      }

      const run = (async () => {
        if (startPromise) {
          await startPromise.catch(() => undefined);
        }

        stopping = true;
        listening = false;

        for (const client of [...clients]) {
          client.dispose();
          if (!client.socket.destroyed) {
            client.socket.destroy();
          }
        }
        clients.clear();

        const server = netServer;
        netServer = undefined;
        if (server) {
          if (server.listening) {
            await new Promise<void>((resolve) => {
              server.close(() => resolve());
            });
          }
          server.removeAllListeners();
        }

        if (ownsSocket) {
          ownsSocket = false;
          await fs.unlink(options.paths.socketPath).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') {
              throw err;
            }
          });
        }
      })();

      stopPromise = run.finally(() => {
        stopPromise = undefined;
      });
      return stopPromise;
    },
  };
}
