import type {
  LocalModelCandidate,
  MachineProfile,
  PiAuthStatus,
  ProviderAuthStatus,
} from '@tilde/protocol';
import { el, isSafeHttpUrl } from '../dom.js';
import type { WebAppState } from '../state.js';

export type OnboardingStep = 1 | 2;
export type OnboardingAuthMode = 'oauth' | 'apikey' | 'local' | 'model';

export interface OnboardingOAuthViewState {
  sessionId: string;
  providerId: string;
  authUrl?: string;
  deviceCode?: string;
  instructions: string;
  acceptsManualCode: boolean;
  status: 'pending' | 'completed' | 'failed';
  error?: string;
}

export interface OnboardingCallbacks {
  step: OnboardingStep;
  onReturn?(): void;
  onOpenSecurity?(): void;
  oauthStarting?: boolean;
  authMode?: OnboardingAuthMode;
  piAuth?: PiAuthStatus;
  selectedProviderId?: string;
  selectedModelId?: string;
  localCandidates?: readonly LocalModelCandidate[];
  localProbing?: boolean;
  localBaseUrl?: string;
  localError?: string;
  authError?: string;
  oauth?: OnboardingOAuthViewState;
  saving?: boolean;
  onSelectAuthMode(mode: OnboardingAuthMode): void;
  onContinueWithPiAuth(): void;
  onSelectProvider(providerId: string): void;
  onSelectModel(modelId: string): void;
  onStartOAuth(providerId: string): void;
  onSubmitOAuthCode(sessionId: string, code: string): void;
  onCancelOAuth(sessionId: string): void;
  onSubmitApiKey(providerId: string, apiKey: string): void;
  onProbeLocal(baseUrl?: string): void;
  onLocalBaseUrlChange?(baseUrl: string): void;
  onSaveLocalCandidate(candidate: LocalModelCandidate): void;
  onContinueToStep2(defaultProvider: string, defaultModel: string): void;
  onBackToStep1(): void;
  onFinish(): void;
  onCopyText(text: string): void;
}

const SYSTEMD_ENABLE_CMD = 'systemctl --user enable --now tilde-agentd.service';
const INSTALL_SCRIPT_HINT = './scripts/install.sh';

function syncSelectValue(select: HTMLSelectElement, selectedValue: string): void {
  for (const child of select.children) {
    const opt = child as HTMLOptionElement;
    if (opt.value === '') {
      opt.value = opt.getAttribute('value') ?? '';
    }
  }
  select.value = selectedValue;
}

function resolveEffectiveProviderId(
  providers: readonly ProviderAuthStatus[],
  preferred: string | undefined,
  mode: OnboardingAuthMode,
): string {
  if (mode === 'oauth') {
    const oauthProviders = providers.filter((p) => p.supportsOAuth);
    if (oauthProviders.length > 0) {
      if (preferred && oauthProviders.some((p) => p.providerId === preferred)) {
        return preferred;
      }
      return oauthProviders[0]!.providerId;
    }
  }
  if (preferred && providers.some((p) => p.providerId === preferred)) {
    return preferred;
  }
  const configured = providers.find((p) => p.configured);
  if (configured) {
    return configured.providerId;
  }
  return preferred ?? providers[0]?.providerId ?? '';
}

function resolveEffectiveModelId(
  providers: readonly ProviderAuthStatus[],
  providerId: string,
  preferredModelId: string | undefined,
): string {
  const provider = providers.find((p) => p.providerId === providerId);
  const models = provider?.models ?? (provider?.defaultModel ? [provider.defaultModel] : []);
  if (preferredModelId && (models.length === 0 || models.includes(preferredModelId))) {
    return preferredModelId;
  }
  return provider?.defaultModel ?? models[0] ?? preferredModelId ?? '';
}

function resolveOAuthView(
  state: WebAppState,
  callbacks: OnboardingCallbacks,
): OnboardingOAuthViewState | undefined {
  const fromCallback = callbacks.oauth;
  const fromStore = state.oauth;

  if (fromCallback && fromStore && fromStore.sessionId === fromCallback.sessionId) {
    if (fromStore.status !== 'pending' && fromCallback.status === 'pending') {
      return {
        ...fromCallback,
        status: fromStore.status,
        error: fromStore.error ?? fromCallback.error,
      };
    }
    return fromCallback;
  }

  if (fromCallback) {
    return fromCallback;
  }

  if (fromStore) {
    return {
      sessionId: fromStore.sessionId,
      providerId: fromStore.providerId,
      instructions:
        fromStore.status === 'completed'
          ? `Signed in to ${fromStore.providerId}.`
          : fromStore.status === 'failed'
            ? 'Sign-in failed. Try again or choose another method.'
            : 'Complete authentication in your browser.',
      acceptsManualCode: false,
      status: fromStore.status,
      error: fromStore.error,
    };
  }

  return undefined;
}

function renderProfileRow(doc: Document, label: string, value: string): HTMLElement {
  return el(
    doc,
    'div',
    { className: 'profile-row' },
    el(doc, 'dt', { className: 'profile-term', text: label }),
    el(doc, 'dd', { className: 'profile-desc', text: value }),
  );
}

function formatSessionSummary(profile: MachineProfile): string {
  const desktop = profile.session.desktop.trim();
  return desktop.length > 0
    ? `${profile.session.sessionType} (${desktop})`
    : profile.session.sessionType;
}

function formatCpuSummary(profile: MachineProfile): string {
  return profile.cpuCores ? `${profile.cpuModel} (${profile.cpuCores} cores)` : profile.cpuModel;
}

// Reject incomplete pastes before they consume the pending login. The provider
// still checks the state and exchanges the code on the server.
function isOpenAICallback(value: string): boolean {
  const safe = isSafeHttpUrl(value);
  if (!safe) return false;
  const url = new URL(safe);
  return url.origin === 'http://127.0.0.1:1455' && url.pathname === '/auth/callback' &&
    ['code', 'state', 'client_id'].every(key => url.searchParams.get(key));
}

function renderStep1(
  doc: Document,
  state: WebAppState,
  callbacks: OnboardingCallbacks,
): HTMLElement {
  const mode: OnboardingAuthMode = callbacks.authMode ?? 'oauth';
  const providers = state.providers;
  const preferredProviderId =
    callbacks.selectedProviderId ?? state.selectedProviderId ?? state.config?.defaultProvider;
  const selectedProviderId = resolveEffectiveProviderId(providers, preferredProviderId, mode);
  let activeProviderId = selectedProviderId;
  const preferredModelId =
    preferredProviderId === undefined || selectedProviderId === preferredProviderId
      ? (callbacks.selectedModelId ?? state.selectedModelId ?? state.config?.defaultModel)
      : undefined;
  const activeModelId = mode === 'model' && preferredModelId ? preferredModelId : resolveEffectiveModelId(
    providers,
    selectedProviderId,
    preferredModelId,
  );

  const children: Array<Node | null> = [
    el(doc, 'p', {
      className: 'section-hint',
      text: 'A cloud provider receives chat history, tool results, your machine profile and memory notes. Choose a local model to keep inference on this machine. Shell commands run as your user account without a sandbox.',
    }),
  ];

  if (mode !== 'model' && !callbacks.onReturn && callbacks.piAuth?.found && callbacks.piAuth.providers.length > 0) {
    children.push(
      el(
        doc,
        'div',
        { className: 'onboarding-pi-banner', attrs: { role: 'status' } },
        el(
          doc,
          'div',
          { className: 'onboarding-pi-copy' },
          el(doc, 'strong', { text: 'Detected existing Pi auth' }),
          el(doc, 'span', {
            className: 'onboarding-pi-meta',
            text: `Found ${callbacks.piAuth.providers.join(', ')} in ${callbacks.piAuth.path}.`,
          }),
        ),
        el(doc, 'button', {
          className: 'btn btn-accent',
          attrs: { type: 'button', disabled: callbacks.saving ? true : undefined },
          dataset: { action: 'pi-continue' },
          text: 'Continue with detected Pi auth',
          on: { click: () => callbacks.onContinueWithPiAuth() },
        }),
      ),
    );
  }

  const tabs: Array<{ id: OnboardingAuthMode; label: string }> = [
    { id: 'oauth', label: 'OAuth / Subscription' },
    { id: 'apikey', label: 'API Key' },
    { id: 'local', label: 'Local Endpoint' },
  ];

  if (mode === 'model') {
    children.push(
      el(doc, 'strong', { text: providers.find(p => p.providerId === selectedProviderId)?.name ?? selectedProviderId }),
      el(doc, 'button', { className: 'btn btn-secondary', attrs: { type: 'button' },
        text: 'Change provider', on: { click: () => callbacks.onSelectAuthMode('oauth') } }),
    );
  } else children.push(
    el(
      doc,
      'div',
      { className: 'tab-row', attrs: { role: 'tablist', 'aria-label': 'Authentication method' } },
      ...tabs.map((tab) =>
        el(doc, 'button', {
          className: tab.id === mode ? 'tab-btn is-active' : 'tab-btn',
          attrs: {
            type: 'button',
            role: 'tab',
            'aria-selected': tab.id === mode ? 'true' : 'false',
          },
          dataset: { authMode: tab.id },
          text: tab.label,
          on: { click: () => callbacks.onSelectAuthMode(tab.id) },
        }),
      ),
    ),
  );

  const authPanelChildren: Array<Node | null> = [];

  if (mode === 'oauth') {
    const oauthProviders = providers.filter((p) => p.supportsOAuth);
    const list = oauthProviders.length > 0 ? oauthProviders : providers;
    const oauthProviderId = activeProviderId;
    const flow = resolveOAuthView(state, callbacks);
    const oauth = flow?.providerId === oauthProviderId ? flow : undefined;
    const busy = callbacks.oauthStarting || oauth?.status === 'pending';
    let currentOAuthProvider = oauthProviderId;

    const providerSelect = el(
      doc,
      'select',
      {
        className: 'input',
        attrs: { 'aria-label': 'OAuth provider' },
      },
      ...list.map((provider) =>
        el(doc, 'option', {
          attrs: {
            value: provider.providerId,
            selected: provider.providerId === oauthProviderId ? true : undefined,
          },
          text: provider.configured ? `${provider.name} (connected)` : provider.name,
        }),
      ),
    );
    syncSelectValue(providerSelect, oauthProviderId);
    providerSelect.addEventListener('change', () => {
      currentOAuthProvider = providerSelect.value;
      activeProviderId = providerSelect.value;
      callbacks.onSelectProvider(providerSelect.value);
    });

    authPanelChildren.push(
      el(
        doc,
        'div',
        { className: 'onboarding-row' },
        el(
          doc,
          'label',
          { className: 'field onboarding-field-grow' },
          el(doc, 'span', { className: 'field-label', text: 'Provider' }),
          providerSelect,
        ),
        el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: {
            type: 'button',
            disabled: !currentOAuthProvider || busy,
          },
          dataset: { action: 'oauth-start' },
          text: callbacks.oauthStarting ? 'Starting sign-in…' : 'Start sign-in',
          on: {
            click: () => {
              const target = providerSelect.value || currentOAuthProvider;
              if (target && !busy) {
                callbacks.onStartOAuth(target);
              }
            },
          },
        }),
      ),
    );

    if (oauth) {
      const safeUrl = oauth.authUrl ? isSafeHttpUrl(oauth.authUrl) : undefined;
      const needsCallbackUrl = oauth.providerId === 'openai' && !oauth.deviceCode &&
        oauth.acceptsManualCode && oauth.status === 'pending';
      const urlError = needsCallbackUrl
        ? el(doc, 'p', { className: 'section-hint', attrs: { role: 'alert', hidden: true } })
        : null;
      const codeInput =
        oauth.acceptsManualCode && oauth.status === 'pending'
          ? el(doc, 'input', {
              className: 'input',
              attrs: {
                type: 'text',
                placeholder: needsCallbackUrl ? 'Paste URL here' : 'Paste authorization code',
                'aria-label': needsCallbackUrl ? 'Callback URL' : 'Authorization code',
                autocomplete: 'off',
                autocapitalize: 'none',
                autocorrect: 'off',
                spellcheck: 'false',
                inputmode: needsCallbackUrl ? 'url' : undefined,
              },
              dataset: { field: 'oauth-code' },
            })
          : null;

      authPanelChildren.push(
        el(
          doc,
          'div',
          {
            className: `oauth-card oauth-card--${oauth.status}`,
            dataset: { status: oauth.status },
          },
          el(doc, 'p', {
            className: 'oauth-instructions',
            text: needsCallbackUrl
              ? 'Keep Tilde open while you sign in. If 127.0.0.1:1455 fails to load, copy the full URL from the address bar, including everything after the question mark. Return here and paste it below. Keep this URL private.'
              : oauth.instructions,
          }),
          !needsCallbackUrl && oauth.status === 'pending' && !oauth.deviceCode
            ? el(doc, 'p', { className: 'section-hint', text: 'If sign-in redirects to localhost, use the manual code option if offered, or run tilde setup on the server.' })
            : null,
          safeUrl
            ? el(doc, 'a', {
                className: 'oauth-link',
                attrs: {
                  href: safeUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                },
                text: 'Open sign-in page',
              })
            : null,
          oauth.deviceCode
            ? el(
                doc,
                'div',
                { className: 'snippet-row' },
                el(doc, 'code', { className: 'snippet-code', text: oauth.deviceCode }),
                el(doc, 'button', {
                  className: 'btn btn-ghost',
                  attrs: { type: 'button' },
                  text: 'Copy code',
                  on: { click: () => callbacks.onCopyText(oauth.deviceCode!) },
                }),
              )
            : null,
          oauth.status === 'completed'
            ? el(doc, 'p', {
                className: 'inline-alert inline-alert--sage',
                attrs: { role: 'status' },
                text: `Signed in to ${oauth.providerId}.`,
              })
            : null,
          oauth.status === 'failed'
            ? el(doc, 'p', {
                className: 'inline-alert inline-alert--accent',
                attrs: { role: 'alert' },
                text: oauth.error ?? 'OAuth sign-in failed.',
              })
            : null,
          codeInput
            ? el(
                doc,
                'div',
                { className: 'onboarding-row' },
                needsCallbackUrl
                  ? el(doc, 'label', { className: 'field onboarding-field-grow' },
                      el(doc, 'span', { className: 'field-label', text: 'Callback URL' }), codeInput)
                  : codeInput,
                el(doc, 'button', {
                  className: 'btn btn-accent',
                  attrs: { type: 'button' },
                  dataset: { action: 'oauth-submit-code' },
                  text: needsCallbackUrl ? 'Submit URL' : 'Submit code',
                  on: {
                    click: () => {
                      const code = codeInput.value.trim();
                      if (urlError && !isOpenAICallback(code)) {
                        urlError.textContent = 'Copy the full callback URL, including everything after the question mark.';
                        urlError.hidden = false;
                        codeInput.value = '';
                        return;
                      }
                      if (urlError) urlError.hidden = true;
                      if (!code) return;
                      codeInput.value = '';
                      callbacks.onSubmitOAuthCode(oauth.sessionId, code);
                    },
                  },
                }),
              )
            : null,
          urlError,
          oauth.status === 'pending'
            ? el(doc, 'button', {
                className: 'btn btn-ghost',
                attrs: { type: 'button' },
                dataset: { action: 'oauth-cancel' },
                text: 'Cancel',
                on: { click: () => callbacks.onCancelOAuth(oauth.sessionId) },
              })
            : null,
        ),
      );
    }
  } else if (mode === 'apikey') {
    const providerSelect = el(
      doc,
      'select',
      {
        className: 'input',
        attrs: { 'aria-label': 'API key provider' },
      },
      ...providers.filter(p => p.supportsApiKey !== false).map((provider) =>
        el(doc, 'option', {
          attrs: {
            value: provider.providerId,
            selected: provider.providerId === activeProviderId ? true : undefined,
          },
          text: provider.configured ? `${provider.name} (configured)` : provider.name,
        }),
      ),
    );
    syncSelectValue(providerSelect, activeProviderId);
    providerSelect.addEventListener('change', () => {
      activeProviderId = providerSelect.value;
      callbacks.onSelectProvider(providerSelect.value);
    });

    const apiKeyInput = el(doc, 'input', {
      className: 'input',
      attrs: {
        type: 'password',
        placeholder: 'Paste API key',
        'aria-label': 'API key',
        autocomplete: 'off',
      },
      dataset: { field: 'api-key' },
    });

    const submitKey = (): void => {
      const targetProvider = providerSelect.value || activeProviderId;
      const trimmedKey = apiKeyInput.value.trim();
      apiKeyInput.value = '';
      if (!targetProvider || trimmedKey.length === 0) {
        return;
      }
      callbacks.onSubmitApiKey(targetProvider, trimmedKey);
    };

    authPanelChildren.push(
      el(
        doc,
        'label',
        { className: 'field' },
        el(doc, 'span', { className: 'field-label', text: 'Provider' }),
        providerSelect,
      ),
      el(
        doc,
        'div',
        { className: 'onboarding-row' },
        el(
          doc,
          'label',
          { className: 'field onboarding-field-grow' },
          el(doc, 'span', { className: 'field-label', text: 'API key' }),
          apiKeyInput,
        ),
        el(doc, 'button', {
          className: 'btn btn-accent',
          attrs: { type: 'button' },
          dataset: { action: 'save-api-key' },
          text: 'Save API key',
          on: { click: submitKey },
        }),
      ),
    );
  } else if (mode === 'local') {
    const baseUrlInput = el(doc, 'input', {
      className: 'input',
      attrs: {
        type: 'text',
        placeholder: 'http://127.0.0.1:11434/v1',
        'aria-label': 'Local endpoint base URL',
      },
      dataset: { field: 'local-base-url' },
    });
    baseUrlInput.value = callbacks.localBaseUrl ?? '';
    baseUrlInput.addEventListener('input', () => {
      callbacks.onLocalBaseUrlChange?.(baseUrlInput.value);
    });

    authPanelChildren.push(
      el(
        doc,
        'div',
        { className: 'onboarding-row' },
        el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: {
            type: 'button',
            disabled: callbacks.localProbing ? true : undefined,
          },
          dataset: { action: 'probe-local' },
          text: callbacks.localProbing ? 'Probing…' : 'Probe local endpoints',
          on: { click: () => callbacks.onProbeLocal() },
        }),
      ),
      el(
        doc,
        'div',
        { className: 'onboarding-row' },
        baseUrlInput,
        el(doc, 'button', {
          className: 'btn btn-ghost',
          attrs: {
            type: 'button',
            disabled: callbacks.localProbing ? true : undefined,
          },
          dataset: { action: 'probe-local-url' },
          text: 'Probe URL',
          on: {
            click: () => {
              const url = baseUrlInput.value.trim();
              if (url.length > 0) {
                callbacks.onProbeLocal(url);
              }
            },
          },
        }),
      ),
    );

    if (callbacks.localError) {
      authPanelChildren.push(
        el(doc, 'p', {
          className: 'inline-alert inline-alert--accent',
          attrs: { role: 'alert' },
          text: callbacks.localError,
        }),
      );
    }

    const candidates = callbacks.localCandidates ?? [];
    if (candidates.length > 0) {
      authPanelChildren.push(
        el(
          doc,
          'ul',
          { className: 'candidate-list' },
          ...candidates.map((candidate) =>
            el(
              doc,
              'li',
              { className: 'candidate-item' },
              el(
                doc,
                'div',
                { className: 'candidate-meta' },
                el(doc, 'strong', { text: `${candidate.name} · ${candidate.modelId}` }),
                el(doc, 'code', { className: 'candidate-url', text: candidate.baseUrl }),
              ),
              el(doc, 'button', {
                className: 'btn btn-accent',
                attrs: { type: 'button' },
                dataset: { action: 'use-local-candidate' },
                text: 'Use model',
                on: { click: () => callbacks.onSaveLocalCandidate(candidate) },
              }),
            ),
          ),
        ),
      );
    }
  }

  if (mode !== 'model') children.push(
    el(doc, 'div', { className: 'onboarding-auth-panel', attrs: { role: 'tabpanel' } }, ...authPanelChildren),
  );

  if (callbacks.authError) {
    children.push(
      el(doc, 'p', {
        className: 'inline-alert inline-alert--accent',
        attrs: { role: 'alert' },
        text: callbacks.authError,
      }),
    );
  }

  if (callbacks.onReturn) {
    children.push(el(doc, 'button', { className: 'btn btn-secondary', attrs: { type: 'button' },
      text: 'Back to providers', on: { click: callbacks.onReturn } }));
    return el(doc, 'div', { className: 'onboarding-step' }, ...children);
  }
  const activeProvider = providers.find((p) => p.providerId === activeProviderId);
  const availableModels =
    activeProvider?.models ?? (activeProvider?.defaultModel ? [activeProvider.defaultModel] : []);

  const modelControl =
    availableModels.length > 0
      ? el(
          doc,
          'select',
          {
            className: 'input',
            attrs: { 'aria-label': 'Default model' },
            dataset: { field: 'default-model' },
          },
          !availableModels.includes(activeModelId) ? el(doc, 'option', {
            attrs: { value: activeModelId, selected: true, disabled: true },
            text: `${activeModelId} (unavailable) — choose another model`,
          }) : null,
          ...availableModels.map((modelId) =>
            el(doc, 'option', {
              attrs: {
                value: modelId,
                selected: modelId === activeModelId ? true : undefined,
              },
              text: modelId,
            }),
          ),
        )
      : el(doc, 'input', {
          className: 'input',
          attrs: {
            type: 'text',
            placeholder: 'Model identifier',
            'aria-label': 'Default model',
          },
          dataset: { field: 'default-model' },
        });

  if (availableModels.length > 0) syncSelectValue(modelControl as HTMLSelectElement, activeModelId);
  else modelControl.value = activeModelId;

  const canContinue = () => !callbacks.saving && !!modelControl.value.trim() &&
    (!availableModels.length || availableModels.includes(modelControl.value));
  const proceed = el(doc, 'button', {
    className: 'btn btn-accent',
    attrs: { type: 'button' },
    dataset: { action: 'onboarding-continue' },
    text: callbacks.saving ? 'Saving…' : 'Continue',
    on: {
      click: () => {
        if (activeProviderId && canContinue()) {
          callbacks.onContinueToStep2(activeProviderId, modelControl.value.trim());
        }
      },
    },
  });
  proceed.disabled = !canContinue();
  modelControl.addEventListener(availableModels.length ? 'change' : 'input', () => {
    proceed.disabled = !canContinue();
    callbacks.onSelectModel(modelControl.value);
  });

  children.push(
    el(
      doc,
      'div',
      { className: 'onboarding-default-model' },
      el(
        doc,
        'label',
        { className: 'field onboarding-field-grow' },
        el(doc, 'span', { className: 'field-label', text: 'Default model' }),
        modelControl,
      ),
    ),
    el(
      doc,
      'div',
      { className: 'onboarding-actions' },
      proceed,
    ),
  );

  return el(doc, 'div', { className: 'onboarding-step' }, ...children);
}

function renderStep2(
  doc: Document,
  state: WebAppState,
  callbacks: OnboardingCallbacks,
): HTMLElement {
  const profile = state.profile;
  const systemdActive = profile?.systemdUserActive === true;

  const profileRows: Array<Node | null> = [];
  if (profile) {
    profileRows.push(renderProfileRow(doc, 'Distro', profile.distro.prettyName || profile.distro.name));
    profileRows.push(renderProfileRow(doc, 'Kernel', `${profile.kernel} (${profile.arch})`));
    profileRows.push(renderProfileRow(doc, 'Session', formatSessionSummary(profile)));
    profileRows.push(
      renderProfileRow(
        doc,
        'Package managers',
        profile.packageManagers.length > 0 ? profile.packageManagers.join(', ') : 'None detected',
      ),
    );
    profileRows.push(renderProfileRow(doc, 'CPU', formatCpuSummary(profile)));
    profileRows.push(renderProfileRow(doc, 'Memory', `${profile.memoryGb} GB`));
    if (profile.gpus && profile.gpus.length > 0) {
      profileRows.push(renderProfileRow(doc, 'GPU', profile.gpus.join(', ')));
    }
  } else {
    profileRows.push(
      renderProfileRow(doc, 'Status', 'Machine profile is still loading or unavailable.'),
    );
  }

  const systemdSection = el(
    doc,
    'div',
    { className: 'onboarding-card' },
    el(
      doc,
      'div',
      { className: 'onboarding-card-header' },
      el(doc, 'h3', { className: 'section-heading', text: 'Background daemon (systemd --user)' }),
      el(doc, 'span', {
        className: systemdActive ? 'status-pill status-pill--sage' : 'status-pill status-pill--accent',
        text: systemdActive ? 'Active' : 'Inactive',
      }),
    ),
    systemdActive
      ? el(doc, 'p', {
          className: 'section-hint',
          text: 'tilde-agentd.service is active for your user session.',
        })
      : el(
          doc,
          'div',
          { className: 'systemd-hint' },
          el(doc, 'p', {
            className: 'section-hint',
            text: `Start it automatically with systemd, or rerun ${INSTALL_SCRIPT_HINT} if the unit is not installed yet:`,
          }),
          el(
            doc,
            'div',
            { className: 'snippet-row' },
            el(doc, 'code', { className: 'snippet-code', text: SYSTEMD_ENABLE_CMD }),
            el(doc, 'button', {
              className: 'btn btn-secondary',
              attrs: { type: 'button', 'aria-label': `Copy ${SYSTEMD_ENABLE_CMD}` },
              dataset: { action: 'copy-systemd' },
              text: 'Copy',
              on: { click: () => callbacks.onCopyText(SYSTEMD_ENABLE_CMD) },
            }),
          ),
        ),
  );

  return el(
    doc,
    'div',
    { className: 'onboarding-step' },
    el(
      doc,
      'div',
      { className: 'onboarding-card' },
      el(doc, 'h3', { className: 'section-heading', text: 'Detected machine profile' }),
      el(doc, 'dl', { className: 'profile-grid' }, ...profileRows),
    ),
    systemdSection,
    el(
      doc,
      'div',
      { className: 'onboarding-actions' },
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'onboarding-back' },
        text: 'Back',
        on: { click: () => callbacks.onBackToStep1() },
      }),
      el(doc, 'button', {
        className: 'btn btn-accent',
        attrs: { type: 'button' },
        dataset: { action: 'onboarding-finish' },
        text: 'Finish',
        on: { click: () => callbacks.onFinish() },
      }),
    ),
  );
}

/**
 * Renders the 2-step onboarding wizard matching `tilde setup`.
 */
export function renderOnboarding(
  doc: Document,
  state: WebAppState,
  callbacks: OnboardingCallbacks,
): HTMLElement {
  const stepLabel =
    callbacks.step === 1
      ? 'Step 1 of 2 · Provider & model'
      : 'Step 2 of 2 · Machine profile';

  const header = el(
    doc,
    'div',
    { className: 'onboarding-header' },
    el(doc, 'span', { className: 'brand-tilde', attrs: { 'aria-hidden': 'true' }, text: '~' }),
    el(
      doc,
      'div',
      { className: 'onboarding-heading-group' },
      el(doc, 'h2', {
        className: 'panel-title',
        id: 'onboarding-title',
        text: callbacks.onReturn ? 'Connect a provider' : 'Welcome to Tilde',
      }),
      el(doc, 'p', { className: 'onboarding-step-label', text: callbacks.onReturn ? 'Your default model stays the same.' : stepLabel }),
    ),
  );

  const body =
    callbacks.step === 1
      ? renderStep1(doc, state, callbacks)
      : renderStep2(doc, state, callbacks);

  const panel = el(
    doc,
    'section',
    {
      className: 'panel onboarding-panel',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'onboarding-title',
      },
      dataset: { step: String(callbacks.step) },
    },
    header,
    callbacks.onOpenSecurity && el(doc, 'button', {
      className: 'btn btn-secondary', attrs: { type: 'button' },
      text: 'Security & devices', on: { click: callbacks.onOpenSecurity },
    }),
    body,
  );

  return el(
    doc,
    'div',
    {
      className: 'modal-backdrop onboarding-backdrop',
      dataset: { open: state.onboardingOpen ? 'true' : 'false' },
    },
    panel,
  );
}
