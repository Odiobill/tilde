import fs from 'node:fs/promises';
import net from 'node:net';
import type { AuthManager, ConfigStore, MemoryJournal, TildeEngine } from '@tilde/core';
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
const DEFAULT_WATCHDOG_INTERVAL_MS = 2000;

export class DaemonAlreadyRunningError extends Error {
  readonly code = 'DAEMON_ALREADY_RUNNING';
  readonly pid?: number;

  constructor(socketPath: string, pid?: number) {
    super(
      pid !== undefined
        ? `DAEMON_ALREADY_RUNNING: another tilde-agentd instance (pid ${pid}) is already listening at ${socketPath}`
        : `DAEMON_ALREADY_RUNNING: another tilde-agentd instance is already listening at ${socketPath}`,
    );
    this.name = 'DaemonAlreadyRunningError';
    if (pid !== undefined) {
      this.pid = pid;
    }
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
  memoryJournal?: MemoryJournal;
  version?: string;
  epoch?: string;
  capabilities?: readonly string[];
  watchdogIntervalMs?: number;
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
    memoryJournal: options.memoryJournal,
    version: options.version,
    epoch: options.epoch,
    capabilities: options.capabilities,
  });

  const watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
  if (!Number.isFinite(watchdogIntervalMs) || watchdogIntervalMs < 0) {
    throw new RangeError(`Invalid watchdogIntervalMs: ${watchdogIntervalMs}`);
  }

  const clients = new Set<TrackedClient>();
  const orphanClosings = new Set<Promise<void>>();
  let netServer: net.Server | undefined;
  let ownsSocket = false;
  let listening = false;
  let stopping = false;
  let watchdogTimer: NodeJS.Timeout | undefined;
  let healPromise: Promise<void> | undefined;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  async function bindFreshServer(): Promise<net.Server> {
    const server = net.createServer((socket) => {
      attachSocket(socket);
    });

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
      server.removeAllListeners();
      await fs.unlink(options.paths.socketPath).catch(() => undefined);
      throw err;
    }

    // Prevent unhandled runtime error events on the listening socket after startup.
    server.on('error', () => undefined);
    return server;
  }

  function retireOrphanedServer(server: net.Server): void {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    orphanClosings.add(done);

    let settled = false;
    // Stop accepting new connections immediately while keeping active client sockets alive.
    server.close(() => {
      if (settled) {
        return;
      }
      settled = true;
      orphanClosings.delete(done);
      server.removeAllListeners();
      resolveDone();
    });
  }

  async function healSocketIfMissing(): Promise<void> {
    if (!listening || stopping) {
      return;
    }

    try {
      await fs.lstat(options.paths.socketPath);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return;
      }
    }

    if (!listening || stopping) {
      return;
    }

    // The previously bound socket path is gone, so this server no longer owns an on-disk path.
    ownsSocket = false;

    try {
      await ensurePrivateDir(options.paths.socketDir);
      if (!listening || stopping) {
        return;
      }

      // Confirm the socket path is still absent before retiring oldServer:
      // libuv synchronously unlinks a bound server's pipe path inside server.close(),
      // so oldServer must be retired while socketPath is still ENOENT (never after
      // freshServer binds or when another process created socketPath).
      let stillMissing = false;
      try {
        await fs.lstat(options.paths.socketPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          stillMissing = true;
        }
      }
      if (!stillMissing || !listening || stopping) {
        return;
      }

      // Keep the event loop ref'd across the brief window between retiring oldServer
      // and binding freshServer (and across any transient bind retry if bindFreshServer fails).
      watchdogTimer?.ref();

      const oldServer = netServer;
      if (oldServer) {
        netServer = undefined;
        retireOrphanedServer(oldServer);
      }

      const freshServer = await bindFreshServer();
      netServer = freshServer;
      watchdogTimer?.unref();
    } catch {
      // Never crash the daemon from a background watchdog tick; keep either oldServer
      // or the ref'd watchdogTimer alive so subsequent ticks keep retrying.
    }
  }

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

        netServer = await bindFreshServer();
        listening = true;

        if (watchdogIntervalMs > 0) {
          watchdogTimer = setInterval(() => {
            if (!listening || stopping || healPromise) {
              return;
            }
            healPromise = healSocketIfMissing().finally(() => {
              healPromise = undefined;
            });
          }, watchdogIntervalMs);
          watchdogTimer.unref();
        }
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

        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = undefined;
        }

        stopping = true;
        listening = false;

        if (healPromise) {
          await healPromise.catch(() => undefined);
        }

        for (const client of [...clients]) {
          client.dispose();
          if (!client.socket.destroyed) {
            client.socket.destroy();
          }
        }
        clients.clear();
        dispatcher.dispose?.();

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

        if (orphanClosings.size > 0) {
          await Promise.all([...orphanClosings]);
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
