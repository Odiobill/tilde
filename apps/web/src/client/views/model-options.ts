import type { ModelFavorite, ProviderAuthStatus } from '@tilde/protocol';

interface ModelOption {
  providerId: string;
  modelId: string;
  label: string;
  value: string;
  favorite?: boolean;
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
  favorites?: readonly ModelFavorite[],
): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  const favoriteRank = new Map<string, number>();
  if (favorites) {
    favorites.forEach((fav, idx) => {
      favoriteRank.set(encodeModelValue(fav.providerId, fav.modelId), idx);
    });
  }

  const pushOption = (
    pId: string,
    mId: string,
    providerLabel: string,
    unavailable = false,
  ): void => {
    const value = encodeModelValue(pId, mId);
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    const favorite = favoriteRank.has(value);
    const starPrefix = favorite ? '★ ' : '';
    options.push({
      providerId: pId,
      modelId: mId,
      favorite,
      unavailable,
      label: `${starPrefix}${providerLabel} · ${mId}${unavailable ? ' (unavailable)' : ''}`,
      value,
    });
  };

  const available = providers.filter(p => p.configured).sort((a, b) => a.name.localeCompare(b.name));
  // Place favorited models first in their independent favorite order.
  if (favorites && favorites.length > 0) {
    const availableById = new Map(available.map((p) => [p.providerId, p]));
    for (const fav of favorites) {
      const provider = availableById.get(fav.providerId);
      if (!provider) continue;
      const models = provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []);
      if (models.length === 0 || models.includes(fav.modelId)) {
        pushOption(fav.providerId, fav.modelId, provider.name, false);
      }
    }
  }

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
