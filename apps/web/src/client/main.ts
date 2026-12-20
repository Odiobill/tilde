import type {
  CustomProviderConfig,
  LocalModelCandidate,
  PiAuthStatus,
  TildeEvent,
} from '@tilde/protocol';
import { clearElement, el } from './dom.js';
import { createAppStore, type ThemePreference, type WebAction, type WebAppState } from './state.js';
import { renderDevices } from './views/devices.js';
import { renderLogin, warning } from './views/login.js';
import { createWebSocketTransport, SessionError, type SessionView, type TildeTransport } from './transport.js';
import { renderConversationView, renderLiveResponse } from './views/conversation.js';
import {
  renderOnboarding,
  type OnboardingAuthMode,
  type OnboardingOAuthViewState,
  type OnboardingStep,
} from './views/onboarding.js';
import { resolveWebElevationMode } from './views/plan-card.js';
import { renderRail } from './views/rail.js';
import { renderSettingsDrawer, type NotificationPermissionState } from './views/settings.js';

export interface MountTildeWebAppDeps {
  doc?: Document;
  win?: Window;
  transport?: TildeTransport;
}

const THEME_STORAGE_KEY = 'tilde.theme';

function isThemePreference(value: string | null): value is ThemePreference {
  return value === 'system' || value === 'dark' || value === 'light';
}

function readStoredTheme(win: Window | undefined): ThemePreference {
  try {
    const raw = win?.localStorage?.getItem(THEME_STORAGE_KEY) ?? null;
    return isThemePreference(raw) ? raw : 'system';
  } catch {
    return 'system';
  }
}

function writeStoredTheme(win: Window | undefined, theme: ThemePreference): void {
  try {
    win?.localStorage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors (private mode or restricted contexts).
  }
}

function applyThemeToDocument(doc: Document, theme: ThemePreference): void {
  if (theme === 'system') {
    doc.documentElement.removeAttribute('data-theme');
  } else {
    doc.documentElement.setAttribute('data-theme', theme);
  }
}

function nextTheme(current: ThemePreference): ThemePreference {
  switch (current) {
    case 'system':
      return 'dark';
    case 'dark':
      return 'light';
    case 'light':
      return 'system';
  }
}

function themeLabel(theme: ThemePreference): string {
  switch (theme) {
    case 'dark':
      return 'Dark';
    case 'light':
      return 'Light';
    case 'system':
      return 'System';
  }
}

function getNotificationCtor(win: Window | undefined): typeof Notification | undefined {
  if (win?.isSecureContext === false) return undefined;
  const fromWin = (win as { Notification?: typeof Notification } | undefined)?.Notification;
  if (fromWin) {
    return fromWin;
  }
  return typeof Notification !== 'undefined' ? Notification : undefined;
}

function getNotificationPermission(win: Window | undefined): NotificationPermissionState {
  const ctor = getNotificationCtor(win);
  if (!ctor) {
    return 'unsupported';
  }
  return ctor.permission;
}

function countActiveTasks(state: WebAppState): number {
  const ids = new Set<string>();
  for (const task of state.tasks) {
    if (
      task.status === 'running' ||
      task.status === 'awaiting_plan' ||
      task.status === 'awaiting_elevation'
    ) {
      ids.add(task.conversationId);
    }
  }
  for (const conv of state.conversations) {
    if (
      conv.status === 'running' ||
      conv.status === 'awaiting_plan' ||
      conv.status === 'awaiting_elevation'
    ) {
      ids.add(conv.id);
    }
  }
  return ids.size;
}

function isLocalEndpoint(baseUrl: string): boolean {
  const url = URL.parse(baseUrl);
  return !!url && ['http:', 'https:'].includes(url.protocol) &&
    !url.username && !url.password && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function slugifyProviderId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'local';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface FocusSnapshot {
  selector: string;
  selectionStart?: number;
  selectionEnd?: number;
}

function isDescendant(root: Node, candidate: Node): boolean {
  let current: Node | null = candidate;
  while (current) {
    if (current === root) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

function selectorForElement(element: Element): string | undefined {
  const id = element.getAttribute('id');
  if (id && /^[A-Za-z0-9_-]+$/.test(id)) {
    return `#${id}`;
  }
  const field = element.getAttribute('data-field');
  if (field && /^[A-Za-z0-9_-]+$/.test(field)) {
    return `[data-field="${field}"]`;
  }
  if (element.classList.contains('composer-input')) {
    return '.composer-input';
  }
  return undefined;
}

function captureFocusState(container: Element, doc: Document): FocusSnapshot | undefined {
  const active = (doc as { activeElement?: Element | null }).activeElement;
  if (!active || !isDescendant(container, active)) {
    return undefined;
  }
  const selector = selectorForElement(active);
  if (!selector) {
    return undefined;
  }
  const inputLike = active as { selectionStart?: number | null; selectionEnd?: number | null };
  return {
    selector,
    selectionStart:
      typeof inputLike.selectionStart === 'number' ? inputLike.selectionStart : undefined,
    selectionEnd:
      typeof inputLike.selectionEnd === 'number' ? inputLike.selectionEnd : undefined,
  };
}

function restoreFocusState(container: Element, snapshot: FocusSnapshot | undefined): void {
  if (!snapshot) {
    return;
  }
  const target = container.querySelector(snapshot.selector) as
    | (Element & {
        focus?: () => void;
        setSelectionRange?: (start: number, end: number) => void;
      })
    | null;
  if (!target) {
    return;
  }
  target.focus?.();
  if (
    typeof snapshot.selectionStart === 'number' &&
    typeof snapshot.selectionEnd === 'number' &&
    typeof target.setSelectionRange === 'function'
  ) {
    try {
      target.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
    } catch {
      // Some input types (e.g. password, select) reject setSelectionRange.
    }
  }
}

function shouldUpdateSettingsForAction(action: WebAction, prev: WebAppState, next: WebAppState): boolean {
  if (prev.settingsOpen !== next.settingsOpen) {
    return true;
  }
  if (!next.settingsOpen) {
    return false;
  }
  switch (action.type) {
    case 'hydrate':
    case 'memory_updated':
    case 'profile_updated':
    case 'providers_updated':
    case 'config_updated':
    case 'theme_set':
    case 'settings_set':
    case 'settings_toggle':
      return true;
    default:
      return false;
  }
}

function shouldUpdateOnboardingForAction(action: WebAction, prev: WebAppState, next: WebAppState): boolean {
  if (prev.onboardingOpen !== next.onboardingOpen) {
    return true;
  }
  if (!next.onboardingOpen) {
    return false;
  }
  switch (action.type) {
    case 'hydrate':
    case 'profile_updated':
    case 'providers_updated':
    case 'config_updated':
    case 'onboarding_set':
    case 'oauth_started':
    case 'oauth_cleared':
      return true;
    case 'event':
      return action.event.type === 'oauth_completed' || action.event.type === 'oauth_failed';
    default:
      return false;
  }
}

function shouldNotifyEvent(event: TildeEvent): { title: string; body: string } | undefined {
  switch (event.type) {
    case 'plan_pending':
      return {
        title: event.plan.requiresRoot ? 'Tilde: Plan Check (requires root)' : 'Tilde: Plan Check',
        body: event.plan.summary,
      };
    case 'run_completed':
      return {
        title: 'Tilde: Task completed',
        body: 'The assistant finished running your request.',
      };
    case 'run_failed':
      return {
        title: 'Tilde: Task failed',
        body: event.error,
      };
    default:
      return undefined;
  }
}

/**
 * Mounts the Tilde local web UI shell into `#app` and connects it to the bridge transport.
 */
export function mountTildeWebApp(deps?: MountTildeWebAppDeps): { destroy(): void } {
  const doc = deps?.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win = deps?.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!doc) {
    return { destroy: () => undefined };
  }
  const mountRoot = doc.getElementById('app');
  if (!mountRoot) {
    return { destroy: () => undefined };
  }

  const transport = deps?.transport ?? createWebSocketTransport(win ? { location: win.location } : undefined);
  return mountSession(doc, win, mountRoot, transport);
}

function canInstall(win: Window | undefined, session: SessionView): boolean {
  return !!win?.isSecureContext && session.stableUrl && session.mode !== 'direct';
}

function mountSession(doc: Document, win: Window | undefined, root: HTMLElement, transport: TildeTransport) {
  applyThemeToDocument(doc, readStoredTheme(win));
  const mountRoot = el(doc, 'div', { className: 'session-view' });
  const status = el(doc, 'p', { text: 'Connecting to Tilde…', attrs: { role: 'status' } });
  clearElement(root);
  root.appendChild(status);
  root.appendChild(mountRoot);
  const manifest = el(doc, 'link', { attrs: { rel: 'manifest', href: '/manifest.webmanifest' } });
  let generation = 0;
  let wakeRevision = 0;
  let disposed = false;
  let workspace: ReturnType<typeof mountWorkspace> | undefined;
  let previous: SessionView | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function protect() {
    if (previous?.mode !== 'local') {
      mountRoot.querySelector<HTMLDialogElement>('dialog[open]')?.close();
      mountRoot.hidden = true;
      status.hidden = false;
    }
  }

  function reveal() {
    status.hidden = true;
    mountRoot.hidden = false;
  }

  function clear() {
    clearTimeout(watchdog);
    generation++;
    for (const input of mountRoot.querySelectorAll('input')) input.value = '';
    workspace?.destroy();
    workspace = undefined;
    previous = undefined;
    clearElement(mountRoot);
    reveal();
  }

  function offline() {
    clear();
    mountRoot.appendChild(el(doc, 'main', { className: 'access-page' },
      el(doc, 'section', { className: 'panel access-card' },
        el(doc, 'h1', { text: 'Tilde is unreachable' }),
        el(doc, 'p', { text: 'Check the network and gateway. No commands are queued.' }),
        el(doc, 'button', { className: 'btn btn-accent', text: 'Try again', on: { click: restart } }))));
  }

  function restart() {
    clear();
    protect();
    void check();
  }

  // A workspace owns one store and one set of DOM slots. Retire both together:
  // old promises can never render into a subsequent owner's workspace.
  async function check(reconnecting = false): Promise<boolean> {
    const ticket = generation;
    const wake = wakeRevision;
    if (disposed) return false;
    if (workspace) protect();
    try {
      const session = await transport.session();
      if (ticket !== generation || disposed || (!reconnecting && wake !== wakeRevision)) return false;
      if (canInstall(win, session)) {
        if (!manifest.parentNode) doc.head.appendChild(manifest);
      } else {
        manifest.parentNode?.removeChild(manifest);
      }
      if (previous?.phase === session.phase && previous.mode === session.mode && previous.stableUrl === session.stableUrl) {
        if (reconnecting) return true;
        if (workspace) {
          clearTimeout(watchdog);
          watchdog = setTimeout(offline, 15000);
          const live = await workspace.resume();
          if (!live || ticket !== generation || wake !== wakeRevision) return false;
          clearTimeout(watchdog);
        }
        if (!doc.hidden) reveal();
        return true;
      }
      clear();
      const scope = generation;
      previous = session;
      const active = () => !disposed && scope === generation;
      const recheck = () => { if (active()) restart(); };
      if (session.phase === 'login' || session.phase === 'claim') {
        const show = (step: 'login' | 'claim' | 'create') => {
          clearElement(mountRoot);
          mountRoot.appendChild(renderLogin(doc, session.mode, step, win?.location?.host ?? '',
            async (action, params) => {
              if (!active()) throw new SessionError(401);
              try { await transport.sessionAction(action, params); }
              catch (error) {
                if (active() && error instanceof SessionError && error.status === 401) void check();
                throw error;
              }
            }, () => {
              if (!active()) return;
              if (step === 'claim') show('create');
              else recheck();
            }));
        };
        show(session.phase);
        return false;
      }
      let checkedWake = wakeRevision;
      const connecting = () => {
        if (!active()) return;
        protect();
        clearTimeout(watchdog);
        watchdog = setTimeout(offline, 15000);
      };
      connecting();
      workspace = mountWorkspace(doc, win, mountRoot, transport, session, recheck,
        async () => {
          const revision = wakeRevision;
          const ready = await check(true);
          if (ready) checkedWake = revision;
          return ready;
        }, connecting, () => {
          if (active() && checkedWake !== wakeRevision) {
            void check();
          } else if (active()) {
            clearTimeout(watchdog);
            if (!doc.hidden) reveal();
          }
        });
      return false;
    } catch {
      if (ticket === generation && !disposed && (reconnecting || wakeRevision === wake)) offline();
      return false;
    }
  }

  const wake = () => {
    if (doc.hidden) {
      clearTimeout(watchdog);
      if (workspace) protect();
    } else {
      wakeRevision++;
      void check();
    }
  };
  const pageShow = (event: PageTransitionEvent) => { if (event.persisted) restart(); };
  // Some phone browsers shrink only the visual viewport for the keyboard.
  const viewport = win?.visualViewport;
  const fitViewport = () => {
    if (!viewport || viewport.scale !== 1) return;
    root.style.setProperty('--visible-height', `${viewport.height}px`);
    const field = doc.activeElement;
    if (field?.matches('input, textarea, select')) field.scrollIntoView({ block: 'nearest' });
  };
  viewport?.addEventListener('resize', fitViewport);
  fitViewport();
  const network = (win?.navigator as (Navigator & { connection?: EventTarget }) | undefined)?.connection;
  network?.addEventListener('change', wake);
  doc.addEventListener('visibilitychange', wake);
  win?.addEventListener?.('online', wake);
  win?.addEventListener?.('offline', offline);
  win?.addEventListener?.('pagehide', clear);
  win?.addEventListener?.('pageshow', pageShow);
  restart();
  return { destroy() {
    disposed = true;
    manifest.parentNode?.removeChild(manifest);
    viewport?.removeEventListener('resize', fitViewport);
    if (viewport) root.style.removeProperty('--visible-height');
    network?.removeEventListener('change', wake);
    doc.removeEventListener('visibilitychange', wake);
    win?.removeEventListener?.('online', wake);
    win?.removeEventListener?.('offline', offline);
    win?.removeEventListener?.('pagehide', clear);
    win?.removeEventListener?.('pageshow', pageShow);
    clear();
    clearElement(root);
  } };
}

function mountWorkspace(doc: Document, win: Window | undefined, mountRoot: HTMLElement,
  transport: TildeTransport, session: SessionView, recheck: () => void,
  beforeReconnect: () => Promise<boolean>, connecting: () => void, connected: () => void) {
  const workspaceSlot = el(doc, 'div', { className: 'slot-workspace' });
  const settingsSlot = el(doc, 'div', { className: 'slot-settings' });
  const onboardingSlot = el(doc, 'div', { className: 'slot-onboarding' });
  clearElement(mountRoot);
  mountRoot.appendChild(workspaceSlot);
  mountRoot.appendChild(settingsSlot);
  mountRoot.appendChild(onboardingSlot);

  const initialTheme = readStoredTheme(win);
  applyThemeToDocument(doc, initialTheme);

  const store = createAppStore({ theme: initialTheme, session });

  let destroyed = false;
  let refreshRevision = 0;

  // Local UI state (never stores API keys or session tokens)
  let composerDraft = '';
  const expandedPlanIds = new Set<string>();
  const expandedActivityIds = new Set<string>();

  let memoryDraft: string | undefined;
  let memorySaving = false;
  let memoryError: string | undefined;
  let profileRefreshing = false;

  let onboardingStep: OnboardingStep = 1;
  let onboardingAuthMode: OnboardingAuthMode = 'oauth';
  let onboardingPiAuth: PiAuthStatus | undefined;
  let onboardingProviderId: string | undefined;
  let onboardingModelId: string | undefined;
  let onboardingSaving = false;
  let onboardingAuthError: string | undefined;
  let localCandidates: LocalModelCandidate[] = [];
  let localProbing = false;
  let localBaseUrl = '';
  let localError: string | undefined;
  let oauthView: OnboardingOAuthViewState | undefined;
  let oauthStart: symbol | undefined;

  function cancelOAuth(sessionId: string) {
    void transport.call('auth.cancelOAuth', { sessionId }).catch(() => undefined);
  }

  function retireOAuth() {
    const previous = oauthView;
    oauthStart = undefined;
    oauthView = undefined;
    store.dispatch({ type: 'oauth_cleared' });
    if (previous?.status === 'pending') cancelOAuth(previous.sessionId);
  }

  const isDocHidden = (): boolean => Boolean((doc as { hidden?: boolean }).hidden);

  const serverHost = win?.location?.host;
  const copyText = async (text: string): Promise<void> => {
    try {
      if (win?.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // Permission denied. Offer selection just as on plain HTTP.
    }
    if (destroyed || mountRoot.hidden || isDocHidden()) return;
    const field = el(doc, 'textarea', { className: 'input', attrs: { readonly: true, 'aria-label': 'Copy manually' } });
    field.value = text;
    const dialog = el(doc, 'dialog', { className: 'panel', attrs: { 'aria-label': 'Copy manually' } },
      el(doc, 'p', { text: 'Copy manually using your device’s Copy command.' }), field,
      el(doc, 'button', { className: 'btn btn-secondary', text: 'Done', on: { click: () => dialog.close() } }));
    dialog.addEventListener('close', () => dialog.remove());
    mountRoot.appendChild(dialog);
    dialog.showModal();
    field.select();
  };

  const emitBrowserNotification = (event: TildeEvent): void => {
    if (!isDocHidden()) {
      return;
    }
    const payload = shouldNotifyEvent(event);
    if (!payload) {
      return;
    }
    const NotificationCtor = getNotificationCtor(win);
    if (!NotificationCtor || NotificationCtor.permission !== 'granted') {
      return;
    }
    try {
      new NotificationCtor(payload.title, { body: payload.body });
    } catch {
      // Ignore browser notification errors (e.g. restricted window contexts).
    }
  };

  const focusComposer = (): void => {
    const input = mountRoot.querySelector('.composer-input') as { focus?: () => void } | null;
    input?.focus?.();
  };

  const refreshProviders = async (): Promise<void> => {
    if (destroyed) return;
    try {
      const providers = await transport.call('auth.listProviders', undefined);
      if (destroyed) {
        return;
      }
      store.dispatch({ type: 'providers_updated', providers });
      if (!onboardingProviderId) {
        const configured = providers.find((p) => p.configured);
        if (configured) {
          onboardingProviderId = configured.providerId;
          onboardingModelId = onboardingModelId ?? configured.defaultModel ?? configured.models?.[0];
        }
      }
    } catch {
      // Keep existing provider list on transient refresh failure.
    }
  };

  const loadConversation = async (conversationId: string): Promise<void> => {
    const revision = refreshRevision;
    store.dispatch({ type: 'conversation_selected', conversationId });
    try {
      const result = await transport.call('conversations.get', { conversationId });
      if (destroyed || revision !== refreshRevision || store.getState().activeConversationId !== conversationId) {
        return;
      }
      store.dispatch({
        type: 'conversation_loaded',
        summary: result.summary,
        messages: result.messages,
        pendingPlans: result.pendingPlans,
      });
    } catch {
      // Keep selection; user can retry selecting from the rail.
    }
  };

  // Always start a new snapshot on wake, even if a pre-sleep RPC is still pending.
  const hydrate = async (): Promise<boolean> => {
    if (destroyed) return false;
    const revision = ++refreshRevision;
    const [configRes, profileRes, providersRes, piAuthRes, memoryRes, convsRes, tasksRes] =
      await Promise.allSettled([
        transport.call('config.get', undefined),
        transport.call('profile.get', undefined),
        transport.call('auth.listProviders', undefined),
        transport.call('auth.detectPi', undefined),
        transport.call('memory.get', undefined),
        transport.call('conversations.list', undefined),
        transport.call('tasks.list', undefined),
        transport.call('events.subscribe', {}),
      ]);

    if (destroyed || revision !== refreshRevision) {
      return false;
    }

    if (piAuthRes.status === 'fulfilled') {
      onboardingPiAuth = piAuthRes.value;
    }

    const memoryContent =
      memoryRes.status === 'fulfilled' ? memoryRes.value.content : undefined;
    if (memoryContent !== undefined && memoryDraft === undefined) {
      memoryDraft = memoryContent;
    }

    if (!store.getState().hydrated && configRes.status === 'fulfilled' && providersRes.status === 'fulfilled') {
      const provider = providersRes.value.find(p => p.providerId === configRes.value.defaultProvider);
      const model = configRes.value.defaultModel;
      if (provider?.configured && (!model || (provider.models?.length && !provider.models.includes(model)))) {
        onboardingAuthMode = 'model';
        onboardingProviderId = provider.providerId;
        onboardingModelId = model || provider.defaultModel || provider.models?.[0];
      }
    }
    const conversations = convsRes.status === 'fulfilled' ? convsRes.value : undefined;
    store.dispatch({
      type: 'hydrate',
      snapshot: {
        config: configRes.status === 'fulfilled' ? configRes.value : undefined,
        profile: profileRes.status === 'fulfilled' ? profileRes.value : undefined,
        providers: providersRes.status === 'fulfilled' ? providersRes.value : undefined,
        memory: memoryContent,
        conversations,
        tasks: tasksRes.status === 'fulfilled' ? tasksRes.value : undefined,
      },
    });

    if ((managingProvider || onboardingStep === 2) && !store.getState().onboardingOpen) {
      store.dispatch({ type: 'onboarding_set', open: true });
    }
    const currentState = store.getState();
    const preferredOAuth =
      onboardingAuthMode === 'oauth'
        ? currentState.providers.find((p) => p.supportsOAuth)?.providerId
        : undefined;
    onboardingProviderId =
      onboardingProviderId ??
      currentState.config?.defaultProvider ??
      preferredOAuth ??
      currentState.providers.find((p) => p.configured)?.providerId ??
      currentState.providers[0]?.providerId;
    if (!onboardingModelId && onboardingProviderId) {
      const provider = currentState.providers.find((p) => p.providerId === onboardingProviderId);
      onboardingModelId =
        currentState.config?.defaultModel ?? provider?.defaultModel ?? provider?.models?.[0];
    }

    if (currentState.activeConversationId) {
      await loadConversation(currentState.activeConversationId);
    } else if (conversations && conversations.length > 0) {
      const sorted = [...conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const newest = sorted[0];
      if (newest) {
        await loadConversation(newest.id);
      }
    }
    return !destroyed && revision === refreshRevision;
  };

  const handleNewConversation = async (): Promise<void> => {
    const { config } = store.getState();
    const providerId = config?.defaultProvider;
    const modelId = config?.defaultModel;
    try {
      const summary = await transport.call('conversations.create', {
        providerId,
        modelId,
      });
      if (destroyed) {
        return;
      }
      store.dispatch({
        type: 'conversation_loaded',
        summary,
        messages: [],
        pendingPlans: [],
      });
      store.dispatch({ type: 'rail_set', open: false });
      focusComposer();
    } catch {
      // Ignore transient RPC error while disconnected.
    }
  };

  const handleSendMessage = async (content: string): Promise<void> => {
    let state = store.getState();
    const providerId = state.selectedProviderId ?? state.config?.defaultProvider;
    const modelId = state.selectedModelId ?? state.config?.defaultModel;

    let conversationId = state.activeConversationId;
    if (!conversationId) {
      try {
        const created = await transport.call('conversations.create', { providerId, modelId });
        if (destroyed || mountRoot.hidden) {
          return;
        }
        store.dispatch({
          type: 'conversation_loaded',
          summary: created,
          messages: [],
          pendingPlans: [],
        });
        conversationId = created.id;
        state = store.getState();
      } catch (err) {
        if (!destroyed) {
          store.dispatch({
            type: 'run_error_set',
            error: errorMessage(err),
          });
        }
        return;
      }
    }

    const now = new Date().toISOString();
    store.dispatch({ type: 'run_error_set', conversationId, error: undefined });
    store.dispatch({
      type: 'message_appended',
      message: {
        id: `local-${Date.now()}`,
        conversationId,
        role: 'user',
        content,
        createdAt: now,
      },
    });

    try {
      await transport.call('conversations.send', {
        conversationId,
        content,
        // Existing conversations keep the daemon's saved model unless explicitly changed here.
        ...(state.modelOverride ? { providerId, modelId } : {}),
      });
    } catch (err) {
      if (!destroyed) {
        store.dispatch({
          type: 'run_error_set',
          conversationId,
          error: errorMessage(err),
        });
      }
    }
  };

  const handlePlanDecision = async (planId: string, decision: 'proceed' | 'skip'): Promise<void> => {
    const state = store.getState();
    const plan = state.pendingPlans.find((item) => item.planId === planId);
    const elevationMode =
      decision === 'proceed' && plan
        ? resolveWebElevationMode(plan, state.profile)
        : undefined;
    try {
      const updated = await transport.call('plans.decide', {
        planId,
        decision,
        elevationMode,
      });
      if (destroyed) {
        return;
      }
      store.dispatch({
        type: 'event',
        event: {
          type: 'plan_updated',
          conversationId: updated.conversationId,
          plan: updated,
          timestamp: updated.updatedAt,
        },
      });
    } catch {
      // Leave current card state unchanged so user can retry.
    }
  };

  const handleSelectTheme = (theme: ThemePreference): void => {
    writeStoredTheme(win, theme);
    applyThemeToDocument(doc, theme);
    store.dispatch({ type: 'theme_set', theme });
  };

  const handleContinueToStep2 = async (defaultProvider: string, defaultModel: string): Promise<void> => {
    onboardingSaving = true;
    onboardingAuthError = undefined;
    render();
    try {
      const updated = await transport.call('config.update', {
        defaultProvider,
        defaultModel,
      });
      if (destroyed) {
        return;
      }
      store.dispatch({ type: 'config_updated', config: updated });
      // `config_updated` closes onboarding automatically when defaultProvider is set; keep Step 2 visible.
      onboardingStep = 2;
      store.dispatch({ type: 'onboarding_set', open: true });
    } catch (err) {
      onboardingAuthError = errorMessage(err);
    } finally {
      onboardingSaving = false;
      render();
    }
  };

  const renderTopbar = (state: WebAppState): HTMLElement => {
    const activeTasks = countActiveTasks(state);
    const modelBadge = state.selectedModelId ?? state.config?.defaultModel;

    return el(
      doc,
      'header',
      { className: 'topbar' },
      el(
        doc,
        'div',
        { className: 'topbar-left' },
        el(doc, 'button', {
          className: 'icon-btn topbar-rail-toggle',
          attrs: {
            type: 'button',
            'aria-label': 'Toggle history and tasks',
            'aria-expanded': state.railOpen ? 'true' : 'false',
          },
          text: '☰',
          on: { click: () => store.dispatch({ type: 'rail_toggle' }) },
        }),
        el(
          doc,
          'div',
          { className: 'brand' },
          el(doc, 'span', { className: 'brand-tilde', attrs: { 'aria-hidden': 'true' }, text: '~' }),
          el(doc, 'span', { className: 'brand-name', text: 'Tilde' }),
          serverHost && el(doc, 'span', { className: 'topbar-status', text: serverHost, attrs: { title: serverHost } }),
        ),
      ),
      el(
        doc,
        'div',
        { className: 'topbar-right' },
        session.mode === 'direct' && el(doc, 'span', { className: 'http-status', text: 'Unencrypted' }),
        session.mode !== 'direct' && modelBadge
          ? el(doc, 'span', { className: 'topbar-badge', dataset: { badge: 'model' }, text: modelBadge })
          : null,
        activeTasks > 0
          ? el(doc, 'button', {
              className: 'topbar-pill topbar-pill--sage',
              attrs: { type: 'button', 'aria-label': `${activeTasks} running tasks` },
              dataset: { pill: 'tasks' },
              text: `${activeTasks} active`,
              on: { click: () => store.dispatch({ type: 'rail_set', open: true }) },
            })
          : null,
        el(doc, 'button', {
          className: 'icon-btn topbar-theme-toggle',
          attrs: { type: 'button', 'aria-label': `Switch theme (current: ${themeLabel(state.theme)})` },
          dataset: { action: 'toggle-theme' },
          text: themeLabel(state.theme),
          on: { click: () => handleSelectTheme(nextTheme(state.theme)) },
        }),
        el(doc, 'button', {
          className: 'icon-btn topbar-settings-toggle',
          attrs: { type: 'button', 'aria-label': 'Open settings' },
          dataset: { action: 'open-settings' },
          text: 'Settings',
          on: { click: () => store.dispatch({ type: 'settings_toggle' }) },
        }),
      ),
    );
  };

  const renderConnectionBanner = (state: WebAppState): HTMLElement | null => {
    if (state.transportStatus !== 'reconnecting' && state.transportStatus !== 'disconnected') {
      return null;
    }
    const text =
      state.transportStatus === 'reconnecting'
        ? 'Reconnecting to Tilde…'
        : 'Disconnected from Tilde.';
    return el(doc, 'div', {
      className: 'connection-banner inline-alert inline-alert--accent',
      attrs: { role: 'status', 'aria-live': 'polite' },
      dataset: { status: state.transportStatus },
      text,
    });
  };

  const activityCallbacks = {
    expandedActivityIds,
    onToggleActivity(activityId: string) {
      if (expandedActivityIds.has(activityId)) expandedActivityIds.delete(activityId);
      else expandedActivityIds.add(activityId);
    },
  };

  let renderedConversationId: string | undefined;
  const renderWorkspaceSlot = (state: WebAppState, action?: WebAction): void => {
    const scroll = workspaceSlot.querySelector<HTMLElement>('.conversation-scroll');
    const followEnd = !scroll || renderedConversationId !== state.activeConversationId ||
      scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 24;
    const top = scroll?.scrollTop ?? 0;
    renderedConversationId = state.activeConversationId;

    if (scroll && action?.type === 'event' && (
      action.event.type === 'text_delta' || action.event.type === 'activity_output' ||
      action.event.type === 'activity_started' || action.event.type === 'activity_completed'
    )) {
      const live = scroll.querySelector('.message--streaming');
      if (live?.parentNode) {
        const parent = live.parentNode;
        parent.insertBefore(renderLiveResponse(doc, state, activityCallbacks), live);
        parent.removeChild(live);
        scroll.scrollTop = followEnd ? scroll.scrollHeight : top;
        return;
      }
    }

    const focusSnapshot = captureFocusState(workspaceSlot, doc);
    const conversationView = renderConversationView(doc, state, {
      serverHost,
      expandedPlanIds,
      ...activityCallbacks,
      composerDraft,
      onComposerDraftChange: (value) => {
        composerDraft = value;
      },
      onSendMessage: (text) => {
        void handleSendMessage(text);
      },
      onCancelRun: () => {
        const activeId = store.getState().activeConversationId;
        if (activeId) {
          void transport.call('conversations.cancel', { conversationId: activeId }).catch(() => undefined);
        }
      },
      onSelectModel: (providerId, modelId) => {
        store.dispatch({ type: 'model_selected', providerId, modelId });
      },
      onPlanToggleInspect: (planId) => {
        if (expandedPlanIds.has(planId)) {
          expandedPlanIds.delete(planId);
        } else {
          expandedPlanIds.add(planId);
        }
        renderWorkspaceSlot(store.getState());
      },
      onPlanProceed: (planId) => {
        void handlePlanDecision(planId, 'proceed');
      },
      onPlanSkip: (planId) => {
        void handlePlanDecision(planId, 'skip');
      },
      onCopyAttach: (cmd) => copyText(cmd),
    });
    const connectionBanner = renderConnectionBanner(state);
    if (connectionBanner) {
      conversationView.insertBefore(connectionBanner, conversationView.firstChild);
    }

    const workspace = el(
      doc,
      'div',
      { className: state.railOpen ? 'workspace rail-open' : 'workspace' },
      renderTopbar(state),
      renderRail(doc, state, {
        onSelectConversation: (id) => {
          store.dispatch({ type: 'rail_set', open: false });
          void loadConversation(id);
        },
        onNewConversation: () => {
          void handleNewConversation();
        },
        onClose: () => store.dispatch({ type: 'rail_set', open: false }),
      }),
      el(doc, 'div', {
        className: 'rail-backdrop',
        on: { click: () => store.dispatch({ type: 'rail_set', open: false }) },
      }),
      conversationView,
    );

    clearElement(workspaceSlot);
    workspaceSlot.appendChild(workspace);
    restoreFocusState(workspaceSlot, focusSnapshot);
    const nextScroll = conversationView.querySelector<HTMLElement>('.conversation-scroll');
    if (nextScroll) nextScroll.scrollTop = followEnd ? nextScroll.scrollHeight : top;
  };

  let security: HTMLElement | undefined;
  let section: string | undefined;
  let version: string | undefined;
  let managingProvider = false;
  function openSettingsFromSetup(target = 'Providers') {
    retireOAuth();
    managingProvider = false;
    onboardingStep = 1;
    store.dispatch({ type: 'onboarding_set', open: false });
    section = target;
    store.dispatch({ type: 'settings_set', open: true });
  }
  const renderSettingsSlot = (state: WebAppState): void => {
    if (destroyed) return;
    if (!state.settingsOpen) { security = undefined; section = undefined; }
    else if (session.mode !== 'local') security ??= renderDevices(doc, session.mode, transport, recheck);
    const focusSnapshot = captureFocusState(settingsSlot, doc);
    clearElement(settingsSlot);
    if (state.settingsOpen) {
      settingsSlot.appendChild(
        renderSettingsDrawer(doc, state, {
          security, section, version,
          showInstallHelp: canInstall(win, session) && !win?.matchMedia?.('(display-mode: standalone)').matches &&
            !(win?.navigator as Navigator & { standalone?: boolean })?.standalone,
          onSectionChange: value => { section = value; },
          onCheckProvider: async p => {
            if (p.kind === 'custom') {
              if (!p.baseUrl || !isLocalEndpoint(p.baseUrl)) return 'Configured · connection unverified';
              const found = await transport.call('auth.probeLocal', { endpoints: [{ name: p.name, baseUrl: p.baseUrl }] });
              return found.length ? 'Local endpoint reachable.' : 'No models found.';
            }
            const result = await transport.call('auth.checkProvider', { providerId: p.providerId });
            return result.status === 'verified' ? 'Model list accessible.' :
              result.status === 'failed' ? 'Connection check failed.' : 'Configured · connection unverified';
          },
          onRemoveProvider: async providerId => {
            await transport.call('auth.removeCredential', { providerId });
            const providers = await transport.call('auth.listProviders', undefined);
            if (!destroyed) store.dispatch({ type: 'providers_updated', providers });
          },
          onConnectProvider: provider => {
            managingProvider = true;
            onboardingStep = 1;
            onboardingAuthError = undefined;
            retireOAuth();
            onboardingProviderId = provider?.providerId;
            onboardingAuthMode = provider && (!provider.supportsOAuth || provider.authType === 'api_key') ? 'apikey' : 'oauth';
            store.dispatch({ type: 'settings_set', open: false });
            store.dispatch({ type: 'onboarding_set', open: true });
          },
          memoryDraft,
          memorySaving,
          memoryError,
          profileRefreshing,
          notificationPermission: getNotificationPermission(win),
          onMemoryDraftChange: (content) => {
            memoryDraft = content;
          },
          onSaveMemory: (content) => {
            memorySaving = true;
            memoryError = undefined;
            renderSettingsSlot(store.getState());
            void transport
              .call('memory.set', { content })
              .then(() => {
                if (destroyed) {
                  return;
                }
                memoryDraft = content;
                store.dispatch({ type: 'memory_updated', content });
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
              })
              .finally(() => {
                memorySaving = false;
                renderSettingsSlot(store.getState());
              });
          },
          onReloadMemory: () => {
            memoryError = undefined;
            void transport
              .call('memory.get', undefined)
              .then((res) => {
                if (destroyed) {
                  return;
                }
                memoryDraft = res.content;
                store.dispatch({ type: 'memory_updated', content: res.content });
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
          onRefreshProfile: () => {
            profileRefreshing = true;
            renderSettingsSlot(store.getState());
            void transport
              .call('profile.refresh', undefined)
              .then((profile) => {
                if (destroyed) {
                  return;
                }
                store.dispatch({ type: 'profile_updated', profile });
              })
              .catch(() => undefined)
              .finally(() => {
                profileRefreshing = false;
                renderSettingsSlot(store.getState());
              });
          },
          onSelectDefaultModel: (providerId, modelId) => {
            void transport
              .call('config.update', { defaultProvider: providerId, defaultModel: modelId })
              .then((updated) => {
                if (destroyed) {
                  return;
                }
                store.dispatch({ type: 'config_updated', config: updated });
              })
              .catch(() => undefined);
          },
          onRerunSetup: () => {
            onboardingStep = 1;
            onboardingAuthError = undefined;
            store.dispatch({ type: 'settings_set', open: false });
            store.dispatch({ type: 'onboarding_set', open: true });
          },
          onSelectTheme: handleSelectTheme,
          onEnableNotifications: () => {
            const NotificationCtor = getNotificationCtor(win);
            if (!NotificationCtor || typeof NotificationCtor.requestPermission !== 'function') {
              return;
            }
            void NotificationCtor.requestPermission()
              .then(() => renderSettingsSlot(store.getState()))
              .catch(() => undefined);
          },
          onClose: () => store.dispatch({ type: 'settings_set', open: false }),
        }),
      );
      restoreFocusState(settingsSlot, focusSnapshot);
    }
  };

  const renderOnboardingSlot = (state: WebAppState): void => {
    if (destroyed) return;
    const focusSnapshot = captureFocusState(onboardingSlot, doc);
    clearElement(onboardingSlot);
    if (state.onboardingOpen) {
      onboardingSlot.appendChild(
        renderOnboarding(doc, state, {
          step: onboardingStep,
          onReturn: managingProvider ? () => openSettingsFromSetup() : undefined,
          onOpenSecurity: session.phase === 'ready' ? () => openSettingsFromSetup('Security & devices') : undefined,
          oauthStarting: !!oauthStart,
          authMode: onboardingAuthMode,
          piAuth: onboardingPiAuth,
          selectedProviderId: onboardingProviderId,
          selectedModelId: onboardingModelId,
          localCandidates,
          localProbing,
          localBaseUrl,
          localError,
          authError: onboardingAuthError,
          oauth: oauthView,
          saving: onboardingSaving,
          onSelectAuthMode: (mode) => {
            if (mode !== onboardingAuthMode) retireOAuth();
            onboardingAuthMode = mode;
            onboardingAuthError = undefined;
            if (mode === 'apikey') {
              const available = store.getState().providers.filter(p => p.supportsApiKey !== false);
              if (!available.some(p => p.providerId === onboardingProviderId)) {
                onboardingProviderId = available[0]?.providerId;
                onboardingModelId = available[0]?.defaultModel ?? available[0]?.models?.[0];
              }
            }
            if (mode === 'oauth') {
              const providers = store.getState().providers;
              const oauthProviders = providers.filter((p) => p.supportsOAuth);
              if (
                oauthProviders.length > 0 &&
                !oauthProviders.some((p) => p.providerId === onboardingProviderId)
              ) {
                onboardingProviderId = oauthProviders[0]!.providerId;
                onboardingModelId = oauthProviders[0]!.defaultModel ?? oauthProviders[0]!.models?.[0];
              }
            }
            renderOnboardingSlot(store.getState());
          },
          onContinueWithPiAuth: () => {
            retireOAuth();
            const current = store.getState();
            const piProviderId = onboardingPiAuth?.providers[0];
            if (!piProviderId) {
              return;
            }
            const match = current.providers.find((p) => p.providerId === piProviderId);
            const defaultModel = match?.defaultModel?.trim() || match?.models?.[0]?.trim() || '';
            if (!defaultModel) {
              onboardingProviderId = piProviderId;
              onboardingModelId = undefined;
              if (match && !match.supportsOAuth) {
                onboardingAuthMode = 'apikey';
              }
              onboardingAuthError = `Select or enter a default model for ${match?.name ?? piProviderId} before continuing.`;
              renderOnboardingSlot(current);
              return;
            }
            void handleContinueToStep2(piProviderId, defaultModel);
          },
          onSelectProvider: (providerId) => {
            retireOAuth();
            onboardingAuthError = undefined;
            onboardingProviderId = providerId;
            const match = store.getState().providers.find((p) => p.providerId === providerId);
            onboardingModelId = match?.defaultModel ?? match?.models?.[0];
            renderOnboardingSlot(store.getState());
          },
          onSelectModel: (modelId) => {
            onboardingModelId = modelId;
          },
          onStartOAuth: (providerId) => {
            if (oauthStart || oauthView?.status === 'pending') return;
            retireOAuth();
            const attempt = Symbol();
            oauthStart = attempt;
            onboardingAuthError = undefined;
            onboardingProviderId = providerId;
            renderOnboardingSlot(store.getState());
            void transport
              .call('auth.startOAuth', { providerId })
              .then((res) => {
                if (destroyed) return;
                // The user can switch providers before the daemon returns a session ID.
                if (oauthStart !== attempt) {
                  cancelOAuth(res.sessionId);
                  return;
                }
                oauthStart = undefined;
                oauthView = { ...res, providerId, status: 'pending' };
                store.dispatch({ type: 'oauth_started', sessionId: res.sessionId, providerId });
              })
              .catch((err: unknown) => {
                if (destroyed || oauthStart !== attempt) return;
                oauthStart = undefined;
                onboardingAuthError = errorMessage(err);
                renderOnboardingSlot(store.getState());
              });
          },
          onSubmitOAuthCode: (sessionId, code) => {
            if (oauthView?.sessionId !== sessionId || oauthView.status !== 'pending') return;
            onboardingAuthError = undefined;
            void transport
              .call('auth.submitOAuthCode', { sessionId, code })
              .catch((err: unknown) => {
                if (destroyed || oauthView?.sessionId !== sessionId || oauthView.status !== 'pending') return;
                onboardingAuthError = errorMessage(err);
                renderOnboardingSlot(store.getState());
              });
          },
          onCancelOAuth: (sessionId) => {
            if (oauthView?.sessionId === sessionId) {
              onboardingAuthError = undefined;
              retireOAuth();
            }
          },
          onSubmitApiKey: (providerId, apiKey) => {
            onboardingAuthError = undefined;
            onboardingProviderId = providerId;
            void transport
              .call('auth.setApiKey', { providerId, apiKey })
              .then(async () => {
                await refreshProviders();
                if (managingProvider && !destroyed) openSettingsFromSetup();
              })
              .catch((err: unknown) => {
                onboardingAuthError = errorMessage(err);
              })
              .finally(() => {
                renderOnboardingSlot(store.getState());
              });
          },
          onLocalBaseUrlChange: (baseUrl) => {
            localBaseUrl = baseUrl;
          },
          onProbeLocal: (baseUrl) => {
            if (baseUrl && !isLocalEndpoint(baseUrl)) {
              localError = 'Enter a loopback URL using localhost, 127.0.0.1 or [::1].';
              renderOnboardingSlot(store.getState());
              return;
            }
            localProbing = true;
            localError = undefined;
            if (baseUrl !== undefined) {
              localBaseUrl = baseUrl;
            }
            renderOnboardingSlot(store.getState());
            const params = baseUrl
              ? { endpoints: [{ name: 'Custom', baseUrl }] }
              : undefined;
            void transport
              .call('auth.probeLocal', params)
              .then((found) => {
                if (destroyed) {
                  return;
                }
                localCandidates = found;
                if (found.length === 0) {
                  localError = 'No OpenAI-compatible local models responded.';
                }
              })
              .catch((err: unknown) => {
                localError = errorMessage(err);
              })
              .finally(() => {
                localProbing = false;
                renderOnboardingSlot(store.getState());
              });
          },
          onSaveLocalCandidate: (candidate) => {
            onboardingAuthError = undefined;
            const { config, providers } = store.getState();
            const existing = config?.customProviders ?? [];
            const match = existing.find(item =>
              item.baseUrl.replace(/\/+$/, '') === candidate.baseUrl && item.api !== 'openai-responses');
            const baseId = candidate.providerId ?? slugifyProviderId(candidate.name);
            let customId = match?.id ?? baseId;
            if (!match) {
              const used = new Set([...existing.map(item => item.id), ...providers.map(p => p.providerId)]);
              for (let suffix = 2; used.has(customId); suffix++) customId = `${baseId}-${suffix}`;
            }
            const nextProvider: CustomProviderConfig = match ? {
              ...match,
              models: [...new Set([...match.models, candidate.modelId])],
            } : {
              id: customId,
              name: candidate.name,
              baseUrl: candidate.baseUrl,
              api: 'openai-completions',
              models: [candidate.modelId],
              keyless: true,
            };
            const merged = match
              ? existing.map(item => item === match ? nextProvider : item)
              : [...existing, nextProvider];
            void transport
              .call('config.update', {
                customProviders: merged,
                ...(managingProvider ? {} : { defaultProvider: customId, defaultModel: candidate.modelId }),
              })
              .then(async (updated) => {
                if (destroyed) {
                  return;
                }
                onboardingProviderId = customId;
                onboardingModelId = candidate.modelId;
                store.dispatch({ type: 'config_updated', config: updated });
                await refreshProviders();
                if (managingProvider) openSettingsFromSetup();
                else store.dispatch({ type: 'onboarding_set', open: true });
              })
              .catch((err: unknown) => {
                onboardingAuthError = errorMessage(err);
              })
              .finally(() => {
                renderOnboardingSlot(store.getState());
              });
          },
          onContinueToStep2: (defaultProvider, defaultModel) => {
            const chosen = store.getState().providers.find(p => p.providerId === defaultProvider);
            if (!chosen?.configured) {
              onboardingAuthError = 'Connect this provider first or choose a configured provider.';
              renderOnboardingSlot(store.getState());
              return;
            }
            retireOAuth();
            void handleContinueToStep2(defaultProvider, defaultModel);
          },
          onBackToStep1: () => {
            onboardingStep = 1;
            renderOnboardingSlot(store.getState());
          },
          onFinish: () => {
            onboardingStep = 1;
            store.dispatch({ type: 'onboarding_set', open: false });
            focusComposer();
          },
          onCopyText: copyText,
        }),
      );
      const panel = onboardingSlot.querySelector('.onboarding-panel');
      if (panel && session.mode === 'direct') panel.insertBefore(warning(doc), panel.firstChild);
      restoreFocusState(onboardingSlot, focusSnapshot);
    }
  };

  const render = (): void => {
    if (destroyed) {
      return;
    }
    const state = store.getState();
    renderWorkspaceSlot(state);
    renderSettingsSlot(state);
    renderOnboardingSlot(state);
  };

  const onVisibilityChange = (): void => {
    if (isDocHidden()) {
      refreshRevision++;
      transport.setVisible(false);
    }
  };

  const onKeyDown = (event: Event): void => {
    if (mountRoot.hidden || mountRoot.querySelector('dialog[open]')) return;
    const keyEvent = event as KeyboardEvent;
    if ((keyEvent.ctrlKey || keyEvent.metaKey) && !keyEvent.shiftKey && !keyEvent.altKey) {
      const lower = keyEvent.key.toLowerCase();
      if (lower === 'b') {
        event.preventDefault();
        store.dispatch({ type: 'rail_toggle' });
        return;
      }
      if (lower === 'n') {
        event.preventDefault();
        void handleNewConversation();
        return;
      }
    }
    if (keyEvent.key === 'Escape') {
      const current = store.getState();
      if (current.settingsOpen) {
        event.preventDefault();
        store.dispatch({ type: 'settings_set', open: false });
      } else if (current.railOpen) {
        event.preventDefault();
        store.dispatch({ type: 'rail_set', open: false });
      }
    }
  };

  const unsubStore = store.subscribe((next, prev, action) => {
    if (destroyed) {
      return;
    }
    renderWorkspaceSlot(next, action);
    if (shouldUpdateSettingsForAction(action, prev, next)) {
      renderSettingsSlot(next);
      if (next.settingsOpen !== prev.settingsOpen) {
        workspaceSlot.inert = next.settingsOpen;
        const target = next.settingsOpen ? '.settings-header button' : '.topbar-settings-toggle';
        mountRoot.querySelector<HTMLElement>(target)?.focus?.();
      }
    }
    if (shouldUpdateOnboardingForAction(action, prev, next)) {
      renderOnboardingSlot(next);
    }
  });
  const unsubStatus = transport.onStatus((status, detail) => {
    store.dispatch({ type: 'transport_status', status, detail });
    if (status === 'reconnecting' || status === 'disconnected') {
      refreshRevision++;
      if (oauthStart || oauthView?.status === 'pending') {
        onboardingAuthError = 'Sign-in interrupted. Start sign-in again to continue.';
        retireOAuth();
      }
      connecting();
    }
    if (status === 'connected') {
      transport.setVisible(!isDocHidden());
      void transport.call('health', undefined).then(health => { version = health.version; }).catch(() => undefined);
      void hydrate().then(current => {
        if (current) connected();
      });
    }
  });
  const unsubEvents = transport.onEvent((event) => {
    if (event.type === 'oauth_completed' || event.type === 'oauth_failed') {
      if (oauthView?.status !== 'pending' || oauthView.sessionId !== event.sessionId ||
          oauthView.providerId !== event.providerId) return;
      onboardingAuthError = undefined;
      oauthView = event.type === 'oauth_completed'
        ? { ...oauthView, status: 'completed' }
        : { ...oauthView, status: 'failed', error: event.error };
    }
    store.dispatch({ type: 'event', event });
    if (event.type === 'oauth_completed') void refreshProviders();
    else emitBrowserNotification(event);
  });

  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.addEventListener('keydown', onKeyDown);

  render();
  transport.setVisible(!isDocHidden());
  void transport.connect(beforeReconnect).catch(() => { if (!destroyed) connecting(); });

  return {
    async resume() {
      transport.setVisible(!isDocHidden());
      if (store.getState().transportStatus !== 'connected') return false;
      return await hydrate() && store.getState().transportStatus === 'connected';
    },
    destroy(): void {
      if (destroyed) {
        return;
      }
      destroyed = true;
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      doc.removeEventListener('keydown', onKeyDown);
      unsubStore();
      unsubStatus();
      unsubEvents();
      for (const area of mountRoot.querySelectorAll('textarea')) area.value = '';
      transport.close();
      clearElement(mountRoot);
    },
  };
}

if (typeof document !== 'undefined' && document.getElementById('app')) {
  mountTildeWebApp();
}
