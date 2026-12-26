import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ClientUpgradeRequiredError,
  ConfirmationRequiredError,
  detectMemoryProfileConflicts,
  MemoryRevisionNotFoundError,
  probeLocalEndpoints,
  redactSecrets,
  type AuthManager,
  type ConfigStore,
  type LocalProbeEndpoint,
  type MemoryJournal,
  type TildeEngine,
} from '@tilde/core';
import type { MemoryStore } from '@tilde/linux';
import {
  DEFAULT_MAX_LINE_BYTES,
  FrameTooLargeError,
  MAX_DRAFT_BYTES,
  MAX_MEMORY_HISTORY_BYTES,
  MAX_MEMORY_HISTORY_COUNT,
  MAX_PAGE_ENVELOPE_BYTES,
  type ConnectionEvent,
  type ConversationPageFilter,
  type ConversationUpdatePatch,
  type CustomProviderConfig,
  type DaemonEvent,
  type ElevationMode,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PlanDecision,
  type PlanStatus,
  type SchedulesArmParams,
  type SchedulesProposeParams,
  type Stamp,
  type TaskPageFilter,
  type TildeConfig,
  type TildeEvent,
  type TildeRpcMethod,
} from '@tilde/protocol';
import { createEventBroker, type EventBroker } from './events.js';
import { createModelReviewStore } from './model-review.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_ELEVATION_MODES = new Set<ElevationMode>(['pkexec', 'tty_sudo', 'none']);
const ALLOWED_PLAN_DECISIONS = new Set<PlanDecision>(['proceed', 'skip']);
const ALLOWED_PLAN_STATUSES = new Set<PlanStatus>([
  'pending',
  'running',
  'awaiting_elevation',
  'completed',
  'failed',
  'skipped',
  'interrupted',
]);
const ALLOWED_CONVERSATION_FILTERS = new Set<ConversationPageFilter>([
  'all',
  'active',
  'attention',
  'pinned',
  'archived',
  'recent',
]);
const ALLOWED_TASK_FILTERS = new Set<TaskPageFilter>([
  'all',
  'active',
  'attention',
  'recent',
]);
const LEGACY_UNBOUNDED_METHODS = new Set<string>([
  'conversations.get',
  'conversations.list',
  'plans.list',
  'tasks.list',
]);
const ALLOWED_CUSTOM_PROVIDER_APIS = new Set<'openai-completions' | 'openai-responses'>([
  'openai-completions',
  'openai-responses',
]);
const ALLOWED_CONVERSATION_PATCH_KEYS = new Set(['title', 'pinned', 'archived']);
const ALLOWED_EXPORTS_PAGE_KEYS = new Set([
  'conversationId',
  'format',
  'includeTools',
  'cursor',
]);
const ALLOWED_EXPORT_FORMATS = new Set(['markdown', 'json']);
const ALLOWED_CONFIG_KEYS = new Set([
  'defaultProvider',
  'defaultModel',
  'authFile',
  'customProviders',
  'elevationMode',
]);

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall back to static package version if package.json cannot be resolved.
  }
  return '0.3.0';
}

export const DAEMON_VERSION = readPackageVersion();

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_SERVER_ERROR = -32000;

export class InvalidRpcParamsError extends Error {
  readonly code = 'INVALID_PARAMS';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidRpcParamsError';
  }
}

export const DAEMON_CAPABILITIES: readonly string[] = Object.freeze([
  'workspace.v1',
  'maintenance.fence',
  'execution.evidence',
  'history.pages',
  'workspace.pages',
  'workspace.preferences',
  'workspace.drafts',
  'workspace.tasks',
  'workspace.exports',
  'submissions.idempotent',
  'memory.journal',
  'context.policy',
  'models.review',
  'models.profiles',
  'send.context_gate',
  'skills.local',
  'schedules.dispatch',
]);

export interface DaemonRpcDeps {
  engine: TildeEngine;
  config: ConfigStore;
  auth: AuthManager;
  memory: MemoryStore;
  memoryJournal?: MemoryJournal;
  version?: string;
  epoch?: string;
  capabilities?: readonly string[];
  eventBroker?: EventBroker;
}

export interface RpcClientConnection {
  send(message: JsonRpcResponse | JsonRpcNotification): void;
}

export interface RpcConnectionHandler {
  handleMessage(rawMessage: unknown): void;
  handleDecodeError(err: Error): void;
  dispose(): void;
}

export interface RpcDispatcher {
  attachConnection(conn: RpcClientConnection): RpcConnectionHandler;
  dispose?(): void;
}

interface ConnectionContext {
  connectionId: string;
  sendEvent(event: ConnectionEvent): void;
  oauthSessions: Set<string>;
}

type RpcMethodHandler = (
  params: unknown,
  sensitiveInputs: string[],
  conn: ConnectionContext,
  requestId: string | number,
) => Promise<unknown>;

type DispatchedRpcMethod = Exclude<TildeRpcMethod, 'events.subscribe'>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_REQUEST_ID_BYTES = 1024;

function isValidRequestId(value: unknown): value is string | number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8') <= MAX_REQUEST_ID_BYTES;
  }
  return typeof value === 'number' && Number.isFinite(value);
}

function optionalParamsObject(params: unknown, method: string): Record<string, unknown> {
  if (params === undefined) {
    return {};
  }
  if (!isPlainObject(params)) {
    throw new InvalidRpcParamsError(`${method} params must be an object`);
  }
  return params;
}

function requiredParamsObject(params: unknown, method: string): Record<string, unknown> {
  if (!isPlainObject(params)) {
    throw new InvalidRpcParamsError(`${method} params must be an object`);
  }
  return params;
}

function requireString(obj: Record<string, unknown>, key: string, method: string): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    throw new InvalidRpcParamsError(`${method} requires string "${key}"`);
  }
  return value;
}

function requireNonEmptyString(obj: Record<string, unknown>, key: string, method: string): string {
  const value = requireString(obj, key, method);
  if (value.trim().length === 0) {
    throw new InvalidRpcParamsError(`${method} requires non-empty string "${key}"`);
  }
  return value;
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InvalidRpcParamsError(`${method} "${key}" must be a string`);
  }
  return value;
}

function optionalNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): string | undefined {
  const value = optionalString(obj, key, method);
  if (value !== undefined && value.trim().length === 0) {
    throw new InvalidRpcParamsError(`${method} "${key}" must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new InvalidRpcParamsError(`${method} "${key}" must be a boolean`);
  }
  return value;
}

function optionalNonNegativeInteger(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new InvalidRpcParamsError(`${method} "${key}" must be a non-negative integer`);
  }
  return value;
}

function requireNonNegativeInteger(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): number {
  const value = optionalNonNegativeInteger(obj, key, method);
  if (value === undefined) {
    throw new InvalidRpcParamsError(`${method} requires non-negative integer "${key}"`);
  }
  return value;
}

function optionalPositiveInteger(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new InvalidRpcParamsError(`${method} "${key}" must be a positive integer`);
  }
  return value;
}

function optionalPositiveFiniteNumber(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidRpcParamsError(`${method} "${key}" must be a positive number`);
  }
  return value;
}

function parseCustomProviders(raw: unknown): CustomProviderConfig[] {
  if (!Array.isArray(raw)) {
    throw new InvalidRpcParamsError('config.update "customProviders" must be an array');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new InvalidRpcParamsError(`config.update customProviders[${idx}] must be an object`);
    }
    const id = requireNonEmptyString(item, 'id', 'config.update');
    if (FORBIDDEN_KEYS.has(id) || id.trim() !== id) {
      throw new InvalidRpcParamsError(
        `config.update customProviders[${idx}].id "${id}" is invalid`,
      );
    }
    const name = requireNonEmptyString(item, 'name', 'config.update');
    const baseUrl = requireNonEmptyString(item, 'baseUrl', 'config.update');
    const modelsRaw = item.models;
    if (
      !Array.isArray(modelsRaw) ||
      modelsRaw.some((m) => typeof m !== 'string' || m.trim().length === 0)
    ) {
      throw new InvalidRpcParamsError(
        `config.update customProviders[${idx}].models must be an array of non-empty strings`,
      );
    }
    const apiRaw = item.api;
    if (
      apiRaw !== undefined &&
      (typeof apiRaw !== 'string' ||
        !ALLOWED_CUSTOM_PROVIDER_APIS.has(apiRaw as 'openai-completions' | 'openai-responses'))
    ) {
      throw new InvalidRpcParamsError(
        `config.update customProviders[${idx}].api must be "openai-completions" or "openai-responses"`,
      );
    }
    const keyless = optionalBoolean(item, 'keyless', 'config.update');
    return {
      id,
      name,
      baseUrl,
      ...(apiRaw !== undefined
        ? { api: apiRaw as 'openai-completions' | 'openai-responses' }
        : {}),
      models: [...modelsRaw],
      ...(keyless !== undefined ? { keyless } : {}),
    };
  });
}

function parseConfigPatch(params: unknown): Partial<TildeConfig> {
  const obj = requiredParamsObject(params, 'config.update');
  const patch: Partial<TildeConfig> = {};

  for (const [key, value] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_CONFIG_KEYS.has(key)) {
      throw new InvalidRpcParamsError(`config.update unknown config field "${key}"`);
    }

    if (key === 'defaultProvider' || key === 'defaultModel' || key === 'authFile') {
      if (value === null) {
        patch[key] = undefined;
      } else if (typeof value === 'string') {
        patch[key] = value;
      } else if (value !== undefined) {
        throw new InvalidRpcParamsError(`config.update "${key}" must be a string or null`);
      }
      continue;
    }

    if (key === 'elevationMode') {
      if (value === null) {
        patch.elevationMode = undefined;
      } else if (
        typeof value === 'string' &&
        ALLOWED_ELEVATION_MODES.has(value as ElevationMode)
      ) {
        patch.elevationMode = value as ElevationMode;
      } else if (value !== undefined) {
        throw new InvalidRpcParamsError(
          'config.update "elevationMode" must be "pkexec", "tty_sudo", "none", or null',
        );
      }
      continue;
    }

    if (key === 'customProviders') {
      if (value === null) {
        patch.customProviders = undefined;
      } else if (value !== undefined) {
        patch.customProviders = parseCustomProviders(value);
      }
    }
  }

  return patch;
}

function parseProbeEndpoints(raw: unknown): LocalProbeEndpoint[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new InvalidRpcParamsError('auth.probeLocal "endpoints" must be an array');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new InvalidRpcParamsError(`auth.probeLocal endpoints[${idx}] must be an object`);
    }
    return {
      name: requireNonEmptyString(item, 'name', 'auth.probeLocal'),
      baseUrl: requireNonEmptyString(item, 'baseUrl', 'auth.probeLocal'),
    };
  });
}

function extractErrorData(
  err: unknown,
  sensitiveInputs: readonly string[],
): Record<string, unknown> | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const rec = err as Record<string, unknown>;
  const data: Record<string, unknown> = {};
  if (typeof rec.code === 'string' && rec.code.length > 0) {
    data.code = rec.code;
  }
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
    const val = rec[key];
    if (typeof val === 'string' && (val.length > 0 || key === 'currentContent' || key === 'proposedContent')) {
      data[key] = redactSecrets(val, sensitiveInputs);
    }
  }
  return Object.keys(data).length > 0 ? data : undefined;
}

function buildErrorResponse(
  id: string | number | null,
  err: unknown,
  sensitiveInputs: readonly string[] = [],
): JsonRpcResponse {
  if (err instanceof InvalidRpcParamsError) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: JSON_RPC_INVALID_PARAMS,
        message: redactSecrets(err.message, sensitiveInputs),
        data: { code: err.code },
      },
    };
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = redactSecrets(rawMessage, sensitiveInputs);
  const errData = extractErrorData(err, sensitiveInputs);

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: JSON_RPC_SERVER_ERROR,
      message: safeMessage,
      ...(errData !== undefined ? { data: errData } : {}),
    },
  };
}

function parseOptionalStamp(
  obj: Record<string, unknown>,
  key: string,
  method: string,
): Stamp | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new InvalidRpcParamsError(`${method} "${key}" must be an object`);
  }
  const epoch = requireNonEmptyString(value, 'epoch', `${method}.${key}`);
  const sequence = requireNonNegativeInteger(value, 'sequence', `${method}.${key}`);
  return { epoch, sequence };
}

function eventMatchesConversation(event: TildeEvent, conversationId: string): boolean {
  if (event.type === 'conversation_updated') {
    return event.conversation.id === conversationId;
  }
  if (event.type === 'memory_updated') {
    return event.sourceConversationId === undefined || event.sourceConversationId === conversationId;
  }
  if (event.type === 'schedule_updated') {
    return conversationId === `schedule:${event.scheduleId}`;
  }
  if (
    event.type === 'events_resync' ||
    event.type === 'oauth_completed' ||
    event.type === 'oauth_failed'
  ) {
    return true;
  }
  return event.conversationId === conversationId;
}

/**
 * Creates a JSON-RPC 2.0 dispatcher and per-connection subscription manager
 * bridging `DaemonServer` Unix sockets to `@tilde/core` and `@tilde/linux`.
 */
export function createRpcDispatcher(deps: DaemonRpcDeps): RpcDispatcher {
  const version = deps.version ?? DAEMON_VERSION;
  const epoch = deps.epoch ?? deps.engine.epoch ?? crypto.randomUUID();
  const capabilities = [...(deps.capabilities ?? DAEMON_CAPABILITIES)];
  const eventBroker = deps.eventBroker ?? createEventBroker({ epoch });
  const unsubEngine = deps.engine.subscribe((event) => {
    eventBroker.publish(event);
  });
  const disposedConnections = new WeakSet<ConnectionContext>();
  const oauthSessionSecrets = new Map<string, string[]>();
  const modelReviews = createModelReviewStore();

  const getMemoryJournal = (): MemoryJournal | undefined => {
    if (deps.memoryJournal) {
      return deps.memoryJournal;
    }
    if (typeof deps.engine.getMemoryJournal === 'function') {
      try {
        return deps.engine.getMemoryJournal();
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const handlers: Record<DispatchedRpcMethod, RpcMethodHandler> = {
    health: async (params) => {
      optionalParamsObject(params, 'health');
      let installationId: string | undefined;
      try {
        installationId = deps.engine.getScheduleStore().installationId;
      } catch {
        // Engine may be stubbed in minimal unit tests.
      }
      return {
        ok: true,
        pid: process.pid,
        version,
        epoch,
        ...(installationId ? { installationId } : {}),
        capabilities,
      };
    },
    'workspace.status': async (params) => {
      optionalParamsObject(params, 'workspace.status');
      return deps.engine.getWorkspaceStatus();
    },
    'profile.get': async (params) => {
      const obj = optionalParamsObject(params, 'profile.get');
      const refresh = optionalBoolean(obj, 'refresh', 'profile.get') ?? false;
      return await deps.engine.getProfile(refresh);
    },
    'profile.refresh': async (params) => {
      optionalParamsObject(params, 'profile.refresh');
      return await deps.engine.getProfile(true);
    },
    'config.get': async (params) => {
      optionalParamsObject(params, 'config.get');
      return await deps.config.load();
    },
    'config.update': async (params) => {
      const patch = parseConfigPatch(params);
      return await deps.config.update(patch);
    },
    'auth.detectPi': async (params) => {
      optionalParamsObject(params, 'auth.detectPi');
      return await deps.auth.detectPiAuth();
    },
    'auth.listProviders': async (params) => {
      optionalParamsObject(params, 'auth.listProviders');
      return await deps.auth.listProviders();
    },
    'auth.checkProvider': async (params) => {
      const obj = requiredParamsObject(params, 'auth.checkProvider');
      return deps.auth.checkProvider(requireNonEmptyString(obj, 'providerId', 'auth.checkProvider'));
    },
    'auth.setApiKey': async (params, sensitiveInputs) => {
      const obj = requiredParamsObject(params, 'auth.setApiKey');
      const providerId = requireNonEmptyString(obj, 'providerId', 'auth.setApiKey');
      const apiKey = requireString(obj, 'apiKey', 'auth.setApiKey');
      if (apiKey.trim().length > 0) {
        sensitiveInputs.push(apiKey);
      }
      await deps.auth.setApiKey(providerId, apiKey);
      return { ok: true };
    },
    'auth.removeCredential': async (params) => {
      const obj = requiredParamsObject(params, 'auth.removeCredential');
      const providerId = requireNonEmptyString(obj, 'providerId', 'auth.removeCredential');
      await deps.auth.removeCredential(providerId);
      return { ok: true };
    },
    'auth.startOAuth': async (params, _sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'auth.startOAuth');
      const providerId = requireNonEmptyString(obj, 'providerId', 'auth.startOAuth');
      const session = await deps.auth.startOAuthLogin(providerId);

      if (disposedConnections.has(conn)) {
        session.completion.catch(() => undefined);
        deps.auth.cancelOAuthLogin?.(session.sessionId);
        return {
          sessionId: session.sessionId,
          ...(session.authUrl !== undefined ? { authUrl: session.authUrl } : {}),
          ...(session.deviceCode !== undefined ? { deviceCode: session.deviceCode } : {}),
          instructions: session.instructions,
          acceptsManualCode: Boolean(session.acceptsManualCode),
        };
      }

      conn.oauthSessions.add(session.sessionId);
      oauthSessionSecrets.set(session.sessionId, []);

      void session.completion.then(
        () => {
          conn.oauthSessions.delete(session.sessionId);
          oauthSessionSecrets.delete(session.sessionId);
          queueMicrotask(() => {
            conn.sendEvent({
              type: 'oauth_completed',
              sessionId: session.sessionId,
              providerId,
              timestamp: new Date().toISOString(),
            });
          });
        },
        (err: unknown) => {
          conn.oauthSessions.delete(session.sessionId);
          const secrets = oauthSessionSecrets.get(session.sessionId) ?? [];
          oauthSessionSecrets.delete(session.sessionId);
          const rawMessage = err instanceof Error ? err.message : String(err);
          const safeError = redactSecrets(rawMessage, secrets);
          queueMicrotask(() => {
            conn.sendEvent({
              type: 'oauth_failed',
              sessionId: session.sessionId,
              providerId,
              error: safeError,
              timestamp: new Date().toISOString(),
            });
          });
        },
      );

      return {
        sessionId: session.sessionId,
        ...(session.authUrl !== undefined ? { authUrl: session.authUrl } : {}),
        ...(session.deviceCode !== undefined ? { deviceCode: session.deviceCode } : {}),
        instructions: session.instructions,
        acceptsManualCode: Boolean(session.acceptsManualCode),
      };
    },
    'auth.submitOAuthCode': async (params, sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'auth.submitOAuthCode');
      const sessionId = requireNonEmptyString(obj, 'sessionId', 'auth.submitOAuthCode');
      const code = requireNonEmptyString(obj, 'code', 'auth.submitOAuthCode');
      if (!conn.oauthSessions.has(sessionId)) return { accepted: false };
      sensitiveInputs.push(code);
      const sessionSecrets = oauthSessionSecrets.get(sessionId);
      if (sessionSecrets) {
        sessionSecrets.push(code);
      }
      const accepted = deps.auth.submitOAuthCode(sessionId, code);
      return { accepted };
    },
    'auth.cancelOAuth': async (params, _sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'auth.cancelOAuth');
      const sessionId = requireNonEmptyString(obj, 'sessionId', 'auth.cancelOAuth');
      if (!conn.oauthSessions.has(sessionId)) return { cancelled: false };
      const cancelled = deps.auth.cancelOAuthLogin(sessionId);
      if (cancelled) {
        conn.oauthSessions.delete(sessionId);
      }
      return { cancelled };
    },
    'auth.probeLocal': async (params) => {
      const obj = optionalParamsObject(params, 'auth.probeLocal');
      const endpoints = parseProbeEndpoints(obj.endpoints);
      const timeoutMs = optionalPositiveFiniteNumber(obj, 'timeoutMs', 'auth.probeLocal');
      return await probeLocalEndpoints(endpoints, timeoutMs);
    },
    'memory.get': async (params) => {
      optionalParamsObject(params, 'memory.get');
      const journal = getMemoryJournal();
      if (journal) {
        const snap = await journal.readNotes();
        let profileConflicts;
        try {
          const profile = await deps.engine.getProfile(false);
          const detected = detectMemoryProfileConflicts(snap.content, profile, snap.observedAt);
          if (detected.length > 0) {
            profileConflicts = detected;
          }
        } catch {
          // Best-effort profile conflict comparison.
        }
        return {
          content: snap.content,
          revision: snap.revision,
          observedAt: snap.observedAt,
          origin: snap.origin,
          byteLength: snap.byteLength,
          ...(profileConflicts !== undefined ? { profileConflicts } : {}),
        };
      }
      const content = await deps.memory.read();
      return { content, revision: 'mem:legacy:0' };
    },
    'memory.set': async (params) => {
      const obj = requiredParamsObject(params, 'memory.set');
      const content = requireString(obj, 'content', 'memory.set');
      const expectedRevision = optionalNonEmptyString(obj, 'expectedRevision', 'memory.set');
      if (expectedRevision === undefined) {
        throw new ClientUpgradeRequiredError(
          'memory.set requires "expectedRevision" to prevent overwriting concurrent edits; upgrade your client',
        );
      }
      const journal = getMemoryJournal();
      if (journal) {
        const revision = await journal.writeNotes(content, expectedRevision, 'user');
        return { ok: true, revision };
      }
      await deps.memory.write(content);
      return { ok: true, revision: expectedRevision };
    },
    'memory.history': async (params) => {
      const obj = optionalParamsObject(params, 'memory.history');
      const limit = optionalPositiveInteger(obj, 'limit', 'memory.history');
      const journal = getMemoryJournal();
      if (!journal) {
        return {
          revisions: [],
          currentRevision: 'mem:legacy:0',
          maxRevisions: MAX_MEMORY_HISTORY_COUNT,
          maxBytes: MAX_MEMORY_HISTORY_BYTES,
        };
      }
      const [snap, allRevisions] = await Promise.all([
        journal.readNotes(),
        journal.listHistory(),
      ]);
      const revisions = limit !== undefined ? allRevisions.slice(0, limit) : allRevisions;
      return {
        revisions,
        currentRevision: snap.revision,
        maxRevisions: MAX_MEMORY_HISTORY_COUNT,
        maxBytes: MAX_MEMORY_HISTORY_BYTES,
      };
    },
    'memory.revision': async (params) => {
      const obj = requiredParamsObject(params, 'memory.revision');
      const revision = requireNonEmptyString(obj, 'revision', 'memory.revision');
      const journal = getMemoryJournal();
      if (!journal) {
        throw new MemoryRevisionNotFoundError(revision);
      }
      const detail = await journal.getRevision(revision);
      if (!detail) {
        throw new MemoryRevisionNotFoundError(revision);
      }
      return detail;
    },
    'memory.undo': async (params) => {
      const obj = requiredParamsObject(params, 'memory.undo');
      const targetRevision = requireNonEmptyString(obj, 'targetRevision', 'memory.undo');
      const expectedRevision = requireNonEmptyString(obj, 'expectedRevision', 'memory.undo');
      const journal = getMemoryJournal();
      if (!journal) {
        throw new MemoryRevisionNotFoundError(targetRevision);
      }
      const undone = await journal.undoNotesWithContent(targetRevision, expectedRevision);
      return { ok: true, revision: undone.revision, content: undone.content };
    },
    'memory.clearHistory': async (params) => {
      optionalParamsObject(params, 'memory.clearHistory');
      const journal = getMemoryJournal();
      if (!journal) {
        return { ok: true, removed: 0 };
      }
      const { removed } = await journal.clearHistory();
      return { ok: true, removed };
    },
    'context.get': async (params) => {
      const obj = requiredParamsObject(params, 'context.get');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'context.get');
      return await deps.engine.getContext(conversationId);
    },
    'context.update': async (params) => {
      const obj = requiredParamsObject(params, 'context.update');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'context.update');
      const expectedRevision = requireNonEmptyString(obj, 'expectedRevision', 'context.update');
      const memory = optionalBoolean(obj, 'memory', 'context.update');
      const skills = optionalBoolean(obj, 'skills', 'context.update');
      if (memory === undefined && skills === undefined) {
        throw new InvalidRpcParamsError(
          'context.update requires at least one of boolean "memory" or "skills"',
        );
      }
      return await deps.engine.updateContext({
        conversationId,
        expectedRevision,
        ...(memory !== undefined ? { memory } : {}),
        ...(skills !== undefined ? { skills } : {}),
      });
    },
    'models.previewSwitch': async (params, _sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'models.previewSwitch');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'models.previewSwitch');
      const expectedRevision = requireNonEmptyString(
        obj,
        'expectedRevision',
        'models.previewSwitch',
      );
      const destRaw = obj.destination;
      if (!isPlainObject(destRaw)) {
        throw new InvalidRpcParamsError('models.previewSwitch requires object "destination"');
      }
      const providerId = requireNonEmptyString(
        destRaw,
        'providerId',
        'models.previewSwitch.destination',
      );
      const modelId = requireNonEmptyString(
        destRaw,
        'modelId',
        'models.previewSwitch.destination',
      );
      const endpointId = optionalNonEmptyString(
        destRaw,
        'endpointId',
        'models.previewSwitch.destination',
      );

      const preview = await deps.engine.previewModelSwitch({
        conversationId,
        expectedRevision,
        destination: {
          providerId,
          modelId,
          ...(endpointId !== undefined ? { endpointId } : {}),
        },
      });

      if (disposedConnections.has(conn)) {
        throw new ConfirmationRequiredError(
          'Connection closed before model switch preview could be issued',
        );
      }

      const issued = modelReviews.issue({
        connectionId: conn.connectionId,
        conversationId,
        expectedRevision,
        historyRevision: preview.historyRevision,
        from: preview.from,
        to: preview.to,
        categories: preview.categories,
      });

      return {
        from: preview.from,
        to: preview.to,
        categories: preview.categories,
        historyRevision: preview.historyRevision,
        token: issued.token,
        expiresAt: issued.expiresAt,
        messageCount: preview.messageCount,
        memoryEnabled: preview.memoryEnabled,
        skillsEnabled: preview.skillsEnabled,
        ...(preview.priorRoutingUnknown ? { priorRoutingUnknown: true } : {}),
      };
    },
    'models.commitSwitch': async (params, sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'models.commitSwitch');
      const token = requireNonEmptyString(obj, 'token', 'models.commitSwitch');
      sensitiveInputs.push(token);

      const review = modelReviews.consume(token, conn.connectionId);
      if (!review) {
        throw new ConfirmationRequiredError(
          'Model switch confirmation token is invalid, expired, or bound to a different connection',
        );
      }

      return await deps.engine.commitModelSwitch({
        conversationId: review.conversationId,
        expectedRevision: review.expectedRevision,
        historyRevision: review.historyRevision,
        to: review.to,
      });
    },
    'models.profiles': async (params) => {
      optionalParamsObject(params, 'models.profiles');
      return await deps.engine.listModelProfiles();
    },
    'models.saveProfile': async (params) => {
      const obj = requiredParamsObject(params, 'models.saveProfile');
      const expectedRevision = requireNonEmptyString(
        obj,
        'expectedRevision',
        'models.saveProfile',
      );
      const profileRaw = obj.profile;
      if (!isPlainObject(profileRaw)) {
        throw new InvalidRpcParamsError('models.saveProfile requires object "profile"');
      }
      const allowedProfileKeys = new Set([
        'id',
        'name',
        'providerId',
        'modelId',
        'effort',
        'memoryDefault',
      ]);
      for (const key of Object.keys(profileRaw)) {
        if (FORBIDDEN_KEYS.has(key) || !allowedProfileKeys.has(key)) {
          throw new InvalidRpcParamsError(
            `models.saveProfile unknown or disallowed profile field "${key}"`,
          );
        }
      }
      const id = requireNonEmptyString(profileRaw, 'id', 'models.saveProfile.profile');
      const name = requireNonEmptyString(profileRaw, 'name', 'models.saveProfile.profile');
      const providerId = requireNonEmptyString(
        profileRaw,
        'providerId',
        'models.saveProfile.profile',
      );
      const modelId = requireNonEmptyString(
        profileRaw,
        'modelId',
        'models.saveProfile.profile',
      );
      const effortRaw = profileRaw.effort;
      let effort: 'low' | 'medium' | 'high' | 'xhigh' | null | undefined;
      if (effortRaw === null || effortRaw === undefined) {
        effort = effortRaw;
      } else if (
        effortRaw === 'low' ||
        effortRaw === 'medium' ||
        effortRaw === 'high' ||
        effortRaw === 'xhigh'
      ) {
        effort = effortRaw;
      } else {
        throw new InvalidRpcParamsError(
          'models.saveProfile.profile "effort" must be low, medium, high, xhigh, or null',
        );
      }
      const memDefaultRaw = profileRaw.memoryDefault;
      let memoryDefault: boolean | null | undefined;
      if (memDefaultRaw === null || memDefaultRaw === undefined || typeof memDefaultRaw === 'boolean') {
        memoryDefault = memDefaultRaw;
      } else {
        throw new InvalidRpcParamsError(
          'models.saveProfile.profile "memoryDefault" must be boolean or null',
        );
      }
      return await deps.engine.saveModelProfile({
        expectedRevision,
        profile: {
          id,
          name,
          providerId,
          modelId,
          ...(effort !== undefined ? { effort } : {}),
          ...(memoryDefault !== undefined ? { memoryDefault } : {}),
        },
      });
    },
    'models.favorites': async (params) => {
      optionalParamsObject(params, 'models.favorites');
      return await deps.engine.listModelFavorites();
    },
    'models.favorite': async (params) => {
      const obj = requiredParamsObject(params, 'models.favorite');
      const providerId = requireNonEmptyString(obj, 'providerId', 'models.favorite');
      const modelId = requireNonEmptyString(obj, 'modelId', 'models.favorite');
      if (typeof obj.enabled !== 'boolean') {
        throw new InvalidRpcParamsError('models.favorite requires boolean "enabled"');
      }
      return await deps.engine.setModelFavorite({
        providerId,
        modelId,
        enabled: obj.enabled,
      });
    },
    'conversations.list': async (params) => {
      optionalParamsObject(params, 'conversations.list');
      return await deps.engine.listConversations();
    },
    'conversations.page': async (params, _sensitive, _conn, requestId) => {
      const obj = optionalParamsObject(params, 'conversations.page');
      const filterRaw = optionalNonEmptyString(obj, 'filter', 'conversations.page');
      if (
        filterRaw !== undefined &&
        !ALLOWED_CONVERSATION_FILTERS.has(filterRaw as ConversationPageFilter)
      ) {
        throw new InvalidRpcParamsError(`conversations.page invalid "filter": ${filterRaw}`);
      }
      const query = optionalString(obj, 'query', 'conversations.page');
      const cursor = optionalNonEmptyString(obj, 'cursor', 'conversations.page');
      const limit = optionalPositiveInteger(obj, 'limit', 'conversations.page');
      const envelopeOverhead =
        Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: {} }), 'utf8') +
        16;
      return await deps.engine.pageConversations(
        {
          ...(filterRaw !== undefined ? { filter: filterRaw as ConversationPageFilter } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        {
          envelopeBudgetBytes: MAX_PAGE_ENVELOPE_BYTES - envelopeOverhead,
          stamp: eventBroker.currentStamp(),
        },
      );
    },
    'conversations.update': async (params) => {
      const obj = requiredParamsObject(params, 'conversations.update');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'conversations.update');
      const expectedRevision = requireNonEmptyString(
        obj,
        'expectedRevision',
        'conversations.update',
      );
      if (!isPlainObject(obj.patch)) {
        throw new InvalidRpcParamsError('conversations.update requires object "patch"');
      }
      const patchObj = obj.patch;
      const patch: ConversationUpdatePatch = {};
      for (const [key, value] of Object.entries(patchObj)) {
        if (FORBIDDEN_KEYS.has(key) || !ALLOWED_CONVERSATION_PATCH_KEYS.has(key)) {
          throw new InvalidRpcParamsError(`conversations.update unknown patch field "${key}"`);
        }
        if (key === 'title' && value !== undefined) {
          if (typeof value !== 'string' || value.trim().length === 0) {
            throw new InvalidRpcParamsError(
              'conversations.update patch "title" must be a non-empty string',
            );
          }
          patch.title = value;
        } else if ((key === 'pinned' || key === 'archived') && value !== undefined) {
          if (typeof value !== 'boolean') {
            throw new InvalidRpcParamsError(
              `conversations.update patch "${key}" must be a boolean`,
            );
          }
          patch[key] = value;
        }
      }
      if (
        patch.title === undefined &&
        patch.pinned === undefined &&
        patch.archived === undefined
      ) {
        throw new InvalidRpcParamsError(
          'conversations.update "patch" must include at least one of title, pinned, or archived',
        );
      }
      return await deps.engine.updateConversation({
        conversationId,
        expectedRevision,
        patch,
      });
    },
    'drafts.get': async (params) => {
      const obj = requiredParamsObject(params, 'drafts.get');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'drafts.get');
      return await deps.engine.getDraft(conversationId);
    },
    'drafts.save': async (params, sensitiveInputs) => {
      const obj = requiredParamsObject(params, 'drafts.save');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'drafts.save');
      const expectedRevision = requireNonEmptyString(obj, 'expectedRevision', 'drafts.save');
      const text = requireString(obj, 'text', 'drafts.save');
      const contextRevision = requireNonEmptyString(obj, 'contextRevision', 'drafts.save');
      if (text.length > 0) {
        sensitiveInputs.push(text);
      }
      if (text.includes('\0') || Buffer.byteLength(text, 'utf8') > MAX_DRAFT_BYTES) {
        throw new InvalidRpcParamsError(
          `drafts.save "text" must be valid UTF-8 within ${MAX_DRAFT_BYTES} bytes`,
        );
      }
      return await deps.engine.saveDraft({
        conversationId,
        expectedRevision,
        text,
        contextRevision,
      });
    },
    'drafts.discard': async (params) => {
      const obj = requiredParamsObject(params, 'drafts.discard');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'drafts.discard');
      const expectedRevision = requireNonEmptyString(obj, 'expectedRevision', 'drafts.discard');
      return await deps.engine.discardDraft({
        conversationId,
        expectedRevision,
      });
    },
    'conversations.create': async (params) => {
      const obj = optionalParamsObject(params, 'conversations.create');
      const title = optionalString(obj, 'title', 'conversations.create');
      const providerId = optionalNonEmptyString(obj, 'providerId', 'conversations.create');
      const modelId = optionalNonEmptyString(obj, 'modelId', 'conversations.create');
      const profileId = optionalNonEmptyString(obj, 'profileId', 'conversations.create');
      return await deps.engine.createConversation({
        ...(title !== undefined ? { title } : {}),
        ...(providerId !== undefined ? { providerId } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(profileId !== undefined ? { profileId } : {}),
      });
    },
    'conversations.get': async (params) => {
      const obj = requiredParamsObject(params, 'conversations.get');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'conversations.get');
      return await deps.engine.getConversation(conversationId);
    },
    'messages.page': async (params, _sensitive, _conn, requestId) => {
      const obj = requiredParamsObject(params, 'messages.page');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'messages.page');
      const cursor = optionalNonEmptyString(obj, 'cursor', 'messages.page');
      const anchor = optionalNonEmptyString(obj, 'anchor', 'messages.page');
      if (cursor !== undefined && anchor !== undefined) {
        throw new InvalidRpcParamsError('messages.page cannot accept both "cursor" and "anchor"');
      }
      const limit = optionalPositiveInteger(obj, 'limit', 'messages.page');
      const envelopeOverhead =
        Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: {} }), 'utf8') +
        16;
      return await deps.engine.pageMessages(
        {
          conversationId,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(anchor !== undefined ? { anchor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        {
          envelopeBudgetBytes: MAX_PAGE_ENVELOPE_BYTES - envelopeOverhead,
          stamp: eventBroker.currentStamp(conversationId),
        },
      );
    },
    'plans.page': async (params, _sensitive, _conn, requestId) => {
      const obj = requiredParamsObject(params, 'plans.page');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'plans.page');
      const statusRaw = optionalNonEmptyString(obj, 'status', 'plans.page');
      if (statusRaw !== undefined && !ALLOWED_PLAN_STATUSES.has(statusRaw as PlanStatus)) {
        throw new InvalidRpcParamsError(`plans.page invalid "status": ${statusRaw}`);
      }
      const cursor = optionalNonEmptyString(obj, 'cursor', 'plans.page');
      const limit = optionalPositiveInteger(obj, 'limit', 'plans.page');
      const envelopeOverhead =
        Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: {} }), 'utf8') +
        16;
      return await deps.engine.pagePlans(
        {
          conversationId,
          ...(statusRaw !== undefined ? { status: statusRaw as PlanStatus } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        {
          envelopeBudgetBytes: MAX_PAGE_ENVELOPE_BYTES - envelopeOverhead,
          stamp: eventBroker.currentStamp(conversationId),
        },
      );
    },
    'content.read': async (params) => {
      const obj = requiredParamsObject(params, 'content.read');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'content.read');
      const ref = requireNonEmptyString(obj, 'ref', 'content.read');
      const offset = requireNonNegativeInteger(obj, 'offset', 'content.read');
      const limit = optionalPositiveInteger(obj, 'limit', 'content.read');
      return await deps.engine.readContent({
        conversationId,
        ref,
        offset,
        ...(limit !== undefined ? { limit } : {}),
      });
    },
    'conversations.send': async (params) => {
      const obj = requiredParamsObject(params, 'conversations.send');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'conversations.send');
      const content = requireNonEmptyString(obj, 'content', 'conversations.send');
      const providerId = optionalNonEmptyString(obj, 'providerId', 'conversations.send');
      const modelId = optionalNonEmptyString(obj, 'modelId', 'conversations.send');
      const requestId = optionalNonEmptyString(obj, 'requestId', 'conversations.send');
      const contextRevision = optionalNonEmptyString(
        obj,
        'contextRevision',
        'conversations.send',
      );
      const draftRevision = optionalNonEmptyString(
        obj,
        'draftRevision',
        'conversations.send',
      );
      let skill: { id: string; digest: string } | undefined;
      if (obj.skill !== undefined) {
        if (!isPlainObject(obj.skill)) {
          throw new InvalidRpcParamsError('conversations.send "skill" must be an object');
        }
        skill = {
          id: requireNonEmptyString(obj.skill, 'id', 'conversations.send.skill'),
          digest: requireNonEmptyString(obj.skill, 'digest', 'conversations.send.skill'),
        };
      }
      return await deps.engine.admitSend({
        conversationId,
        content,
        ...(providerId !== undefined ? { providerId } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(contextRevision !== undefined ? { contextRevision } : {}),
        ...(draftRevision !== undefined ? { draftRevision } : {}),
        ...(skill !== undefined ? { skill } : {}),
      });
    },
    'submissions.lookup': async (params) => {
      const obj = requiredParamsObject(params, 'submissions.lookup');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'submissions.lookup');
      const requestId = requireNonEmptyString(obj, 'requestId', 'submissions.lookup');
      return await deps.engine.lookupSubmission(conversationId, requestId);
    },
    'conversations.cancel': async (params) => {
      const obj = requiredParamsObject(params, 'conversations.cancel');
      const conversationId = requireNonEmptyString(
        obj,
        'conversationId',
        'conversations.cancel',
      );
      return await deps.engine.cancelRun(conversationId);
    },
    'plans.decide': async (params) => {
      const obj = requiredParamsObject(params, 'plans.decide');
      const planId = requireNonEmptyString(obj, 'planId', 'plans.decide');
      const decisionRaw = requireNonEmptyString(obj, 'decision', 'plans.decide');
      if (!ALLOWED_PLAN_DECISIONS.has(decisionRaw as PlanDecision)) {
        throw new InvalidRpcParamsError('plans.decide "decision" must be "proceed" or "skip"');
      }
      const elevationModeRaw = optionalNonEmptyString(obj, 'elevationMode', 'plans.decide');
      if (
        elevationModeRaw !== undefined &&
        !ALLOWED_ELEVATION_MODES.has(elevationModeRaw as ElevationMode)
      ) {
        throw new InvalidRpcParamsError(
          'plans.decide "elevationMode" must be "pkexec", "tty_sudo", or "none"',
        );
      }
      const expectedRevision = optionalNonEmptyString(
        obj,
        'expectedRevision',
        'plans.decide',
      );
      return await deps.engine.decidePlan(planId, decisionRaw as PlanDecision, {
        ...(elevationModeRaw !== undefined
          ? { elevationMode: elevationModeRaw as ElevationMode }
          : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      });
    },
    'plans.notifyElevationStarted': async (params) => {
      const obj = requiredParamsObject(params, 'plans.notifyElevationStarted');
      const planId = requireNonEmptyString(obj, 'planId', 'plans.notifyElevationStarted');
      const pid = optionalPositiveInteger(obj, 'pid', 'plans.notifyElevationStarted');
      await deps.engine.notifyClientElevationStarted(planId, pid);
      return { ok: true };
    },
    'plans.list': async (params) => {
      const obj = optionalParamsObject(params, 'plans.list');
      const conversationId = optionalNonEmptyString(obj, 'conversationId', 'plans.list');
      return await deps.engine.listPlans(conversationId);
    },
    'tasks.list': async (params) => {
      optionalParamsObject(params, 'tasks.list');
      return await deps.engine.listActiveTasks();
    },
    'tasks.page': async (params, _sensitive, _conn, requestId) => {
      const obj = optionalParamsObject(params, 'tasks.page');
      const filterRaw = optionalNonEmptyString(obj, 'filter', 'tasks.page');
      if (filterRaw !== undefined && !ALLOWED_TASK_FILTERS.has(filterRaw as TaskPageFilter)) {
        throw new InvalidRpcParamsError(`tasks.page invalid "filter": ${filterRaw}`);
      }
      const cursor = optionalNonEmptyString(obj, 'cursor', 'tasks.page');
      const limit = optionalPositiveInteger(obj, 'limit', 'tasks.page');
      const envelopeOverhead =
        Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: {} }), 'utf8') +
        16;
      return await deps.engine.pageTasks(
        {
          ...(filterRaw !== undefined ? { filter: filterRaw as TaskPageFilter } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        {
          envelopeBudgetBytes: MAX_PAGE_ENVELOPE_BYTES - envelopeOverhead,
          stamp: eventBroker.currentStamp(),
        },
      );
    },
    'tasks.acknowledge': async (params) => {
      const obj = requiredParamsObject(params, 'tasks.acknowledge');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'tasks.acknowledge');
      const submissionId = requireNonEmptyString(obj, 'submissionId', 'tasks.acknowledge');
      const expectedRevision = requireNonEmptyString(
        obj,
        'expectedRevision',
        'tasks.acknowledge',
      );
      return await deps.engine.acknowledgeTask({
        conversationId,
        submissionId,
        expectedRevision,
      });
    },
    'exports.page': async (params) => {
      const obj = requiredParamsObject(params, 'exports.page');
      for (const key of Object.keys(obj)) {
        if (!ALLOWED_EXPORTS_PAGE_KEYS.has(key)) {
          throw new InvalidRpcParamsError(
            `exports.page does not accept parameter "${key}" (exports never write to server paths)`,
          );
        }
      }
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'exports.page');
      const format = requireNonEmptyString(obj, 'format', 'exports.page');
      if (!ALLOWED_EXPORT_FORMATS.has(format)) {
        throw new InvalidRpcParamsError('exports.page "format" must be "markdown" or "json"');
      }
      if (typeof obj.includeTools !== 'boolean') {
        throw new InvalidRpcParamsError('exports.page "includeTools" must be a boolean');
      }
      const cursor = optionalString(obj, 'cursor', 'exports.page');
      if (cursor !== undefined && cursor.trim().length === 0) {
        throw new InvalidRpcParamsError('exports.page "cursor" must be non-empty when provided');
      }
      return await deps.engine.exportConversationPage({
        conversationId,
        format: format as 'markdown' | 'json',
        includeTools: obj.includeTools,
        ...(cursor !== undefined ? { cursor } : {}),
      });
    },
    'skills.list': async (params) => {
      const obj = optionalParamsObject(params, 'skills.list');
      const cursor = optionalNonEmptyString(obj, 'cursor', 'skills.list');
      const limit = optionalPositiveInteger(obj, 'limit', 'skills.list');
      const includeInvalid = optionalBoolean(obj, 'includeInvalid', 'skills.list');
      return await deps.engine.listSkills({
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(includeInvalid !== undefined ? { includeInvalid } : {}),
      });
    },
    'skills.show': async (params) => {
      const obj = requiredParamsObject(params, 'skills.show');
      const id = requireNonEmptyString(obj, 'id', 'skills.show');
      return await deps.engine.showSkill(id);
    },
    'skills.validate': async (params) => {
      const obj = optionalParamsObject(params, 'skills.validate');
      const id = optionalNonEmptyString(obj, 'id', 'skills.validate');
      return await deps.engine.validateSkills(id);
    },
    'skills.setEnabled': async (params) => {
      const obj = requiredParamsObject(params, 'skills.setEnabled');
      const refRaw = obj.ref;
      if (!isPlainObject(refRaw)) {
        throw new InvalidRpcParamsError('skills.setEnabled requires object "ref"');
      }
      const id = requireNonEmptyString(refRaw, 'id', 'skills.setEnabled.ref');
      const digest = requireNonEmptyString(refRaw, 'digest', 'skills.setEnabled.ref');
      const enabled = obj.enabled;
      if (typeof enabled !== 'boolean') {
        throw new InvalidRpcParamsError('skills.setEnabled requires boolean "enabled"');
      }
      const expectedRevision = requireNonEmptyString(
        obj,
        'expectedRevision',
        'skills.setEnabled',
      );
      return await deps.engine.setSkillEnabled({
        ref: { id, digest },
        enabled,
        expectedRevision,
      });
    },
    'skills.addRoot': async (params) => {
      const obj = requiredParamsObject(params, 'skills.addRoot');
      const rootPath = requireNonEmptyString(obj, 'path', 'skills.addRoot');
      return await deps.engine.addSkillRoot(rootPath);
    },
    'skills.offers': async (params) => {
      optionalParamsObject(params, 'skills.offers');
      return await deps.engine.listSkillOffers();
    },
    'skills.dismiss': async (params) => {
      const obj = requiredParamsObject(params, 'skills.dismiss');
      const submissionId = requireNonEmptyString(obj, 'submissionId', 'skills.dismiss');
      return await deps.engine.dismissSkillOffer(submissionId);
    },
    'skills.setSuggestions': async (params) => {
      const obj = requiredParamsObject(params, 'skills.setSuggestions');
      const enabled = obj.enabled;
      if (typeof enabled !== 'boolean') {
        throw new InvalidRpcParamsError('skills.setSuggestions requires boolean "enabled"');
      }
      return await deps.engine.setSkillSuggestionsEnabled(enabled);
    },
    'skills.draft': async (params, sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'skills.draft');
      const submissionId = requireNonEmptyString(obj, 'submissionId', 'skills.draft');
      const contextRevision = requireNonEmptyString(obj, 'contextRevision', 'skills.draft');
      const rawIds = obj.evidenceIds;
      if (
        !Array.isArray(rawIds) ||
        rawIds.some((item) => typeof item !== 'string' || item.trim().length === 0)
      ) {
        throw new InvalidRpcParamsError(
          'skills.draft requires "evidenceIds" as an array of non-empty strings',
        );
      }
      const consent = optionalBoolean(obj, 'consent', 'skills.draft');
      const reviewId = consent ? requireNonEmptyString(obj, 'reviewId', 'skills.draft') : undefined;
      if (reviewId) sensitiveInputs.push(reviewId);
      return await deps.engine.draftSkill(conn.connectionId, {
        ...(reviewId ? { reviewId } : {}),
        submissionId,
        evidenceIds: [...rawIds],
        contextRevision,
        ...(consent !== undefined ? { consent } : {}),
      });
    },
    'skills.previewSave': async (params, sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'skills.previewSave');
      const reviewId = requireNonEmptyString(obj, 'reviewId', 'skills.previewSave');
      const text = requireString(obj, 'text', 'skills.previewSave');
      sensitiveInputs.push(reviewId);
      return await deps.engine.previewSkillSave(conn.connectionId, { reviewId, text });
    },
    'skills.save': async (params, sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'skills.save');
      const reviewId = requireNonEmptyString(obj, 'reviewId', 'skills.save');
      const expectedDigest = requireNonEmptyString(obj, 'expectedDigest', 'skills.save');
      const text = requireString(obj, 'text', 'skills.save');
      const enable = obj.enable;
      if (typeof enable !== 'boolean') {
        throw new InvalidRpcParamsError('skills.save requires boolean "enable"');
      }
      sensitiveInputs.push(reviewId);
      return await deps.engine.saveSkill(conn.connectionId, {
        reviewId,
        expectedDigest,
        text,
        enable,
      });
    },
    'skills.discard': async (params, sensitiveInputs, conn) => {
      const obj = requiredParamsObject(params, 'skills.discard');
      const reviewId = requireNonEmptyString(obj, 'reviewId', 'skills.discard');
      sensitiveInputs.push(reviewId);
      return deps.engine.discardSkillDraft(conn.connectionId, reviewId);
    },
    'skills.confirmSuccess': async (params) => {
      const obj = requiredParamsObject(params, 'skills.confirmSuccess');
      const conversationId = requireNonEmptyString(obj, 'conversationId', 'skills.confirmSuccess');
      const submissionId = requireNonEmptyString(obj, 'submissionId', 'skills.confirmSuccess');
      return await deps.engine.confirmSkillSuccess({ conversationId, submissionId });
    },
    'schedules.propose': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.propose');
      const id = optionalNonEmptyString(obj, 'id', 'schedules.propose');
      const expectedRevision = optionalNonEmptyString(
        obj,
        'expectedRevision',
        'schedules.propose',
      );
      if (!isPlainObject(obj.definition)) {
        throw new InvalidRpcParamsError('schedules.propose requires object "definition"');
      }
      const def = obj.definition as unknown as SchedulesProposeParams['definition'];
      return await deps.engine.proposeSchedule({
        ...(id !== undefined ? { id } : {}),
        definition: def,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      });
    },
    'schedules.prepare': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.prepare');
      const id = requireNonEmptyString(obj, 'id', 'schedules.prepare');
      const installationId = optionalNonEmptyString(obj, 'installationId', 'schedules.prepare');
      const launcherPath = optionalNonEmptyString(obj, 'launcherPath', 'schedules.prepare');
      return await deps.engine.prepareSchedule({
        id,
        ...(installationId !== undefined ? { installationId } : {}),
        ...(launcherPath !== undefined ? { launcherPath } : {}),
      });
    },
    'schedules.arm': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.arm');
      if (!isPlainObject(obj.binding)) {
        throw new InvalidRpcParamsError('schedules.arm requires object "binding"');
      }
      const b = obj.binding;
      const bindingId = requireNonEmptyString(b, 'id', 'schedules.arm');
      const scheduleId = requireNonEmptyString(b, 'scheduleId', 'schedules.arm');
      const bindingRevision = requireNonEmptyString(b, 'revision', 'schedules.arm');
      const installationId = requireNonEmptyString(b, 'installationId', 'schedules.arm');
      const bindingLauncher = optionalNonEmptyString(b, 'launcherPath', 'schedules.arm');
      const revision = requireNonEmptyString(obj, 'revision', 'schedules.arm');
      const cronTableText = optionalString(obj, 'cronTableText', 'schedules.arm');
      const launcherPath = optionalNonEmptyString(obj, 'launcherPath', 'schedules.arm');
      const armParams: SchedulesArmParams = {
        binding: {
          id: bindingId,
          scheduleId,
          revision: bindingRevision,
          installationId,
          ...(bindingLauncher !== undefined ? { launcherPath: bindingLauncher } : {}),
        },
        revision,
        ...(cronTableText !== undefined ? { cronTableText } : {}),
        ...(launcherPath !== undefined ? { launcherPath } : {}),
      };
      return await deps.engine.armSchedule(armParams);
    },
    'schedules.trigger': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.trigger');
      const bindingId = requireNonEmptyString(obj, 'bindingId', 'schedules.trigger');
      return await deps.engine.triggerSchedule(bindingId);
    },
    'schedules.list': async (params) => {
      optionalParamsObject(params, 'schedules.list');
      return deps.engine.listSchedules();
    },
    'schedules.show': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.show');
      const id = requireNonEmptyString(obj, 'id', 'schedules.show');
      return deps.engine.showSchedule(id);
    },
    'schedules.pause': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.pause');
      const id = requireNonEmptyString(obj, 'id', 'schedules.pause');
      const expectedRevision = requireNonEmptyString(obj, 'expectedRevision', 'schedules.pause');
      return deps.engine.pauseSchedule({ id, expectedRevision });
    },
    'schedules.remove': async (params) => {
      const obj = requiredParamsObject(params, 'schedules.remove');
      const id = requireNonEmptyString(obj, 'id', 'schedules.remove');
      const expectedRevision = requireNonEmptyString(obj, 'expectedRevision', 'schedules.remove');
      return deps.engine.removeSchedule({ id, expectedRevision });
    },
  };

  const methodHandlers = new Map<string, RpcMethodHandler>(Object.entries(handlers));

  return {
    attachConnection(conn: RpcClientConnection): RpcConnectionHandler {
      let disposed = false;
      let unsubscribeEvents: (() => void) | undefined;

      const sendSafely = (message: JsonRpcResponse | JsonRpcNotification): void => {
        if (disposed) {
          return;
        }
        conn.send(message);
      };

      const connContext: ConnectionContext = {
        connectionId: crypto.randomUUID(),
        sendEvent(event: ConnectionEvent): void {
          sendSafely({
            jsonrpc: '2.0',
            method: 'event',
            params: event,
          });
        },
        oauthSessions: new Set<string>(),
      };

      return {
        handleDecodeError(err: Error): void {
          if (err instanceof FrameTooLargeError) {
            sendSafely({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: JSON_RPC_INVALID_REQUEST,
                message: err.message,
                data: { code: err.code },
              },
            });
            return;
          }

          sendSafely({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: JSON_RPC_PARSE_ERROR,
              message: 'Parse error: invalid JSON frame',
              data: { code: 'PARSE_ERROR' },
            },
          });
        },

        handleMessage(rawMessage: unknown): void {
          if (disposed) {
            return;
          }

          if (!isPlainObject(rawMessage)) {
            sendSafely({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: JSON_RPC_INVALID_REQUEST,
                message: 'Invalid Request: expected JSON object',
              },
            });
            return;
          }

          const rawId = rawMessage.id;
          const responseId = isValidRequestId(rawId) ? rawId : null;

          if (
            rawMessage.jsonrpc !== '2.0' ||
            typeof rawMessage.method !== 'string' ||
            rawMessage.method.trim().length === 0 ||
            !isValidRequestId(rawId)
          ) {
            sendSafely({
              jsonrpc: '2.0',
              id: responseId,
              error: {
                code: JSON_RPC_INVALID_REQUEST,
                message: 'Invalid Request: expected jsonrpc "2.0", finite id, and method',
              },
            });
            return;
          }

          const req = rawMessage as unknown as JsonRpcRequest;

          // Attach event subscriptions synchronously before sending response or dispatching
          // subsequent pipelined requests on the same socket.
          if (req.method === 'events.subscribe') {
            try {
              const obj = optionalParamsObject(req.params, 'events.subscribe');
              const filterConvId = optionalNonEmptyString(
                obj,
                'conversationId',
                'events.subscribe',
              );
              const since = parseOptionalStamp(obj, 'since', 'events.subscribe');

              unsubscribeEvents?.();
              const bufferedDuringSubscribe: TildeEvent[] = [];
              let responseSent = false;

              const sub = eventBroker.subscribe({
                ...(filterConvId !== undefined ? { conversationId: filterConvId } : {}),
                ...(since !== undefined ? { since } : {}),
                onEvent: (event) => {
                  if (disposed) {
                    return;
                  }
                  if (filterConvId !== undefined && !eventMatchesConversation(event, filterConvId)) {
                    return;
                  }
                  if (!responseSent) {
                    bufferedDuringSubscribe.push(event);
                    return;
                  }
                  sendSafely({
                    jsonrpc: '2.0',
                    method: 'event',
                    params: event,
                  });
                },
              });
              unsubscribeEvents = sub.unsubscribe;

              sendSafely({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  ok: true,
                  subscribed: true,
                  stamp: sub.stamp,
                  ...(sub.resyncRequired ? { resyncRequired: true } : {}),
                  ...(sub.resyncReason ? { resyncReason: sub.resyncReason } : {}),
                },
              });
              responseSent = true;
              for (const queuedEvent of bufferedDuringSubscribe) {
                sendSafely({
                  jsonrpc: '2.0',
                  method: 'event',
                  params: queuedEvent,
                });
              }
            } catch (err) {
              sendSafely(buildErrorResponse(req.id, err));
            }
            return;
          }

          const handler = methodHandlers.get(req.method);
          if (!handler) {
            sendSafely({
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: JSON_RPC_METHOD_NOT_FOUND,
                message: `Method not found: ${req.method}`,
              },
            });
            return;
          }

          const sensitiveInputs: string[] = [];
          void handler(req.params, sensitiveInputs, connContext, req.id).then(
            (result) => {
              const response: JsonRpcResponse = {
                jsonrpc: '2.0',
                id: req.id,
                result,
              };
              const serializedBytes = Buffer.byteLength(JSON.stringify(response), 'utf8') + 1;
              if (
                LEGACY_UNBOUNDED_METHODS.has(req.method) &&
                serializedBytes > DEFAULT_MAX_LINE_BYTES
              ) {
                sendSafely({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: {
                    code: JSON_RPC_SERVER_ERROR,
                    message: `Response for ${req.method} exceeds the 16 MiB transport limit; upgrade to paged methods (messages.page, plans.page, content.read)`,
                    data: { code: 'UPGRADE_REQUIRED' },
                  },
                });
                return;
              }
              sendSafely(response);
            },
            (err) => {
              sendSafely(buildErrorResponse(req.id, err, sensitiveInputs));
            },
          );
        },

        dispose(): void {
          disposed = true;
          disposedConnections.add(connContext);
          modelReviews.destroyForConnection(connContext.connectionId);
          deps.engine.disposeSkillDraftConnection?.(connContext.connectionId);
          unsubscribeEvents?.();
          unsubscribeEvents = undefined;
          const pendingOAuthIds = Array.from(connContext.oauthSessions);
          connContext.oauthSessions.clear();
          for (const sessionId of pendingOAuthIds) {
            oauthSessionSecrets.delete(sessionId);
            deps.auth.cancelOAuthLogin?.(sessionId);
          }
        },
      };
    },
    dispose(): void {
      unsubEngine();
    },
  };
}
