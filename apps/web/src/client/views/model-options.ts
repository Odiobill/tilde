import type { ProviderAuthStatus } from '@tilde/protocol';

interface ModelOption {
  providerId: string;
  modelId: string;
  label: string;
  value: string;
  unavailable?: boolean;
}

export function encodeModelValue(providerId: string, modelId: string): string {
  return JSON.stringify([providerId, modelId]);
}

export function decodeModelValue(raw: string): { providerId: string; modelId: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return { providerId: parsed[0], modelId: parsed[1] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function collectModelOptions(
  providers: readonly ProviderAuthStatus[],
  providerId?: string,
  modelId?: string,
): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  const pushOption = (providerId: string, modelId: string, providerLabel: string, unavailable = false): void => {
    const value = encodeModelValue(providerId, modelId);
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    options.push({
      providerId,
      modelId,
      unavailable,
      label: `${providerLabel} · ${modelId}${unavailable ? ' (unavailable)' : ''}`,
      value,
    });
  };

  const available = providers.filter(p => p.configured).sort((a, b) => a.name.localeCompare(b.name));
  for (const provider of available) {
    const models = provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []);
    for (const model of models) pushOption(provider.providerId, model, provider.name);
  }

  // Keep the saved choice visible even if credentials are temporarily unavailable.
  if (providerId && modelId) {
    const match = providers.find(p => p.providerId === providerId);
    pushOption(providerId, modelId, match?.name ?? providerId, true);
  }
  return options;
}
