import type {
  MemoryRevisionDetail,
  MemoryRevisionMeta,
  ModelProfile,
  SkillsShowResult,
  SkillView,
} from '@tilde/protocol';
import { renderMemorySection, type MemoryConflictState } from './memory.js';
import { renderModels } from './models.js';
import { renderProviders, type ProvidersCallbacks } from './providers.js';
import { renderSkillsSection } from './skills.js';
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
  memoryConflict?: MemoryConflictState;
  memoryHistory?: MemoryRevisionMeta[];
  memoryHistoryLoading?: boolean;
  memoryPreview?: MemoryRevisionDetail;
  profileRefreshing?: boolean;
  notificationPermission?: NotificationPermissionState;
  onMemoryDraftChange(content: string): void;
  onSaveMemory(content: string): void;
  onReloadMemory(): void;
  onClearMemory?(): void;
  onClearMemoryHistory?(): void;
  onLoadMemoryHistory?(): void;
  onPreviewMemoryRevision?(revision: string): void;
  onUndoMemoryRevision?(targetRevision: string): void;
  onToggleChatMemory?(enabled: boolean): void;
  onResolveMemoryConflict?(choice: 'keep-mine' | 'use-latest'): void;
  onRefreshProfile(): void;
  onSelectDefaultModel(providerId: string, modelId: string): void;
  onToggleFavorite?(providerId: string, modelId: string, enabled: boolean): void;
  onApplyProfile?(profile: ModelProfile): void;
  onSaveProfile?(input: {
    id: string;
    name: string;
    providerId: string;
    modelId: string;
    memoryDefault?: boolean;
  }): void;
  onRerunSetup(): void;
  onSelectTheme(theme: ThemePreference): void;
  onEnableNotifications(): void;
  draftsPersistenceEnabled?: boolean;
  onToggleDraftsPersistence?(enabled: boolean): void;
  skills?: SkillView[];
  skillsNextCursor?: string;
  skillsLoading?: boolean;
  skillsError?: string;
  skillsValidationSummary?: string;
  skillsPreview?: SkillsShowResult;
  skillSuggestionsEnabled?: boolean;
  onInspectSkill?(id: string): void;
  onToggleSkillEnabled?(
    id: string,
    digest: string,
    enabled: boolean,
    expectedRevision: string,
  ): void;
  onValidateSkills?(): void;
  onLoadMoreSkills?(): void;
  onToggleChatSkills?(enabled: boolean): void;
  onToggleSkillSuggestions?(enabled: boolean): void;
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
  const permission: NotificationPermissionState = callbacks.notificationPermission ?? 'unsupported';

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
          el(
            doc,
            'div',
            { className: 'profile-row' },
            el(doc, 'dt', { className: 'profile-term', text: 'Collected' }),
            el(doc, 'dd', {
              className: 'profile-desc',
              text: profile.collectedAt,
            }),
          ),
        )
      : el(doc, 'p', { className: 'section-hint', text: 'No machine profile loaded yet.' }),
    el(doc, 'p', {
      className: 'section-hint',
      text: 'This machine profile is sent with model requests so Tilde knows your Linux setup.',
    }),
  );

  const memorySection = renderMemorySection(doc, {
    memory: state.memory,
    memoryRevision: state.memoryRevision,
    memoryObservedAt: state.memoryObservedAt,
    memoryOrigin: state.memoryOrigin,
    memoryDraft: callbacks.memoryDraft,
    memorySaving: callbacks.memorySaving,
    memoryError: callbacks.memoryError,
    memoryConflict: callbacks.memoryConflict,
    profileConflicts: state.memoryProfileConflicts,
    memoryHistory: callbacks.memoryHistory,
    memoryHistoryLoading: callbacks.memoryHistoryLoading,
    previewRevision: callbacks.memoryPreview,
    activeContext: state.activeContext,
    onMemoryDraftChange: callbacks.onMemoryDraftChange,
    onSaveMemory: callbacks.onSaveMemory,
    onReloadMemory: callbacks.onReloadMemory,
    onClearMemory: callbacks.onClearMemory,
    onClearMemoryHistory: callbacks.onClearMemoryHistory,
    onLoadMemoryHistory: callbacks.onLoadMemoryHistory,
    onPreviewMemoryRevision: callbacks.onPreviewMemoryRevision,
    onUndoMemoryRevision: callbacks.onUndoMemoryRevision,
    onToggleChatMemory: callbacks.onToggleChatMemory,
    onResolveMemoryConflict: callbacks.onResolveMemoryConflict,
  });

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
    renderModels(doc, state, callbacks.onSelectDefaultModel, {
      onToggleFavorite: callbacks.onToggleFavorite,
      onApplyProfile: callbacks.onApplyProfile,
      onSaveProfile: callbacks.onSaveProfile,
    }),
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

  const skillsSection = renderSkillsSection(doc, {
    skills: callbacks.skills,
    nextCursor: callbacks.skillsNextCursor,
    loading: callbacks.skillsLoading,
    error: callbacks.skillsError,
    validationSummary: callbacks.skillsValidationSummary,
    preview: callbacks.skillsPreview,
    activeContext: state.activeContext,
    suggestionsEnabled: callbacks.skillSuggestionsEnabled,
    onInspectSkill: callbacks.onInspectSkill,
    onToggleSkillEnabled: callbacks.onToggleSkillEnabled,
    onValidateSkills: callbacks.onValidateSkills,
    onLoadMoreSkills: callbacks.onLoadMoreSkills,
    onToggleChatSkills: callbacks.onToggleChatSkills,
    onToggleSuggestions: callbacks.onToggleSkillSuggestions,
  });

  const sections: Array<[string, HTMLElement]> = [
    ['Providers', renderProviders(doc, state, callbacks)],
    ['Models', modelSection],
    ['Skills', skillsSection],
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
