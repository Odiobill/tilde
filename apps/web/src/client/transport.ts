import type { TildeEvent, TildeRpcMethod, TildeRpcMethods } from '@tilde/protocol';

export type TransportStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export interface SessionView {
  mode: 'local' | 'direct' | 'proxy';
  stableUrl: boolean;
  phase: 'local' | 'claim' | 'login' | 'ready';
}

export interface SessionActions {
  claim: { code: string };
  create: { password: string };
  login: { password: string; remember?: boolean };
  password: { current: string; next: string };
  logout: Record<string, never>;
  revoke: { id: string };
  'revoke-others': Record<string, never>;
}

export interface DeviceList {
  currentId: string;
  devices: { id: string; label: string; created: number; expires: number; lastUsed: number }[];
}

export class SessionError extends Error {
  constructor(readonly status: number) { super('Session request denied'); }
}

export interface TildeTransport {
  session(): Promise<SessionView>;
  sessionAction<A extends keyof SessionActions>(action: A, params: SessionActions[A]): Promise<void>;
  devices(): Promise<DeviceList>;
  call<M extends TildeRpcMethod>(
    method: M,
    params: TildeRpcMethods[M]['params'],
  ): Promise<TildeRpcMethods[M]['result']>;
  onEvent(listener: (event: TildeEvent) => void): () => void;
  onStatus(listener: (status: TransportStatus, detail?: string) => void): () => void;
  setVisible(visible: boolean): void;
  connect(beforeReconnect?: () => Promise<boolean>): Promise<void>;
  close(): void;
}

export interface WebSocketTransportDeps {
  location?: Location;
  fetch?: typeof fetch;
  WebSocketCtor?: typeof WebSocket;
  reconnectDelaysMs?: readonly number[];
}

export class TransportRpcError extends Error {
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
    this.name = 'TransportRpcError';
    this.rpcCode = rpcCode;
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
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

function buildWebSocketUrl(loc: Location): string {
  const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${loc.host}/ws`;
}

export function createWebSocketTransport(deps?: WebSocketTransportDeps): TildeTransport {
  const loc = deps?.location ?? globalThis.location;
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
  let beforeReconnect: (() => Promise<boolean>) | undefined;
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
    if (closed || typeof rawData !== 'string') {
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
        const data = isPlainObject(parsed.error.data) ? parsed.error.data : undefined;
        pending.reject(new TransportRpcError(message, rpcCode, dataCode, data));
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
    if (isReconnect && beforeReconnect && !await beforeReconnect()) return;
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

  async function request(path: string, params?: unknown) {
    const response = await (deps?.fetch ?? globalThis.fetch)('/api/session' + path, {
      mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
      ...(params === undefined ? {} : {
        method: 'POST',
        // WebKit and Firefox can send Origin: null under the page's no-referrer policy.
        // Keep the exact origin for these same-origin POSTs without sending paths or queries.
        referrerPolicy: 'strict-origin',
        headers: { 'Content-Type': 'application/json', 'X-Tilde-Request': '1' },
        body: JSON.stringify(params),
      }),
    });
    if (!response.ok) throw new SessionError(response.status);
    return response.json();
  }

  return {
    async session() {
      const view: SessionView = await request('');
      if (typeof view.stableUrl !== 'boolean' || !(view.mode === 'local'
        ? view.phase === 'local'
        : ['direct', 'proxy'].includes(view.mode) && ['claim', 'login', 'ready'].includes(view.phase))) {
        throw new SessionError(502);
      }
      return view;
    },
    async sessionAction(action, params) {
      if ((await request('/' + action, params)).ok !== true) throw new SessionError(502);
    },
    devices: () => request('/devices'),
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

    connect(check): Promise<void> {
      beforeReconnect = check;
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
