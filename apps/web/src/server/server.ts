import { constants as fsConstants, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { acquireWebLock } from './web-lock.js';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  connectDaemon,
  DaemonRpcError,
  DEFAULT_MAX_LINE_BYTES,
  isBrowserAllowedRpcMethod,
  RPC_METHOD_EXPOSURE,
  type DaemonClient,
  type RuntimePaths,
  type TildeRpcMethod,
  type TildeRpcMethods,
} from '@tilde/protocol';
import { resolveWebPolicy, validateWebPolicy, type WebPolicy } from './access-policy.js';
import type { AccessStore } from './access-store.js';
import { createSessions, type Sessions } from './sessions.js';
import { sessionRoute } from './session-routes.js';
import { createDesktopNotifier, type NotificationSpawnFn } from './notifications.js';
import {
  buildSecurityHeaders,
  validBrowserRequest,
  WebAuthStore,
} from './security.js';
import { removeWebState, writeWebState } from './state-file.js';
import { acceptWebSocketUpgrade, WebSocketHandshakeError, type WebSocketConnection } from './ws.js';

const LOOPBACK_HOST = '127.0.0.1';
const MAX_PENDING_WS_MESSAGES = 64;
const MAX_OAUTH_SECRET_SESSIONS = 16;
const OBSERVER_INITIAL_BACKOFF_MS = 250;
const OBSERVER_MAX_BACKOFF_MS = 30_000;

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_SERVER_ERROR = -32000;
const ALLOWED_EXPORTS_PAGE_KEYS = new Set([
  'conversationId',
  'format',
  'includeTools',
  'cursor',
]);

// Re-export/bind the exhaustive exposure table so every RPC method is explicitly classified
// as 'browser' or 'socket_only' and checked by value (default-deny).
const GATEWAY_RPC_EXPOSURE = RPC_METHOD_EXPOSURE;

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall back to static package version if package.json cannot be resolved.
  }
  return '0.2.1';
}

const DEFAULT_PUBLIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public',
);
const DEFAULT_CLIENT_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../client',
);
const DEFAULT_VERSION = readPackageVersion();

const publicAssets = new Map<string, [string, string]>([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/tilde.svg', ['tilde.svg', 'image/svg+xml']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']],
]);

export interface WebBridgeServer {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly adminSecret: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateWebBridgeServerOptions {
  paths: RuntimePaths;
  policy?: WebPolicy;
  /** Isolated fixtures only. Uses ephemeral loopback without runtime files. */
  accessStore?: AccessStore;
  networkInterfaces?: typeof networkInterfaces;
  port?: number;
  publicDir?: string;
  clientDistDir?: string;
  notifications?: boolean;
  notificationSpawnFn?: NotificationSpawnFn;
  connectDaemonFn?: typeof connectDaemon;
  writeState?: boolean;
  version?: string;
  env?: NodeJS.ProcessEnv;
}

interface TrackedWsClient {
  ws: WebSocketConnection;
  deviceId?: string;
  visible: boolean;
  close(code: number, reason: string): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countRawHeader(req: http.IncomingMessage, lowerName: string): number {
  let count = 0;
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() === lowerName) {
      count += 1;
    }
  }
  return count;
}

function extractRawPathname(url: string | undefined): string | undefined {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) {
    return undefined;
  }
  if (url.includes('\0')) {
    return undefined;
  }
  const qIdx = url.indexOf('?');
  return qIdx === -1 ? url : url.slice(0, qIdx);
}

function writeRawUpgradeError(socket: Duplex, statusCode: number, reason: string): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const body = reason;
  const response =
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Connection: close\r\n' +
    '\r\n' +
    body;
  socket.end(response);
}

function isSafeRelativeAssetPath(relPath: string): { safe: true } | { safe: false; status: 403 | 404 } {
  if (relPath.length === 0 || relPath.includes('\0') || relPath.includes('\\')) {
    return { safe: false, status: 403 };
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return { safe: false, status: 403 };
    }
  }
  if (!relPath.endsWith('.js')) {
    return { safe: false, status: 404 };
  }
  return { safe: true };
}

function collectSensitiveRpcInputs(method: TildeRpcMethod, params: unknown): {
  credentials: string[];
  messageOnly: string[];
} {
  if (!isPlainObject(params)) {
    return { credentials: [], messageOnly: [] };
  }
  if (method === 'auth.setApiKey' && typeof params.apiKey === 'string' && params.apiKey.length > 0) {
    return { credentials: [params.apiKey], messageOnly: [] };
  }
  if (method === 'auth.submitOAuthCode' && typeof params.code === 'string' && params.code.length > 0) {
    return { credentials: [params.code], messageOnly: [] };
  }
  if (method === 'models.commitSwitch' && typeof params.token === 'string' && params.token.length > 0) {
    return { credentials: [params.token], messageOnly: [] };
  }
  if (method === 'drafts.save' && typeof params.text === 'string' && params.text.length > 0) {
    return { credentials: [], messageOnly: [params.text] };
  }
  if (
    method === 'skills.previewSave' ||
    method === 'skills.save' ||
    method === 'skills.discard'
  ) {
    const credentials =
      typeof params.reviewId === 'string' && params.reviewId.length > 0
        ? [params.reviewId]
        : [];
    const messageOnly =
      typeof params.text === 'string' && params.text.length > 0 ? [params.text] : [];
    return { credentials, messageOnly };
  }
  return { credentials: [], messageOnly: [] };
}

/**
 * Creates the hardened HTTP + WebSocket bridge server for the Tilde web UI.
 */
export function createWebBridgeServer(options: CreateWebBridgeServerOptions): WebBridgeServer {
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError(`Invalid port: ${requestedPort}`);
  }

  const publicDir = path.resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
  const clientDistDir = path.resolve(options.clientDistDir ?? DEFAULT_CLIENT_DIST_DIR);
  const connectDaemonFn = options.connectDaemonFn ?? connectDaemon;
  const shouldWriteState = options.writeState ?? true;
  const version = options.version ?? DEFAULT_VERSION;

  let policy = resolveWebPolicy({ port: requestedPort });
  let remote = false;
  let store: AccessStore | undefined;
  let release: (() => Promise<void>) | undefined;
  let controlPort: number | undefined;
  if (options.accessStore && shouldWriteState) throw new Error('Test stores require writeState: false');
  const origin = () => policy.origin ?? `http://${LOOPBACK_HOST}:${boundPort}`;
  let sessions: Sessions | undefined;
  const authStore = new WebAuthStore();

  const notificationsEnabled = options.notifications ?? true;
  const notifier = createDesktopNotifier({
    env: options.env,
    enabled: notificationsEnabled,
    spawnFn: options.notificationSpawnFn,
    redactFn: (text) => authStore.redact(text),
  });

  let boundPort = requestedPort;
  let listening = false;
  let stopping = false;
  let wroteState = false;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  let observerClient: DaemonClient | undefined;
  let observerUnsubEvent: (() => void) | undefined;
  let observerUnsubClose: (() => void) | undefined;
  let observerRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let observerConnecting = false;
  let observerBackoffMs = OBSERVER_INITIAL_BACKOFF_MS;

  const wsClients = new Set<TrackedWsClient>();

  const clearObserverTimer = (): void => {
    if (observerRetryTimer !== undefined) {
      clearTimeout(observerRetryTimer);
      observerRetryTimer = undefined;
    }
  };

  const cleanupObserver = (): void => {
    observerUnsubEvent?.();
    observerUnsubEvent = undefined;
    observerUnsubClose?.();
    observerUnsubClose = undefined;
    const clientToClose = observerClient;
    observerClient = undefined;
    clientToClose?.close();
  };

  const scheduleObserverReconnect = (): void => {
    if (stopping || !notificationsEnabled || observerRetryTimer !== undefined || observerConnecting) {
      return;
    }
    const delay = observerBackoffMs;
    observerBackoffMs = Math.min(observerBackoffMs * 2, OBSERVER_MAX_BACKOFF_MS);
    observerRetryTimer = setTimeout(() => {
      observerRetryTimer = undefined;
      void connectObserver();
    }, delay);
    observerRetryTimer.unref?.();
  };

  const connectObserver = async (): Promise<void> => {
    if (stopping || !notificationsEnabled || observerClient || observerConnecting) {
      return;
    }
    observerConnecting = true;
    let shouldReconnect = false;
    try {
      const client = await connectDaemonFn(options.paths.socketPath);
      if (stopping) {
        client.close();
        return;
      }
      observerClient = client;
      observerUnsubEvent = client.onEvent((event) => {
        notifier.handleEvent(event);
      });
      observerUnsubClose = client.onClose(() => {
        if (observerClient !== client) {
          return;
        }
        cleanupObserver();
        if (observerConnecting) {
          shouldReconnect = true;
        } else {
          scheduleObserverReconnect();
        }
      });
      try {
        await client.call('events.subscribe', {});
        if (observerClient === client && !stopping) {
          observerBackoffMs = OBSERVER_INITIAL_BACKOFF_MS;
        }
      } catch {
        if (observerClient === client) {
          cleanupObserver();
          shouldReconnect = true;
        }
      }
    } catch {
      shouldReconnect = true;
    } finally {
      observerConnecting = false;
    }
    if (shouldReconnect) {
      scheduleObserverReconnect();
    }
  };

  const updateVisibleClientCount = (): void => {
    let visible = 0;
    for (const client of wsClients) {
      if (client.visible) {
        visible += 1;
      }
    }
    notifier.setVisibleClientCount(visible);
  };

  const sendJson = (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void => {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      ...buildSecurityHeaders(origin(), 'application/json; charset=utf-8'),
      'Content-Length': String(Buffer.byteLength(body)),
      ...extraHeaders,
    };
    res.writeHead(statusCode, headers);
    res.end(body);
  };

  const sendError = (res: http.ServerResponse, statusCode: number, message: string): void => {
    sendJson(res, statusCode, { error: authStore.redact(message) });
  };

  const hasValidHost = (req: http.IncomingMessage): boolean => {
    return countRawHeader(req, 'host') === 1 && req.headers.host === new URL(origin()).host;
  };

  const hasValidInternalAuth = (
    req: http.IncomingMessage,
  ): { ok: true } | { ok: false; status: 401 | 403; message: string } => {
    if (countRawHeader(req, 'origin') > 0) {
      return { ok: false, status: 403, message: 'Origin header is forbidden on internal routes' };
    }
    if (
      countRawHeader(req, 'authorization') !== 1 ||
      !authStore.verifyAdminAuth(req.headers.authorization)
    ) {
      return { ok: false, status: 401, message: 'Unauthorized' };
    }
    return { ok: true };
  };

  const serveStaticFile = async (
    res: http.ServerResponse,
    baseDir: string,
    relativePath: string,
    contentType: string,
  ): Promise<void> => {
    let baseReal: string;
    try {
      baseReal = await fs.realpath(baseDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendError(res, 404, 'Not found');
        return;
      }
      throw err;
    }

    const candidate = path.resolve(baseDir, relativePath);
    if (!candidate.startsWith(baseDir + path.sep)) {
      sendError(res, 403, 'Forbidden');
      return;
    }

    let fileReal: string;
    try {
      fileReal = await fs.realpath(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendError(res, 404, 'Not found');
        return;
      }
      throw err;
    }

    if (!fileReal.startsWith(baseReal + path.sep)) {
      sendError(res, 403, 'Forbidden');
      return;
    }

    let handle: fs.FileHandle;
    try {
      handle = await fs.open(fileReal, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        sendError(res, 403, 'Forbidden');
        return;
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendError(res, 404, 'Not found');
        return;
      }
      throw err;
    }

    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        sendError(res, 404, 'Not found');
        return;
      }
      const data = await handle.readFile();
      const headers: Record<string, string> = {
        ...buildSecurityHeaders(origin(), contentType),
        'Content-Length': String(data.length),
      };
      res.writeHead(200, headers);
      res.end(data);
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const handleHttpRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    if (!hasValidHost(req)) {
      sendError(res, 421, 'Invalid Host header');
      return;
    }

    const pathname = extractRawPathname(req.url);
    if (pathname === undefined) {
      sendError(res, 400, 'Invalid request target');
      return;
    }

    const method = req.method ?? 'GET';

    // Static assets
    const asset = publicAssets.get(pathname);
    if (asset) {
      if (method !== 'GET') {
        sendError(res, 405, 'Method not allowed');
        return;
      }
      await serveStaticFile(res, publicDir, asset[0], asset[1]);
      return;
    }
    if (pathname.startsWith('/assets/')) {
      if (method !== 'GET') {
        sendError(res, 405, 'Method not allowed');
        return;
      }
      let decodedRel: string;
      try {
        decodedRel = decodeURIComponent(pathname.slice('/assets/'.length));
      } catch {
        sendError(res, 400, 'Invalid asset path');
        return;
      }
      const check = isSafeRelativeAssetPath(decodedRel);
      if (!check.safe) {
        sendError(res, check.status, check.status === 403 ? 'Forbidden' : 'Not found');
        return;
      }
      await serveStaticFile(res, clientDistDir, decodedRel, 'application/javascript; charset=utf-8');
      return;
    }

    if (pathname === '/api/session' || pathname.startsWith('/api/session/')) {
      if (!validBrowserRequest(req, origin(), method !== 'GET')) {
        sendError(res, 403, 'Forbidden');
        return;
      }
      const result = await sessionRoute(req, policy, store, sessions);
      if (result.cookies?.length) res.setHeader('Set-Cookie', result.cookies);
      sendJson(res, result.status, result.payload);
      return;
    }

    if (remote) {
      sendError(res, 404, 'Not found');
      return;
    }

    handleControl(req, res);
  };

  const handleControl = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const pathname = extractRawPathname(req.url);
    const method = req.method;
    if (remote && countRawHeader(req, 'origin')) {
      sendError(res, 403, 'Origin header is forbidden on internal routes');
      return;
    }
    // Liveness probe for the CLI bridge manager.
    if (pathname === '/api/health') {
      if (method !== 'GET') {
        sendError(res, 405, 'Method not allowed');
        return;
      }
      sendJson(res, 200, { ok: true, pid: process.pid, version });
      return;
    }

    // Internal daemon/CLI control endpoints.
    const purpose = pathname === '/api/internal/setup-code' ? 'claim'
      : pathname === '/api/internal/reset-password' ? 'reset' : undefined;
    if (pathname === '/api/internal/shutdown' || (remote && purpose)) {
      const auth = hasValidInternalAuth(req);
      if (!auth.ok) {
        sendError(res, auth.status, auth.message);
        return;
      }
      if (method !== 'POST') {
        sendError(res, 405, 'Method not allowed');
        return;
      }
      if (purpose) {
        try {
          sendJson(res, 200, { code: store!.issueCode(purpose) });
        } catch {
          sendError(res, 409, 'Cannot issue code for current owner state');
        }
        return;
      }
      sendJson(res, 200, { ok: true });
      setImmediate(() => {
        void stop();
      });
      return;
    }

    sendError(res, 404, 'Not found');
  };

  const handleUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (!hasValidHost(req)) {
      socket.destroy();
      return;
    }

    const pathname = extractRawPathname(req.url);
    if (req.method !== 'GET' || pathname !== '/ws') {
      writeRawUpgradeError(socket, 404, 'Not Found');
      return;
    }

    if (!validBrowserRequest(req, origin(), true)) {
      writeRawUpgradeError(socket, 403, 'Forbidden');
      return;
    }

    if (stopping) {
      writeRawUpgradeError(socket, 503, 'Service Unavailable');
      return;
    }

    const resolveDevice = () => {
      try {
        return sessions?.resolve(req.headers.cookie)?.id;
      } catch {
        return undefined;
      }
    };
    const deviceId = resolveDevice();
    if (remote && !deviceId) {
      writeRawUpgradeError(socket, 401, 'Unauthorized');
      return;
    }

    let ws: WebSocketConnection;
    try {
      ws = acceptWebSocketUpgrade(req, socket, head, { maxPayloadBytes: DEFAULT_MAX_LINE_BYTES });
    } catch (err) {
      if (err instanceof WebSocketHandshakeError) {
        writeRawUpgradeError(socket, err.status, 'Bad Request');
        return;
      }
      socket.destroy();
      return;
    }

    let wsClosed = false;
    let daemonClient: DaemonClient | undefined;
    let unsubEvent: (() => void) | undefined;
    let unsubClose: (() => void) | undefined;
    const pendingMessages: string[] = [];
    const oauthSessionSecrets = new Map<string, string[]>();

    const tracked: TrackedWsClient = {
      ws,
      deviceId,
      visible: false,
      close(code: number, reason: string): void {
        cleanupConnection();
        ws.close(code, reason);
      },
    };
    wsClients.add(tracked);

    const sendWsJson = (payload: unknown, extraSecrets: readonly string[] = []): void => {
      if (wsClosed || !ws.isOpen) {
        return;
      }
      ws.send(authStore.redact(JSON.stringify(payload), extraSecrets));
    };

    const recordOAuthSecret = (sessionId: string, code: string): void => {
      while (oauthSessionSecrets.size >= MAX_OAUTH_SECRET_SESSIONS && !oauthSessionSecrets.has(sessionId)) {
        const oldest = oauthSessionSecrets.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        oauthSessionSecrets.delete(oldest);
      }
      const existing = oauthSessionSecrets.get(sessionId);
      if (existing) {
        existing.push(code);
      } else {
        oauthSessionSecrets.set(sessionId, [code]);
      }
    };

    const cleanupConnection = (): void => {
      if (wsClosed) {
        return;
      }
      wsClosed = true;
      tracked.visible = false;
      wsClients.delete(tracked);
      updateVisibleClientCount();
      pendingMessages.length = 0;
      oauthSessionSecrets.clear();
      unsubEvent?.();
      unsubEvent = undefined;
      unsubClose?.();
      unsubClose = undefined;
      const clientToClose = daemonClient;
      daemonClient = undefined;
      clientToClose?.close();
    };

    const authorized = (): boolean => {
      if (wsClosed || !ws.isOpen) return false;
      if (!remote || resolveDevice() === deviceId) return true;
      tracked.close(1008, 'Session expired');
      return false;
    };

    const dispatchWsText = (text: string): void => {
      if (!authorized()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendWsJson({
          jsonrpc: '2.0',
          id: null,
          error: { code: JSON_RPC_PARSE_ERROR, message: 'Parse error' },
        });
        return;
      }

      if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
        const id =
          isPlainObject(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number')
            ? parsed.id
            : null;
        sendWsJson({
          jsonrpc: '2.0',
          id,
          error: { code: JSON_RPC_INVALID_REQUEST, message: 'Invalid Request' },
        });
        return;
      }

      if (parsed.method === 'bridge.visibility') {
        if (isPlainObject(parsed.params) && typeof parsed.params.visible === 'boolean') {
          tracked.visible = parsed.params.visible;
          updateVisibleClientCount();
        }
        if (typeof parsed.id === 'string' || typeof parsed.id === 'number') {
          sendWsJson({ jsonrpc: '2.0', id: parsed.id, result: { ok: true } });
        }
        return;
      }

      if (!('id' in parsed) || (typeof parsed.id !== 'string' && typeof parsed.id !== 'number')) {
        sendWsJson({
          jsonrpc: '2.0',
          id: null,
          error: { code: JSON_RPC_INVALID_REQUEST, message: 'Invalid Request' },
        });
        return;
      }

      const id = parsed.id;
      if (
        !isBrowserAllowedRpcMethod(parsed.method) ||
        GATEWAY_RPC_EXPOSURE[parsed.method] !== 'browser'
      ) {
        sendWsJson({
          jsonrpc: '2.0',
          id,
          error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'Method not found' },
        });
        return;
      }

      if (!daemonClient) {
        if (pendingMessages.length >= MAX_PENDING_WS_MESSAGES) {
          sendWsJson({
            jsonrpc: '2.0',
            id,
            error: { code: JSON_RPC_SERVER_ERROR, message: 'Too many pending messages' },
          });
          return;
        }
        pendingMessages.push(text);
        return;
      }

      const rpcMethod = parsed.method as TildeRpcMethod;
      if (rpcMethod === 'exports.page') {
        const exportParams = parsed.params;
        if (!isPlainObject(exportParams)) {
          sendWsJson({
            jsonrpc: '2.0',
            id,
            error: {
              code: JSON_RPC_INVALID_PARAMS,
              message: 'exports.page requires a parameters object',
            },
          });
          return;
        }
        for (const key of Object.keys(exportParams)) {
          if (!ALLOWED_EXPORTS_PAGE_KEYS.has(key)) {
            sendWsJson({
              jsonrpc: '2.0',
              id,
              error: {
                code: JSON_RPC_INVALID_PARAMS,
                message: `exports.page rejects unsupported parameter "${key}"`,
              },
            });
            return;
          }
        }
        if (
          typeof exportParams.conversationId !== 'string' ||
          exportParams.conversationId.trim().length === 0 ||
          (exportParams.format !== 'markdown' && exportParams.format !== 'json') ||
          typeof exportParams.includeTools !== 'boolean' ||
          (exportParams.cursor !== undefined &&
            (typeof exportParams.cursor !== 'string' || exportParams.cursor.length === 0))
        ) {
          sendWsJson({
            jsonrpc: '2.0',
            id,
            error: {
              code: JSON_RPC_INVALID_PARAMS,
              message: 'Invalid exports.page parameters',
            },
          });
          return;
        }
      }
      const params = parsed.params as TildeRpcMethods[typeof rpcMethod]['params'];
      const sensitiveInputs = collectSensitiveRpcInputs(rpcMethod, params);
      const extraSecrets = sensitiveInputs.credentials;
      const messageSecrets = [...sensitiveInputs.credentials, ...sensitiveInputs.messageOnly];
      if (
        rpcMethod === 'auth.submitOAuthCode' &&
        isPlainObject(parsed.params) &&
        typeof parsed.params.sessionId === 'string' &&
        parsed.params.sessionId.length > 0 &&
        typeof parsed.params.code === 'string' &&
        parsed.params.code.length > 0
      ) {
        recordOAuthSecret(parsed.params.sessionId, parsed.params.code);
      }

      void daemonClient.call(rpcMethod, params).then(
        (result) => {
          sendWsJson({
            jsonrpc: '2.0',
            id,
            result: result === undefined ? null : result,
          });
        },
        (err: unknown) => {
          if (err instanceof DaemonRpcError) {
            const errorObj: {
              code: number;
              message: string;
              data?: Record<string, string>;
            } = {
              code: err.rpcCode,
              message: authStore.redact(err.message, messageSecrets),
            };
            const safeData: Record<string, string> = {};
            if (err.code !== undefined) {
              safeData.code = authStore.redact(err.code, extraSecrets);
            }
            if (err.data) {
              for (const key of [
                'currentRevision',
                'updatedAt',
                'editedAt',
                'contextRevision',
                'origin',
                'observedAt',
                'currentContent',
                'proposedContent',
              ] as const) {
                const val = err.data[key];
                if (
                  typeof val === 'string' &&
                  (val.length > 0 || key === 'currentContent' || key === 'proposedContent')
                ) {
                  safeData[key] = authStore.redact(val, extraSecrets);
                }
              }
            }
            if (Object.keys(safeData).length > 0) {
              errorObj.data = safeData;
            }
            sendWsJson({ jsonrpc: '2.0', id, error: errorObj }, extraSecrets);
            return;
          }
          const rawMessage = err instanceof Error ? err.message : String(err);
          sendWsJson(
            {
              jsonrpc: '2.0',
              id,
              error: {
                code: JSON_RPC_SERVER_ERROR,
                message: authStore.redact(rawMessage, messageSecrets),
              },
            },
            extraSecrets,
          );
        },
      );
    };

    ws.onClose(() => {
      cleanupConnection();
    });

    ws.onMessage((text) => {
      dispatchWsText(text);
    });

    void connectDaemonFn(options.paths.socketPath).then(
      (client) => {
        if (stopping || !authorized()) {
          client.close();
          return;
        }
        daemonClient = client;

        unsubEvent = client.onEvent((event) => {
          let extraSecrets: string[] = [];
          if (event.type === 'oauth_completed') {
            oauthSessionSecrets.delete(event.sessionId);
          } else if (event.type === 'oauth_failed') {
            extraSecrets = oauthSessionSecrets.get(event.sessionId) ?? [];
            oauthSessionSecrets.delete(event.sessionId);
          }
          sendWsJson({ jsonrpc: '2.0', method: 'event', params: event }, extraSecrets);
        });

        unsubClose = client.onClose(() => {
          if (wsClosed) {
            return;
          }
          const code = stopping ? 1001 : 1011;
          const reason = stopping ? 'Server shutting down' : 'Daemon connection closed';
          ws.close(code, reason);
          cleanupConnection();
        });

        const queued = pendingMessages.splice(0);
        for (const msg of queued) {
          if (wsClosed) {
            break;
          }
          dispatchWsText(msg);
        }
      },
      () => {
        if (wsClosed) {
          return;
        }
        ws.close(1011, 'Daemon unavailable');
        cleanupConnection();
      },
    );
  };

  const httpServer = http.createServer((req, res) => {
    if (!listening) return sendError(res, 503, 'Unavailable');
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendError(res, 500, 'Internal server error');
      } else {
        res.destroy();
      }
    });
  });

  // Keep the HTTP byte cap, but never silently truncate duplicate security headers.
  httpServer.maxHeadersCount = 0;
  httpServer.on('upgrade', (req, socket, head) => {
    if (!listening) socket.destroy();
    else handleUpgrade(req, socket, head);
  });

  const control = http.createServer((req, res) => {
    if (!listening) return sendError(res, 503, 'Unavailable');
    if (countRawHeader(req, 'host') !== 1 || req.headers.host !== `127.0.0.1:${controlPort}`) {
      return sendError(res, 421, 'Invalid Host header');
    }
    handleControl(req, res);
  });
  control.maxHeadersCount = 0;
  control.on('upgrade', (_req, socket) => socket.destroy());

  const listen = async (server: http.Server, host: string, port: number): Promise<number> => {
    await new Promise<void>((resolve, reject) => {
      const failed = (err: Error) => {
        server.off('listening', ready);
        reject(err);
      };
      const ready = () => {
        server.off('error', failed);
        resolve();
      };
      server.once('error', failed);
      server.once('listening', ready);
      server.listen(port, host);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    return address.port;
  };

  const cleanup = async (): Promise<void> => {
    listening = false;
    await Promise.all([httpServer, control].map(async server => {
      if (!server.listening) return;
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }));
    try {
      if (wroteState) {
        wroteState = false;
        await removeWebState(options.paths, process.pid);
      }
    } finally {
      try {
        sessions?.close();
        sessions = undefined;
        if (!options.accessStore) store?.close();
        store = undefined;
      } finally {
        await release?.();
        release = undefined;
      }
    }
  };

  const start = (): Promise<void> => {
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
      if (options.accessStore) {
        store = options.accessStore;
      } else {
        release = await acquireWebLock(options.paths);
        const { openAccessStore } = await import('./access-store.js');
        store = await openAccessStore(options.paths);
      }
      policy = store.policy;
      if (options.policy && JSON.stringify(validateWebPolicy(options.policy)) !== JSON.stringify(policy)) {
        throw new Error('Saved web policy does not match requested policy');
      }
      remote = policy.mode !== 'local';
      if (options.port !== undefined && requestedPort !== policy.port) {
        if (remote) throw new Error('Port conflicts with saved network policy');
        policy = resolveWebPolicy({ port: requestedPort });
      }
      if (!options.accessStore && policy.mode === 'direct') {
        const addresses = Object.values((options.networkInterfaces ?? networkInterfaces)()).flat();
        if (!addresses.some(addr => addr?.family === 'IPv4' && !addr.internal && addr.address === policy.bind)) {
          throw new Error(`Saved web address ${policy.bind} unavailable. Check network configuration.`);
        }
      }
      if (remote) {
        sessions = createSessions(store, policy);
        sessions.onInvalidated(ids => {
          for (const client of wsClients) {
            if (client.deviceId && ids.includes(client.deviceId)) client.close(1008, 'Session expired');
          }
        });
      }

      controlPort = remote ? await listen(control, LOOPBACK_HOST, 0) : undefined;
      // Do not let an ephemeral control allocation take the configured proxy port.
      if (policy.mode === 'proxy' && controlPort === policy.port) {
        await new Promise<void>(resolve => control.close(() => resolve()));
        controlPort = await listen(control, LOOPBACK_HOST, 0);
      }
      boundPort = options.accessStore
        ? await listen(httpServer, LOOPBACK_HOST, 0)
        : await listen(httpServer, policy.bind, policy.port);
      if (shouldWriteState) {
        await writeWebState(options.paths, {
          pid: process.pid,
          port: boundPort,
          controlPort,
          mode: policy.mode,
          url: origin(),
          adminSecret: authStore.adminSecret,
          startedAt: new Date().toISOString(),
          version,
        });
        wroteState = true;
      }
      listening = true;
      if (notificationsEnabled) {
        observerBackoffMs = OBSERVER_INITIAL_BACKOFF_MS;
        void connectObserver();
      }
    })();

    startPromise = run.catch(async error => {
      await cleanup();
      throw error;
    }).finally(() => {
      startPromise = undefined;
    });
    return startPromise;
  };

  const stop = (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }

    const run = (async () => {
      if (startPromise) {
        await startPromise.catch(() => undefined);
      }

      stopping = true;
      listening = false;
      clearObserverTimer();
      cleanupObserver();
      notifier.close();

      for (const client of [...wsClients]) {
        client.close(1001, 'Server shutting down');
      }
      wsClients.clear();
      await cleanup();
    })();

    stopPromise = run.finally(() => {
      stopPromise = undefined;
    });
    return stopPromise;
  };

  return {
    get port(): number {
      return boundPort;
    },
    get host(): string { return options.accessStore ? LOOPBACK_HOST : policy.bind; },
    get url(): string {
      return origin();
    },
    get adminSecret(): string {
      return authStore.adminSecret;
    },
    start,
    stop,
  };
}
