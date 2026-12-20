import { collectModelOptions, decodeModelValue, encodeModelValue } from './model-options.js';
import { el } from '../dom.js';
import type { WebAppState } from '../state.js';

export function renderModels(doc: Document, state: WebAppState, onSelectDefaultModel: (providerId: string, modelId: string) => void): HTMLElement {
  const modelOptions = collectModelOptions(state.providers, state.config?.defaultProvider, state.config?.defaultModel);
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
  const search = el(doc, 'input', { className: 'input', attrs: { type: 'search', 'aria-label': 'Search models', placeholder: 'Search providers and models' } });
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    const matching = modelOptions.filter(opt => opt.value === selectedModelValue || opt.label.toLowerCase().includes(query));
    modelSelect.replaceChildren(...matching.map(opt => el(doc, 'option', {
      attrs: { value: opt.value }, text: opt.label,
    })));
    modelSelect.value = selectedModelValue;
  });
  modelSelect.addEventListener('change', () => {
    const decoded = decodeModelValue(modelSelect.value);
    if (decoded) {
      onSelectDefaultModel(decoded.providerId, decoded.modelId);
    }
  });

  return el(doc, 'div', { className: 'settings-models' }, search, modelSelect, el(doc, 'p', { className: 'section-hint', text: 'Default for new chats. Existing chats retain their selected model.' }));
}
