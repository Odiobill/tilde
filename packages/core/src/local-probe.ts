import type { LocalModelCandidate } from '@tilde/protocol';

export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 800;

export interface LocalProbeEndpoint {
  name: string;
  baseUrl: string;
}

export const DEFAULT_LOCAL_ENDPOINTS: readonly LocalProbeEndpoint[] = [
  { name: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { name: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1' },
];

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class NonLoopbackEndpointError extends Error {
  readonly code = 'NON_LOOPBACK_ENDPOINT';

  constructor(baseUrl: string) {
    super(`NON_LOOPBACK_ENDPOINT: endpoint must target a loopback host (127.0.0.1, localhost, [::1]): ${baseUrl}`);
    this.name = 'NonLoopbackEndpointError';
  }
}

function assertLoopbackEndpoint(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new NonLoopbackEndpointError(baseUrl);
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    !LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  ) {
    throw new NonLoopbackEndpointError(baseUrl);
  }

  return baseUrl.replace(/\/+$/, '');
}

function toProviderSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'local';
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  const record = payload as Record<string, unknown>;
  const rawList = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];

  const seen = new Set<string>();
  const ids: string[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const rawId = typeof entry.id === 'string' ? entry.id : typeof entry.name === 'string' ? entry.name : undefined;
    if (rawId && rawId.trim().length > 0 && !seen.has(rawId)) {
      seen.add(rawId);
      ids.push(rawId);
    }
  }

  return ids;
}

async function probeSingleEndpoint(
  endpoint: LocalProbeEndpoint,
  normalizedBaseUrl: string,
  timeoutMs: number,
): Promise<LocalModelCandidate[]> {
  const modelsUrl = normalizedBaseUrl.endsWith('/v1')
    ? `${normalizedBaseUrl}/models`
    : `${normalizedBaseUrl}/v1/models`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(modelsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }

    const payload = (await response.json()) as unknown;
    const modelIds = extractModelIds(payload);
    const providerId = toProviderSlug(endpoint.name);

    return modelIds.map((modelId) => ({
      name: endpoint.name,
      baseUrl: normalizedBaseUrl,
      modelId,
      providerId,
    }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes loopback OpenAI-compatible local model servers (`/v1/models`) concurrently
 * with strict loopback validation and bounded per-endpoint timeout.
 */
export async function probeLocalEndpoints(
  endpoints: readonly LocalProbeEndpoint[] = DEFAULT_LOCAL_ENDPOINTS,
  timeoutMs: number = DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
): Promise<LocalModelCandidate[]> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, got ${timeoutMs}`);
  }

  const validated = endpoints.map((endpoint) => ({
    endpoint,
    normalizedBaseUrl: assertLoopbackEndpoint(endpoint.baseUrl),
  }));

  const results = await Promise.all(
    validated.map(({ endpoint, normalizedBaseUrl }) =>
      probeSingleEndpoint(endpoint, normalizedBaseUrl, timeoutMs),
    ),
  );

  return results.flat();
}
