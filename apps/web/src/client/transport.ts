import type { TildeEvent, TildeRpcMethod, TildeRpcMethods } from '@tilde/protocol';

export type TransportStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth_required'
  | 'disconnected';

export interface TildeTransport {
  call<M extends TildeRpcMethod>(
    method: M,
    params: TildeRpcMethods[M]['params'],
  ): Promise<TildeRpcMethods[M]['result']>;
  onEvent(listener: (event: TildeEvent) => void): () => void;
  onStatus(listener: (status: TransportStatus, detail?: string) => void): () => void;
  setVisible(visible: boolean): void;
  connect(): Promise<void>;
  close(): void;
}

export interface WebSocketTransportDeps {
  location?: Location;
  history?: History;
  fetchFn?: typeof fetch;
  WebSocketCtor?: typeof WebSocket;
  reconnectDelaysMs?: readonly number[];
}

export class TransportRpcError extends Error {
  readonly rpcCode: number;
  readonly code?: string;

  constructor(message: string, rpcCode: number, code?: string) {
    super(message);
    this.name = 'TransportRpcError';
    this.rpcCode = rpcCode;
    this.code = code;
  }
}

const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000, 8000];
const WS_OPEN = 1;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extracts a bootstrap token from a URL fragment such as `#code=<value>`.
 */
export function extractBootstrapCode(hash: string): string | undefined {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw.length === 0) {
    return undefined;
  }
  const params = new URLSearchParams(raw);
  const code = params.get('code');
  return code && code.length > 0 ? code : undefined;
}

function buildWebSocketUrl(loc: Location): string {
  const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${loc.host}/ws`;
}

export function createWebSocketTransport(deps?: WebSocketTransportDeps): TildeTransport {
  const loc = deps?.location ?? globalThis.location;
  const hist = deps?.history ?? globalThis.history;
  const fetchFn: typeof fetch = deps?.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const WebSocketCtor = deps?.WebSocketCtor ?? globalThis.WebSocket;
  const reconnectDelays =
    deps?.reconnectDelaysMs && deps.reconnectDelaysMs.length > 0
      ? deps.reconnectDelaysMs
      : DEFAULT_RECONNECT_DELAYS_MS;

  const eventListeners = new Set<(event: TildeEvent) => void>();
  const statusListeners = new Set<(status: TransportStatus, detail?: string) => void>();
  const pendingCalls = new Map<number, PendingCall>();

  let status: TransportStatus = 'disconnected';
  let statusDetail: string | undefined;
  let activeWs: WebSocket | undefined;
  let nextId = 1;
  let closed = true;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let connectEpoch = 0;
  let connectPromise: Promise<void> | undefined;
  let currentVisible = true;
  let hasExplicitVisibility = false;

  const setStatus = (next: TransportStatus, detail?: string): void => {
    if (status === next && statusDetail === detail) {
      return;
    }
    status = next;
    statusDetail = detail;
    for (const listener of [...statusListeners]) {
      listener(next, detail);
    }
  };

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const rejectAllPending = (reason: Error): void => {
    for (const pending of pendingCalls.values()) {
      pending.reject(reason);
    }
    pendingCalls.clear();
  };

  const sendVisibility = (ws: WebSocket, visible: boolean): void => {
    if (ws.readyState !== WS_OPEN) {
      return;
    }
    try {
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'bridge.visibility',
          params: { visible },
        }),
      );
    } catch {
      // Ignore send errors on closing sockets; close handler manages reconnection.
    }
  };

  const exchangeBootstrapCode = async (code: string): Promise<'ok' | 'auth_required' | 'retry'> => {
    try {
      const response = await fetchFn('/api/auth/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (response.status === 401 || response.status === 403) {
        return 'auth_required';
      }
      return response.ok ? 'ok' : 'retry';
    } catch {
      return 'retry';
    }
  };

  const checkAuthStatus = async (): Promise<'ok' | 'auth_required' | 'retry'> => {
    try {
      const response = await fetchFn('/api/auth/status', {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (response.status === 401 || response.status === 403) {
        return 'auth_required';
      }
      if (!response.ok) {
        return 'retry';
      }
      const parsed: unknown = await response.json();
      if (isPlainObject(parsed) && parsed.authenticated === true) {
        return 'ok';
      }
      return 'auth_required';
    } catch {
      return 'retry';
    }
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== undefined) {
      return;
    }
    const delayIdx = Math.min(reconnectAttempt, reconnectDelays.length - 1);
    const delayMs = reconnectDelays[delayIdx]!;
    reconnectAttempt += 1;
    setStatus('reconnecting');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (closed || connectPromise) {
        return;
      }
      void startConnect(true);
    }, delayMs);
  };

  const handleMessage = (rawData: unknown): void => {
    if (typeof rawData !== 'string') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0') {
      return;
    }
    if (parsed.method === 'event' && isPlainObject(parsed.params)) {
      const event = parsed.params as unknown as TildeEvent;
      for (const listener of [...eventListeners]) {
        listener(event);
      }
      return;
    }
    if (typeof parsed.id === 'number' && pendingCalls.has(parsed.id)) {
      const pending = pendingCalls.get(parsed.id)!;
      pendingCalls.delete(parsed.id);
      if (isPlainObject(parsed.error)) {
        const rpcCode = typeof parsed.error.code === 'number' ? parsed.error.code : -32000;
        const message =
          typeof parsed.error.message === 'string' ? parsed.error.message : 'RPC error';
        const dataCode =
          isPlainObject(parsed.error.data) && typeof parsed.error.data.code === 'string'
            ? parsed.error.data.code
            : undefined;
        pending.reject(new TransportRpcError(message, rpcCode, dataCode));
      } else {
        pending.resolve(parsed.result);
      }
    }
  };

  const openSocket = (epoch: number): Promise<void> => {
    if (closed || epoch !== connectEpoch) {
      return Promise.resolve();
    }
    const prior = activeWs;
    if (prior) {
      activeWs = undefined;
      rejectAllPending(new Error('WebSocket connection replaced'));
      try {
        prior.close(1000, 'Replaced by new connection');
      } catch {
        // Ignore close errors on already closed sockets.
      }
    }
    if (closed || epoch !== connectEpoch) {
      return Promise.resolve();
    }
    const ws = new WebSocketCtor(buildWebSocketUrl(loc));
    activeWs = ws;

    return new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.addEventListener('open', () => {
        if (closed || epoch !== connectEpoch || activeWs !== ws) {
          settle();
          return;
        }
        reconnectAttempt = 0;
        setStatus('connected');
        if (hasExplicitVisibility) {
          sendVisibility(ws, currentVisible);
        }
        settle();
      });

      ws.addEventListener('message', (event: Event) => {
        if (activeWs !== ws) {
          return;
        }
        handleMessage((event as { data?: unknown }).data);
      });

      ws.addEventListener('close', () => {
        const wasActive = activeWs === ws;
        if (wasActive) {
          activeWs = undefined;
          rejectAllPending(new Error('WebSocket connection closed'));
        }
        if (closed) {
          if (wasActive) {
            setStatus('disconnected');
          }
        } else if (wasActive) {
          scheduleReconnect();
        }
        settle();
      });

      ws.addEventListener('error', () => {
        // Browsers emit `close` after `error`; reconnection is driven from `close`.
      });
    });
  };

  const performConnect = async (isReconnect: boolean, epoch: number): Promise<void> => {
    if (closed || epoch !== connectEpoch) {
      return;
    }
    setStatus(isReconnect ? 'reconnecting' : 'connecting');

    let authResult: 'ok' | 'auth_required' | 'retry';
    if (!isReconnect) {
      const code = extractBootstrapCode(loc.hash);
      if (code !== undefined) {
        hist.replaceState(null, '', loc.pathname || '/');
        authResult = await exchangeBootstrapCode(code);
      } else {
        authResult = await checkAuthStatus();
      }
    } else {
      authResult = await checkAuthStatus();
    }

    if (closed || epoch !== connectEpoch) {
      return;
    }
    if (authResult === 'auth_required') {
      clearReconnectTimer();
      setStatus('auth_required', 'Session expired or invalid bootstrap code');
      return;
    }
    if (authResult === 'retry') {
      scheduleReconnect();
      return;
    }

    await openSocket(epoch);
  };

  const startConnect = (isReconnect: boolean): Promise<void> => {
    const epoch = ++connectEpoch;
    const run = performConnect(isReconnect, epoch).finally(() => {
      if (connectPromise === run) {
        connectPromise = undefined;
      }
    });
    connectPromise = run;
    return run;
  };

  return {
    call<M extends TildeRpcMethod>(
      method: M,
      params: TildeRpcMethods[M]['params'],
    ): Promise<TildeRpcMethods[M]['result']> {
      const ws = activeWs;
      if (!ws || ws.readyState !== WS_OPEN) {
        return Promise.reject(new Error('WebSocket transport is not connected'));
      }
      const id = nextId;
      nextId += 1;

      const payload: {
        jsonrpc: '2.0';
        id: number;
        method: M;
        params?: TildeRpcMethods[M]['params'];
      } = {
        jsonrpc: '2.0',
        id,
        method,
      };
      if (params !== undefined) {
        payload.params = params;
      }

      return new Promise<TildeRpcMethods[M]['result']>((resolve, reject) => {
        pendingCalls.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        try {
          ws.send(JSON.stringify(payload));
        } catch (err) {
          pendingCalls.delete(id);
          reject(err);
        }
      });
    },

    onEvent(listener: (event: TildeEvent) => void): () => void {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },

    onStatus(listener: (next: TransportStatus, detail?: string) => void): () => void {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },

    setVisible(visible: boolean): void {
      currentVisible = visible;
      hasExplicitVisibility = true;
      if (activeWs && activeWs.readyState === WS_OPEN) {
        sendVisibility(activeWs, visible);
      }
    },

    connect(): Promise<void> {
      if (connectPromise) {
        return connectPromise;
      }
      closed = false;
      clearReconnectTimer();
      reconnectAttempt = 0;
      return startConnect(false);
    },

    close(): void {
      closed = true;
      connectEpoch += 1;
      connectPromise = undefined;
      clearReconnectTimer();
      rejectAllPending(new Error('Transport closed'));
      const ws = activeWs;
      activeWs = undefined;
      if (ws) {
        try {
          ws.close(1000, 'Client closed');
        } catch {
          // Ignore close errors on already closed sockets.
        }
      }
      setStatus('disconnected');
    },
  };
}
