import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createModels,
  createProvider,
  type AuthContext,
  type AuthEvent,
  type AuthInteraction,
  type AuthPrompt,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type Models,
  type Provider,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { ensurePrivateDir, UnsafePrivateDirError } from '@tilde/protocol';
import type {
  CustomProviderConfig,
  PiAuthStatus,
  ProviderAuthStatus,
  ProviderCheck,
  RuntimePaths,
} from '@tilde/protocol';
import type { ConfigStore } from './config.js';
import { isPlainObject, writePrivateFileAtomically } from './private-file.js';

const FORBIDDEN_PROVIDER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MIN_REDACT_SECRET_LENGTH = 6;

export class InvalidAuthFileError extends Error {
  readonly code = 'INVALID_AUTH_FILE';

  constructor(authPath: string) {
    super(`INVALID_AUTH_FILE: invalid auth.json at ${authPath}`);
    this.name = 'InvalidAuthFileError';
  }
}

export type PiAuthDetection = PiAuthStatus;

export interface OAuthLoginSession {
  sessionId: string;
  authUrl?: string;
  deviceCode?: string;
  instructions: string;
  acceptsManualCode: boolean;
  completion: Promise<void>;
}

export interface AuthManagerOptions {
  paths: RuntimePaths;
  config: ConfigStore;
  env?: NodeJS.ProcessEnv;
  metadataFetch?: typeof fetch;
  authContext?: AuthContext;
  providersFactory?: () => Provider[];
  deviceId?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces known secret tokens (non-whitespace length >= 6) with `[REDACTED]`.
 */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  if (!text) {
    return text;
  }

  const unique = new Set<string>();
  for (const secret of secrets) {
    if (
      typeof secret === 'string' &&
      secret.length >= MIN_REDACT_SECRET_LENGTH &&
      secret.trim().length >= MIN_REDACT_SECRET_LENGTH
    ) {
      unique.add(secret);
    }
  }

  if (unique.size === 0) {
    return text;
  }

  const ordered = Array.from(unique).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(ordered.map(escapeRegExp).join('|'), 'g');
  return text.replace(pattern, () => '[REDACTED]');
}

const SECRET_DETECTION_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'API key', pattern: /\bsk-[A-Za-z0-9_-]{12,}\b/g },
  { label: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { label: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g },
  { label: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'Bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi },
  { label: 'Private key block', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { label: 'URL credentials', pattern: /\bhttps?:\/\/[^\s/@:'"]+:[^\s/@'"]+@[^\s'"]+/gi },
  {
    label: 'Credential assignment',
    pattern: /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9._~/+=-]{8,}['"]?/gi,
  },
];

/**
 * Scans text for embedded API keys, bearer tokens, private keys, and credential assignments.
 * Returns human-readable category labels (never echoing the detected secret value).
 */
export function detectSecretPatterns(text: string): string[] {
  if (!text) {
    return [];
  }
  const found: string[] = [];
  for (const rule of SECRET_DETECTION_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      found.push(rule.label);
    }
  }
  return found;
}

function expandHomePath(filePath: string, homeDir: string): string {
  if (filePath === '~') {
    return homeDir;
  }
  if (filePath.startsWith('~/')) {
    return path.join(homeDir, filePath.slice(2));
  }
  return path.resolve(filePath);
}

function createEnvAuthContext(env: NodeJS.ProcessEnv, homeDir: string): AuthContext {
  return {
    env: async (name: string) => {
      const value = env[name];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    },
    fileExists: async (targetPath: string) => {
      const resolved = expandHomePath(targetPath, homeDir);
      try {
        await fs.access(resolved);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function isStoredCredential(value: unknown): value is Credential {
  if (!isPlainObject(value)) {
    return false;
  }
  if (value.type === 'api_key') {
    return value.key === undefined || typeof value.key === 'string';
  }
  if (value.type === 'oauth') {
    return (
      typeof value.access === 'string' &&
      typeof value.refresh === 'string' &&
      typeof value.expires === 'number'
    );
  }
  return false;
}

function assertValidProviderId(providerId: string): void {
  const trimmed = providerId.trim();
  if (trimmed.length === 0 || trimmed !== providerId || FORBIDDEN_PROVIDER_KEYS.has(providerId)) {
    throw new RangeError(`Invalid providerId: ${JSON.stringify(providerId)}`);
  }
}

function createCustomProvider(custom: CustomProviderConfig): Provider {
  const apiId = custom.api ?? 'openai-completions';
  const api = apiId === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi();

  const uniqueModels = Array.from(new Set(custom.models));
  const models: Model<'openai-completions' | 'openai-responses'>[] = uniqueModels.map((modelId) => ({
    id: modelId,
    name: modelId,
    api: apiId,
    provider: custom.id,
    baseUrl: custom.baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_768,
  }));

  return createProvider({
    id: custom.id,
    name: custom.name,
    baseUrl: custom.baseUrl,
    auth: {
      apiKey: {
        name: custom.name,
        resolve: async ({ credential, signal }) => {
          signal.throwIfAborted();
          if (credential?.key) {
            return {
              auth: { apiKey: credential.key },
              env: credential.env,
              source: 'stored credential',
            };
          }
          if (custom.keyless) {
            return {
              auth: { apiKey: 'unused' },
              source: 'keyless',
            };
          }
          return undefined;
        },
      },
    },
    models,
    api,
  });
}

async function readAuthMapStrict(
  authPath: string,
): Promise<{ exists: boolean; data: Record<string, unknown> }> {
  let raw: string;
  try {
    raw = await fs.readFile(authPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, data: {} };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidAuthFileError(authPath);
  }

  if (!isPlainObject(parsed)) {
    throw new InvalidAuthFileError(authPath);
  }

  return { exists: true, data: parsed };
}

async function readAuthMapTolerant(authPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const { exists, data } = await readAuthMapStrict(authPath);
    return exists ? data : {};
  } catch {
    return undefined;
  }
}

interface ActiveOAuthSession {
  controller: AbortController;
  submitCode?: (code: string) => void;
  pendingCode?: string;
}

/**
 * Pi-compatible multi-provider auth manager backed by `~/.pi/agent/auth.json` (or configured `authFile`).
 */
export class AuthManager {
  private readonly metadataFetch: typeof fetch;
  private readonly paths: RuntimePaths;
  private readonly config: ConfigStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly authContext: AuthContext;
  private readonly homeDir: string;
  private readonly providersFactory: () => Provider[];
  private readonly deviceId: string;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private readonly activeOAuthSessions = new Map<string, ActiveOAuthSession>();
  private readonly changeListeners = new Set<(providerId: string) => void>();

  onChange(listener: (providerId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(providerId: string): void {
    for (const listener of this.changeListeners) {
      try {
        listener(providerId);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  constructor(options: AuthManagerOptions) {
    this.metadataFetch = options.metadataFetch ?? fetch;
    this.paths = options.paths;
    this.config = options.config;
    const env = options.env ?? process.env;
    this.homeDir = env.HOME && path.isAbsolute(env.HOME) ? path.normalize(env.HOME) : os.homedir();
    this.env = env;
    this.authContext = options.authContext ?? createEnvAuthContext(env, this.homeDir);
    this.providersFactory = options.providersFactory ?? builtinProviders;
    this.deviceId = options.deviceId ?? crypto.randomUUID();
  }

  private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.catch(() => undefined);
    return run;
  }

  private async resolveAuthPath(): Promise<string> {
    const cfg = await this.config.load();
    if (cfg.authFile && cfg.authFile.trim().length > 0) {
      return expandHomePath(cfg.authFile.trim(), this.homeDir);
    }
    return this.paths.defaultPiAuthPath;
  }

  private createCredentialStore(): CredentialStore {
    return {
      read: async (providerId, options) => {
        options?.signal?.throwIfAborted();
        const authPath = await this.resolveAuthPath();
        const { data } = await readAuthMapStrict(authPath);
        const entry = Object.hasOwn(data, providerId) ? data[providerId] : undefined;
        return isStoredCredential(entry) ? structuredClone(entry) : undefined;
      },
      list: async (options): Promise<readonly CredentialInfo[]> => {
        options?.signal?.throwIfAborted();
        const authPath = await this.resolveAuthPath();
        const { data } = await readAuthMapStrict(authPath);
        const entries: CredentialInfo[] = [];
        for (const [providerId, entry] of Object.entries(data)) {
          if (isStoredCredential(entry)) {
            entries.push({ providerId, type: entry.type });
          }
        }
        return entries;
      },
      modify: (providerId, fn, options) => {
        return this.enqueueMutation(async () => {
          options?.signal?.throwIfAborted();
          assertValidProviderId(providerId);
          const authPath = await this.resolveAuthPath();
          const { data } = await readAuthMapStrict(authPath);
          const currentRaw = Object.hasOwn(data, providerId) ? data[providerId] : undefined;
          const current = isStoredCredential(currentRaw) ? structuredClone(currentRaw) : undefined;
          const next = await fn(current);
          options?.signal?.throwIfAborted();
          if (next !== undefined) {
            const updated: Record<string, unknown> = { ...data, [providerId]: next };
            await writePrivateFileAtomically(authPath, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
            this.notifyChange(providerId);
            return structuredClone(next);
          }
          return current;
        });
      },
      delete: (providerId, options) => {
        return this.enqueueMutation(async () => {
          options?.signal?.throwIfAborted();
          assertValidProviderId(providerId);
          const authPath = await this.resolveAuthPath();
          const { exists, data } = await readAuthMapStrict(authPath);
          if (!exists || !Object.hasOwn(data, providerId)) {
            return;
          }
          const updated: Record<string, unknown> = { ...data };
          delete updated[providerId];
          await writePrivateFileAtomically(authPath, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
          this.notifyChange(providerId);
        });
      },
    };
  }

  /**
   * Read-only credential store for unattended report execution.
   * Forbids any credential writes, refreshes, or deletions.
   */
  createReadOnlyCredentialStore(): CredentialStore {
    return {
      read: async (providerId, options) => {
        options?.signal?.throwIfAborted();
        const authPath = await this.resolveAuthPath();
        const { data } = await readAuthMapStrict(authPath);
        const entry = Object.hasOwn(data, providerId) ? data[providerId] : undefined;
        return isStoredCredential(entry) ? structuredClone(entry) : undefined;
      },
      list: async (options): Promise<readonly CredentialInfo[]> => {
        options?.signal?.throwIfAborted();
        const authPath = await this.resolveAuthPath();
        const { data } = await readAuthMapStrict(authPath);
        const entries: CredentialInfo[] = [];
        for (const [providerId, entry] of Object.entries(data)) {
          if (isStoredCredential(entry)) {
            entries.push({ providerId, type: entry.type });
          }
        }
        return entries;
      },
      modify: async () => {
        throw new Error(
          'UNATTENDED_AUTH_WRITE_FORBIDDEN: Credential writes and OAuth refreshes are forbidden during unattended report execution',
        );
      },
      delete: async () => {
        throw new Error(
          'UNATTENDED_AUTH_WRITE_FORBIDDEN: Credential deletes are forbidden during unattended report execution',
        );
      },
    };
  }

  private async resolveProviderDefinitions(): Promise<
    Array<{ provider: Provider; kind: 'builtin' | 'custom'; custom?: CustomProviderConfig }>
  > {
    const cfg = await this.config.load();
    const customById = new Map<string, CustomProviderConfig>();
    for (const custom of cfg.customProviders ?? []) {
      customById.set(custom.id, custom);
    }

    const result: Array<{
      provider: Provider;
      kind: 'builtin' | 'custom';
      custom?: CustomProviderConfig;
    }> = [];

    for (const provider of this.providersFactory()) {
      if (!customById.has(provider.id)) {
        result.push({ provider, kind: 'builtin' });
      }
    }
    for (const custom of customById.values()) {
      result.push({
        provider: createCustomProvider(custom),
        kind: 'custom',
        custom,
      });
    }
    return result;
  }

  async getProviderEndpointInfo(
    providerId: string,
    modelId?: string,
  ): Promise<
    | {
        providerId: string;
        name: string;
        kind: 'builtin' | 'custom';
        api: string;
        baseUrl: string;
        models: string[];
      }
    | undefined
  > {
    const defs = await this.resolveProviderDefinitions();
    const match = defs.find((d) => d.provider.id === providerId);
    if (!match) {
      return undefined;
    }
    const { provider, kind, custom } = match;
    const providerModels = provider.getModels();
    const matchedModel = modelId
      ? providerModels.find((m) => m.id === modelId)
      : providerModels[0];
    const api =
      (typeof matchedModel?.api === 'string' && matchedModel.api) ||
      custom?.api ||
      (providerModels[0] && typeof providerModels[0].api === 'string'
        ? providerModels[0].api
        : 'unknown');
    const baseUrl =
      (typeof matchedModel?.baseUrl === 'string' && matchedModel.baseUrl) ||
      custom?.baseUrl ||
      (typeof provider.baseUrl === 'string' ? provider.baseUrl : '');
    return {
      providerId: provider.id,
      name: custom?.name ?? provider.name ?? provider.id,
      kind,
      api,
      baseUrl,
      models: providerModels.map((m) => m.id),
    };
  }

  async detectPiAuth(): Promise<PiAuthDetection> {
    const authPath = await this.resolveAuthPath();
    try {
      const { exists, data } = await readAuthMapStrict(authPath);
      if (!exists) {
        return { found: false, path: authPath, providers: [] };
      }
      const providers = Object.entries(data)
        .filter(([, entry]) => isStoredCredential(entry))
        .map(([providerId]) => providerId);
      return { found: true, path: authPath, providers };
    } catch (err) {
      if (err instanceof InvalidAuthFileError) {
        return { found: false, path: authPath, providers: [], error: 'INVALID_AUTH_FILE' };
      }
      return {
        found: false,
        path: authPath,
        providers: [],
        error: (err as NodeJS.ErrnoException).code ?? 'UNREADABLE_AUTH_FILE',
      };
    }
  }

  async listProviders(): Promise<ProviderAuthStatus[]> {
    const cfg = await this.config.load();
    const authPath = await this.resolveAuthPath();
    const authMap = (await readAuthMapTolerant(authPath)) ?? {};
    const definitions = await this.resolveProviderDefinitions();

    const signal = new AbortController().signal;
    const statuses: ProviderAuthStatus[] = [];

    for (const { provider, kind, custom } of definitions) {
      const rawEntry = Object.hasOwn(authMap, provider.id) ? authMap[provider.id] : undefined;
      const stored = isStoredCredential(rawEntry) ? rawEntry : undefined;

      let configured = false;
      let authType: ProviderAuthStatus['authType'];

      try {
        if (kind === 'custom' && custom?.keyless) {
          configured = true;
          if (stored?.type === 'oauth' && provider.auth.oauth) {
            authType = 'oauth';
          } else if (stored?.type === 'api_key' && stored.key) {
            authType = 'api_key';
          } else {
            authType = 'none';
          }
        } else if (stored?.type === 'oauth') {
          if (provider.auth.oauth) {
            configured = true;
            authType = 'oauth';
          }
        } else if (stored?.type === 'api_key') {
          const apiKeyAuth = provider.auth.apiKey;
          if (apiKeyAuth) {
            const check = apiKeyAuth.check
              ? await apiKeyAuth.check({ ctx: this.authContext, credential: stored, signal })
              : await apiKeyAuth.resolve({ ctx: this.authContext, credential: stored, signal });
            if (check) {
              configured = true;
              authType = stored.key || stored.env ? 'api_key' : 'env';
            }
          }
        } else if (provider.auth.apiKey) {
          const apiKeyAuth = provider.auth.apiKey;
          const check = apiKeyAuth.check
            ? await apiKeyAuth.check({ ctx: this.authContext, credential: undefined, signal })
            : await apiKeyAuth.resolve({ ctx: this.authContext, credential: undefined, signal });
          if (check) {
            configured = true;
            authType = 'env';
          }
        }
      } catch {
        configured = false;
        authType = undefined;
      }

      const modelIds = provider.getModels().map((model) => model.id);
      const defaultModel =
        cfg.defaultProvider === provider.id && cfg.defaultModel ? cfg.defaultModel : undefined;

      statuses.push({
        providerId: provider.id,
        name: provider.name,
        kind,
        configured,
        ...(authType ? { authType } : {}),
        hasSavedCredential: Boolean(stored),
        supportsApiKey: Boolean(provider.auth.apiKey),
        supportsOAuth: Boolean(provider.auth.oauth),
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        models: modelIds,
        ...(defaultModel ? { defaultModel } : {}),
      });
    }

    return statuses;
  }

  async getKnownSecretValues(): Promise<string[]> {
    const secrets = new Set<string>();
    const authPath = await this.resolveAuthPath();
    try {
      const raw = await fs.readFile(authPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainObject(parsed)) {
        const collect = (val: unknown): void => {
          if (typeof val === 'string') {
            if (val.trim().length >= MIN_REDACT_SECRET_LENGTH) {
              secrets.add(val);
            }
          } else if (isPlainObject(val)) {
            for (const [k, v] of Object.entries(val)) {
              if (/key|token|secret|password|refresh|access/i.test(k)) {
                collect(v);
              } else if (isPlainObject(v)) {
                collect(v);
              }
            }
          }
        };
        collect(parsed);
      }
    } catch {
      // Auth file missing or unreadable.
    }
    for (const [key, value] of Object.entries(this.env)) {
      if (
        typeof value === 'string' &&
        value.trim().length >= MIN_REDACT_SECRET_LENGTH &&
        /(?:API_KEY|TOKEN|SECRET|PASSWORD)/i.test(key)
      ) {
        secrets.add(value);
      }
    }
    return [...secrets];
  }

  async checkProvider(providerId: string): Promise<ProviderCheck> {
    if (providerId !== 'openai') return { status: 'unverified' };
    try {
      const entry = (await this.resolveProviderDefinitions()).find(item => item.provider.id === providerId);
      const base = 'https://api.openai.com/v1';
      if (entry?.kind !== 'builtin' || entry.provider.baseUrl !== base || !entry.provider.auth.apiKey) {
        return { status: 'unverified' };
      }
      const signal = AbortSignal.timeout(6000);
      const credential = await this.createCredentialStore().read(providerId, { signal });
      if (credential?.type === 'oauth') return { status: 'unverified' };
      const resolved = await entry.provider.auth.apiKey.resolve({ credential, ctx: this.authContext, signal });
      const key = resolved?.auth.apiKey;
      if (!key) return { status: 'failed' };
      const response = await this.metadataFetch(base + '/models', {
        method: 'GET', signal, redirect: 'error', headers: { Authorization: 'Bearer ' + key },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: 'failed' };
      }
      const data: unknown = await response.json();
      return { status: isPlainObject(data) && data.object === 'list' && Array.isArray(data.data) ? 'verified' : 'failed' };
    } catch {
      return { status: 'failed' };
    }
  }

  async setApiKey(providerId: string, apiKey: string): Promise<void> {
    assertValidProviderId(providerId);
    if (apiKey.trim().length === 0) {
      throw new RangeError('API key must not be empty');
    }
    const store = this.createCredentialStore();
    await store.modify(providerId, async () => ({ type: 'api_key', key: apiKey }));
  }

  async removeCredential(providerId: string): Promise<void> {
    assertValidProviderId(providerId);
    const store = this.createCredentialStore();
    await store.delete(providerId);
  }

  async createModelsForProvider(providerId: string): Promise<Models> {
    assertValidProviderId(providerId);
    const definitions = await this.resolveProviderDefinitions();
    const match = definitions.find((entry) => entry.provider.id === providerId);
    if (!match) {
      throw new Error(`Unknown provider: ${providerId}`);
    }

    const models = createModels({
      credentials: this.createCredentialStore(),
      authContext: this.authContext,
    });
    models.setProvider(match.provider);
    return models;
  }

  /**
   * Creates a provider Models instance backed strictly by `createReadOnlyCredentialStore()`
   * for unattended report interpretation (zero auth prompts, zero credential writes).
   */
  async createReadOnlyModelsForProvider(providerId: string): Promise<Models> {
    assertValidProviderId(providerId);
    const definitions = await this.resolveProviderDefinitions();
    const match = definitions.find((entry) => entry.provider.id === providerId);
    if (!match) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    const models = createModels({
      credentials: this.createReadOnlyCredentialStore(),
      authContext: this.authContext,
    });
    models.setProvider(match.provider);
    return models;
  }

  async startOAuthLogin(providerId: string): Promise<OAuthLoginSession> {
    const models = await this.createModelsForProvider(providerId);
    const provider = models.getProvider(providerId);
    if (!provider?.auth.oauth) {
      throw new Error(`Provider "${providerId}" does not support OAuth login`);
    }

    // Check before the provider opens a listener or sends the user to a browser.
    // The atomic writer independently checks again when credentials arrive.
    const authPath = await this.resolveAuthPath();
    const directory = path.dirname(authPath);
    try {
      await ensurePrivateDir(directory);
    } catch (error) {
      if (!(error instanceof UnsafePrivateDirError) || error.reason !== 'permissions') throw error;
      const hint = authPath === this.paths.defaultPiAuthPath
        ? 'If this is your private Pi directory, run chmod 700 ~/.pi/agent on the Tilde host, then try again.'
        : 'Choose a private directory you own with mode 0700 for authFile, then try again.';
      error.message += `. ${hint}`;
      throw error;
    }

    const sessionId = crypto.randomUUID();
    const controller = new AbortController();
    const sessionState: ActiveOAuthSession = { controller };
    this.activeOAuthSessions.set(sessionId, sessionState);

    let authUrl: string | undefined;
    let deviceCode: string | undefined;
    let instructions = '';
    let settled = false;
    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;

    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const markReady = (): void => {
      if (!settled) {
        settled = true;
        resolveReady();
      }
    };

    const interaction: AuthInteraction = {
      signal: controller.signal,
      notify: (event: AuthEvent) => {
        if (event.type === 'auth_url') {
          authUrl = event.url;
          instructions =
            event.instructions ?? (instructions || 'Complete sign-in in your browser.');
          markReady();
          return;
        }
        if (event.type === 'device_code') {
          deviceCode = event.userCode;
          authUrl = event.verificationUri;
          instructions = `Open ${event.verificationUri} and enter code ${event.userCode}`;
          markReady();
          return;
        }
        if (!instructions && (event.type === 'info' || event.type === 'progress')) {
          instructions = event.message;
        }
      },
      prompt: (authPrompt: AuthPrompt): Promise<string> => {
        if (authPrompt.type === 'select') {
          return Promise.resolve(authPrompt.options[0]?.id ?? '');
        }
        if (authPrompt.type === 'text') {
          return Promise.resolve('');
        }
        if (authPrompt.type === 'manual_code') {
          if (!instructions && authPrompt.message) {
            instructions = authPrompt.message;
          }
          markReady();
          const combinedSignal = authPrompt.signal
            ? AbortSignal.any([controller.signal, authPrompt.signal])
            : controller.signal;

          if (combinedSignal.aborted) {
            return Promise.reject(new Error('Login cancelled'));
          }

          if (sessionState.pendingCode !== undefined) {
            const bufferedCode = sessionState.pendingCode;
            sessionState.pendingCode = undefined;
            return Promise.resolve(bufferedCode);
          }

          return new Promise<string>((resolve, reject) => {
            const onAbort = (): void => {
              sessionState.submitCode = undefined;
              reject(new Error('Login cancelled'));
            };

            combinedSignal.addEventListener('abort', onAbort, { once: true });
            sessionState.submitCode = (code: string): void => {
              combinedSignal.removeEventListener('abort', onAbort);
              sessionState.submitCode = undefined;
              resolve(code);
            };
          });
        }
        return Promise.reject(new Error(`Unsupported OAuth prompt type: ${authPrompt.type}`));
      },
    };

    const loginPromise = models
      .login(providerId, 'oauth', interaction, {
        getDeviceId: () => this.deviceId,
        agentName: 'Tilde',
      })
      .then(
        () => {
          this.activeOAuthSessions.delete(sessionId);
          markReady();
        },
        (err: unknown) => {
          this.activeOAuthSessions.delete(sessionId);
          if (!settled) {
            settled = true;
            rejectReady(err);
          }
          throw err;
        },
      );

    // Attach a no-op rejection observer so async failures before `session.completion`
    // is awaited (or when `readyPromise` rejects first) never trigger unhandledRejection.
    loginPromise.catch(() => undefined);

    await readyPromise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    const acceptsManualCode =
      sessionState.submitCode !== undefined || sessionState.pendingCode !== undefined;

    return {
      sessionId,
      ...(authUrl !== undefined ? { authUrl } : {}),
      ...(deviceCode !== undefined ? { deviceCode } : {}),
      instructions: instructions || 'Complete OAuth login to finish authentication.',
      acceptsManualCode,
      completion: loginPromise,
    };
  }

  submitOAuthCode(sessionId: string, code: string): boolean {
    const session = this.activeOAuthSessions.get(sessionId);
    if (!session) {
      return false;
    }
    if (session.submitCode) {
      session.submitCode(code);
      return true;
    }
    session.pendingCode = code;
    return true;
  }

  cancelOAuthLogin(sessionId: string): boolean {
    const session = this.activeOAuthSessions.get(sessionId);
    if (!session) {
      return false;
    }
    session.pendingCode = undefined;
    session.controller.abort(new Error('Login cancelled'));
    this.activeOAuthSessions.delete(sessionId);
    return true;
  }
}

export function createAuthManager(options: AuthManagerOptions): AuthManager {
  return new AuthManager(options);
}
