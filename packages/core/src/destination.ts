import crypto from 'node:crypto';
import type { Models } from '@earendil-works/pi-ai';
import type { Destination } from '@tilde/protocol';
import type { AuthManager } from './auth.js';
import type { ConfigStore } from './config.js';

export type DestinationUnavailableReason =
  | 'provider_missing'
  | 'provider_unconfigured'
  | 'model_unavailable'
  | 'endpoint_changed'
  | 'auth_expired';

export class DestinationUnavailableError extends Error {
  readonly code = 'DESTINATION_UNAVAILABLE';
  readonly reason: DestinationUnavailableReason;

  constructor(reason: DestinationUnavailableReason, message: string) {
    super(`DESTINATION_UNAVAILABLE: ${message}`);
    this.name = 'DestinationUnavailableError';
    this.reason = reason;
  }
}

export class ConfirmationRequiredError extends Error {
  readonly code = 'CONFIRMATION_REQUIRED';
  readonly currentRevision?: string;

  constructor(message: string, currentRevision?: string) {
    super(`CONFIRMATION_REQUIRED: ${message}`);
    this.name = 'ConfirmationRequiredError';
    if (currentRevision !== undefined) {
      this.currentRevision = currentRevision;
    }
  }
}

export class SwitchBlockedError extends Error {
  readonly code = 'SWITCH_BLOCKED';

  constructor(message: string) {
    super(`SWITCH_BLOCKED: ${message}`);
    this.name = 'SwitchBlockedError';
  }
}

export interface NormalizedEndpointParts {
  origin: string;
  basePath: string;
  isLocal: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Extracts non-secret normalized endpoint parts (scheme, host, port, base path).
 * Strips any credentials, query strings, and fragments.
 */
export function normalizeEndpointParts(baseUrl: string): NormalizedEndpointParts {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) {
    return { origin: '', basePath: '/', isLocal: false };
  }
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin.toLowerCase();
    const rawPath = parsed.pathname.replace(/\/+$/, '');
    const basePath = rawPath.length > 0 ? rawPath : '/';
    const hostname = parsed.hostname.toLowerCase();
    const isLocal = LOOPBACK_HOSTS.has(hostname) || hostname.startsWith('127.');
    return { origin, basePath, isLocal };
  } catch {
    // Strip any userinfo, query string, or fragment even from malformed URL strings.
    const noQuery = trimmed.split(/[?#]/, 1)[0] ?? '';
    const noUserinfo = noQuery.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, '$1');
    return { origin: noUserinfo.toLowerCase(), basePath: '/', isLocal: false };
  }
}

/**
 * Computes a stable, non-secret endpoint fingerprint covering effective API, origin, and base path.
 * Provider identity is carried separately on `Destination.providerId` so two providers sharing
 * an endpoint remain distinct while an endpoint URL/API change under one providerId changes the ID.
 */
export function computeEndpointId(params: { api: string; baseUrl: string }): string {
  const { origin, basePath } = normalizeEndpointParts(params.baseUrl);
  const digest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        api: params.api.trim().toLowerCase(),
        origin,
        basePath,
      }),
    )
    .digest('hex');
  return `ep:${digest.slice(0, 16)}`;
}

export function destinationsEqual(a: Destination, b: Destination): boolean {
  return (
    a.providerId === b.providerId &&
    a.modelId === b.modelId &&
    a.endpointId === b.endpointId
  );
}

export function needsSwitchReview(params: {
  from: Destination;
  to: Destination;
  destinationVerified: boolean;
  messageCount: number;
}): boolean {
  const { from, to, destinationVerified, messageCount } = params;
  // Prior routing unknown on a conversation with existing history always requires review.
  if (messageCount > 0 && (!destinationVerified || !from.providerId || !from.endpointId)) {
    return true;
  }
  if (from.providerId !== to.providerId) {
    return true;
  }
  if (from.endpointId !== to.endpointId) {
    return true;
  }
  return false;
}

export interface ResolveDestinationInput {
  providerId: string;
  modelId: string;
  config: ConfigStore;
  auth: AuthManager;
  modelsFactory?: (providerId: string) => Promise<Models>;
}

export interface ResolvedDestination extends Destination {
  api: string;
  baseUrl: string;
  displayName: string;
  isLocal: boolean;
}

/**
 * Resolves the exact provider, model, and effective endpoint fingerprint from live config/auth.
 * Never falls back implicitly to another provider or model.
 */
export async function resolveDestination(
  input: ResolveDestinationInput,
): Promise<ResolvedDestination> {
  const providerId = input.providerId.trim();
  const modelId = input.modelId.trim();

  if (providerId.length === 0) {
    throw new DestinationUnavailableError(
      'provider_missing',
      'No provider is selected for this conversation',
    );
  }
  if (modelId.length === 0) {
    throw new DestinationUnavailableError(
      'model_unavailable',
      `No model is selected for provider "${providerId}"`,
    );
  }

  const [cfg, providers, endpointInfo] = await Promise.all([
    input.config.load(),
    input.auth.listProviders(),
    input.auth.getProviderEndpointInfo(providerId, modelId),
  ]);

  const custom = (cfg.customProviders ?? []).find((c) => c.id === providerId);
  const authStatus = providers.find((p) => p.providerId === providerId);

  if (custom) {
    if (custom.models.length > 0 && !custom.models.includes(modelId)) {
      throw new DestinationUnavailableError(
        'model_unavailable',
        `Model "${modelId}" is not configured on provider "${providerId}"`,
      );
    }
    if (!custom.keyless && (!authStatus || !authStatus.configured)) {
      throw new DestinationUnavailableError(
        'provider_unconfigured',
        `Provider "${providerId}" requires credentials before use`,
      );
    }
    const api = custom.api ?? 'openai-completions';
    const baseUrl = custom.baseUrl;
    const parts = normalizeEndpointParts(baseUrl);
    return {
      providerId,
      modelId,
      endpointId: computeEndpointId({ api, baseUrl }),
      api,
      baseUrl,
      displayName: custom.name || providerId,
      isLocal: parts.isLocal,
    };
  }

  if (endpointInfo) {
    if (!authStatus || !authStatus.configured) {
      throw new DestinationUnavailableError(
        'provider_unconfigured',
        `Provider "${providerId}" is not configured or credentials have expired`,
      );
    }
    if (endpointInfo.models.length > 0 && !endpointInfo.models.includes(modelId)) {
      throw new DestinationUnavailableError(
        'model_unavailable',
        `Model "${modelId}" is unavailable on provider "${providerId}"`,
      );
    }
    const parts = normalizeEndpointParts(endpointInfo.baseUrl);
    return {
      providerId,
      modelId,
      endpointId: computeEndpointId({
        api: endpointInfo.api,
        baseUrl: endpointInfo.baseUrl,
      }),
      api: endpointInfo.api,
      baseUrl: endpointInfo.baseUrl,
      displayName: endpointInfo.name,
      isLocal: parts.isLocal,
    };
  }

  // Test/synthetic providers supplied exclusively via modelsFactory.
  if (input.modelsFactory) {
    const models = await input.modelsFactory(providerId);
    const provider = models.getProviders().find((p) => p.id === providerId);
    if (!provider) {
      throw new DestinationUnavailableError(
        'provider_missing',
        `Provider "${providerId}" is not available`,
      );
    }
    const providerModels = provider.getModels();
    const matched = providerModels.find((m) => m.id === modelId);
    if (providerModels.length > 0 && !matched) {
      throw new DestinationUnavailableError(
        'model_unavailable',
        `Model "${modelId}" is unavailable on provider "${providerId}"`,
      );
    }
    const api =
      (typeof matched?.api === 'string' && matched.api) ||
      (providerModels[0] && typeof providerModels[0].api === 'string'
        ? providerModels[0].api
        : 'synthetic');
    const baseUrl =
      (typeof matched?.baseUrl === 'string' && matched.baseUrl) ||
      (typeof provider.baseUrl === 'string' ? provider.baseUrl : `synthetic://${providerId}`);
    const parts = normalizeEndpointParts(baseUrl);
    return {
      providerId,
      modelId,
      endpointId: computeEndpointId({ api, baseUrl }),
      api,
      baseUrl,
      displayName: provider.name || providerId,
      isLocal: parts.isLocal,
    };
  }

  throw new DestinationUnavailableError(
    'provider_missing',
    `Provider "${providerId}" is not installed or configured`,
  );
}
