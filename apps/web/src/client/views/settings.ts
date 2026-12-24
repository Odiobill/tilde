import { renderModels } from './models.js';
import { renderProviders, type ProvidersCallbacks } from './providers.js';
import { el } from '../dom.js';
import type { ThemePreference, WebAppState } from '../state.js';

export type NotificationPermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

export interface SettingsCallbacks extends ProvidersCallbacks {
  section?: string;
  onSectionChange?(section: string): void;
  showInstallHelp?: boolean;
  version?: string;
  security?: HTMLElement;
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
  draftsPersistenceEnabled?: boolean;
  onToggleDraftsPersistence?(enabled: boolean): void;
  onClose(): void;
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
      el(doc, 'h3', { className: 'section-heading', text: 'Models' }),
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'rerun-setup' },
        text: 'Re-run setup',
        on: { click: () => callbacks.onRerunSetup() },
      }),
    ),
    renderModels(doc, state, callbacks.onSelectDefaultModel),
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
    el(doc, 'p', {
      className: 'settings-hint',
      text: 'Prompts and drafts are never stored in browser storage.',
    }),
    callbacks.onToggleDraftsPersistence
      ? el(
          doc,
          'div',
          { className: 'settings-row' },
          el(doc, 'span', {
            text:
              callbacks.draftsPersistenceEnabled !== false
                ? 'Saved drafts across devices: On'
                : 'Saved drafts across devices: Off',
          }),
          el(doc, 'button', {
            className: 'btn btn-secondary',
            attrs: { type: 'button' },
            dataset: { action: 'toggle-drafts' },
            text:
              callbacks.draftsPersistenceEnabled !== false
                ? 'Disable persistent drafts'
                : 'Enable persistent drafts',
            on: {
              click: () =>
                callbacks.onToggleDraftsPersistence?.(
                  callbacks.draftsPersistenceEnabled === false,
                ),
            },
          }),
        )
      : null,
  );

  const sections: Array<[string, HTMLElement]> = [
    ['Providers', renderProviders(doc, state, callbacks)],
    ['Models', modelSection],
    ['Machine & memory', el(doc, 'div', {}, profileSection, memorySection)],
    ['Appearance & notifications', appearanceSection],
    ['Security & devices', callbacks.security ?? el(doc, 'p', { text: 'Local session' })],
    ['About', el(doc, 'section', { className: 'settings-section' },
      el(doc, 'h3', { className: 'section-heading', text: 'About Tilde' }),
      el(doc, 'p', { text: `Version ${callbacks.version ?? 'Unavailable'}` }),
      el(doc, 'p', { text: `Server: ${state.profile?.hostname ?? 'Unknown'}` }),
      callbacks.showInstallHelp && el(doc, 'details', {},
        el(doc, 'summary', { text: 'Install Tilde' }),
        el(doc, 'p', { text: 'Choose Install app in your browser menu or Share → Add to Home Screen. You may need to sign in again.' })),
      el(doc, 'p', { text: `Connection: ${state.transportStatus}` }),
    )],
  ];
  const navigation = el(doc, 'nav', { className: 'settings-navigation', attrs: { 'aria-label': 'Settings sections' } });
  const content = el(doc, 'div', { className: 'settings-content' });
  const body = el(doc, 'div', { className: 'settings-body' }, navigation, content);
  const back = el(doc, 'button', { className: 'btn btn-secondary settings-back', attrs: { type: 'button' }, text: 'Back' });
  content.appendChild(back);
  const buttons = sections.map(([title, panel]) => {
    const button = el(doc, 'button', { className: 'btn btn-ghost settings-nav-button', attrs: { type: 'button' }, text: title });
    navigation.appendChild(button);
    content.appendChild(panel);
    button.addEventListener('click', () => selectSection(title));
    return button;
  });
  function selectSection(section: string, notify = true): void {
    body.dataset.drillDown = section ? 'true' : 'false';
    const selected = section || sections[0][0];
    sections.forEach(([title, panel], index) => {
      panel.hidden = title !== selected;
      buttons[index].setAttribute('aria-current', title === selected ? 'page' : 'false');
    });
    if (notify) callbacks.onSectionChange?.(section);
  }
  back.addEventListener('click', () => selectSection(''));
  selectSection(callbacks.section ?? '', false);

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
    body,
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
