import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  LocalModelCandidate,
  MachineProfile,
  PiAuthStatus,
  ProviderAuthStatus,
  TildeConfig,
  TildeEvent,
  TildeRpcMethod,
  TildeRpcMethods,
} from '@tilde/protocol';
import { createAppStore, type ThemePreference, type WebAppState } from '../client/state.js';
import type { TildeTransport, TransportStatus } from '../client/transport.js';
import { mountTildeWebApp } from '../client/main.js';
import {
  renderOnboarding,
  type OnboardingAuthMode,
  type OnboardingCallbacks,
} from '../client/views/onboarding.js';
import { renderSettingsDrawer, type SettingsCallbacks } from '../client/views/settings.js';
import { createFakeDocument, FakeElement, FakeEvent } from './fake-dom.js';

function makeProfile(overrides: Partial<MachineProfile> = {}): MachineProfile {
  return {
    hostname: 'archbox',
    distro: { id: 'arch', name: 'Arch Linux', version: 'rolling', prettyName: 'Arch Linux' },
    kernel: '6.12.4-arch1-1',
    arch: 'x86_64',
    initSystem: 'systemd',
    systemdUserActive: false,
    packageManagers: ['pacman', 'yay'],
    session: { sessionType: 'wayland', desktop: 'hyprland' },
    shell: '/bin/zsh',
    cpuModel: 'AMD Ryzen 7 7840U',
    cpuCores: 16,
    memoryGb: 32,
    gpus: ['AMD Radeon 780M'],
    collectedAt: '2026-12-19T07:00:00.000Z',
    ...overrides,
  };
}

function makeProviders(): ProviderAuthStatus[] {
  return [
    {
      providerId: 'openai-codex',
      name: 'OpenAI Codex',
      kind: 'builtin',
      configured: false,
      supportsOAuth: true,
      models: ['gpt-5-codex', 'gpt-5'],
      defaultModel: 'gpt-5-codex',
    },
    {
      providerId: 'anthropic',
      name: 'Anthropic',
      kind: 'builtin',
      configured: false,
      supportsOAuth: false,
      models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
      defaultModel: 'claude-sonnet-4-5',
    },
  ];
}

function makeState(overrides: Partial<WebAppState> = {}): WebAppState {
  return createAppStore({
    profile: makeProfile(),
    providers: makeProviders(),
    ...overrides,
  }).getState();
}

function click(el: FakeElement): void {
  el.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
}

function findButtonByText(root: FakeElement, pattern: RegExp): FakeElement | undefined {
  return root.querySelectorAll('button').find((btn) => pattern.test(btn.textContent.trim()));
}

class FakeKeyboardEvent extends FakeEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;

  constructor(
    key: string,
    init?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean },
  ) {
    super('keydown', { bubbles: true, cancelable: true });
    this.key = key;
    this.ctrlKey = init?.ctrlKey ?? false;
    this.metaKey = init?.metaKey ?? false;
    this.shiftKey = init?.shiftKey ?? false;
    this.altKey = init?.altKey ?? false;
  }
}

function makeOnboardingCallbacks(
  overrides: Partial<OnboardingCallbacks> = {},
): OnboardingCallbacks {
  return {
    step: 1,
    authMode: 'oauth',
    selectedProviderId: 'openai-codex',
    selectedModelId: 'gpt-5-codex',
    onSelectAuthMode: () => undefined,
    onContinueWithPiAuth: () => undefined,
    onSelectProvider: () => undefined,
    onSelectModel: () => undefined,
    onStartOAuth: () => undefined,
    onSubmitOAuthCode: () => undefined,
    onCancelOAuth: () => undefined,
    onSubmitApiKey: () => undefined,
    onProbeLocal: () => undefined,
    onSaveLocalCandidate: () => undefined,
    onContinueToStep2: () => undefined,
    onBackToStep1: () => undefined,
    onFinish: () => undefined,
    onCopyText: () => undefined,
    ...overrides,
  };
}

function makeSettingsCallbacks(overrides: Partial<SettingsCallbacks> = {}): SettingsCallbacks {
  return {
    onMemoryDraftChange: () => undefined,
    onSaveMemory: () => undefined,
    onReloadMemory: () => undefined,
    onRefreshProfile: () => undefined,
    onSelectDefaultModel: () => undefined,
    onRerunSetup: () => undefined,
    onSelectTheme: () => undefined,
    onEnableNotifications: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

function createFakeTransport() {
  const eventListeners = new Set<(event: TildeEvent) => void>();
  const statusListeners = new Set<(status: TransportStatus, detail?: string) => void>();
  const visibilityCalls: boolean[] = [];
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  let closed = false;

  const transport: TildeTransport = {
    async session() { return { mode: "local", phase: "local", stableUrl: false }; },
    async sessionAction() {},
    async devices() { return { currentId: "", devices: [] }; },
    async call<M extends TildeRpcMethod>(
      method: M,
      params: TildeRpcMethods[M]['params'],
    ): Promise<TildeRpcMethods[M]['result']> {
      rpcCalls.push({ method, params });
      if (method === 'config.get') {
        return { defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' } as TildeRpcMethods[M]['result'];
      }
      if (method === 'profile.get') {
        return makeProfile() as TildeRpcMethods[M]['result'];
      }
      if (method === 'auth.listProviders') {
        return makeProviders() as TildeRpcMethods[M]['result'];
      }
      if (method === 'auth.detectPi') {
        return { found: false, path: '/home/dev/.pi/agent/auth.json', providers: [] } as TildeRpcMethods[M]['result'];
      }
      if (method === 'memory.get') {
        return { content: '# Memory\n' } as TildeRpcMethods[M]['result'];
      }
      if (method === 'conversations.list') {
        return [] as TildeRpcMethods[M]['result'];
      }
      if (method === 'tasks.list') {
        return [] as TildeRpcMethods[M]['result'];
      }
      if (method === 'events.subscribe') {
        return { ok: true, subscribed: true } as TildeRpcMethods[M]['result'];
      }
      return { ok: true } as TildeRpcMethods[M]['result'];
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    setVisible(visible) {
      visibilityCalls.push(visible);
    },
    async connect() {
      for (const listener of [...statusListeners]) {
        listener('connected');
      }
    },
    close() {
      closed = true;
    },
  };

  return {
    transport,
    visibilityCalls,
    rpcCalls,
    isClosed: () => closed,
    emitStatus(status: TransportStatus, detail?: string) {
      for (const listener of [...statusListeners]) {
        listener(status, detail);
      }
    },
    emitEvent(event: TildeEvent) {
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    },
  };
}

describe('renderOnboarding', () => {
  it('explains the OpenAI loopback page and submits the full private callback from the same flow', () => {
    const doc = createFakeDocument();
    const sent: string[] = [];
    const panel = renderOnboarding(doc.asDocument(), makeState({
      onboardingOpen: true,
      providers: [{ ...makeProviders()[0]!, providerId: 'openai', name: 'OpenAI' }],
    }), makeOnboardingCallbacks({
      selectedProviderId: 'openai',
      oauth: {
        sessionId: 'login', providerId: 'openai', status: 'pending', acceptsManualCode: true,
        authUrl: 'https://auth.example.test/', instructions: 'Complete sign-in.',
      },
      onSubmitOAuthCode: (id, value) => { assert.equal(id, 'login'); sent.push(value); },
    })) as unknown as FakeElement;
    assert.match(panel.textContent, /127\.0\.0\.1:1455/);
    assert.match(panel.textContent, /address bar/i);
    assert.match(panel.textContent, /private|never share/i);
    const input = panel.querySelector('[data-field="oauth-code"]')!;
    assert.equal(input.getAttribute('aria-label'), 'Callback URL');
    assert.match(panel.textContent, /Callback URL/);
    assert.equal(input.getAttribute('autocomplete'), 'off');
    const submit = findButtonByText(panel, /Submit URL/)!;
    input.value = 'incomplete-code';
    click(submit);
    assert.deepEqual(sent, []);
    assert.match(panel.querySelector('[role="alert"]')!.textContent, /full.*URL/i);
    const url = 'http://127.0.0.1:1455/auth/callback?code=example&state=test&client_id=client';
    input.value = url;
    click(submit);
    assert.deepEqual(sent, [url]);
    assert.equal(input.value, '');
    assert.doesNotMatch(panel.textContent, /incomplete-code|code=example/);
  });

  it('Onboarding Step 1 renders detected Pi auth continue action, OAuth start/manual-code/cancel controls, API key submit, and local probe flow', () => {
    const doc = createFakeDocument();
    const events: string[] = [];
    const piAuth: PiAuthStatus = {
      found: true,
      path: '/home/user/.pi/agent/auth.json',
      providers: ['anthropic', 'openai-codex'],
    };

    const oauthView = renderOnboarding(
      doc.asDocument(),
      makeState({
        onboardingOpen: true,
        oauth: {
          sessionId: 'sess-1',
          providerId: 'openai-codex',
          status: 'pending',
        },
      }),
      makeOnboardingCallbacks({
        step: 1,
        authMode: 'oauth',
        piAuth,
        oauth: {
          sessionId: 'sess-1',
          providerId: 'openai-codex',
          authUrl: 'https://auth.example.com/device',
          deviceCode: 'ABCD-1234',
          instructions: 'Open the link and enter the code.',
          acceptsManualCode: true,
          status: 'pending',
        },
        onSelectAuthMode: (mode: OnboardingAuthMode) => events.push(`mode:${mode}`),
        onContinueWithPiAuth: () => events.push('pi-continue'),
        onStartOAuth: (providerId) => events.push(`oauth-start:${providerId}`),
        onSubmitOAuthCode: (sessionId, code) => events.push(`oauth-code:${sessionId}:${code}`),
        onCancelOAuth: (sessionId) => events.push(`oauth-cancel:${sessionId}`),
        onContinueToStep2: (provider, model) => events.push(`next:${provider}:${model}`),
      }),
    ) as unknown as FakeElement;

    assert.match(oauthView.textContent, /cloud provider.*machine profile.*memory/i);
    assert.match(oauthView.textContent, /shell commands.*your user account/i);
    const piButton = findButtonByText(oauthView, /Continue with detected Pi auth/i);
    assert.ok(piButton);
    click(piButton);

    const authLink = oauthView.querySelector('a');
    assert.ok(authLink);
    assert.equal(authLink.getAttribute('href'), 'https://auth.example.com/device');
    assert.equal(authLink.getAttribute('target'), '_blank');
    assert.equal(authLink.getAttribute('rel'), 'noopener noreferrer');
    assert.match(oauthView.textContent, /ABCD-1234/);

    const startBtn = findButtonByText(oauthView, /Start sign-in/i);
    assert.ok(startBtn && startBtn.hasAttribute('disabled'));
    click(startBtn);

    const codeInput = oauthView.querySelector('input[data-field="oauth-code"]');
    assert.ok(codeInput);
    codeInput.value = 'manual-999';
    const submitCodeBtn = findButtonByText(oauthView, /Submit code/i);
    assert.ok(submitCodeBtn);
    click(submitCodeBtn);
    assert.equal(codeInput.value, '');

    const cancelBtn = findButtonByText(oauthView, /Cancel/i);
    assert.ok(cancelBtn);
    click(cancelBtn);

    const apiTab = oauthView.querySelector('button[data-auth-mode="apikey"]');
    assert.ok(apiTab);
    click(apiTab);

    const continueBtn = findButtonByText(oauthView, /Continue$/i);
    assert.ok(continueBtn);
    click(continueBtn);

    assert.deepEqual(events, [
      'pi-continue',
      'oauth-code:sess-1:manual-999',
      'oauth-cancel:sess-1',
      'mode:apikey',
      'next:openai-codex:gpt-5-codex',
    ]);

    // Unsafe OAuth URL must never be emitted as an anchor href.
    const unsafeOAuthView = renderOnboarding(
      doc.asDocument(),
      makeState({ onboardingOpen: true }),
      makeOnboardingCallbacks({
        step: 1,
        authMode: 'oauth',
        oauth: {
          sessionId: 'sess-unsafe',
          providerId: 'openai-codex',
          authUrl: 'javascript:alert(1)',
          instructions: 'Sign in',
          acceptsManualCode: false,
          status: 'pending',
        },
      }),
    ) as unknown as FakeElement;
    assert.equal(unsafeOAuthView.querySelector('a'), null);

    // API key tab clears password input immediately upon submit.
    const apiEvents: string[] = [];
    const apiKeyView = renderOnboarding(
      doc.asDocument(),
      makeState({ onboardingOpen: true }),
      makeOnboardingCallbacks({
        step: 1,
        authMode: 'apikey',
        selectedProviderId: 'anthropic',
        onSubmitApiKey: (providerId, key) => apiEvents.push(`${providerId}:${key}`),
      }),
    ) as unknown as FakeElement;

    const apiInput = apiKeyView.querySelector('input[type="password"]');
    assert.ok(apiInput);
    apiInput.value = 'sk-test-secret-123';
    const saveKeyBtn = findButtonByText(apiKeyView, /Save API key/i);
    assert.ok(saveKeyBtn);
    click(saveKeyBtn);
    assert.equal(apiInput.value, '');
    assert.deepEqual(apiEvents, ['anthropic:sk-test-secret-123']);

    // Local endpoint probe and candidate selection flow.
    const localEvents: string[] = [];
    const candidate: LocalModelCandidate = {
      name: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'llama3.2:latest',
    };
    const localView = renderOnboarding(
      doc.asDocument(),
      makeState({ onboardingOpen: true }),
      makeOnboardingCallbacks({
        step: 1,
        authMode: 'local',
        localCandidates: [candidate],
        onProbeLocal: (baseUrl) => localEvents.push(`probe:${baseUrl ?? 'auto'}`),
        onSaveLocalCandidate: (selected) => localEvents.push(`save:${selected.baseUrl}:${selected.modelId}`),
      }),
    ) as unknown as FakeElement;

    const probeBtn = findButtonByText(localView, /Probe local/i);
    assert.ok(probeBtn);
    click(probeBtn);

    const urlInput = localView.querySelector('input[data-field="local-base-url"]');
    assert.ok(urlInput);
    urlInput.value = 'http://127.0.0.1:8080/v1';
    const probeUrlBtn = findButtonByText(localView, /Probe URL/i);
    assert.ok(probeUrlBtn);
    click(probeUrlBtn);

    const useModelBtn = findButtonByText(localView, /Use model/i);
    assert.ok(useModelBtn);
    click(useModelBtn);

    assert.deepEqual(localEvents, [
      'probe:auto',
      'probe:http://127.0.0.1:8080/v1',
      'save:http://127.0.0.1:11434/v1:llama3.2:latest',
    ]);
  });

  it('Onboarding Step 2 displays machine profile and systemd --user inactive copyable hint without shortcut snippets', () => {
    const doc = createFakeDocument();
    const copied: string[] = [];
    let finished = false;
    let wentBack = false;

    const view = renderOnboarding(
      doc.asDocument(),
      makeState({
        onboardingOpen: true,
        profile: makeProfile({ systemdUserActive: false }),
      }),
      makeOnboardingCallbacks({
        step: 2,
        onCopyText: (text) => copied.push(text),
        onBackToStep1: () => {
          wentBack = true;
        },
        onFinish: () => {
          finished = true;
        },
      }),
    ) as unknown as FakeElement;

    assert.match(view.textContent, /Arch Linux/);
    assert.match(view.textContent, /6\.12\.4-arch1-1/);
    assert.match(view.textContent, /hyprland/i);
    assert.match(view.textContent, /pacman/);
    assert.match(view.textContent, /AMD Ryzen 7 7840U/);
    assert.match(view.textContent, /32\s*GB/i);
    assert.match(view.textContent, /AMD Radeon 780M/);
    assert.match(view.textContent, /systemctl --user enable --now tilde-agentd\.service/);
    assert.match(view.textContent, /\.\/scripts\/install\.sh/);
    assert.doesNotMatch(view.textContent, /tilde web --app/);
    assert.equal(view.querySelector('button[data-action="copy-shortcut"]'), null);

    const copySystemdBtn = view.querySelector('button[data-action="copy-systemd"]');
    assert.ok(copySystemdBtn);
    click(copySystemdBtn);

    const backBtn = findButtonByText(view, /Back/i);
    assert.ok(backBtn);
    click(backBtn);

    const finishBtn = findButtonByText(view, /Finish/i);
    assert.ok(finishBtn);
    click(finishBtn);

    assert.deepEqual(copied, ['systemctl --user enable --now tilde-agentd.service']);
    assert.equal(wentBack, true);
    assert.equal(finished, true);
  });

  it('keeps OAuth provider dropdown, default model picker, and Continue payload in sync when a non-OAuth provider is first and selected', () => {
    const doc = createFakeDocument();
    const events: string[] = [];
    const nonOAuthFirst: ProviderAuthStatus[] = [
      {
        providerId: 'anthropic',
        name: 'Anthropic',
        kind: 'builtin',
        configured: false,
        supportsOAuth: false,
        models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
        defaultModel: 'claude-sonnet-4-5',
      },
      {
        providerId: 'openai-codex',
        name: 'OpenAI Codex',
        kind: 'builtin',
        configured: false,
        supportsOAuth: true,
        models: ['gpt-5-codex', 'gpt-5'],
        defaultModel: 'gpt-5-codex',
      },
    ];

    const view = renderOnboarding(
      doc.asDocument(),
      makeState({
        onboardingOpen: true,
        providers: nonOAuthFirst,
        selectedProviderId: 'anthropic',
        selectedModelId: 'claude-sonnet-4-5',
      }),
      makeOnboardingCallbacks({
        step: 1,
        authMode: 'oauth',
        selectedProviderId: 'anthropic',
        selectedModelId: 'claude-sonnet-4-5',
        onContinueToStep2: (provider, model) => events.push(`next:${provider}:${model}`),
      }),
    ) as unknown as FakeElement;

    const oauthSelect = view.querySelector('select[aria-label="OAuth provider"]');
    assert.ok(oauthSelect);
    assert.equal(oauthSelect.value, 'openai-codex');

    const modelSelect = view.querySelector('select[data-field="default-model"]');
    assert.ok(modelSelect);
    assert.equal(modelSelect.value, 'gpt-5-codex');
    assert.deepEqual(
      modelSelect.querySelectorAll('option').map((opt) => opt.getAttribute('value')),
      ['gpt-5-codex', 'gpt-5'],
    );

    const continueBtn = view.querySelector('button[data-action="onboarding-continue"]');
    assert.ok(continueBtn);
    click(continueBtn);
    assert.deepEqual(events, ['next:openai-codex:gpt-5-codex']);
  });
});

describe('renderSettingsDrawer', () => {
  it('Settings drawer edits and saves living memory via memory.set, triggers profile.refresh, and switches Dark/Light/System theme', () => {
    const doc = createFakeDocument();
    const calls: string[] = [];
    const themes: ThemePreference[] = [];

    const state = makeState({
      settingsOpen: true,
      theme: 'system',
      memory: '# Initial memory\n',
      config: { defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' } as TildeConfig,
    });

    const drawer = renderSettingsDrawer(
      doc.asDocument(),
      state,
      makeSettingsCallbacks({
        memoryDraft: '# Initial memory\n- Prefers dark espresso\n',
        notificationPermission: 'default',
        onMemoryDraftChange: (value) => calls.push(`draft:${value.length}`),
        onSaveMemory: (value) => calls.push(`save:${value}`),
        onReloadMemory: () => calls.push('reload-memory'),
        onRefreshProfile: () => calls.push('refresh-profile'),
        onSelectDefaultModel: (p, m) => calls.push(`model:${p}:${m}`),
        onRerunSetup: () => calls.push('rerun-setup'),
        onSelectTheme: (theme) => themes.push(theme),
        onEnableNotifications: () => calls.push('enable-notifications'),
        onClose: () => calls.push('close'),
      }),
    ) as unknown as FakeElement;

    assert.equal(drawer.querySelector('[data-field="settings-model"]')!.children.length, 1);
    const dirtyIndicator = drawer.querySelector('[data-dirty="true"]');
    assert.ok(dirtyIndicator);
    assert.match(dirtyIndicator.textContent, /Unsaved/i);

    const saveBtn = drawer.querySelector('button[data-action="save-memory"]');
    assert.ok(saveBtn);
    click(saveBtn);

    const reloadBtn = drawer.querySelector('button[data-action="reload-memory"]');
    assert.ok(reloadBtn);
    click(reloadBtn);

    const refreshBtn = drawer.querySelector('button[data-action="refresh-profile"]');
    assert.ok(refreshBtn);
    click(refreshBtn);

    const rerunBtn = drawer.querySelector('button[data-action="rerun-setup"]');
    assert.ok(rerunBtn);
    click(rerunBtn);

    const darkBtn = drawer.querySelector('button[data-theme-choice="dark"]');
    const lightBtn = drawer.querySelector('button[data-theme-choice="light"]');
    const systemBtn = drawer.querySelector('button[data-theme-choice="system"]');
    assert.ok(darkBtn && lightBtn && systemBtn);
    click(darkBtn);
    click(lightBtn);
    click(systemBtn);

    const notifyBtn = drawer.querySelector('button[data-action="enable-notifications"]');
    assert.ok(notifyBtn);
    click(notifyBtn);

    const closeBtn = drawer.querySelector('button[aria-label="Close settings"]');
    assert.ok(closeBtn);
    click(closeBtn);

    assert.deepEqual(themes, ['dark', 'light', 'system']);
    assert.ok(calls.includes('save:# Initial memory\n- Prefers dark espresso\n'));
    assert.ok(calls.includes('reload-memory'));
    assert.ok(calls.includes('refresh-profile'));
    assert.ok(calls.includes('rerun-setup'));
    assert.ok(calls.includes('enable-notifications'));
    assert.ok(calls.includes('close'));
    assert.equal(drawer.querySelector('button[data-action="copy-shortcut"]'), null);
    assert.doesNotMatch(drawer.textContent, /tilde web --app/);
  });

  it('shows dated profile conflicts, memory history/undo/clear, per-chat off-switch caveats, and Review/Undo after Memory updated (M3.2)', () => {
    const doc = createFakeDocument();
    const calls: string[] = [];

    const state = makeState({
      settingsOpen: true,
      memory: '# Notes\n- Runs Ubuntu\n',
      memoryRevision: 'mem:2:cur',
      memoryObservedAt: '2026-12-20T09:00:00.000Z',
      memoryOrigin: 'assistant',
      memoryProfileConflicts: [
        {
          field: 'distro',
          noteExcerpt: '- Runs Ubuntu',
          noteObservedAt: '2026-12-20T09:00:00.000Z',
          profileValue: 'Arch Linux',
          profileCollectedAt: '2026-12-19T07:00:00.000Z',
        },
      ],
      activeContext: {
        conversationId: '1',
        revision: 'ctx:1:1',
        destination: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', endpointId: '' },
        memory: true,
        skills: true,
      },
    });

    const drawer = renderSettingsDrawer(
      doc.asDocument(),
      state,
      makeSettingsCallbacks({
        section: 'Machine & memory',
        memoryHistory: [
          {
            revision: 'mem:2:cur',
            previousRevision: 'mem:1:prev',
            observedAt: '2026-12-20T09:00:00.000Z',
            origin: 'assistant',
            byteLength: 22,
            sha256: 'a'.repeat(64),
            isCurrent: true,
          },
          {
            revision: 'mem:1:prev',
            observedAt: '2026-12-19T08:00:00.000Z',
            origin: 'user',
            byteLength: 10,
            sha256: 'b'.repeat(64),
            isCurrent: false,
          },
        ],
        onClearMemory: () => calls.push('clear-memory'),
        onClearMemoryHistory: () => calls.push('clear-history'),
        onLoadMemoryHistory: () => calls.push('load-history'),
        onPreviewMemoryRevision: (rev) => calls.push(`preview:${rev}`),
        onUndoMemoryRevision: (rev) => calls.push(`undo:${rev}`),
        onToggleChatMemory: (enabled) => calls.push(`toggle-chat-memory:${enabled}`),
      }),
    ) as unknown as FakeElement;

    // Shows dated profile conflicts and explicit caveats on off-switch + backups/history.
    assert.match(drawer.textContent, /Runs Ubuntu/);
    assert.match(drawer.textContent, /Arch Linux/);
    assert.match(drawer.textContent, /2026-12-19T07:00:00\.000Z/);
    assert.match(drawer.textContent, /does not retract earlier messages/i);
    assert.match(drawer.textContent, /backups may still contain older notes/i);

    click(drawer.querySelector('button[data-action="toggle-chat-memory"]')!);
    click(drawer.querySelector('button[data-action="clear-memory"]')!);
    click(drawer.querySelector('button[data-action="clear-memory-history"]')!);
    click(drawer.querySelector('button[data-action="load-memory-history"]')!);
    const previewBtn = drawer
      .querySelectorAll('button[data-action="preview-memory-revision"]')
      .find((b) => b.dataset.revision === 'mem:1:prev');
    assert.ok(previewBtn);
    click(previewBtn);
    const undoBtn = drawer
      .querySelectorAll('button[data-action="undo-memory-revision"]')
      .find((b) => b.dataset.revision === 'mem:1:prev');
    assert.ok(undoBtn);
    click(undoBtn);

    assert.deepEqual(calls, [
      'toggle-chat-memory:false',
      'clear-memory',
      'clear-history',
      'load-history',
      'preview:mem:1:prev',
      'undo:mem:1:prev',
    ]);
  });

  it('orders favorite models first, shows profile unavailable states, and reports usage as Unavailable (M3.5)', () => {
    const doc = createFakeDocument();
    const calls: string[] = [];

    const providers = makeProviders().map((p) => ({ ...p, configured: true }));
    const state = makeState({
      settingsOpen: true,
      providers,
      config: { defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' } as TildeConfig,
      modelFavorites: [
        {
          providerId: 'openai-codex',
          modelId: 'gpt-5',
          sortOrder: 1,
          createdAt: '2026-12-25T08:00:00.000Z',
        },
      ],
      modelProfiles: [
        {
          id: 'coding',
          name: 'Coding',
          providerId: 'openai-codex',
          modelId: 'gpt-5-codex',
          effort: 'high',
          revision: 'profile:coding:1',
          updatedAt: '2026-12-25T08:00:00.000Z',
        },
        {
          id: 'offline-local',
          name: 'Offline Local',
          providerId: 'missing-local',
          modelId: 'qwen3:8b',
          revision: 'profile:offline-local:1',
          updatedAt: '2026-12-25T08:00:00.000Z',
          unavailable: true,
          unavailableReason: 'Provider "missing-local" is not configured',
        },
      ],
    });

    const drawer = renderSettingsDrawer(
      doc.asDocument(),
      state,
      makeSettingsCallbacks({
        section: 'Models',
        onToggleFavorite: (p, m, enabled) => calls.push(`fav:${p}:${m}:${enabled}`),
        onApplyProfile: (profile) => calls.push(`apply:${profile.id}`),
      }),
    ) as unknown as FakeElement;

    const select = drawer.querySelector('[data-field="settings-model"]')!;
    const firstOptionText = select.children[0]!.textContent;
    assert.match(firstOptionText, /★ OpenAI Codex · gpt-5/);
    assert.match(drawer.textContent, /Usage & cost: Unavailable/);
    assert.match(drawer.textContent, /Unavailable: Provider "missing-local" is not configured/);

    const applyButtons = drawer.querySelectorAll('button[data-action="apply-profile"]');
    const codingBtn = applyButtons.find((b) => b.dataset.profileId === 'coding')!;
    const offlineBtn = applyButtons.find((b) => b.dataset.profileId === 'offline-local')!;
    assert.equal(offlineBtn.getAttribute('disabled') !== null || offlineBtn.disabled, true);
    click(codingBtn);
    click(drawer.querySelector('button[data-action="toggle-favorite"]')!);
    assert.deepEqual(calls, ['apply:coding', 'fav:anthropic:claude-sonnet-4-5:true']);
  });

  it('does not advance state.memoryRevision on metadata-only memory_updated events without refreshing memory content (Review #4)', () => {
    const store = createAppStore({
      memory: '# Old content\n',
      memoryRevision: 'mem:1:old',
    });
    store.dispatch({
      type: 'event',
      event: {
        type: 'memory_updated',
        revision: 'mem:2:assistant',
        previousRevision: 'mem:1:old',
        origin: 'assistant',
        byteLength: 42,
        observedAt: '2026-12-25T08:10:00.000Z',
        timestamp: '2026-12-25T08:10:00.000Z',
      },
    });
    // Must stay at mem:1:old until memory.get actually refreshes state.memory!
    assert.equal(store.getState().memory, '# Old content\n');
    assert.equal(store.getState().memoryRevision, 'mem:1:old');
  });
});

describe('mountTildeWebApp', () => {
  it('keeps the reading position and composer during streaming, then follows the bottom', async (t) => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);
    const fake = createFakeTransport();
    const call = fake.transport.call.bind(fake.transport);
    const timestamp = '2026-12-19T08:00:00Z';
    const summary = { id: '1', title: 'Logs', status: 'running' as const, createdAt: timestamp, updatedAt: timestamp };
    fake.transport.call = async (method, params) => {
      if (method === 'conversations.list') return [summary] as never;
      if (method === 'conversations.get') return { summary, messages: [], pendingPlans: [] } as never;
      return call(method, params);
    };
    const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
    t.after(() => app.destroy());
    await new Promise<void>(resolve => setImmediate(resolve));
    const scroll = () => root.querySelector('.conversation-scroll')! as unknown as HTMLElement;
    const input = root.querySelector('.composer-input');
    Object.assign(scroll(), { scrollTop: 140, scrollHeight: 950, clientHeight: 300 });
    const delta = () => fake.emitEvent({ type: 'text_delta', conversationId: '1', delta: 'more ', timestamp });
    delta();
    assert.equal(scroll().scrollTop, 140);
    assert.ok(input === root.querySelector('.composer-input'));
    assert.match(scroll().textContent ?? '', /more/);
    fake.emitEvent({ type: 'conversation_updated', conversation: summary, timestamp });
    assert.equal(scroll().scrollTop, 140);
    Object.assign(scroll(), { scrollTop: 650, scrollHeight: 950, clientHeight: 300 });
    delta();
    // Fake DOM does not clamp scrollTop to the maximum as browsers do.
    assert.equal(scroll().scrollTop, 950);
    assert.match(scroll().textContent ?? '', /more more/);
  });

  it('keeps the saved provider on follow-up until the user selects a different model', async (t) => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);
    const fake = createFakeTransport();
    const call = fake.transport.call.bind(fake.transport);
    const summary = {
      id: 'local-chat', title: 'Private', status: 'idle', providerId: 'local', modelId: 'llama',
      createdAt: '2026-12-19T08:00:00Z', updatedAt: '2026-12-19T08:00:00Z',
    };
    fake.transport.call = async (method, params) => {
      if (method === 'conversations.list') return [summary] as never;
      if (method === 'conversations.get') return { summary, messages: [], pendingPlans: [] } as never;
      if (method === 'auth.listProviders') return [
        ...makeProviders().map(p => ({ ...p, configured: p.providerId === 'anthropic' })),
        { providerId: 'local', name: 'Local', configured: true, models: ['llama'] },
      ] as never;
      return call(method, params);
    };
    const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
    t.after(() => app.destroy());
    await new Promise<void>(resolve => setImmediate(resolve));
    const select = () => root.querySelector('.composer-model-select')!;
    const send = () => {
      root.querySelector('.composer-input')!.value = 'follow up';
      root.querySelector('.composer')!.dispatchEvent(new FakeEvent('submit', { cancelable: true }));
      return fake.rpcCalls.filter(c => c.method === 'conversations.send').at(-1)?.params;
    };
    assert.equal(select().value, '["local","llama"]');
    assert.deepEqual(select().children.map(option => option.value), [
      '["anthropic","claude-sonnet-4-5"]', '["anthropic","claude-opus-4-1"]', '["local","llama"]',
    ]);
    assert.deepEqual(send(), { conversationId: 'local-chat', content: 'follow up' });
    select().value = '["anthropic","claude-sonnet-4-5"]';
    select().dispatchEvent(new FakeEvent('change'));
    assert.deepEqual(send(), {
      conversationId: 'local-chat', content: 'follow up', providerId: 'anthropic', modelId: 'claude-sonnet-4-5',
    });
    fake.emitEvent({
      type: 'conversation_updated', timestamp: summary.updatedAt,
      conversation: { ...summary, status: 'idle', providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
    });
    assert.deepEqual(send(), { conversationId: 'local-chat', content: 'follow up' });
    fake.emitEvent({
      type: 'conversation_updated', timestamp: summary.updatedAt, conversation: { ...summary, status: 'idle' },
    });
    assert.equal(select().value, '["local","llama"]');
  });

  it('Main app shell shows connection status banner on reconnecting/disconnected and toggles rail on Ctrl+B', async () => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);

    const storage = new Map<string, string>();
    const fakeWin = {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
    } as unknown as Window;

    const fakeDoc = doc.asDocument() as Document & { hidden?: boolean };
    fakeDoc.hidden = false;

    const fakeTransport = createFakeTransport();
    const app = mountTildeWebApp({
      doc: fakeDoc,
      win: fakeWin,
      transport: fakeTransport.transport,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    // Initial visibility synced immediately to bridge.
    assert.equal(fakeTransport.visibilityCalls[0], true);

    // Visibility change syncs hidden state.
    fakeDoc.hidden = true;
    doc.dispatchEvent(new FakeEvent('visibilitychange'));
    assert.equal(fakeTransport.visibilityCalls.at(-1), false);

    // Ctrl+B toggles rail open and closed; Esc closes rail.
    const workspaceBefore = root.querySelector('.workspace');
    assert.ok(workspaceBefore);
    assert.equal(workspaceBefore.classList.contains('rail-open'), false);

    doc.dispatchEvent(new FakeKeyboardEvent('b', { ctrlKey: true }));
    const workspaceAfterOpen = root.querySelector('.workspace');
    assert.ok(workspaceAfterOpen);
    assert.equal(workspaceAfterOpen.classList.contains('rail-open'), true);

    doc.dispatchEvent(new FakeKeyboardEvent('Escape'));
    const workspaceAfterEsc = root.querySelector('.workspace');
    assert.ok(workspaceAfterEsc);
    assert.equal(workspaceAfterEsc.classList.contains('rail-open'), false);

    // reconnecting/disconnected show a calm status banner without replacing the workspace.
    assert.equal(root.querySelector('.connection-banner'), null);

    fakeTransport.emitStatus('reconnecting');
    const reconnectingBanner = root.querySelector('.connection-banner');
    assert.ok(reconnectingBanner);
    assert.match(reconnectingBanner.textContent, /Reconnecting/i);
    assert.ok(root.querySelector('.conversation-view'));
    assert.doesNotMatch(root.textContent, /Session expired/);

    fakeTransport.emitStatus('disconnected');
    const disconnectedBanner = root.querySelector('.connection-banner');
    assert.ok(disconnectedBanner);
    assert.match(disconnectedBanner.textContent, /Disconnected/i);
    assert.ok(root.querySelector('.conversation-view'));

    fakeTransport.emitStatus('connected');
    assert.equal(root.querySelector('.connection-banner'), null);

    app.destroy();
    assert.equal(fakeTransport.isClosed(), true);
  });

  it('preserves composer focus/selection and onboarding inputs across background text_delta events and preserves localBaseUrl across onboarding re-renders', async () => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);

    // Wire minimal activeElement/focus/selectionRange hooks on fake document for focus regression testing.
    let activeEl: FakeElement | null = null;
    const rawDoc = doc.asDocument() as Document & {
      hidden?: boolean;
      activeElement?: FakeElement | null;
    };
    rawDoc.hidden = false;
    Object.defineProperty(rawDoc, 'activeElement', {
      configurable: true,
      get: () => activeEl,
    });
    const attachFocusProps = (node: FakeElement, start?: number, end?: number): void => {
      const target = node as FakeElement & {
        selectionStart?: number;
        selectionEnd?: number;
        focus?: () => void;
        setSelectionRange?: (s: number, e: number) => void;
      };
      target.selectionStart = start;
      target.selectionEnd = end;
      target.focus = () => {
        activeEl = node;
      };
      target.setSelectionRange = (s: number, e: number) => {
        target.selectionStart = s;
        target.selectionEnd = e;
      };
    };

    const fakeWin = {
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    } as unknown as Window;

    const fakeTransport = createFakeTransport();
    const origCall = fakeTransport.transport.call.bind(fakeTransport.transport);
    fakeTransport.transport.call = async (method, params) => {
      if (method === 'config.get') {
        return {} as never;
      }
      if (method === 'auth.listProviders') {
        // Non-OAuth provider at index 0 to also exercise hydrate() ordering end-to-end.
        return [
          {
            providerId: 'anthropic',
            name: 'Anthropic',
            kind: 'builtin',
            configured: false,
            supportsOAuth: false,
            models: ['claude-sonnet-4-5'],
            defaultModel: 'claude-sonnet-4-5',
          },
          {
            providerId: 'openai-codex',
            name: 'OpenAI Codex',
            kind: 'builtin',
            configured: false,
            supportsOAuth: true,
            models: ['gpt-5-codex'],
            defaultModel: 'gpt-5-codex',
          },
        ] as never;
      }
      if (method === 'auth.probeLocal') {
        return [] as never;
      }
      return origCall(method, params);
    };

    const app = mountTildeWebApp({
      doc: rawDoc,
      win: fakeWin,
      transport: fakeTransport.transport,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Hydrate with non-OAuth provider first still selects OAuth provider and matching model on Step 1.
    const oauthSelect = root.querySelector('select[aria-label="OAuth provider"]');
    const modelSelect = root.querySelector('select[data-field="default-model"]');
    assert.ok(oauthSelect && modelSelect);
    assert.equal(oauthSelect.value, 'openai-codex');
    assert.equal(modelSelect.value, 'gpt-5-codex');

    // API key input survives background text_delta because onboardingSlot is not torn down.
    const apiTab = root.querySelector('button[data-auth-mode="apikey"]');
    assert.ok(apiTab);
    click(apiTab);
    const apiInput = root.querySelector('input[type="password"]');
    assert.ok(apiInput);
    apiInput.value = 'sk-unsaved-live-typing';
    fakeTransport.emitEvent({
      type: 'text_delta',
      conversationId: 'bg-conv',
      delta: 'hello',
      timestamp: '2026-12-19T08:00:00.000Z',
    });
    assert.equal(root.querySelector('input[type="password"]'), apiInput);
    assert.equal(apiInput.value, 'sk-unsaved-live-typing');

    // localBaseUrl input survives both background text_delta and explicit onboarding re-renders.
    const localTab = root.querySelector('button[data-auth-mode="local"]');
    assert.ok(localTab);
    click(localTab);
    const baseUrlInput = root.querySelector('input[data-field="local-base-url"]');
    assert.ok(baseUrlInput);
    baseUrlInput.value = 'http://127.0.0.1:9999/v1';
    baseUrlInput.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    const probeBtn = root.querySelector('button[data-action="probe-local"]');
    assert.ok(probeBtn);
    click(probeBtn);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const baseUrlAfterProbe = root.querySelector('input[data-field="local-base-url"]');
    assert.ok(baseUrlAfterProbe);
    assert.equal(baseUrlAfterProbe.value, 'http://127.0.0.1:9999/v1');

    // Composer focus & selectionStart/selectionEnd survive workspace re-render on event dispatch.
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName: string) => {
      const created = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'textarea') {
        attachFocusProps(created);
      }
      return created;
    };
    const finishOrBack = root.querySelector('button[data-action="onboarding-continue"]');
    assert.ok(finishOrBack);
    // Trigger a workspace re-render via Ctrl+B while composer is focused with a selection range.
    const initialComposer = root.querySelector('.composer-input');
    assert.ok(initialComposer);
    attachFocusProps(initialComposer, 2, 5);
    activeEl = initialComposer;
    doc.dispatchEvent(new FakeKeyboardEvent('b', { ctrlKey: true }));
    const restoredComposer = root.querySelector('.composer-input') as
      | (FakeElement & { selectionStart?: number; selectionEnd?: number })
      | null;
    assert.ok(restoredComposer);
    assert.equal(activeEl, restoredComposer);
    assert.equal(restoredComposer.selectionStart, 2);
    assert.equal(restoredComposer.selectionEnd, 5);

    app.destroy();
  });

  it('reloads the active conversation and clears stale streaming state on reconnect hydrate', async () => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);

    const fakeWin = {
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    } as unknown as Window;

    const fakeTransport = createFakeTransport();
    const origCall = fakeTransport.transport.call.bind(fakeTransport.transport);
    let getCount = 0;

    fakeTransport.transport.call = async (method, params) => {
      if (method === 'conversations.list') {
        return [
          {
            id: 'conv-1',
            title: 'Reconnect check',
            status: 'running',
            createdAt: '2026-12-19T08:00:00.000Z',
            updatedAt: '2026-12-19T08:00:00.000Z',
          },
        ] as never;
      }
      if (method === 'conversations.get') {
        getCount += 1;
        if (getCount === 1) {
          return {
            summary: {
              id: 'conv-1',
              title: 'Reconnect check',
              status: 'running',
              createdAt: '2026-12-19T08:00:00.000Z',
              updatedAt: '2026-12-19T08:00:00.000Z',
            },
            messages: [
              {
                id: 'm-1',
                conversationId: 'conv-1',
                role: 'user',
                content: 'Check status',
                createdAt: '2026-12-19T08:00:00.000Z',
              },
            ],
            pendingPlans: [],
          } as never;
        }
        return {
          summary: {
            id: 'conv-1',
            title: 'Reconnect check',
            status: 'awaiting_plan',
            createdAt: '2026-12-19T08:00:00.000Z',
            updatedAt: '2026-12-19T08:02:00.000Z',
          },
          messages: [
            {
              id: 'm-1',
              conversationId: 'conv-1',
              role: 'user',
              content: 'Check status',
              createdAt: '2026-12-19T08:00:00.000Z',
            },
            {
              id: 'm-2',
              conversationId: 'conv-1',
              role: 'assistant',
              content: 'Finished after disconnect.',
              createdAt: '2026-12-19T08:02:00.000Z',
            },
          ],
          pendingPlans: [
            {
              planId: 'plan-after-reconnect',
              conversationId: 'conv-1',
              summary: 'Apply pending fix',
              requiresRoot: false,
              steps: [{ kind: 'shell', command: 'echo ok' }],
              status: 'pending',
              createdAt: '2026-12-19T08:02:00.000Z',
              updatedAt: '2026-12-19T08:02:00.000Z',
            },
          ],
        } as never;
      }
      return origCall(method, params);
    };

    const app = mountTildeWebApp({
      doc: doc.asDocument(),
      win: fakeWin,
      transport: fakeTransport.transport,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Simulate pre-disconnect streaming output and activity.
    fakeTransport.emitEvent({
      type: 'text_delta',
      conversationId: 'conv-1',
      delta: 'STALE_PRE_DISCONNECT',
      timestamp: '2026-12-19T08:00:01.000Z',
    });
    fakeTransport.emitEvent({
      type: 'activity_started',
      conversationId: 'conv-1',
      activity: {
        id: 'stale-act-1',
        conversationId: 'conv-1',
        kind: 'shell',
        name: 'shell',
        title: 'Stale running command',
        status: 'running',
        startedAt: '2026-12-19T08:00:01.000Z',
      },
      timestamp: '2026-12-19T08:00:01.000Z',
    });
    assert.match(root.textContent, /STALE_PRE_DISCONNECT/);
    assert.match(root.textContent, /Stale running command/);

    // Simulate drop + reconnect.
    fakeTransport.emitStatus('disconnected');
    fakeTransport.emitStatus('connected');
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(getCount, 2);
    assert.doesNotMatch(root.textContent, /STALE_PRE_DISCONNECT/);
    assert.doesNotMatch(root.textContent, /Stale running command/);
    assert.match(root.textContent, /Finished after disconnect\./);
    assert.match(root.textContent, /Apply pending fix/);

    app.destroy();
  });

  it('surfaces rejected conversations.send and conversations.create RPC errors inline in the workspace', async () => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);

    const fakeWin = {
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    } as unknown as Window;

    const fakeTransport = createFakeTransport();
    const origCall = fakeTransport.transport.call.bind(fakeTransport.transport);
    let failCreate = true;
    let failSend = true;

    fakeTransport.transport.call = async (method, params) => {
      if (method === 'conversations.create') {
        if (failCreate) {
          throw new Error('daemon create failed');
        }
        return {
          id: 'conv-new',
          title: 'New chat',
          status: 'idle',
          createdAt: '2026-12-19T08:00:00.000Z',
          updatedAt: '2026-12-19T08:00:00.000Z',
        } as never;
      }
      if (method === 'conversations.send') {
        if (failSend) {
          throw new Error('provider quota exceeded');
        }
        return { ok: true } as never;
      }
      return origCall(method, params);
    };

    const app = mountTildeWebApp({
      doc: doc.asDocument(),
      win: fakeWin,
      transport: fakeTransport.transport,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    const sendForm = () => root.querySelector('.composer')!;
    const setDraftAndSubmit = (text: string) => {
      const textarea = root.querySelector('.composer-input')!;
      textarea.value = text;
      textarea.dispatchEvent(new FakeEvent('input', { bubbles: true }));
      sendForm().dispatchEvent(new FakeEvent('submit', { bubbles: true, cancelable: true }));
    };

    setDraftAndSubmit('hello first');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.match(root.querySelector('.run-error')?.textContent ?? '', /daemon create failed/);

    failCreate = false;
    setDraftAndSubmit('hello second');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.match(root.textContent, /hello second/);
    assert.match(root.querySelector('.run-error')?.textContent ?? '', /provider quota exceeded/);

    failSend = false;
    setDraftAndSubmit('hello retry');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(root.querySelector('.run-error'), null);

    app.destroy();
  });

  it('keeps onboarding on Step 1 with an inline prompt when Continue with detected Pi auth has no default model', async () => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);

    const fakeWin = {
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    } as unknown as Window;

    const fakeTransport = createFakeTransport();
    const origCall = fakeTransport.transport.call.bind(fakeTransport.transport);
    const configUpdates: unknown[] = [];

    fakeTransport.transport.call = async (method, params) => {
      if (method === 'config.get') {
        return {} as never;
      }
      if (method === 'auth.detectPi') {
        return {
          found: true,
          path: '/home/dev/.pi/agent/auth.json',
          providers: ['custom-pi'],
        } as never;
      }
      if (method === 'auth.listProviders') {
        return [
          {
            providerId: 'openai-codex',
            name: 'OpenAI Codex',
            kind: 'builtin',
            configured: false,
            supportsOAuth: true,
            models: ['gpt-5-codex'],
            defaultModel: 'gpt-5-codex',
          },
          {
            providerId: 'custom-pi',
            name: 'Custom Pi Provider',
            kind: 'builtin',
            configured: true,
            supportsOAuth: false,
            models: [],
          },
        ] as never;
      }
      if (method === 'config.update') {
        configUpdates.push(params);
        return params as never;
      }
      return origCall(method, params);
    };

    const app = mountTildeWebApp({
      doc: doc.asDocument(),
      win: fakeWin,
      transport: fakeTransport.transport,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    const piBtn = root.querySelector('button[data-action="pi-continue"]');
    assert.ok(piBtn);
    click(piBtn);
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(configUpdates.length, 0);
    assert.ok(root.querySelector('button[data-action="onboarding-continue"]'), 'must stay on Step 1');
    const alert = root.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.match(alert.textContent, /default model/i);
    assert.match(alert.textContent, /Custom Pi Provider/);
    const providerSelect = root.querySelector('select[aria-label="API key provider"]');
    assert.ok(providerSelect);
    assert.equal(providerSelect.value, 'custom-pi');

    app.destroy();
  });
});

it('searches configured models without losing an unavailable default', () => {
  const doc = createFakeDocument();
  const providers = makeProviders().map(p => ({ ...p, configured: true }));
  const drawer = renderSettingsDrawer(doc.asDocument(), makeState({
    providers, config: { defaultProvider: 'gone', defaultModel: 'old' },
  }), makeSettingsCallbacks({})) as unknown as FakeElement;
  const search = drawer.querySelector('input[type="search"]')!;
  search.value = 'opus';
  search.dispatchEvent(new FakeEvent('input'));
  const select = drawer.querySelector('[data-field="settings-model"]')!;
  assert.match(select.textContent, /gone · old .*unavailable/);
  assert.match(select.textContent, /opus/);
  assert.doesNotMatch(select.textContent, /gpt/);
});

it('resumes OAuth on wake, retries on socket loss and reconciles completion', async t => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const fake = createFakeTransport();
  const call = fake.transport.call;
  let configured = false;
  fake.transport.call = async (method, params) => {
    if (method === 'auth.startOAuth') return { sessionId: 'live', instructions: 'Copy token', acceptsManualCode: true } as never;
    if (method === 'config.get') return { defaultProvider: 'openai-codex', defaultModel: 'gpt-5' } as never;
    if (method === 'auth.listProviders') return [{ ...makeProviders()[0], configured }] as never;
    return call(method, params);
  };
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
  t.after(() => app.destroy());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function visibility(hidden: boolean) {
    Object.assign(doc, { hidden });
    doc.dispatchEvent(new FakeEvent('visibilitychange'));
    await tick();
  }
  await tick();
  click(root.querySelector('[data-action="oauth-start"]')!);
  await tick();
  await visibility(true);
  await visibility(false);
  assert.ok(root.querySelector('[data-field="oauth-code"]'));
  fake.emitStatus('reconnecting');
  fake.emitStatus('connected');
  await tick();
  assert.equal(root.querySelector('[data-field="oauth-code"]'), null);
  assert.match(root.textContent, /interrupted/i);
  click(root.querySelector('[data-action="oauth-start"]')!);
  await tick();
  await visibility(true);
  configured = true;
  await visibility(false);
  assert.equal(root.querySelector('.onboarding-panel'), null);
});

it('requires confirmation before removing a shared Pi credential and shows fallback access', async () => {
  const doc = createFakeDocument();
  const provider = { ...makeProviders()[1]!, configured: true, hasSavedCredential: true, authType: 'env' as const };
  const removed: string[] = [];
  const drawer = renderSettingsDrawer(doc.asDocument(), makeState({ providers: [provider] }), {
    ...makeSettingsCallbacks({}), onRemoveProvider: async id => { removed.push(id); },
  }) as unknown as FakeElement;
  assert.match(drawer.textContent, /Environment key/);
  click(findButtonByText(drawer, /Remove saved credential/)!);
  assert.match(drawer.textContent, /Pi shares/);
  assert.deepEqual(removed, []);
  click(findButtonByText(drawer, /Confirm removal/)!);
  assert.deepEqual(removed, [provider.providerId]);
});

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

it('opens the configured non-OAuth provider directly at model selection', async t => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const fake = createFakeTransport();
  const call = fake.transport.call;
  let saved: unknown;
  fake.transport.call = async (method, params) => {
    if (method === 'config.get') return { defaultProvider: 'anthropic' } as never;
    if (method === 'auth.listProviders') return makeProviders().map(p =>
      ({ ...p, configured: p.providerId === 'anthropic' })) as never;
    if (method === 'config.update') { saved = params; return params as never; }
    return call(method, params);
  };
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
  t.after(() => app.destroy());
  await nextTurn();
  assert.equal(root.querySelector('[data-field="default-model"]')?.value, 'claude-sonnet-4-5');
  assert.equal(root.querySelector('[data-action="oauth-start"]'), null);
  click(root.querySelector('[data-action="onboarding-continue"]')!);
  assert.deepEqual(saved, { defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' });
});

for (const sameEndpoint of [true, false]) {
  it(sameEndpoint ? 'merges models at an existing local endpoint' : 'keeps separate IDs for different manual endpoints', async t => {
    const doc = createFakeDocument();
    const root = doc.createElement('div');
    root.setAttribute('id', 'app');
    doc.body.appendChild(root);
    const fake = createFakeTransport();
    const call = fake.transport.call;
    const existing = { id: 'custom', name: 'Existing', baseUrl: 'http://localhost:8000/v1', models: ['old'], keyless: true };
    const baseUrl = sameEndpoint ? existing.baseUrl : 'http://localhost:9000/v1';
    let saved: unknown;
    fake.transport.call = async (method, params) => {
      if (method === 'config.get') return { customProviders: [existing] } as never;
      if (method === 'auth.probeLocal') return [{ providerId: 'custom', name: 'Custom', baseUrl, modelId: 'new' }] as never;
      if (method === 'config.update') { saved = params; return params as never; }
      return call(method, params);
    };
    const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
    t.after(() => app.destroy());
    await nextTurn();
    click(root.querySelector('[data-auth-mode="local"]')!);
    root.querySelector('[data-field="local-base-url"]')!.value = baseUrl;
    click(root.querySelector('[data-action="probe-local-url"]')!);
    await nextTurn();
    click(root.querySelectorAll('button').find(b => b.textContent === 'Use model')!);
    await nextTurn();
    assert.deepEqual(saved, {
      defaultProvider: sameEndpoint ? 'custom' : 'custom-2', defaultModel: 'new',
      customProviders: sameEndpoint ? [{ ...existing, models: ['old', 'new'] }] : [
        existing, { id: 'custom-2', name: 'Custom', baseUrl, api: 'openai-completions', models: ['new'], keyless: true },
      ],
    });
  });
}

it('only probes loopback custom endpoints and leaves remote ones unverified', async t => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const fake = createFakeTransport();
  const call = fake.transport.call;
  fake.transport.call = async (method, params) => {
    if (method === 'auth.listProviders') return [{ ...makeProviders()[1], configured: true,
      kind: 'custom', baseUrl: 'https://remote.invalid/v1' },
      { providerId: 'local', name: 'Local', configured: true, kind: 'custom', baseUrl: 'http://[::1]:8000/v1' }] as never;
    if (method === 'auth.probeLocal') {
      fake.rpcCalls.push({ method, params });
      return [{ modelId: 'test' }] as never;
    }
    return call(method, params);
  };
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
  t.after(() => app.destroy());
  await nextTurn();
  click(root.querySelector('[data-action="open-settings"]')!);
  click(root.querySelectorAll('button').find(b => b.textContent === 'Test connection')!);
  await nextTurn();
  assert.equal(fake.rpcCalls.some(c => c.method === 'auth.probeLocal'), false);
  assert.match(root.textContent, /connection unverified/);
  click(root.querySelectorAll('button').filter(b => b.textContent === 'Test connection')[1]!);
  await nextTurn();
  assert.deepEqual(fake.rpcCalls.filter(c => c.method === 'auth.probeLocal'), [
    { method: 'auth.probeLocal', params: { endpoints: [{ name: 'Local', baseUrl: 'http://[::1]:8000/v1' }] } },
  ]);
  assert.match(root.textContent, /Local endpoint reachable/);
});

it('requires an explicit available replacement for a removed saved model', async t => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const fake = createFakeTransport();
  const call = fake.transport.call;
  let saved: unknown;
  fake.transport.call = async (method, params) => {
    if (method === 'config.get') return { defaultProvider: 'anthropic', defaultModel: 'retired' } as never;
    if (method === 'auth.listProviders') return [{ ...makeProviders()[1], configured: true,
      defaultModel: 'retired', models: ['new-a', 'new-b'] }] as never;
    if (method === 'config.update') { saved = params; return params as never; }
    return call(method, params);
  };
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
  t.after(() => app.destroy());
  await nextTurn();
  const picker = root.querySelector('[data-field="default-model"]')!;
  const proceed = root.querySelector('[data-action="onboarding-continue"]')!;
  assert.match(picker.textContent, /retired.*unavailable/i);
  assert.equal(picker.value, 'retired');
  assert.equal(proceed.disabled, true);
  click(proceed);
  assert.equal(saved, undefined);
  picker.value = 'new-b';
  picker.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(proceed.disabled, false);
  click(proceed);
  assert.deepEqual(saved, { defaultProvider: 'anthropic', defaultModel: 'new-b' });
});

it('lets an authenticated owner reach sign-out from setup without connecting a provider', async t => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);
  const fake = createFakeTransport();
  const actions: string[] = [];
  fake.transport.session = async () => ({ mode: 'direct', phase: actions.length ? 'login' : 'ready', stableUrl: true });
  fake.transport.sessionAction = async action => { actions.push(action); };
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
  t.after(() => app.destroy());
  await nextTurn();
  const panel = root.querySelector('.onboarding-panel')!;
  const settings = findButtonByText(panel, /Security & devices/);
  assert.ok(settings);
  click(settings);
  assert.equal(root.querySelector('.onboarding-panel'), null);
  assert.equal(findButtonByText(root, /^Security & devices$/)?.getAttribute('aria-current'), 'page');
  click(findButtonByText(root, /^Sign out$/)!);
  await nextTurn();
  assert.deepEqual(actions, ['logout']);
  assert.match(root.textContent, /Sign in/);
  assert.equal(root.querySelector('.workspace'), null);
});

it('retires superseded OAuth starts, codes and late events within one workspace', async t => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.id = 'app';
  doc.body.appendChild(root);
  const fake = createFakeTransport();
  const call = fake.transport.call;
  let rejectCode!: (error: Error) => void;
  const starts: Array<(id: string) => void> = [];
  fake.transport.call = async (method, params) => {
    if (method === 'auth.listProviders') return makeProviders().map(p => ({ ...p, supportsOAuth: true })) as never;
    if (method === 'config.get') return {} as never;
    if (method === 'auth.submitOAuthCode') {
      return new Promise<never>((_, reject) => { rejectCode = reject; });
    }
    if (method === 'auth.startOAuth') {
      const sessionId = await new Promise<string>(resolve => starts.push(resolve));
      return { sessionId, instructions: 'Sign in with ' + sessionId, acceptsManualCode: true } as never;
    }
    return call(method, params);
  };
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport: fake.transport });
  t.after(() => app.destroy());
  await nextTurn();
  assert.equal(findButtonByText(root, /Security & devices/), undefined);
  const select = () => root.querySelector('select[aria-label="OAuth provider"]')!;
  const change = (id: string) => {
    select().value = id;
    select().dispatchEvent(new FakeEvent('change'));
  };
  const start = () => click(root.querySelector('[data-action="oauth-start"]')!);
  const cancelled = () => fake.rpcCalls.filter(c => c.method === 'auth.cancelOAuth').map(c => c.params);
  start();
  start();
  assert.equal(starts.length, 1);
  change('anthropic');
  start();
  starts[1]!('live');
  await nextTurn();
  starts[0]!('obsolete');
  await nextTurn();
  assert.deepEqual(cancelled(), [{ sessionId: 'obsolete' }]);
  assert.match(root.textContent, /Sign in with live/);
  assert.doesNotMatch(root.textContent, /obsolete/);
  root.querySelector('[data-field="oauth-code"]')!.value = 'synthetic';
  click(root.querySelector('[data-action="oauth-submit-code"]')!);
  change('openai-codex');
  assert.equal(root.querySelector('.oauth-card'), null);
  assert.deepEqual(cancelled().at(-1), { sessionId: 'live' });
  start();
  starts[2]!('current');
  await nextTurn();
  rejectCode(new Error('stale failure'));
  const late = { providerId: 'anthropic', sessionId: 'live', timestamp: new Date().toISOString() };
  fake.emitEvent({ type: 'oauth_completed', ...late });
  fake.emitEvent({ type: 'oauth_failed', ...late, error: 'stale failure' });
  await nextTurn();
  assert.equal(select().value, 'openai-codex');
  assert.match(root.textContent, /Sign in with current/);
  assert.doesNotMatch(root.textContent, /stale failure/);
  click(root.querySelector('[data-auth-mode="apikey"]')!);
  assert.deepEqual(cancelled().at(-1), { sessionId: 'current' });
  fake.emitEvent({ type: 'oauth_failed', ...late, sessionId: 'current', providerId: 'openai-codex', error: 'cancelled' });
  click(root.querySelector('[data-auth-mode="oauth"]')!);
  assert.equal(root.querySelector('.oauth-card'), null);
  start();
  starts[3]!('final');
  await nextTurn();
  fake.emitEvent({ type: 'oauth_completed', ...late, sessionId: 'final', providerId: 'openai-codex' });
  await nextTurn();
  assert.match(root.textContent, /Signed in to openai-codex/);
});

it('renders Settings -> Skills with safe previews, validation, paging, and no root registration control (M4A.2)', () => {
  const doc = createFakeDocument();
  const state = makeState({ settingsOpen: true });
  const calls: string[] = [];

  const drawer = renderSettingsDrawer(doc.asDocument(), state, makeSettingsCallbacks({
    section: 'Skills',
    skills: [
      {
        id: 'skill_1',
        digest: 'sha256:1111',
        name: 'disk-headroom',
        description: 'Check filesystem room for backups.',
        source: 'tilde/disk-headroom',
        sourceKind: 'tilde',
        state: 'review-required',
        enabled: false,
        revision: 'skill:skill_1:2',
        references: [{ path: 'references/thresholds.md', bytes: 20, digest: 'sha256:2222' }],
        warnings: [
          { code: 'UNSUPPORTED_SCRIPTS', message: 'scripts/ is ignored.' },
        ],
        errors: [],
      },
    ],
    skillsNextCursor: 'cursor-page-2',
    skillsPreview: {
      view: {
        id: 'skill_1',
        digest: 'sha256:1111',
        name: 'disk-headroom',
        description: 'Check filesystem room for backups.',
        source: 'tilde/disk-headroom',
        sourceKind: 'tilde',
        state: 'review-required',
        enabled: false,
        revision: 'skill:skill_1:2',
        references: [{ path: 'references/thresholds.md', bytes: 20, digest: 'sha256:2222' }],
        warnings: [],
        errors: [],
      },
      instructions: '---\nname: disk-headroom\n---\nAsk for mount point.',
      references: [
        {
          path: 'references/thresholds.md',
          bytes: 20,
          digest: 'sha256:2222',
          content: 'Keep 15% free.',
        },
      ],
    },
    onInspectSkill: (id: string) => calls.push(`show:${id}`),
    onToggleSkillEnabled: (id: string, digest: string, enabled: boolean, rev: string) =>
      calls.push(`toggle:${id}:${digest}:${enabled}:${rev}`),
    onValidateSkills: () => calls.push('validate'),
    onLoadMoreSkills: () => calls.push('load-more'),
  }));

  const root = drawer as unknown as FakeElement;
  assert.match(root.textContent, /disk-headroom/);
  assert.match(root.textContent, /Review required/);
  assert.match(root.textContent, /tilde\/disk-headroom/);
  assert.match(root.textContent, /Ask for mount point\./);
  assert.equal(root.querySelector('[data-action="add-skill-root"]'), null);

  click(root.querySelector('[data-action="validate-skills"]')!);
  click(root.querySelector('[data-action="toggle-skill"]')!);
  click(root.querySelector('[data-action="load-more-skills"]')!);
  assert.deepEqual(calls, [
    'validate',
    'toggle:skill_1:sha256:1111:true:skill:skill_1:2',
    'load-more',
  ]);
});
