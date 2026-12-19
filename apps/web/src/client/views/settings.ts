import { el } from '../dom.js';
import { buildShortcutGuide } from '../shortcuts.js';
import type { ThemePreference, WebAppState } from '../state.js';

export type NotificationPermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

export interface SettingsCallbacks {
  memoryDraft?: string;
  memorySaving?: boolean;
  memoryError?: string;
  profileRefreshing?: boolean;
  notificationPermission?: NotificationPermissionState;
  onMemoryDraftChange(content: string): void;
  onSaveMemory(content: string): void;
  onReloadMemory(): void;
  onRefreshProfile(): void;
  onSelectDefaultModel(providerId: string, modelId: string): void;
  onRerunSetup(): void;
  onSelectTheme(theme: ThemePreference): void;
  onEnableNotifications(): void;
  onCopyText(text: string): void;
  onClose(): void;
}

interface ModelOption {
  providerId: string;
  modelId: string;
  label: string;
  value: string;
}

function encodeModelValue(providerId: string, modelId: string): string {
  return JSON.stringify([providerId, modelId]);
}

function decodeModelValue(raw: string): { providerId: string; modelId: string } | undefined {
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

function collectModelOptions(state: WebAppState): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  const push = (providerId: string, modelId: string, labelPrefix: string): void => {
    const value = encodeModelValue(providerId, modelId);
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    options.push({ providerId, modelId, label: `${labelPrefix} · ${modelId}`, value });
  };

  for (const provider of state.providers) {
    const models = provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []);
    for (const modelId of models) {
      push(provider.providerId, modelId, provider.name);
    }
  }

  if (state.config?.defaultProvider && state.config.defaultModel) {
    const match = state.providers.find((p) => p.providerId === state.config?.defaultProvider);
    push(
      state.config.defaultProvider,
      state.config.defaultModel,
      match?.name ?? state.config.defaultProvider,
    );
  }

  return options;
}

function formatNotificationStatus(permission: NotificationPermissionState): string {
  switch (permission) {
    case 'granted':
      return 'Enabled';
    case 'denied':
      return 'Blocked in browser';
    case 'unsupported':
      return 'Unavailable in this browser';
    case 'default':
      return 'Not enabled yet';
  }
}

/**
 * Renders the Settings & Living Memory (`memory.md`) drawer.
 */
export function renderSettingsDrawer(
  doc: Document,
  state: WebAppState,
  callbacks: SettingsCallbacks,
): HTMLElement {
  const currentDraft = callbacks.memoryDraft ?? state.memory;
  const isDirty = currentDraft !== state.memory;
  const guide = buildShortcutGuide(state.profile, 'tilde web --app');
  const permission: NotificationPermissionState = callbacks.notificationPermission ?? 'unsupported';

  const memoryTextarea = el(doc, 'textarea', {
    className: 'input settings-memory-input',
    attrs: {
      rows: '8',
      'aria-label': 'Living memory (memory.md)',
      placeholder: '# Machine notes, preferences, and conventions…',
    },
    dataset: { field: 'memory' },
  });
  memoryTextarea.value = currentDraft;

  const dirtyBadge = el(doc, 'span', {
    className: isDirty ? 'dirty-indicator is-dirty' : 'dirty-indicator',
    dataset: { dirty: isDirty ? 'true' : 'false' },
    text: isDirty ? 'Unsaved changes' : 'Saved',
  });

  const saveMemoryBtn = el(doc, 'button', {
    className: 'btn btn-accent',
    attrs: {
      type: 'button',
      disabled: !isDirty || callbacks.memorySaving ? true : undefined,
    },
    dataset: { action: 'save-memory' },
    text: callbacks.memorySaving ? 'Saving…' : 'Save',
    on: { click: () => callbacks.onSaveMemory(memoryTextarea.value) },
  });

  memoryTextarea.addEventListener('input', () => {
    const nextDirty = memoryTextarea.value !== state.memory;
    dirtyBadge.textContent = nextDirty ? 'Unsaved changes' : 'Saved';
    dirtyBadge.dataset.dirty = nextDirty ? 'true' : 'false';
    dirtyBadge.classList.toggle('is-dirty', nextDirty);
    if (nextDirty && !callbacks.memorySaving) {
      saveMemoryBtn.removeAttribute('disabled');
      saveMemoryBtn.disabled = false;
    } else if (!nextDirty) {
      saveMemoryBtn.setAttribute('disabled', '');
      saveMemoryBtn.disabled = true;
    }
    callbacks.onMemoryDraftChange(memoryTextarea.value);
  });

  const modelOptions = collectModelOptions(state);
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
  modelSelect.addEventListener('change', () => {
    const decoded = decodeModelValue(modelSelect.value);
    if (decoded) {
      callbacks.onSelectDefaultModel(decoded.providerId, decoded.modelId);
    }
  });

  const themeOptions: Array<{ value: ThemePreference; label: string }> = [
    { value: 'system', label: 'System' },
    { value: 'dark', label: 'Dark Espresso' },
    { value: 'light', label: 'Light Paper' },
  ];

  const profile = state.profile;
  const profileSection = el(
    doc,
    'section',
    { className: 'settings-section', attrs: { 'aria-label': 'Machine profile' } },
    el(
      doc,
      'div',
      { className: 'settings-section-header' },
      el(doc, 'h3', { className: 'section-heading', text: 'Machine profile' }),
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: {
          type: 'button',
          disabled: callbacks.profileRefreshing ? true : undefined,
        },
        dataset: { action: 'refresh-profile' },
        text: callbacks.profileRefreshing ? 'Refreshing…' : 'Refresh',
        on: { click: () => callbacks.onRefreshProfile() },
      }),
    ),
    profile
      ? el(
          doc,
          'dl',
          { className: 'profile-grid' },
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'Distro' }),
            el(doc, 'dd', { className: 'profile-desc', text: profile.distro.prettyName || profile.distro.name }),
          ),
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'Kernel' }),
            el(doc, 'dd', { className: 'profile-desc', text: `${profile.kernel} (${profile.arch})` }),
          ),
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'Session' }),
            el(doc, 'dd', {
              className: 'profile-desc',
              text: profile.session.desktop
                ? `${profile.session.sessionType} (${profile.session.desktop})`
                : profile.session.sessionType,
            }),
          ),
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'Packages' }),
            el(doc, 'dd', {
              className: 'profile-desc',
              text: profile.packageManagers.length > 0 ? profile.packageManagers.join(', ') : 'None',
            }),
          ),
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'Memory' }),
            el(doc, 'dd', { className: 'profile-desc', text: `${profile.memoryGb} GB` }),
          ),
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'systemd --user' }),
            el(doc, 'dd', {
              className: 'profile-desc',
              text: profile.systemdUserActive ? 'Active' : 'Inactive',
            }),
          ),
        )
      : el(doc, 'p', { className: 'section-hint', text: 'No machine profile loaded yet.' }),
  );

  const memorySection = el(
    doc,
    'section',
    { className: 'settings-section', attrs: { 'aria-label': 'Living memory' } },
    el(
      doc,
      'div',
      { className: 'settings-section-header' },
      el(doc, 'h3', { className: 'section-heading', text: 'Living memory (memory.md)' }),
      dirtyBadge,
    ),
    memoryTextarea,
    callbacks.memoryError
      ? el(doc, 'p', {
          className: 'inline-alert inline-alert--accent',
          attrs: { role: 'alert' },
          text: callbacks.memoryError,
        })
      : null,
    el(
      doc,
      'div',
      { className: 'settings-actions-row' },
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'reload-memory' },
        text: 'Reload',
        on: { click: () => callbacks.onReloadMemory() },
      }),
      saveMemoryBtn,
    ),
  );

  const modelSection = el(
    doc,
    'section',
    { className: 'settings-section', attrs: { 'aria-label': 'Model and provider' } },
    el(
      doc,
      'div',
      { className: 'settings-section-header' },
      el(doc, 'h3', { className: 'section-heading', text: 'Model & provider' }),
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'rerun-setup' },
        text: 'Re-run setup',
        on: { click: () => callbacks.onRerunSetup() },
      }),
    ),
    modelSelect,
  );

  const appearanceSection = el(
    doc,
    'section',
    { className: 'settings-section', attrs: { 'aria-label': 'Appearance and notifications' } },
    el(doc, 'h3', { className: 'section-heading', text: 'Appearance & notifications' }),
    el(
      doc,
      'div',
      { className: 'theme-group', attrs: { role: 'radiogroup', 'aria-label': 'Theme' } },
      ...themeOptions.map((opt) =>
        el(doc, 'button', {
          className: state.theme === opt.value ? 'tab-btn is-active' : 'tab-btn',
          attrs: {
            type: 'button',
            'aria-pressed': state.theme === opt.value ? 'true' : 'false',
          },
          dataset: { themeChoice: opt.value },
          text: opt.label,
          on: { click: () => callbacks.onSelectTheme(opt.value) },
        }),
      ),
    ),
    el(
      doc,
      'div',
      { className: 'settings-row' },
      el(doc, 'span', {
        className: 'section-hint',
        text: `Browser notifications: ${formatNotificationStatus(permission)}`,
      }),
      permission === 'default'
        ? el(doc, 'button', {
            className: 'btn btn-secondary',
            attrs: { type: 'button' },
            dataset: { action: 'enable-notifications' },
            text: 'Enable notifications',
            on: { click: () => callbacks.onEnableNotifications() },
          })
        : null,
    ),
    el(
      doc,
      'div',
      { className: 'shortcut-box' },
      el(doc, 'span', {
        className: 'field-label',
        text: `Desktop shortcut (${guide.desktopLabel})`,
      }),
      el(
        doc,
        'div',
        { className: 'snippet-row' },
        el(doc, 'code', { className: 'snippet-code', text: guide.snippet }),
        el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: { type: 'button', 'aria-label': `Copy ${guide.snippet}` },
          dataset: { action: 'copy-shortcut' },
          text: 'Copy',
          on: { click: () => callbacks.onCopyText(guide.snippet) },
        }),
      ),
    ),
  );

  const drawer = el(
    doc,
    'aside',
    {
      className: 'panel settings-drawer',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'settings-title',
      },
      dataset: { open: state.settingsOpen ? 'true' : 'false' },
    },
    el(
      doc,
      'div',
      { className: 'settings-header' },
      el(doc, 'h2', { className: 'panel-title', id: 'settings-title', text: 'Settings' }),
      el(doc, 'button', {
        className: 'icon-btn',
        attrs: { type: 'button', 'aria-label': 'Close settings' },
        text: '×',
        on: { click: () => callbacks.onClose() },
      }),
    ),
    memorySection,
    profileSection,
    modelSection,
    appearanceSection,
  );

  const backdrop = el(
    doc,
    'div',
    {
      className: 'modal-backdrop settings-backdrop',
      dataset: { open: state.settingsOpen ? 'true' : 'false' },
    },
    drawer,
  );

  backdrop.addEventListener('click', (event: Event) => {
    if (event.target === backdrop) {
      callbacks.onClose();
    }
  });

  return backdrop;
}
