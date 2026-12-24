import net from 'node:net';
import { createFrameDecoder, encodeFrame } from './framing.js';
import type { TildeRpcMethod, TildeRpcMethods } from './rpc-methods.js';
import type { JsonRpcRequest, TildeEvent } from './types.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 1000;

export interface DaemonClient {
  call<M extends TildeRpcMethod>(
    method: M,
    params: TildeRpcMethods[M]['params'],
    options?: { timeoutMs?: number },
  ): Promise<TildeRpcMethods[M]['result']>;
  onEvent(listener: (event: TildeEvent) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): void;
}

export class DaemonRpcError extends Error {
  readonly rpcCode: number;
  readonly code?: string;
  readonly data?: Record<string, unknown>;

  constructor(
    message: string,
    rpcCode: number,
    code?: string,
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DaemonRpcError';
    this.rpcCode = rpcCode;
    if (code !== undefined) {
      this.code = code;
    }
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export class DaemonUnavailableError extends Error {
  readonly code = 'DAEMON_UNAVAILABLE';

  constructor(message = 'Daemon is unavailable') {
    super(message);
    this.name = 'DaemonUnavailableError';
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: NodeJS.Timeout;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractRpcDataCode(data: unknown): string | undefined {
  if (!isPlainObject(data)) {
    return undefined;
  }
  return typeof data.code === 'string' && data.code.length > 0 ? data.code : undefined;
}

function createConnectedClient(socket: net.Socket): DaemonClient {
  let nextId = 1;
  let closed = false;
  let closeNotified = false;
  let lastSocketError: Error | undefined;

  const pendingCalls = new Map<string | number, PendingCall>();
  const eventListeners = new Set<(event: TildeEvent) => void>();
  const closeListeners = new Set<(error?: Error) => void>();

  const shutdown = (reason: string, closeErr?: Error): void => {
    closed = true;

    for (const [, entry] of pendingCalls) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      entry.reject(new DaemonUnavailableError(reason));
    }
    pendingCalls.clear();

    if (!closeNotified) {
      closeNotified = true;
      for (const listener of [...closeListeners]) {
        listener(closeErr);
      }
    }
  };

  const handleMessage = (raw: unknown): void => {
    if (!isPlainObject(raw)) {
      return;
    }

    if ('id' in raw && (typeof raw.id === 'string' || typeof raw.id === 'number') && !('method' in raw)) {
      const pending = pendingCalls.get(raw.id);
      if (!pending) {
        return;
      }
      pendingCalls.delete(raw.id);
      if (pending.timer) {
        clearTimeout(pending.timer);
      }

      if (isPlainObject(raw.error)) {
        const rpcCode = typeof raw.error.code === 'number' ? raw.error.code : -32000;
        const message =
          typeof raw.error.message === 'string' ? raw.error.message : 'Unknown RPC error';
        const code = extractRpcDataCode(raw.error.data);
        const data = isPlainObject(raw.error.data) ? raw.error.data : undefined;
        pending.reject(new DaemonRpcError(message, rpcCode, code, data));
        return;
      }

      pending.resolve(raw.result);
      return;
    }

    if (raw.method === 'event' && 'params' in raw && isPlainObject(raw.params)) {
      const event = raw.params as unknown as TildeEvent;
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    }
  };

  const decode = createFrameDecoder(handleMessage, () => undefined);

  socket.on('data', (chunk) => {
    decode(chunk);
  });

  socket.on('error', (err) => {
    lastSocketError = err;
  });

  socket.on('close', () => {
    const reason = lastSocketError
      ? `Daemon connection closed: ${lastSocketError.message}`
      : 'Daemon connection closed';
    shutdown(reason, lastSocketError);
  });

  return {
    call<M extends TildeRpcMethod>(
      method: M,
      params: TildeRpcMethods[M]['params'],
      options?: { timeoutMs?: number },
    ): Promise<TildeRpcMethods[M]['result']> {
      if (closed || socket.destroyed || !socket.writable) {
        return Promise.reject(new DaemonUnavailableError('Daemon connection is closed'));
      }

      const id = nextId++;
      const request: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };

      return new Promise<TildeRpcMethods[M]['result']>((resolve, reject) => {
        const entry: PendingCall = {
          resolve: (value) => resolve(value as TildeRpcMethods[M]['result']),
          reject,
        };

        if (options?.timeoutMs !== undefined) {
          entry.timer = setTimeout(() => {
            if (!pendingCalls.delete(id)) {
              return;
            }
            reject(new Error(`RPC call "${method}" timed out after ${options.timeoutMs} ms`));
          }, options.timeoutMs);
        }

        pendingCalls.set(id, entry);

        try {
          socket.write(encodeFrame(request));
        } catch (err) {
          pendingCalls.delete(id);
          if (entry.timer) {
            clearTimeout(entry.timer);
          }
          const msg = err instanceof Error ? err.message : String(err);
          reject(new DaemonUnavailableError(`Failed writing RPC request: ${msg}`));
        }
      });
    },

    onEvent(listener: (event: TildeEvent) => void): () => void {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },

    onClose(listener: (error?: Error) => void): () => void {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },

    close(): void {
      if (closed) {
        return;
      }
      shutdown('Daemon client closed');
      if (!socket.destroyed) {
        socket.destroy();
      }
    },
  };
}

export function connectDaemon(
  socketPath: string,
  options?: { timeoutMs?: number },
): Promise<DaemonClient> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return new Promise<DaemonClient>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection(socketPath);

    const fail = (message: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      reject(new DaemonUnavailableError(message));
    };

    const timer = setTimeout(() => {
      fail(`Timed out connecting to daemon at ${socketPath} after ${timeoutMs} ms`);
    }, timeoutMs);

    const onError = (err: Error): void => {
      fail(`Cannot connect to daemon at ${socketPath}: ${err.message}`);
    };

    const onClose = (): void => {
      fail(`Connection to daemon at ${socketPath} closed before handshake`);
    };

    socket.once('error', onError);
    socket.once('close', onClose);

    socket.once('connect', () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.off('error', onError);
      socket.off('close', onClose);
      resolve(createConnectedClient(socket));
    });
  });
}
