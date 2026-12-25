import type { ModelProfile } from '@tilde/protocol';
import { collectModelOptions, decodeModelValue, encodeModelValue } from './model-options.js';
import { el } from '../dom.js';
import type { WebAppState } from '../state.js';

export interface ModelsViewCallbacks {
  onToggleFavorite?(providerId: string, modelId: string, enabled: boolean): void;
  onApplyProfile?(profile: ModelProfile): void;
  onSaveProfile?(input: {
    id: string;
    name: string;
    providerId: string;
    modelId: string;
    memoryDefault?: boolean;
  }): void;
}

export function renderModels(
  doc: Document,
  state: WebAppState,
  onSelectDefaultModel: (providerId: string, modelId: string) => void,
  callbacks?: ModelsViewCallbacks,
): HTMLElement {
  const favorites = state.modelFavorites ?? [];
  const profiles = state.modelProfiles ?? [];
  const modelOptions = collectModelOptions(
    state.providers,
    state.config?.defaultProvider,
    state.config?.defaultModel,
    favorites,
  );
  const selectedModelValue =
    state.config?.defaultProvider && state.config.defaultModel
      ? encodeModelValue(state.config.defaultProvider, state.config.defaultModel)
      : modelOptions[0]?.value ?? '';

  const modelSelect = el(
    doc,
    'select',
    {
      className: 'input',
      attrs: {
        'aria-label': 'Default provider and model',
        disabled: modelOptions.length === 0 ? true : undefined,
      },
      dataset: { field: 'settings-model' },
    },
    ...(modelOptions.length > 0
      ? modelOptions.map((opt) =>
          el(doc, 'option', {
            attrs: {
              value: opt.value,
              selected: opt.value === selectedModelValue ? true : undefined,
            },
            text: opt.label,
          }),
        )
      : [el(doc, 'option', { attrs: { value: '' }, text: 'No models configured' })]),
  );
  for (const child of modelSelect.children) {
    const opt = child as HTMLOptionElement;
    if (opt.value === '') {
      opt.value = opt.getAttribute('value') ?? '';
    }
  }
  modelSelect.value = selectedModelValue;
  const search = el(doc, 'input', {
    className: 'input',
    attrs: {
      type: 'search',
      'aria-label': 'Search models',
      placeholder: 'Search providers and models',
    },
  });
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    const matching = modelOptions.filter(
      (opt) => opt.value === selectedModelValue || opt.label.toLowerCase().includes(query),
    );
    modelSelect.replaceChildren(
      ...matching.map((opt) =>
        el(doc, 'option', {
          attrs: { value: opt.value },
          text: opt.label,
        }),
      ),
    );
    modelSelect.value = selectedModelValue;
  });
  modelSelect.addEventListener('change', () => {
    const decoded = decodeModelValue(modelSelect.value);
    if (decoded) {
      onSelectDefaultModel(decoded.providerId, decoded.modelId);
    }
  });

  const selectedDecoded = decodeModelValue(selectedModelValue);
  const isSelectedFav = Boolean(
    selectedDecoded &&
      favorites.some(
        (f) => f.providerId === selectedDecoded.providerId && f.modelId === selectedDecoded.modelId,
      ),
  );

  const favoriteButton =
    callbacks?.onToggleFavorite && selectedDecoded
      ? el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: {
            type: 'button',
            'aria-pressed': isSelectedFav ? 'true' : 'false',
          },
          dataset: { action: 'toggle-favorite' },
          text: isSelectedFav ? '★ Remove favorite' : '☆ Favorite model',
          on: {
            click: () => {
              const cur = decodeModelValue(modelSelect.value) ?? selectedDecoded;
              const currentlyFav = favorites.some(
                (f) => f.providerId === cur.providerId && f.modelId === cur.modelId,
              );
              callbacks.onToggleFavorite?.(cur.providerId, cur.modelId, !currentlyFav);
            },
          },
        })
      : null;

  const profileNameInput = callbacks?.onSaveProfile
    ? el(doc, 'input', {
        className: 'input',
        attrs: {
          type: 'text',
          'aria-label': 'Profile name',
          placeholder: 'New profile name (e.g. Local Qwen)',
        },
        dataset: { field: 'model-profile-name' },
      })
    : null;

  const saveProfileRow =
    callbacks?.onSaveProfile && profileNameInput && selectedDecoded
      ? el(
          doc,
          'div',
          { className: 'model-profile-create', dataset: { panel: 'model-profile-create' } },
          profileNameInput,
          el(doc, 'button', {
            className: 'btn btn-secondary',
            attrs: { type: 'button' },
            dataset: { action: 'save-profile' },
            text: 'Save as profile',
            on: {
              click: () => {
                const name = profileNameInput.value.trim();
                const cur = decodeModelValue(modelSelect.value) ?? selectedDecoded;
                if (!name || !cur) return;
                const slug =
                  name
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, '-')
                    .replace(/^-+|-+$/g, '') || 'profile';
                callbacks.onSaveProfile?.({
                  id: slug,
                  name,
                  providerId: cur.providerId,
                  modelId: cur.modelId,
                });
                profileNameInput.value = '';
              },
            },
          }),
        )
      : null;

  const profilesPanel =
    profiles.length > 0 || saveProfileRow
      ? el(
          doc,
          'div',
          { className: 'model-profiles-list', dataset: { panel: 'model-profiles' } },
          el(doc, 'h4', { className: 'section-subheading', text: 'Reusable profiles' }),
          profiles.length > 0
            ? el(
                doc,
                'ul',
                { className: 'model-profile-items' },
                ...profiles.map((profile) =>
                  el(
                    doc,
                    'li',
                    { className: 'model-profile-item', dataset: { profileId: profile.id } },
                    el(doc, 'span', {
                      className: 'model-profile-label',
                      text: `${profile.name} · ${profile.providerId} / ${profile.modelId}${profile.effort ? ` (${profile.effort})` : ''}${profile.unavailable ? ` — Unavailable: ${profile.unavailableReason ?? 'check provider'}` : ''}`,
                    }),
                    callbacks?.onApplyProfile
                      ? el(doc, 'button', {
                          className: 'btn btn-secondary',
                          attrs: {
                            type: 'button',
                            disabled: profile.unavailable ? true : undefined,
                          },
                          dataset: { action: 'apply-profile', profileId: profile.id },
                          text: 'Use profile',
                          on: { click: () => callbacks.onApplyProfile?.(profile) },
                        })
                      : null,
                  ),
                ),
              )
            : el(doc, 'p', {
                className: 'section-hint',
                text: 'No saved profiles yet. Save the selected model below to reuse it for new chats.',
              }),
          saveProfileRow,
          el(doc, 'p', {
            className: 'section-hint',
            text: 'Editing a profile or default affects future conversations only; existing chats keep their reviewed destination.',
          }),
        )
      : null;

  return el(
    doc,
    'div',
    { className: 'settings-models' },
    search,
    modelSelect,
    favoriteButton,
    el(doc, 'p', {
      className: 'section-hint',
      text: 'Default for new chats. Existing chats retain their selected model.',
    }),
    profilesPanel,
    el(doc, 'p', {
      className: 'section-hint',
      dataset: { field: 'usage-availability' },
      text: 'Usage & cost: Unavailable',
    }),
  );
}
