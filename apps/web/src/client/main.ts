import type {
  ContentRef,
  ConversationPageFilter,
  ConversationSummary,
  CustomProviderConfig,
  Draft,
  LocalModelCandidate,
  MemoryRevisionDetail,
  MemoryRevisionMeta,
  PiAuthStatus,
  SchedulesListResult,
  SchedulesShowResult,
  SkillOffer,
  SkillRef,
  SkillsShowResult,
  SkillView,
  TaskRow,
  TaskSummary,
  TildeEvent,
} from '@tilde/protocol';
import { clearElement, el } from './dom.js';
import { createWebDraftController } from './drafts.js';
import { collectExportPages, triggerBrowserDownload } from './export.js';
import {
  createPagedThreadController,
  detectCapabilities,
  inspectPlan,
  isErrorCode,
  type DaemonCapabilities,
} from './pages.js';
import { createAppStore, type ThemePreference, type WebAction, type WebAppState } from './state.js';
import { renderDevices } from './views/devices.js';
import {
  renderDraftConflictBanner,
  renderDraftDisclosureBanner,
  type DraftConflictChoice,
} from './views/draft-conflict.js';
import { renderLogin, warning } from './views/login.js';
import { createWebSocketTransport, SessionError, type SessionView, type TildeTransport } from './transport.js';
import {
  createPersistentComposer,
  renderConversationStream,
  renderLiveResponse,
} from './views/conversation.js';
import {
  renderOnboarding,
  type OnboardingAuthMode,
  type OnboardingOAuthViewState,
  type OnboardingStep,
} from './views/onboarding.js';
import { resolveWebElevationMode } from './views/plan-card.js';
import { renderRail } from './views/rail.js';
import { renderTasksView, type TaskCenterFilter } from './views/tasks.js';
import { renderScheduleReportPanel } from './views/schedules.js';
import {
  renderContextReviewModal,
  type ContextReviewModel,
} from './views/context-review.js';
import {
  renderMemoryUpdateNotice,
  type MemoryConflictState,
  type MemoryUpdateNotice,
} from './views/memory.js';
import {
  composeSkillMarkdown,
  renderSkillEditorModal,
  type SkillEditorState,
} from './views/skill-editor.js';
import { renderSkillOfferBanner } from './views/skills.js';
import { renderSettingsDrawer, type NotificationPermissionState } from './views/settings.js';

export interface MountTildeWebAppDeps {
  doc?: Document;
  win?: Window;
  transport?: TildeTransport;
}

const THEME_STORAGE_KEY = 'tilde.theme';
const DRAFTS_ENABLED_KEY = 'tilde.drafts.enabled';
const DRAFTS_DISCLOSED_KEY = 'tilde.drafts.disclosed';

function readBoolPref(win: Window | undefined, key: string, fallback: boolean): boolean {
  try {
    const raw = win?.localStorage?.getItem(key);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeBoolPref(win: Window | undefined, key: string, value: boolean): void {
  try {
    win?.localStorage?.setItem(key, value ? '1' : '0');
  } catch {
    // Ignore storage restrictions.
  }
}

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
    case 'memory_updated':
      if (event.origin !== 'assistant') {
        return undefined;
      }
      return {
        title: 'Tilde: Memory updated',
        body: 'Machine notes were updated. Open Tilde to review or undo.',
      };
    default:
      return undefined;
  }
}

export interface TildeWebAppHandle {
  destroy(): void;
  openThread(id: string, anchor?: string): Promise<void>;
  loadEarlier(): Promise<void>;
  resolveDraft(choice: DraftConflictChoice, saved: Draft): void;
  getActiveConversationId(): string | undefined;
  getFirstVisibleMessageId(): string | undefined;
}

/**
 * Mounts the Tilde local web UI shell into `#app` and connects it to the bridge transport.
 */
export function mountTildeWebApp(deps?: MountTildeWebAppDeps): TildeWebAppHandle {
  const doc = deps?.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win = deps?.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!doc) {
    return {
      destroy: () => undefined,
      openThread: async () => undefined,
      loadEarlier: async () => undefined,
      resolveDraft: () => undefined,
      getActiveConversationId: () => undefined,
      getFirstVisibleMessageId: () => undefined,
    };
  }
  const mountRoot = doc.getElementById('app');
  if (!mountRoot) {
    return {
      destroy: () => undefined,
      openThread: async () => undefined,
      loadEarlier: async () => undefined,
      resolveDraft: () => undefined,
      getActiveConversationId: () => undefined,
      getFirstVisibleMessageId: () => undefined,
    };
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
    for (const area of mountRoot.querySelectorAll('textarea')) area.value = '';
    workspace?.destroy({ flush: false });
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
  return {
    openThread: async (id: string, anchor?: string) => {
      if (workspace) {
        await workspace.openThread(id, anchor);
      }
    },
    loadEarlier: async () => {
      if (workspace) {
        await workspace.loadEarlier();
      }
    },
    resolveDraft: (choice: DraftConflictChoice, saved: Draft) => {
      workspace?.resolveDraft(choice, saved);
    },
    getActiveConversationId: () => workspace?.getActiveConversationId(),
    getFirstVisibleMessageId: () => workspace?.getFirstVisibleMessageId(),
    destroy() {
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
    },
  };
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
  let capabilities: DaemonCapabilities = {
    historyPages: false,
    workspacePages: false,
    preferences: false,
    raw: [],
  };
  let renamingConversationId: string | undefined;
  let searchSeq = 0;

  // Local UI state (never stores API keys or session tokens)
  const expandedPlanIds = new Set<string>();
  const expandedActivityIds = new Set<string>();
  const planRevisions = new Map<string, string>();
  const reviewedPlanRevisions = new Map<string, string>();
  const planReviewBlocked = new Map<string, string>();
  let taskCenterRows: TaskRow[] = [];
  let taskCenterLater: string | undefined;
  let taskPageGeneration = 0;
  let schedulesData: SchedulesListResult | undefined;
  let activeScheduleReport: SchedulesShowResult | undefined;
  let taskCenterFilter: TaskCenterFilter = 'all';
  let taskCenterRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  let activeProvisionalKey: string | undefined;
  const activeDraftKey = (): string => {
    const convId = store.getState().activeConversationId;
    if (convId) return convId;
    if (!activeProvisionalKey) {
      activeProvisionalKey = draftController.createProvisionalKey();
    }
    return activeProvisionalKey;
  };

  let persistentComposerRef: ReturnType<typeof createPersistentComposer> | undefined;
  const syncActiveDraftToComposer = (): void => {
    const key = activeDraftKey();
    persistentComposerRef?.setDraft(draftController.getText(key));
    store.dispatch({
      type: 'draft_status_set',
      pendingSync: draftController.isPendingSync(key),
      uncertainSend: draftController.hasUncertainSend(key),
    });
  };

  let draftsPersistenceEnabled = readBoolPref(win, DRAFTS_ENABLED_KEY, true);
  let draftsDisclosed = readBoolPref(win, DRAFTS_DISCLOSED_KEY, false);
  let renderDraftNoticeSlotFn: (() => void) | undefined;

  const draftController = createWebDraftController({
    isConnected: () => store.getState().transportStatus === 'connected',
    supportsDrafts: () => capabilities.raw.includes('workspace.drafts'),
    isPersistenceEnabled: () => draftsPersistenceEnabled && draftsDisclosed,
    getDraft: (conversationId) => transport.call('drafts.get', { conversationId }),
    saveDraft: (params) => transport.call('drafts.save', params),
    discardDraft: (params) => transport.call('drafts.discard', params),
    lookupSubmission: (conversationId, requestId) =>
      transport.call('submissions.lookup', { conversationId, requestId }),
    onChange: () => {
      if (destroyed) return;
      const key = activeDraftKey();
      store.dispatch({
        type: 'draft_status_set',
        pendingSync: draftController.isPendingSync(key),
        uncertainSend: draftController.hasUncertainSend(key),
      });
      renderDraftNoticeSlotFn?.();
    },
    onConflict: () => {
      if (destroyed) return;
      renderDraftNoticeSlotFn?.();
    },
  });

  let memoryDraft: string | undefined;
  let memorySaving = false;
  let memoryError: string | undefined;
  let memoryConflict: MemoryConflictState | undefined;
  let memoryHistory: MemoryRevisionMeta[] = [];
  let memoryHistoryLoading = false;
  let memoryPreview: MemoryRevisionDetail | undefined;
  let memoryNotice: MemoryUpdateNotice | undefined;
  let skillsItems: SkillView[] = [];
  let selectedComposerSkill: SkillRef | undefined;
  let skillsNextCursor: string | undefined;
  let skillsLoading = false;
  let skillsError: string | undefined;
  let skillsValidationSummary: string | undefined;
  let skillsPreview: SkillsShowResult | undefined;
  let skillOffers: SkillOffer[] = [];
  let skillSuggestionsEnabled = true;
  let skillEditorState: SkillEditorState | undefined;
  const skillEditorSlot = el(doc, 'div', { className: 'slot-skill-editor' });
  mountRoot.appendChild(skillEditorSlot);
  let contextReview: ContextReviewModel | undefined;
  const contextReviewSlot = el(doc, 'div', { className: 'slot-context-review' });
  mountRoot.appendChild(contextReviewSlot);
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

  const threadController = createPagedThreadController({
    transport,
    getCapabilities: () => capabilities,
    getConversationSummary: (id) => store.getState().conversations.find((c) => c.id === id),
    onSelectPending: (id) => {
      store.dispatch({ type: 'conversation_selected', conversationId: id });
    },
    onThreadLoaded: (snapshot) => {
      if (destroyed) return;
      if (snapshot.pendingPlanRevisions) {
        for (const [planId, rev] of Object.entries(snapshot.pendingPlanRevisions)) {
          planRevisions.set(planId, rev);
        }
      }
      const incompleteSet = new Set(snapshot.incompletePlanIds ?? []);
      for (const plan of snapshot.pendingPlans) {
        const rev = snapshot.pendingPlanRevisions?.[plan.planId];
        if (incompleteSet.has(plan.planId) && (!rev || reviewedPlanRevisions.get(plan.planId) !== rev)) {
          planReviewBlocked.set(plan.planId, 'Inspect every step completely before proceeding');
        } else if (!incompleteSet.has(plan.planId)) {
          planReviewBlocked.delete(plan.planId);
        }
      }
      store.dispatch({
        type: 'conversation_loaded',
        summary: snapshot.summary,
        messages: snapshot.messages,
        pendingPlans: snapshot.pendingPlans,
        earlier: snapshot.earlier,
        anchor: snapshot.anchor,
      });
      if (snapshot.plansError) {
        store.dispatch({
          type: 'run_error_set',
          conversationId: snapshot.summary.id,
          error: `Could not load pending plans (reopen chat to retry): ${snapshot.plansError}`,
        });
      }
    },
    onEarlierLoaded: (payload) => {
      if (destroyed) return;
      store.dispatch({
        type: 'messages_prepended',
        conversationId: payload.conversationId,
        messages: payload.messages,
        earlier: payload.earlier,
        anchor: payload.anchor,
      });
    },
    onLoadingEarlierChange: (loading) => {
      if (destroyed) return;
      store.dispatch({ type: 'loading_earlier_set', loading });
    },
    onEventReady: (event) => {
      if (destroyed) return;
      if (event.type === 'oauth_completed' || event.type === 'oauth_failed') {
        if (
          oauthView?.status !== 'pending' ||
          oauthView.sessionId !== event.sessionId ||
          oauthView.providerId !== event.providerId
        ) {
          return;
        }
        onboardingAuthError = undefined;
        oauthView =
          event.type === 'oauth_completed'
            ? { ...oauthView, status: 'completed' }
            : { ...oauthView, status: 'failed', error: event.error };
      }
      store.dispatch({ type: 'event', event });
      if (event.type === 'memory_updated' && event.origin === 'assistant') {
        memoryNotice = {
          revision: event.revision,
          ...(event.previousRevision !== undefined
            ? { previousRevision: event.previousRevision }
            : {}),
          origin: event.origin,
          observedAt: event.observedAt,
          byteLength: event.byteLength,
        };
        renderWorkspaceSlot(store.getState());
      }
      if (event.type === 'skill_offer') {
        if (!skillOffers.some((o) => o.submissionId === event.submissionId)) {
          const nextOffer: SkillOffer = {
            submissionId: event.submissionId,
            conversationId: event.conversationId,
            sourceTitle: event.sourceTitle,
            reason: event.reason,
            evidenceIds: [],
            ...(event.matchingSkillName
              ? {
                  matchingSkill: {
                    id: '',
                    name: event.matchingSkillName,
                    state: 'disabled' as const,
                  },
                }
              : {}),
            status: 'offered' as const,
            createdAt: event.timestamp,
          };
          skillOffers = [nextOffer, ...skillOffers].slice(0, 5);
          renderWorkspaceSlot(store.getState());
        }
      }
      if (event.type === 'oauth_completed') void refreshProviders();
      else emitBrowserNotification(event);
      if (
        capabilities.workspacePages &&
        (event.type === 'plan_pending' ||
          event.type === 'plan_updated' ||
          event.type === 'run_started' ||
          event.type === 'run_completed' ||
          event.type === 'run_failed' ||
          event.type === 'run_cancelled' ||
          event.type === 'conversation_updated' ||
          event.type === 'schedule_updated')
      ) {
        scheduleTaskCenterRefresh();
      }
    },
    onResyncNeeded: () => {
      if (destroyed) return;
      const activeId = store.getState().activeConversationId;
      const anchor = threadController.getFirstVisibleId();
      void hydrate(activeId, anchor);
    },
  });

  const loadConversationsList = async (options?: {
    filter?: ConversationPageFilter;
    query?: string;
    cursor?: string;
    append?: boolean;
  }): Promise<ConversationSummary[] | undefined> => {
    const seq = ++searchSeq;
    const state = store.getState();
    const filter = options?.filter ?? state.conversationsFilter;
    const query = options?.query ?? state.conversationsQuery;
    if (capabilities.workspacePages) {
      const page = await transport.call('conversations.page', {
        filter,
        ...(query.trim().length > 0 ? { query } : {}),
        ...(options?.cursor ? { cursor: options.cursor } : {}),
      });
      if (destroyed || seq !== searchSeq) return undefined;
      store.dispatch({
        type: 'conversations_page_loaded',
        items: page.items,
        later: page.later,
        append: options?.append,
        indexing: page.indexing,
        filter,
        query,
      });
      return page.items;
    }
    const list = await transport.call('conversations.list', undefined);
    if (destroyed || seq !== searchSeq) return undefined;
    store.dispatch({
      type: 'conversations_page_loaded',
      items: list,
      filter,
      query,
    });
    return list;
  };

  const openThread = async (conversationId: string, anchor?: string): Promise<void> => {
    const prevConvId = store.getState().activeConversationId;
    const prevKey = prevConvId ?? activeProvisionalKey;
    if (prevConvId !== conversationId) {
      selectedComposerSkill = undefined;
      persistentComposerRef?.setSelectedSkill(undefined);
    }
    if (prevKey && prevKey !== conversationId) {
      await draftController.flush(prevKey);
    }
    await threadController.openThread(conversationId, anchor);
    if (destroyed || store.getState().activeConversationId !== conversationId) return;
    const summary = store.getState().conversations.find((c) => c.id === conversationId);
    await draftController.loadConversation(conversationId, summary?.contextRevision);
    if (destroyed || store.getState().activeConversationId !== conversationId) return;
    if (capabilities.raw.includes('context.policy')) {
      void transport
        .call('context.get', { conversationId })
        .then((ctx) => {
          if (!destroyed && store.getState().activeConversationId === conversationId) {
            store.dispatch({ type: 'context_loaded', context: ctx });
          }
        })
        .catch(() => undefined);
    }
    syncActiveDraftToComposer();
  };

  const loadEarlier = async (): Promise<void> => {
    await threadController.loadEarlier();
  };

  const handleUpdateConversation = async (
    conv: ConversationSummary,
    patch: { title?: string; pinned?: boolean; archived?: boolean },
  ): Promise<void> => {
    if (!capabilities.preferences) return;
    const expectedRevision = conv.revision ?? `pref:${conv.id}:0`;
    try {
      const updated = await transport.call('conversations.update', {
        conversationId: conv.id,
        expectedRevision,
        patch,
      });
      if (destroyed) return;
      store.dispatch({
        type: 'event',
        event: {
          type: 'conversation_updated',
          conversation: updated,
          timestamp: updated.updatedAt,
        },
      });
      await loadConversationsList().catch(() => undefined);
    } catch (err) {
      if (destroyed) return;
      if (isErrorCode(err, 'REVISION_CONFLICT')) {
        await loadConversationsList().catch(() => undefined);
        store.dispatch({
          type: 'run_error_set',
          error: 'Conversation was updated on another device; refreshed list.',
        });
        return;
      }
      store.dispatch({
        type: 'run_error_set',
        error: errorMessage(err),
      });
    }
  };

  // Always start a new snapshot on wake, even if a pre-sleep RPC is still pending.
  const hydrate = async (preferredConvId?: string, preferredAnchor?: string): Promise<boolean> => {
    if (destroyed) return false;
    const revision = ++refreshRevision;

    // Subscribe BEFORE taking snapshots so no event is missed between subscribe and fetch.
    const [subRes, healthRes] = await Promise.allSettled([
      transport.call('events.subscribe', {}),
      transport.call('health', undefined),
    ]);
    if (destroyed || revision !== refreshRevision) {
      return false;
    }
    if (healthRes.status === 'fulfilled' && healthRes.value && typeof healthRes.value === 'object') {
      const healthObj = healthRes.value as { version?: string; capabilities?: unknown };
      if (typeof healthObj.version === 'string') {
        version = healthObj.version;
      }
      capabilities = detectCapabilities(healthObj);
      store.dispatch({ type: 'capabilities_set', capabilities: capabilities.raw });
    } else {
      capabilities = detectCapabilities(undefined);
    }
    void subRes;

    const currentFilter = store.getState().conversationsFilter;
    const currentQuery = store.getState().conversationsQuery;

    const [configRes, profileRes, providersRes, piAuthRes, memoryRes, convsRes, tasksRes] =
      await Promise.allSettled([
        transport.call('config.get', undefined),
        transport.call('profile.get', undefined),
        transport.call('auth.listProviders', undefined),
        transport.call('auth.detectPi', undefined),
        transport.call('memory.get', undefined),
        capabilities.workspacePages
          ? transport.call('conversations.page', {
              filter: currentFilter,
              ...(currentQuery.trim().length > 0 ? { query: currentQuery } : {}),
            })
          : transport.call('conversations.list', undefined),
        capabilities.workspacePages
          ? transport.call('tasks.page', {
              filter: taskCenterFilter === 'attention' ? 'attention' : 'all',
            })
          : transport.call('tasks.list', undefined),
      ]);

    if (destroyed || revision !== refreshRevision) {
      return false;
    }

    if (piAuthRes.status === 'fulfilled') {
      onboardingPiAuth = piAuthRes.value;
    }

    const memoryVal = memoryRes.status === 'fulfilled' ? memoryRes.value : undefined;
    const memoryContent = memoryVal?.content;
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

    let conversations: ConversationSummary[] | undefined;
    let conversationsLater: string | undefined;
    let conversationsIndexing = false;
    if (convsRes.status === 'fulfilled') {
      const val = convsRes.value as ConversationSummary[] | { items: ConversationSummary[]; later?: string; indexing?: boolean };
      if (Array.isArray(val)) {
        conversations = val;
      } else if (val && Array.isArray(val.items)) {
        conversations = val.items;
        conversationsLater = val.later;
        conversationsIndexing = Boolean(val.indexing);
      }
    }

    let tasks: TaskSummary[] | undefined;
    if (tasksRes.status === 'fulfilled') {
      const val = tasksRes.value as TaskSummary[] | { items: TaskRow[]; later?: string };
      if (Array.isArray(val)) {
        tasks = val;
        taskCenterRows = [];
      } else if (val && Array.isArray(val.items)) {
        taskCenterRows = val.items;
        taskCenterLater = val.later;
        taskPageGeneration++;
        tasks = val.items.map((t) => ({
          conversationId: t.conversationId,
          title: t.title,
          status:
            t.state === 'approval_needed'
              ? 'awaiting_plan'
              : t.state === 'auth_needed'
                ? 'awaiting_elevation'
                : t.state === 'running' || t.state === 'queued' || t.state === 'cancelling'
                  ? 'running'
                  : t.state === 'failed' || t.state === 'outcome_unknown'
                    ? 'error'
                    : 'idle',
          ...(t.activePlanId ? { activePlanId: t.activePlanId } : {}),
          updatedAt: t.updatedAt,
        }));
      }
    }

    store.dispatch({
      type: 'hydrate',
      snapshot: {
        config: configRes.status === 'fulfilled' ? configRes.value : undefined,
        profile: profileRes.status === 'fulfilled' ? profileRes.value : undefined,
        providers: providersRes.status === 'fulfilled' ? providersRes.value : undefined,
        memory: memoryContent,
        memoryRevision: memoryVal?.revision,
        memoryObservedAt: memoryVal?.observedAt,
        memoryOrigin: memoryVal?.origin,
        memoryProfileConflicts: memoryVal?.profileConflicts,
        conversations,
        tasks,
      },
    });
    if (conversations !== undefined && capabilities.workspacePages) {
      store.dispatch({
        type: 'conversations_page_loaded',
        items: conversations,
        later: conversationsLater,
        indexing: conversationsIndexing,
        filter: currentFilter,
        query: currentQuery,
      });
    }
    if (capabilities.raw.includes('models.profiles')) {
      void Promise.allSettled([
        transport.call('models.profiles', {}),
        transport.call('models.favorites', {}),
      ]).then(([profilesRes, favsRes]) => {
        if (destroyed) return;
        store.dispatch({
          type: 'models_meta_updated',
          ...(profilesRes.status === 'fulfilled' ? { profiles: profilesRes.value } : {}),
          ...(favsRes.status === 'fulfilled' ? { favorites: favsRes.value } : {}),
        });
      });
    }
    if (capabilities.raw.includes('skills.local')) {
      const fetchAllSkillPages = async (): Promise<{
        firstPageItems: SkillView[];
        firstNextCursor?: string;
        allItems: SkillView[];
      }> => {
        const first = await transport.call('skills.list', { limit: 40 });
        const all: SkillView[] = [...(first.items ?? [])];
        let cursor = first.nextCursor;
        let guard = 0;
        while (cursor && guard < 20) {
          guard += 1;
          const next = await transport.call('skills.list', { cursor, limit: 100 });
          if (Array.isArray(next.items)) {
            const seen = new Set(all.map((s) => s.id));
            all.push(...next.items.filter((s) => !seen.has(s.id)));
          }
          cursor = next.nextCursor;
        }
        return {
          firstPageItems: first.items ?? [],
          firstNextCursor: first.nextCursor,
          allItems: all,
        };
      };
      void Promise.allSettled([
        fetchAllSkillPages(),
        transport.call('skills.offers', undefined),
      ]).then(([listRes, offersRes]) => {
        if (destroyed) return;
        if (listRes.status === 'fulfilled') {
          skillsItems = listRes.value.firstPageItems;
          skillsNextCursor = listRes.value.firstNextCursor;
          skillsError = undefined;
          persistentComposerRef?.setEnabledSkills(listRes.value.allItems);
        }
        if (offersRes.status === 'fulfilled' && offersRes.value) {
          if (typeof offersRes.value.suggestionsEnabled === 'boolean') {
            skillSuggestionsEnabled = offersRes.value.suggestionsEnabled;
          }
          if (Array.isArray(offersRes.value.offers)) {
            skillOffers = offersRes.value.offers;
          }
        }
        renderWorkspaceSlot(store.getState());
        if (store.getState().settingsOpen) {
          renderSettingsSlot(store.getState());
        }
      });
    }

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

    let initialQueryConvId: string | undefined;
    if (!preferredConvId && !currentState.activeConversationId && win?.location?.search) {
      try {
        const param = new URLSearchParams(win.location.search).get('conversation')?.trim();
        if (param && /^[1-9][0-9]*$/.test(param)) {
          initialQueryConvId = param;
        }
      } catch {
        // Ignore malformed search query safely.
      }
    }

    const targetConvId =
      preferredConvId ??
      currentState.activeConversationId ??
      initialQueryConvId ??
      (conversations && conversations.length > 0 ? conversations[0]?.id : undefined);
    if (targetConvId) {
      await openThread(targetConvId, preferredAnchor);
      if (!destroyed && capabilities.raw.includes('submissions.idempotent')) {
        await draftController.reconcilePendingSend(targetConvId);
        syncActiveDraftToComposer();
      }
    }
    await draftController.flushAll();
    return !destroyed && revision === refreshRevision;
  };

  const handleNewConversation = async (override?: {
    providerId?: string;
    modelId?: string;
    profileId?: string;
  }): Promise<void> => {
    selectedComposerSkill = undefined;
    persistentComposerRef?.setSelectedSkill(undefined);
    const prevKey = store.getState().activeConversationId ?? activeProvisionalKey;
    if (prevKey) {
      await draftController.flush(prevKey);
    }
    const { config } = store.getState();
    const providerId = override?.providerId || config?.defaultProvider;
    const modelId = override?.modelId || config?.defaultModel;
    try {
      const summary = await transport.call('conversations.create', {
        providerId,
        modelId,
        ...(override?.profileId ? { profileId: override.profileId } : {}),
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
      await draftController.loadConversation(summary.id, summary.contextRevision);
      if (capabilities.raw.includes('context.policy')) {
        void transport
          .call('context.get', { conversationId: summary.id })
          .then((ctx) => {
            if (!destroyed && store.getState().activeConversationId === summary.id) {
              store.dispatch({ type: 'context_loaded', context: ctx });
            }
          })
          .catch(() => undefined);
      }
      syncActiveDraftToComposer();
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
      const provKey = activeProvisionalKey;
      try {
        const created = await transport.call('conversations.create', { providerId, modelId });
        if (destroyed || mountRoot.hidden) {
          return;
        }
        if (provKey) {
          draftController.promoteProvisional(provKey, created.id, created.contextRevision);
          activeProvisionalKey = undefined;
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

    const supportsIdempotent = capabilities.raw.includes('submissions.idempotent');
    const supportsContextGate =
      capabilities.raw.includes('send.context_gate') ||
      capabilities.raw.includes('context.policy');
    const supportsModelReview = capabilities.raw.includes('models.review');
    let prepared;
    try {
      prepared = draftController.prepareSend(conversationId, content);
    } catch (err) {
      store.dispatch({ type: 'run_error_set', conversationId, error: errorMessage(err) });
      return;
    }

    let contextRevision: string | undefined;
    if (supportsContextGate) {
      const activeSummary = store.getState().conversations.find((c) => c.id === conversationId);
      contextRevision =
        draftController.getBoundContextRevision(conversationId) ??
        store.getState().activeContext?.revision ??
        activeSummary?.contextRevision;
      if (!contextRevision) {
        try {
          const ctx = await transport.call('context.get', { conversationId });
          if (destroyed) return;
          contextRevision = ctx.revision;
          store.dispatch({ type: 'context_loaded', context: ctx });
        } catch {
          // Let daemon validate or return actionable error.
        }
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
      const chosenSkill =
        store.getState().activeContext?.skills === false ? undefined : selectedComposerSkill;
      await transport.call('conversations.send', {
        conversationId,
        content,
        // New daemons require reviewed previewSwitch/commitSwitch instead of raw send overrides.
        ...(!supportsModelReview && !supportsContextGate && state.modelOverride
          ? { providerId, modelId }
          : {}),
        ...(supportsIdempotent || supportsContextGate ? { requestId: prepared.requestId } : {}),
        ...(supportsContextGate && contextRevision !== undefined ? { contextRevision } : {}),
        ...(supportsIdempotent && prepared.draftRevision !== undefined
          ? { draftRevision: prepared.draftRevision }
          : {}),
        ...(chosenSkill !== undefined ? { skill: chosenSkill } : {}),
      });
      if (!destroyed) {
        selectedComposerSkill = undefined;
        persistentComposerRef?.setSelectedSkill(undefined);
        draftController.completeSend(conversationId, prepared.requestId);
        if (store.getState().activeConversationId === conversationId) {
          syncActiveDraftToComposer();
        }
      }
    } catch (err) {
      if (!destroyed) {
        const isDisconnect =
          store.getState().transportStatus !== 'connected' ||
          (err instanceof Error && /closed|disconnect|replaced|timed? ?out|ECONNRESET/i.test(err.message));
        draftController.failSend(conversationId, prepared.requestId, isDisconnect);
        if (store.getState().activeConversationId === conversationId) {
          syncActiveDraftToComposer();
        }
        if (isErrorCode(err, 'CONFIRMATION_REQUIRED') && supportsContextGate) {
          void openStaleContextReview(conversationId);
        }
        store.dispatch({
          type: 'run_error_set',
          conversationId,
          error: errorMessage(err),
        });
      }
    }
  };

  const renderSkillEditorSlot = (): void => {
    if (destroyed) return;
    clearElement(skillEditorSlot);
    if (!skillEditorState) return;
    const current = skillEditorState;
    skillEditorSlot.appendChild(
      renderSkillEditorModal(doc, current, {
        onFieldChange: (field, value) => {
          if (!skillEditorState) return;
          skillEditorState = {
            ...skillEditorState,
            [field]: value,
            dirty: true,
            errorMessage: undefined,
          };
        },
        onConsentDraft: () => {
          if (!skillEditorState || skillEditorState.saving || skillEditorState.draft !== current.draft) return;
          const { draft } = current;
          skillEditorState = { ...skillEditorState, saving: true, errorMessage: undefined };
          renderSkillEditorSlot();
          void openSkillDraftReview({
            conversationId: draft.conversationId,
            submissionId: draft.submissionId,
            evidenceIds: draft.provenance.evidenceIds,
          }, draft);
        },
        onRevalidate: () => {
          if (!skillEditorState) return;
          const text = composeSkillMarkdown(skillEditorState);
          skillEditorState = { ...skillEditorState, saving: true, errorMessage: undefined };
          renderSkillEditorSlot();
          void transport
            .call('skills.previewSave', {
              reviewId: skillEditorState.draft.reviewId,
              text,
            })
            .then((preview) => {
              if (destroyed || !skillEditorState) return;
              skillEditorState = {
                ...skillEditorState,
                expectedDigest: preview.expectedDigest,
                valid: preview.valid,
                dirty: false,
                isReplacement: preview.isReplacement,
                diff: preview.diff,
                errors: preview.errors,
                warnings: preview.warnings,
                saving: false,
              };
              renderSkillEditorSlot();
            })
            .catch((err: unknown) => {
              if (destroyed || !skillEditorState) return;
              skillEditorState = {
                ...skillEditorState,
                saving: false,
                errorMessage: errorMessage(err),
              };
              renderSkillEditorSlot();
            });
        },
        onSave: (enable) => {
          if (!skillEditorState) return;
          const text = composeSkillMarkdown(skillEditorState);
          const { reviewId, submissionId } = skillEditorState.draft;
          const expectedDigest = skillEditorState.expectedDigest;
          skillEditorState = { ...skillEditorState, saving: true, errorMessage: undefined };
          renderSkillEditorSlot();
          void transport
            .call('skills.save', {
              reviewId,
              expectedDigest,
              text,
              enable,
            })
            .then(async (saved) => {
              if (destroyed) return;
              skillEditorState = undefined;
              skillOffers = skillOffers.filter((o) => o.submissionId !== submissionId);
              const existingIdx = skillsItems.findIndex((s) => s.id === saved.id);
              skillsItems =
                existingIdx >= 0
                  ? skillsItems.map((s) => (s.id === saved.id ? saved : s))
                  : [...skillsItems, saved];
              persistentComposerRef?.setEnabledSkills(skillsItems);
              if (enable) {
                const activeConvId = store.getState().activeConversationId;
                if (activeConvId && capabilities.raw.includes('context.policy')) {
                  const ctx = await transport
                    .call('context.get', { conversationId: activeConvId })
                    .catch(() => undefined);
                  if (!destroyed && ctx) {
                    store.dispatch({ type: 'context_loaded', context: ctx });
                  }
                }
              }
              renderSkillEditorSlot();
              renderWorkspaceSlot(store.getState());
              if (store.getState().settingsOpen) {
                renderSettingsSlot(store.getState());
              }
            })
            .catch((err: unknown) => {
              if (destroyed || !skillEditorState) return;
              skillEditorState = {
                ...skillEditorState,
                saving: false,
                errorMessage: errorMessage(err),
              };
              renderSkillEditorSlot();
            });
        },
        onDiscard: () => {
          const reviewId = skillEditorState?.draft.reviewId;
          skillEditorState = undefined;
          renderSkillEditorSlot();
          if (reviewId) {
            void transport.call('skills.discard', { reviewId }).catch(() => undefined);
          }
        },
      }),
    );
  };

  const openSkillDraftReview = async (
    offer: Pick<SkillOffer, 'conversationId' | 'submissionId' | 'evidenceIds'>,
    reviewed?: SkillEditorState['draft'],
  ): Promise<void> => {
    try {
      const contextRevision = reviewed ? reviewed.contextRevision : (await transport.call('context.get', {
        conversationId: offer.conversationId,
      })).revision;
      if (destroyed) return;
      const draft = await transport.call('skills.draft', {
        submissionId: offer.submissionId,
        evidenceIds: offer.evidenceIds,
        contextRevision,
        ...(reviewed ? { consent: true, reviewId: reviewed.reviewId } : {}),
      });
      if (destroyed || (reviewed && skillEditorState?.draft !== reviewed)) return;
      skillEditorState = {
        draft,
        name: draft.name,
        description: draft.description,
        assumptions: draft.assumptions,
        instructions: draft.instructions,
        checks: draft.checks,
        expectedDigest: draft.expectedDigest,
        valid: draft.valid,
        dirty: false,
        isReplacement: Boolean(draft.isReplacement),
        ...(draft.diff !== undefined ? { diff: draft.diff } : {}),
        errors: draft.errors,
        warnings: draft.warnings,
        saving: false,
      };
      renderSkillEditorSlot();
    } catch (err) {
      if (!destroyed && reviewed && skillEditorState?.draft === reviewed) {
        skillEditorState = {
          ...skillEditorState, saving: false,
          errorMessage: `${errorMessage(err)} Close and reopen the review before generating again.`,
          draft: { ...reviewed, requiresConsent: false },
        };
        renderSkillEditorSlot();
      } else if (!destroyed) {
        store.dispatch({ type: 'run_error_set', error: errorMessage(err) });
      }
    }
  };

  const renderContextReviewSlot = (): void => {
    if (destroyed) return;
    clearElement(contextReviewSlot);
    if (!contextReview) return;
    const activeReview = contextReview;
    contextReviewSlot.appendChild(
      renderContextReviewModal(doc, activeReview, {
        onStartNewChat: () => {
          contextReview = undefined;
          renderContextReviewSlot();
          // Start a brand-new conversation on the reviewed destination copying ZERO prior history or drafts.
          const dest = activeReview.to;
          void handleNewConversation(
            dest.providerId && dest.modelId
              ? { providerId: dest.providerId, modelId: dest.modelId }
              : undefined,
          );
        },
        onConfirmSwitch: () => {
          if (activeReview.token) {
            contextReview = { ...activeReview, busy: true, error: undefined };
            renderContextReviewSlot();
            void transport
              .call('models.commitSwitch', { token: activeReview.token })
              .then((updated) => {
                if (destroyed) return;
                contextReview = undefined;
                draftController.rebindContextRevision(updated.conversationId, updated.revision);
                store.dispatch({ type: 'context_loaded', context: updated });
                store.dispatch({
                  type: 'model_selected',
                  providerId: updated.destination.providerId,
                  modelId: updated.destination.modelId,
                });
                renderContextReviewSlot();
              })
              .catch((err: unknown) => {
                if (destroyed) return;
                // Token was single-use/consumed on failure; require a fresh previewSwitch before retry.
                contextReview = {
                  ...activeReview,
                  token: undefined,
                  needsRefresh: true,
                  busy: false,
                  error: errorMessage(err),
                };
                renderContextReviewSlot();
              });
            return;
          }
          if (activeReview.nextContextRevision) {
            draftController.rebindContextRevision(
              activeReview.conversationId,
              activeReview.nextContextRevision,
            );
            contextReview = undefined;
            store.dispatch({
              type: 'run_error_set',
              conversationId: activeReview.conversationId,
              error: undefined,
            });
            renderContextReviewSlot();
          }
        },
        onRefreshReview: () => {
          const dest = activeReview.to;
          if (dest.providerId && dest.modelId) {
            void startReviewedModelSwitch(
              activeReview.conversationId,
              dest.providerId,
              dest.modelId,
            );
          }
        },
        onCancel: () => {
          contextReview = undefined;
          renderContextReviewSlot();
        },
      }),
    );
  };

  const openStaleContextReview = async (conversationId: string): Promise<void> => {
    try {
      const prevState = store.getState();
      const prevEndpointId = prevState.activeContext?.destination.endpointId ?? '';
      const latestCtx = await transport.call('context.get', { conversationId });
      if (destroyed) return;
      const curState = store.getState();
      const summary = curState.conversations.find((c) => c.id === conversationId);
      const hasTools = curState.messages.some(
        (m) => m.role === 'tool' || (m.activities && m.activities.length > 0),
      );
      store.dispatch({ type: 'context_loaded', context: latestCtx });
      contextReview = {
        conversationId,
        conversationTitle: summary?.title,
        from: {
          providerId:
            prevState.activeContext?.destination.providerId ??
            curState.selectedProviderId ??
            summary?.providerId ??
            '',
          modelId:
            prevState.activeContext?.destination.modelId ??
            curState.selectedModelId ??
            summary?.modelId ??
            '',
          endpointId: prevEndpointId,
        },
        to: latestCtx.destination,
        categories: [
          'machine_profile',
          ...(curState.messages.length > 0 ? (['messages'] as const) : []),
          ...(hasTools ? (['tool_results'] as const) : []),
          ...(latestCtx.memory ? (['shared_memory'] as const) : []),
          ...(latestCtx.skills ? (['skills'] as const) : []),
        ],
        messageCount: curState.messages.length,
        memoryEnabled: latestCtx.memory,
        skillsEnabled: latestCtx.skills,
        staleDraftNotice:
          'This conversation’s destination or context changed on another client. Your draft was preserved — review before sending or start a new chat.',
        nextContextRevision: latestCtx.revision,
      };
      renderContextReviewSlot();
    } catch {
      // Inline error is already surfaced in workspace.
    }
  };

  const startReviewedModelSwitch = async (
    conversationId: string,
    providerId: string,
    modelId: string,
  ): Promise<void> => {
    try {
      const currentState = store.getState();
      const summary = currentState.conversations.find((c) => c.id === conversationId);
      let expectedRevision =
        currentState.activeContext?.revision ?? summary?.contextRevision;
      if (!expectedRevision) {
        const ctx = await transport.call('context.get', { conversationId });
        if (destroyed) return;
        expectedRevision = ctx.revision;
        store.dispatch({ type: 'context_loaded', context: ctx });
      }
      const preview = await transport.call('models.previewSwitch', {
        conversationId,
        expectedRevision,
        destination: { providerId, modelId },
      });
      if (destroyed) return;
      contextReview = {
        conversationId,
        conversationTitle: summary?.title,
        from: preview.from,
        to: preview.to,
        categories: preview.categories,
        messageCount: preview.messageCount,
        memoryEnabled: preview.memoryEnabled,
        skillsEnabled: preview.skillsEnabled,
        priorRoutingUnknown: preview.priorRoutingUnknown,
        token: preview.token,
        expiresAt: preview.expiresAt,
      };
      renderContextReviewSlot();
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

  const refreshTaskCenter = async (cursor?: string): Promise<void> => {
    const generation = ++taskPageGeneration;
    if (destroyed || !capabilities.workspacePages) return;
    try {
      const [page, schedList] = await Promise.all([
        transport.call('tasks.page', {
          ...(cursor ? { cursor } : {}),
          filter: taskCenterFilter === 'attention' ? 'attention' : 'all',
        }),
        transport.call('schedules.list', undefined).catch(() => undefined),
      ]);
      if (destroyed || generation !== taskPageGeneration) return;
      taskCenterRows = cursor ? [...taskCenterRows, ...page.items] : page.items;
      taskCenterLater = page.later;
      if (schedList && Array.isArray(schedList.items) && typeof schedList.hostZone === 'string') {
        schedulesData = schedList;
      }
      renderWorkspaceSlot(store.getState());
    } catch (err) {
      if (!destroyed && generation === taskPageGeneration && cursor && isErrorCode(err, 'STALE_CURSOR')) {
        await refreshTaskCenter();
      }
      // Keep existing task center rows on transient refresh error.
    }
  };

  const scheduleTaskCenterRefresh = (): void => {
    if (destroyed || !capabilities.workspacePages) return;
    if (taskCenterRefreshTimer !== undefined) {
      clearTimeout(taskCenterRefreshTimer);
    }
    taskCenterRefreshTimer = setTimeout(() => {
      taskCenterRefreshTimer = undefined;
      void refreshTaskCenter();
    }, 150);
  };

  const handleCancelConversation = (convId: string): void => {
    void transport
      .call('conversations.cancel', { conversationId: convId })
      .then((res) => {
        if (destroyed) return;
        const notes: string[] = [];
        if (res && typeof res.withdrawnQueued === 'number' && res.withdrawnQueued > 0) {
          notes.push(`Withdrew ${res.withdrawnQueued} queued message${res.withdrawnQueued === 1 ? '' : 's'}.`);
        }
        if (res && Array.isArray(res.detachedRunningPlans) && res.detachedRunningPlans.length > 0) {
          notes.push('Detached elevated work continues until it finishes.');
        }
        if (notes.length > 0) {
          store.dispatch({ type: 'run_error_set', conversationId: convId, error: notes.join(' ') });
        }
        return refreshTaskCenter();
      })
      .catch(() => undefined);
  };

  const triggerPlanInspect = (planId: string): void => {
    const rev = planRevisions.get(planId);
    const activeId = store.getState().activeConversationId;
    if (capabilities.historyPages && activeId && rev) {
      void inspectPlan(transport, activeId, planId, rev)
        .then((fullPlan) => {
          if (
            destroyed ||
            store.getState().activeConversationId !== activeId ||
            planRevisions.get(planId) !== rev
          ) {
            return;
          }
          reviewedPlanRevisions.set(planId, rev);
          planReviewBlocked.delete(planId);
          store.dispatch({
            type: 'event',
            event: {
              type: 'plan_updated',
              conversationId: fullPlan.conversationId,
              plan: fullPlan,
              timestamp: fullPlan.updatedAt,
            },
          });
        })
        .catch((err) => {
          if (
            destroyed ||
            store.getState().activeConversationId !== activeId ||
            planRevisions.get(planId) !== rev
          ) {
            return;
          }
          planReviewBlocked.set(planId, errorMessage(err));
          renderWorkspaceSlot(store.getState());
        });
    }
  };

  const handlePlanDecision = async (planId: string, decision: 'proceed' | 'skip'): Promise<void> => {
    const state = store.getState();
    const plan = state.pendingPlans.find((item) => item.planId === planId);
    if (decision === 'proceed' && planReviewBlocked.has(planId)) {
      return;
    }
    const elevationMode =
      decision === 'proceed' && plan
        ? resolveWebElevationMode(plan, state.profile)
        : undefined;
    const expectedRevision = planRevisions.get(planId);
    try {
      const updated = await transport.call('plans.decide', {
        planId,
        decision,
        elevationMode,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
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
      void refreshTaskCenter();
    } catch (err) {
      if (destroyed) return;
      if (
        isErrorCode(err, 'PLAN_ALREADY_SETTLED') ||
        isErrorCode(err, 'REVISION_CONFLICT') ||
        isErrorCode(err, 'PLAN_REVIEW_REQUIRED')
      ) {
        if (plan) {
          void openThread(plan.conversationId);
        }
        void refreshTaskCenter();
      }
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

  // Persistent workspace DOM shell so the composer remains mounted across streaming & prepends.
  const topbarSlot = el(doc, 'div', { className: 'slot-topbar' });
  const railSlot = el(doc, 'div', { className: 'slot-rail' });
  const bannerSlot = el(doc, 'div', { className: 'slot-banner' });
  const draftNoticeSlot = el(doc, 'div', { className: 'slot-draft-notice' });
  const scrollRegion = el(doc, 'div', { className: 'conversation-scroll' });
  const persistentComposer = createPersistentComposer(doc, store.getState(), {
    composerDraft: draftController.getText(activeDraftKey()),
    deferClearOnSubmit: true,
    enabledSkills: skillsItems,
    selectedSkill: selectedComposerSkill,
    onSelectSkill: (skill) => {
      selectedComposerSkill = skill;
    },
    onComposerDraftChange: (value) => {
      const curSt = store.getState();
      const activeSummary = curSt.activeConversationId
        ? curSt.conversations.find((c) => c.id === curSt.activeConversationId)
        : undefined;
      draftController.setText(
        activeDraftKey(),
        value,
        curSt.activeContext?.revision ?? activeSummary?.contextRevision,
      );
    },
    onSendMessage: (text) => {
      void handleSendMessage(text);
    },
    onCancelRun: () => {
      const activeId = store.getState().activeConversationId;
      if (activeId) {
        handleCancelConversation(activeId);
      }
    },
    onSelectModel: (providerId, modelId) => {
      const curSt = store.getState();
      if (curSt.activeConversationId && capabilities.raw.includes('models.review')) {
        void startReviewedModelSwitch(curSt.activeConversationId, providerId, modelId);
        return;
      }
      store.dispatch({ type: 'model_selected', providerId, modelId });
    },
  });
  persistentComposerRef = persistentComposer;
  const conversationViewEl = el(
    doc,
    'main',
    { className: 'conversation-view workspace-main' },
    bannerSlot,
    scrollRegion,
    draftNoticeSlot,
    persistentComposer.element,
  );

  const resolveDraft = (choice: DraftConflictChoice, saved: Draft): void => {
    const convId = store.getState().activeConversationId ?? saved.conversationId;
    if (!convId) return;
    draftController.resolveConflict(convId, choice, saved);
    syncActiveDraftToComposer();
    renderDraftNoticeSlot();
  };

  const renderDraftNoticeSlot = (): void => {
    clearElement(draftNoticeSlot);
    const activeId = store.getState().activeConversationId;
    if (!activeId) return;
    if (draftController.hasUncertainSend(activeId)) {
      draftNoticeSlot.appendChild(el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button' },
        text: 'I checked the conversation. Allow a new send',
        on: { click: () => draftController.acknowledgeUncertainty(activeId) },
      }));
    }
    const conflict = draftController.getConflict(activeId);
    if (conflict) {
      draftNoticeSlot.appendChild(
        renderDraftConflictBanner(doc, conflict, {
          onResolve: (choice, saved) => resolveDraft(choice, saved),
        }),
      );
      return;
    }
    if (
      capabilities.raw.includes('workspace.drafts') &&
      draftsPersistenceEnabled &&
      !draftsDisclosed &&
      draftController.getText(activeId).trim().length > 0
    ) {
      draftNoticeSlot.appendChild(
        renderDraftDisclosureBanner(doc, {
          onAccept: () => {
            draftsDisclosed = true;
            writeBoolPref(win, DRAFTS_DISCLOSED_KEY, true);
            void draftController.flush(activeId);
            renderDraftNoticeSlot();
          },
          onDisable: () => {
            draftsPersistenceEnabled = false;
            draftsDisclosed = true;
            writeBoolPref(win, DRAFTS_ENABLED_KEY, false);
            writeBoolPref(win, DRAFTS_DISCLOSED_KEY, true);
            renderDraftNoticeSlot();
          },
          onDiscard: () => {
            void draftController.discard(activeId).then(() => {
              syncActiveDraftToComposer();
              renderDraftNoticeSlot();
            });
          },
        }),
      );
    }
  };
  renderDraftNoticeSlotFn = renderDraftNoticeSlot;
  const workspaceEl = el(
    doc,
    'div',
    { className: 'workspace' },
    topbarSlot,
    railSlot,
    el(doc, 'div', {
      className: 'rail-backdrop',
      on: { click: () => store.dispatch({ type: 'rail_set', open: false }) },
    }),
    conversationViewEl,
  );
  workspaceSlot.appendChild(workspaceEl);

  const handleExpandContent = (messageId: string, ref: ContentRef): void => {
    const activeId = store.getState().activeConversationId;
    if (!activeId) return;
    void threadController
      .readFullContent(activeId, ref.ref)
      .then((content) => {
        if (destroyed) return;
        store.dispatch({
          type: 'message_content_expanded',
          conversationId: activeId,
          messageId,
          content,
        });
      })
      .catch((err) => {
        if (!destroyed) {
          store.dispatch({ type: 'run_error_set', conversationId: activeId, error: errorMessage(err) });
        }
      });
  };

  const findMessageElementById = (
    container: HTMLElement,
    messageId: string,
  ): HTMLElement | null => {
    const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]');
    for (const node of nodes) {
      if (node.getAttribute('data-message-id') === messageId) {
        return node;
      }
    }
    return null;
  };

  let renderedConversationId: string | undefined;
  const renderWorkspaceSlot = (state: WebAppState, action?: WebAction): void => {
    workspaceEl.className = state.railOpen ? 'workspace rail-open' : 'workspace';
    persistentComposer.sync(state);

    const followEnd =
      renderedConversationId !== state.activeConversationId ||
      scrollRegion.scrollHeight - scrollRegion.clientHeight - scrollRegion.scrollTop <= 24;
    const top = scrollRegion.scrollTop ?? 0;
    const anchorId = state.firstVisibleMessageId ?? threadController.getFirstVisibleId();
    const anchorBeforeEl =
      action?.type === 'messages_prepended' && anchorId
        ? findMessageElementById(scrollRegion, anchorId)
        : null;
    const anchorBeforeOffset =
      anchorBeforeEl && typeof anchorBeforeEl.offsetTop === 'number'
        ? anchorBeforeEl.offsetTop
        : undefined;
    renderedConversationId = state.activeConversationId;

    if (
      action?.type === 'event' &&
      (action.event.type === 'text_delta' ||
        action.event.type === 'activity_output' ||
        action.event.type === 'activity_started' ||
        action.event.type === 'activity_completed')
    ) {
      const live = scrollRegion.querySelector('.message--streaming');
      if (live?.parentNode) {
        const parent = live.parentNode;
        parent.insertBefore(renderLiveResponse(doc, state, activityCallbacks), live);
        parent.removeChild(live);
        scrollRegion.scrollTop = followEnd ? scrollRegion.scrollHeight : top;
        return;
      }
    }

    const railFocus = captureFocusState(railSlot, doc);

    clearElement(topbarSlot);
    topbarSlot.appendChild(renderTopbar(state));

    clearElement(railSlot);
    const railEl = renderRail(doc, state, {
      renamingConversationId,
      onStartRename: (id) => {
        renamingConversationId = id;
        renderWorkspaceSlot(store.getState());
      },
      onSelectConversation: (id) => {
        store.dispatch({ type: 'rail_set', open: false });
        void openThread(id);
      },
      onNewConversation: () => {
        void handleNewConversation();
      },
      onClose: () => store.dispatch({ type: 'rail_set', open: false }),
      onSearchChange: (query) => {
        void loadConversationsList({ query }).catch(() => undefined);
      },
      onFilterChange: (filter) => {
        void loadConversationsList({ filter }).catch(() => undefined);
      },
      onLoadMore: () => {
        const later = store.getState().conversationsLater;
        if (later) {
          void loadConversationsList({ cursor: later, append: true }).catch(() => undefined);
        }
      },
      onRenameConversation: (conv, nextTitle) => {
        void handleUpdateConversation(conv, { title: nextTitle });
      },
      onTogglePin: (conv) => {
        void handleUpdateConversation(conv, { pinned: !conv.pinnedAt });
      },
      onToggleArchive: (conv) => {
        void handleUpdateConversation(conv, { archived: !conv.archivedAt });
      },
      onExportConversation: (conv, format) => {
        if (!capabilities.raw.includes('workspace.exports')) return;
        void collectExportPages(transport, {
          conversationId: conv.id,
          format,
          includeTools: false,
        })
          .then((exported) => {
            if (!destroyed) {
              triggerBrowserDownload(doc, win, exported);
            }
          })
          .catch((err) => {
            if (!destroyed) {
              store.dispatch({ type: 'run_error_set', error: errorMessage(err) });
            }
          });
      },
    });
    if (capabilities.workspacePages) {
      railEl.appendChild(
        renderTasksView(doc, taskCenterRows, {
          filter: taskCenterFilter,
          onMore: taskCenterLater ? () => void refreshTaskCenter(taskCenterLater) : undefined,
          onFilterChange: (nextFilter) => {
            taskCenterFilter = nextFilter;
            void refreshTaskCenter();
          },
          onOpenTask: (task) => {
            if (task.conversationId.startsWith('schedule:')) {
              const scheduleId = task.conversationId.slice('schedule:'.length);
              void transport
                .call('schedules.show', { id: scheduleId })
                .then((detail) => {
                  if (destroyed) return;
                  activeScheduleReport = detail;
                  renderWorkspaceSlot(store.getState());
                })
                .catch((err) => {
                  if (!destroyed) {
                    store.dispatch({ type: 'run_error_set', error: errorMessage(err) });
                  }
                });
              return;
            }
            store.dispatch({ type: 'rail_set', open: false });
            if (task.activePlanId) {
              expandedPlanIds.add(task.activePlanId);
            }
            void openThread(task.conversationId).then(() => {
              if (!destroyed && task.activePlanId) {
                triggerPlanInspect(task.activePlanId);
              }
            });
          },
          onSaveAsSkill: capabilities.raw.includes('skills.local') ? (task) => {
            if (!task.submissionId) return;
            void transport.call('skills.confirmSuccess', {
              conversationId: task.conversationId, submissionId: task.submissionId,
            }).then((offer) => openSkillDraftReview(offer)).catch((err) => {
              if (!destroyed) store.dispatch({ type: 'run_error_set', error: errorMessage(err) });
            });
          } : undefined,
          onAcknowledgeTask: (task) => {
            if (!task.revision) return;
            void transport
              .call('tasks.acknowledge', {
                conversationId: task.conversationId,
                submissionId: task.submissionId ?? task.taskKey,
                expectedRevision: task.revision,
              })
              .then(() => refreshTaskCenter())
              .catch(() => refreshTaskCenter());
          },
          onStopConversation: (convId) => {
            handleCancelConversation(convId);
          },
          ...(schedulesData
            ? {
                schedules: schedulesData,
                scheduleCallbacks: {
                  onPause: (scheduleId, expectedRevision) => {
                    void transport
                      .call('schedules.pause', { id: scheduleId, expectedRevision })
                      .then(() => refreshTaskCenter())
                      .catch((err) => {
                        if (!destroyed) {
                          store.dispatch({ type: 'run_error_set', error: errorMessage(err) });
                        }
                      });
                  },
                  onViewReport: (scheduleId) => {
                    void transport
                      .call('schedules.show', { id: scheduleId })
                      .then((detail) => {
                        if (destroyed) return;
                        activeScheduleReport = detail;
                        renderWorkspaceSlot(store.getState());
                      })
                      .catch(() => undefined);
                  },
                  onCancelRun: (scheduleId) => {
                    handleCancelConversation(`schedule:${scheduleId}`);
                  },
                },
              }
            : {}),
        }),
      );
      if (activeScheduleReport) {
        railEl.appendChild(
          renderScheduleReportPanel(doc, activeScheduleReport, {
            onClose: () => {
              activeScheduleReport = undefined;
              renderWorkspaceSlot(store.getState());
            },
          }),
        );
      }
    }
    railSlot.appendChild(railEl);
    restoreFocusState(railSlot, railFocus);

    clearElement(bannerSlot);
    const connectionBanner = renderConnectionBanner(state);
    if (connectionBanner) {
      bannerSlot.appendChild(connectionBanner);
    }
    if (memoryNotice) {
      const currentNotice = memoryNotice;
      bannerSlot.appendChild(
        renderMemoryUpdateNotice(doc, currentNotice, {
          onReview: () => {
            section = 'Machine & memory';
            store.dispatch({ type: 'settings_set', open: true });
            void transport
              .call('memory.get', undefined)
              .then((res) => {
                if (destroyed) return;
                memoryDraft = res.content;
                store.dispatch({
                  type: 'memory_updated',
                  content: res.content,
                  revision: res.revision,
                  observedAt: res.observedAt,
                  origin: res.origin,
                  profileConflicts: res.profileConflicts ?? [],
                });
                renderSettingsSlot(store.getState());
              })
              .catch(() => undefined);
          },
          onUndo: (targetRevision) => {
            const expectedRevision = store.getState().memoryRevision ?? currentNotice.revision;
            void transport
              .call('memory.undo', { targetRevision, expectedRevision })
              .then((res) => {
                if (destroyed) return;
                memoryDraft = res.content;
                memoryNotice = undefined;
                store.dispatch({
                  type: 'memory_updated',
                  content: res.content,
                  revision: res.revision,
                  origin: 'user',
                });
                renderWorkspaceSlot(store.getState());
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                handleMemoryMutationError(err, '');
                section = 'Machine & memory';
                store.dispatch({ type: 'settings_set', open: true });
                renderSettingsSlot(store.getState());
              });
          },
          onDismiss: () => {
            memoryNotice = undefined;
            renderWorkspaceSlot(store.getState());
          },
        }),
      );
    }
    const visibleOffer = skillOffers[0];
    if (visibleOffer) {
      bannerSlot.appendChild(
        renderSkillOfferBanner(doc, visibleOffer, {
          onReviewDraft: (offer) => {
            void openSkillDraftReview(offer);
          },
          onDismiss: (submissionId) => {
            skillOffers = skillOffers.filter((o) => o.submissionId !== submissionId);
            renderWorkspaceSlot(store.getState());
            void transport.call('skills.dismiss', { submissionId }).catch(() => undefined);
          },
        }),
      );
    }

    clearElement(scrollRegion);
    scrollRegion.appendChild(
      renderConversationStream(doc, state, {
        serverHost,
        expandedPlanIds,
        planReviewBlocked,
        ...activityCallbacks,
        onSendMessage: (text) => void handleSendMessage(text),
        onCancelRun: () => {
          const activeId = store.getState().activeConversationId;
          if (activeId) {
            handleCancelConversation(activeId);
          }
        },
        onSelectModel: (providerId, modelId) => {
          const curSt = store.getState();
          if (curSt.activeConversationId && capabilities.raw.includes('models.review')) {
            void startReviewedModelSwitch(curSt.activeConversationId, providerId, modelId);
            return;
          }
          store.dispatch({ type: 'model_selected', providerId, modelId });
        },
        onPlanToggleInspect: (planId) => {
          if (expandedPlanIds.has(planId)) {
            expandedPlanIds.delete(planId);
            renderWorkspaceSlot(store.getState());
            return;
          }
          expandedPlanIds.add(planId);
          triggerPlanInspect(planId);
          renderWorkspaceSlot(store.getState());
        },
        onPlanProceed: (planId) => void handlePlanDecision(planId, 'proceed'),
        onPlanSkip: (planId) => void handlePlanDecision(planId, 'skip'),
        onCopyAttach: (cmd) => copyText(cmd),
        onLoadEarlier: () => void loadEarlier(),
        onExpandContent: handleExpandContent,
      }),
    );

    if (action?.type === 'messages_prepended' && anchorId && anchorBeforeOffset !== undefined) {
      const anchorAfterEl = findMessageElementById(scrollRegion, anchorId);
      if (anchorAfterEl && typeof anchorAfterEl.offsetTop === 'number') {
        scrollRegion.scrollTop = top + (anchorAfterEl.offsetTop - anchorBeforeOffset);
      } else {
        scrollRegion.scrollTop = top;
      }
    } else {
      scrollRegion.scrollTop = followEnd ? scrollRegion.scrollHeight : top;
    }
  };

  const handleMemoryMutationError = (err: unknown, proposedContent: string): void => {
    const errObj = err as { code?: string; data?: Record<string, unknown> } | undefined;
    const code =
      errObj?.code ?? (typeof errObj?.data?.code === 'string' ? errObj.data.code : undefined);
    if (code === 'REVISION_CONFLICT') {
      const data = errObj?.data ?? {};
      const currentContent =
        typeof data.currentContent === 'string'
          ? data.currentContent
          : store.getState().memory;
      const currentRevision =
        typeof data.currentRevision === 'string' ? data.currentRevision : '';
      memoryConflict = {
        currentRevision,
        currentContent,
        proposedContent:
          typeof data.proposedContent === 'string' ? data.proposedContent : proposedContent,
      };
      if (currentRevision.length > 0) {
        store.dispatch({
          type: 'memory_updated',
          content: currentContent,
          revision: currentRevision,
        });
      }
      return;
    }
    memoryError = errorMessage(err);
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
          memoryConflict,
          memoryHistory,
          memoryHistoryLoading,
          memoryPreview,
          profileRefreshing,
          notificationPermission: getNotificationPermission(win),
          onMemoryDraftChange: (content) => {
            memoryDraft = content;
          },
          onSaveMemory: (content) => {
            memorySaving = true;
            memoryError = undefined;
            memoryConflict = undefined;
            renderSettingsSlot(store.getState());
            const expectedRevision = store.getState().memoryRevision ?? 'mem:legacy:0';
            void transport
              .call('memory.set', { content, expectedRevision })
              .then((res) => {
                if (destroyed) {
                  return;
                }
                memoryDraft = content;
                store.dispatch({
                  type: 'memory_updated',
                  content,
                  ...(res && typeof res.revision === 'string' ? { revision: res.revision } : {}),
                  origin: 'user',
                });
              })
              .catch((err: unknown) => {
                handleMemoryMutationError(err, content);
              })
              .finally(() => {
                memorySaving = false;
                renderSettingsSlot(store.getState());
              });
          },
          onReloadMemory: () => {
            memoryError = undefined;
            memoryConflict = undefined;
            void transport
              .call('memory.get', undefined)
              .then((res) => {
                if (destroyed) {
                  return;
                }
                memoryDraft = res.content;
                store.dispatch({
                  type: 'memory_updated',
                  content: res.content,
                  revision: res.revision,
                  observedAt: res.observedAt,
                  origin: res.origin,
                  profileConflicts: res.profileConflicts ?? [],
                });
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
          onClearMemory: () => {
            memorySaving = true;
            memoryError = undefined;
            memoryConflict = undefined;
            renderSettingsSlot(store.getState());
            const expectedRevision = store.getState().memoryRevision ?? 'mem:legacy:0';
            void transport
              .call('memory.set', { content: '', expectedRevision })
              .then((res) => {
                if (destroyed) return;
                memoryDraft = '';
                store.dispatch({
                  type: 'memory_updated',
                  content: '',
                  revision: res.revision,
                  origin: 'user',
                  profileConflicts: [],
                });
              })
              .catch((err: unknown) => {
                handleMemoryMutationError(err, '');
              })
              .finally(() => {
                memorySaving = false;
                renderSettingsSlot(store.getState());
              });
          },
          onClearMemoryHistory: () => {
            memoryError = undefined;
            void transport
              .call('memory.clearHistory', undefined)
              .then(() => {
                if (destroyed) return;
                memoryHistory = [];
                memoryPreview = undefined;
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
          onLoadMemoryHistory: () => {
            memoryHistoryLoading = true;
            memoryError = undefined;
            renderSettingsSlot(store.getState());
            void transport
              .call('memory.history', undefined)
              .then((res) => {
                if (destroyed) return;
                memoryHistory = res.revisions;
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
              })
              .finally(() => {
                memoryHistoryLoading = false;
                renderSettingsSlot(store.getState());
              });
          },
          onPreviewMemoryRevision: (revision) => {
            memoryError = undefined;
            void transport
              .call('memory.revision', { revision })
              .then((detail) => {
                if (destroyed) return;
                memoryPreview = detail;
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
          onUndoMemoryRevision: (targetRevision) => {
            memorySaving = true;
            memoryError = undefined;
            memoryConflict = undefined;
            renderSettingsSlot(store.getState());
            const expectedRevision = store.getState().memoryRevision ?? 'mem:legacy:0';
            void transport
              .call('memory.undo', { targetRevision, expectedRevision })
              .then((res) => {
                if (destroyed) return;
                memoryDraft = res.content;
                memoryNotice = undefined;
                store.dispatch({
                  type: 'memory_updated',
                  content: res.content,
                  revision: res.revision,
                  origin: 'user',
                });
              })
              .catch((err: unknown) => {
                handleMemoryMutationError(err, '');
              })
              .finally(() => {
                memorySaving = false;
                renderSettingsSlot(store.getState());
              });
          },
          onToggleChatMemory: (enabled) => {
            const activeCtx = store.getState().activeContext;
            if (!activeCtx) return;
            void transport
              .call('context.update', {
                conversationId: activeCtx.conversationId,
                expectedRevision: activeCtx.revision,
                memory: enabled,
              })
              .then((updated) => {
                if (destroyed) return;
                store.dispatch({ type: 'context_loaded', context: updated });
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
          onResolveMemoryConflict: (choice) => {
            const conflict = memoryConflict;
            if (!conflict) return;
            if (choice === 'use-latest') {
              memoryDraft = conflict.currentContent;
              memoryConflict = undefined;
              renderSettingsSlot(store.getState());
              return;
            }
            // Keep proposed text and retry against latest revision.
            const proposed = conflict.proposedContent;
            memoryConflict = undefined;
            memorySaving = true;
            renderSettingsSlot(store.getState());
            void transport
              .call('memory.set', {
                content: proposed,
                expectedRevision: conflict.currentRevision,
              })
              .then((res) => {
                if (destroyed) return;
                memoryDraft = proposed;
                store.dispatch({
                  type: 'memory_updated',
                  content: proposed,
                  revision: res.revision,
                  origin: 'user',
                });
              })
              .catch((err: unknown) => {
                memoryError = errorMessage(err);
              })
              .finally(() => {
                memorySaving = false;
                renderSettingsSlot(store.getState());
              });
          },
          onRefreshProfile: () => {
            profileRefreshing = true;
            renderSettingsSlot(store.getState());
            void transport
              .call('profile.refresh', undefined)
              .then(async (profile) => {
                if (destroyed) {
                  return;
                }
                store.dispatch({ type: 'profile_updated', profile });
                // Re-fetch memory.get so dated profileConflicts reflect the refreshed profile.
                const mem = await transport.call('memory.get', undefined).catch(() => undefined);
                if (destroyed || !mem) return;
                store.dispatch({
                  type: 'memory_updated',
                  content: mem.content,
                  revision: mem.revision,
                  observedAt: mem.observedAt,
                  origin: mem.origin,
                  profileConflicts: mem.profileConflicts ?? [],
                });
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
          onToggleFavorite: (providerId, modelId, enabled) => {
            void transport
              .call('models.favorite', { providerId, modelId, enabled })
              .then(() => transport.call('models.favorites', {}))
              .then((favorites) => {
                if (destroyed) return;
                store.dispatch({ type: 'models_meta_updated', favorites });
                renderSettingsSlot(store.getState());
              })
              .catch(() => undefined);
          },
          onApplyProfile: (profile) => {
            const activeId = store.getState().activeConversationId;
            if (activeId && capabilities.raw.includes('models.review')) {
              store.dispatch({ type: 'settings_set', open: false });
              void startReviewedModelSwitch(activeId, profile.providerId, profile.modelId);
              return;
            }
            store.dispatch({ type: 'settings_set', open: false });
            void handleNewConversation({
              providerId: profile.providerId,
              modelId: profile.modelId,
              profileId: profile.id,
            });
          },
          onSaveProfile: (input) => {
            const existing = (store.getState().modelProfiles ?? []).find((p) => p.id === input.id);
            const expectedRevision = existing?.revision ?? `profile:${input.id}:0`;
            void transport
              .call('models.saveProfile', { profile: input, expectedRevision })
              .then(() => transport.call('models.profiles', {}))
              .then((profiles) => {
                if (destroyed) return;
                store.dispatch({ type: 'models_meta_updated', profiles });
                renderSettingsSlot(store.getState());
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
          draftsPersistenceEnabled,
          onToggleDraftsPersistence: (enabled) => {
            draftsPersistenceEnabled = enabled;
            draftsDisclosed = true;
            writeBoolPref(win, DRAFTS_ENABLED_KEY, enabled);
            writeBoolPref(win, DRAFTS_DISCLOSED_KEY, true);
            renderSettingsSlot(store.getState());
            renderDraftNoticeSlot();
          },
          skills: skillsItems,
          skillsNextCursor,
          skillsLoading,
          skillsError,
          skillsValidationSummary,
          skillsPreview,
          skillSuggestionsEnabled,
          onInspectSkill: (id) => {
            skillsLoading = true;
            skillsError = undefined;
            renderSettingsSlot(store.getState());
            void transport
              .call('skills.show', { id })
              .then((detail) => {
                if (destroyed) return;
                skillsPreview = detail;
              })
              .catch((err: unknown) => {
                skillsError = errorMessage(err);
              })
              .finally(() => {
                skillsLoading = false;
                renderSettingsSlot(store.getState());
              });
          },
          onToggleSkillEnabled: (id, digest, enabled, expectedRevision) => {
            skillsLoading = true;
            skillsError = undefined;
            renderSettingsSlot(store.getState());
            void transport
              .call('skills.setEnabled', {
                ref: { id, digest },
                enabled,
                expectedRevision,
              })
              .then(async (updated) => {
                if (destroyed) return;
                skillsItems = skillsItems.map((item) => (item.id === updated.id ? updated : item));
                persistentComposerRef?.setEnabledSkills(skillsItems);
                if (skillsPreview?.view.id === updated.id) {
                  skillsPreview = { ...skillsPreview, view: updated };
                }
                const activeConvId = store.getState().activeConversationId;
                if (activeConvId && capabilities.raw.includes('context.policy')) {
                  const ctx = await transport
                    .call('context.get', { conversationId: activeConvId })
                    .catch(() => undefined);
                  if (!destroyed && ctx) {
                    store.dispatch({ type: 'context_loaded', context: ctx });
                  }
                }
              })
              .catch(async (err: unknown) => {
                skillsError = errorMessage(err);
                if (isErrorCode(err, 'REVISION_CONFLICT') || isErrorCode(err, 'SKILL_REVIEW_REQUIRED')) {
                  const refreshed = await transport.call('skills.list', { limit: 40 }).catch(() => undefined);
                  if (!destroyed && refreshed) {
                    skillsItems = refreshed.items;
                    skillsNextCursor = refreshed.nextCursor;
                    persistentComposerRef?.setEnabledSkills(skillsItems);
                  }
                }
              })
              .finally(() => {
                skillsLoading = false;
                renderSettingsSlot(store.getState());
              });
          },
          onValidateSkills: () => {
            skillsLoading = true;
            skillsError = undefined;
            renderSettingsSlot(store.getState());
            void transport
              .call('skills.validate', {})
              .then((res) => {
                if (destroyed) return;
                skillsItems = res.items;
                skillsNextCursor = undefined;
                persistentComposerRef?.setEnabledSkills(skillsItems);
                skillsValidationSummary = `Validated ${res.items.length} skill(s): ${res.validCount} valid, ${res.invalidCount} invalid, ${res.conflictCount} conflict, ${res.reviewRequiredCount} review required.`;
              })
              .catch((err: unknown) => {
                skillsError = errorMessage(err);
              })
              .finally(() => {
                skillsLoading = false;
                renderSettingsSlot(store.getState());
              });
          },
          onLoadMoreSkills: () => {
            if (!skillsNextCursor) return;
            skillsLoading = true;
            skillsError = undefined;
            renderSettingsSlot(store.getState());
            void transport
              .call('skills.list', { cursor: skillsNextCursor, limit: 40 })
              .then((res) => {
                if (destroyed) return;
                const seen = new Set(skillsItems.map((item) => item.id));
                skillsItems = [
                  ...skillsItems,
                  ...res.items.filter((item) => !seen.has(item.id)),
                ];
                skillsNextCursor = res.nextCursor;
                persistentComposerRef?.setEnabledSkills(skillsItems);
              })
              .catch((err: unknown) => {
                skillsError = errorMessage(err);
              })
              .finally(() => {
                skillsLoading = false;
                renderSettingsSlot(store.getState());
              });
          },
          onToggleChatSkills: (enabled) => {
            const activeCtx = store.getState().activeContext;
            if (!activeCtx) return;
            void transport
              .call('context.update', {
                conversationId: activeCtx.conversationId,
                expectedRevision: activeCtx.revision,
                skills: enabled,
              })
              .then((updated) => {
                if (destroyed) return;
                store.dispatch({ type: 'context_loaded', context: updated });
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                skillsError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
          onToggleSkillSuggestions: (enabled) => {
            void transport
              .call('skills.setSuggestions', { enabled })
              .then((res) => {
                if (destroyed) return;
                skillSuggestionsEnabled = res.suggestionsEnabled;
                renderSettingsSlot(store.getState());
              })
              .catch((err: unknown) => {
                skillsError = errorMessage(err);
                renderSettingsSlot(store.getState());
              });
          },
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
    threadController.handleEvent(event);
  });

  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.addEventListener('keydown', onKeyDown);

  render();
  transport.setVisible(!isDocHidden());
  void transport.connect(beforeReconnect).catch(() => { if (!destroyed) connecting(); });

  return {
    openThread,
    loadEarlier,
    resolveDraft,
    getActiveConversationId: () => store.getState().activeConversationId,
    getFirstVisibleMessageId: () =>
      store.getState().firstVisibleMessageId ?? threadController.getFirstVisibleId(),
    async resume() {
      transport.setVisible(!isDocHidden());
      if (store.getState().transportStatus !== 'connected') return false;
      return await hydrate() && store.getState().transportStatus === 'connected';
    },
    destroy(destroyOptions?: { flush?: boolean }): void {
      if (destroyed) {
        return;
      }
      if (taskCenterRefreshTimer !== undefined) {
        clearTimeout(taskCenterRefreshTimer);
        taskCenterRefreshTimer = undefined;
      }
      const shouldFlush =
        destroyOptions?.flush !== false && draftController.hasDirtyDrafts();
      destroyed = true;
      threadController.reset();
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      doc.removeEventListener('keydown', onKeyDown);
      unsubStore();
      unsubStatus();
      unsubEvents();
      for (const area of mountRoot.querySelectorAll('textarea')) area.value = '';
      clearElement(mountRoot);
      if (shouldFlush) {
        const flushPromise = draftController.flushAll().catch(() => undefined);
        const timer = setTimeout(() => {
          draftController.clearAll();
          transport.close();
        }, 250);
        void flushPromise.finally(() => {
          clearTimeout(timer);
          draftController.clearAll();
          transport.close();
        });
      } else {
        draftController.clearAll();
        transport.close();
      }
    },
  };
}

if (typeof document !== 'undefined' && document.getElementById('app')) {
  mountTildeWebApp();
}
