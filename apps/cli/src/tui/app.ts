import {
  CombinedAutocompleteProvider,
  Editor,
  getTerminalColorMode,
  Key,
  matchesKey,
  ProcessTerminal,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type OverlayHandle,
  type SelectList,
  type SlashCommand,
  type Terminal,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui';
import type {
  ConversationSummary,
  Draft,
  PlanCheckPayload,
  Stamp,
  TaskSummary,
  TildeConfig,
  TildeEvent,
} from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { DaemonRpcError, type DaemonClient } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import { ContextReviewOverlay } from '../context-review.js';
import { formatScheduleDetail, formatSchedulesSummary } from './schedules.js';
import { detectThemeName, shouldUseColor } from '../format.js';
import { runSetup } from '../commands/setup.js';
import {
  handoffFromPlan,
  runSudoHandoff,
  type HandoffRequest,
  type HandoffResult,
} from '../handoff.js';
import {
  detectCliCapabilities,
  inspectPlan,
  isErrorCode,
  isMethodNotFoundError,
  messageRowToCliMessage,
  planRowHasExternalizedSteps,
  planRowToPayload,
  type CliDaemonCapabilities,
} from '../pages.js';
import { ConversationView } from './conversation-view.js';
import { createTuiDraftController, type TuiDraftController } from './drafts.js';
import {
  initConversationState,
  prependConversationMessages,
  reduceEvent,
  type ConversationState,
} from './state.js';
import { buildSwitcherItems, createSwitcher } from './switcher.js';
import { TaskBar } from './task-bar.js';
import { SkillReview } from '../skill-review.js';
import { SkillReviewOverlay } from './skill-review.js';
import { MemoryOverlay } from './memory.js';
import { TasksOverlay } from './tasks.js';
import {
  clampToWidth,
  createTuiTheme,
  sanitizeMultiline,
  sanitizeSingleLine,
  wrapAndClamp,
  type TuiTheme,
} from './theme.js';

const HINT_LINE =
  'enter send · ctrl+t switch · ctrl+n new · ctrl+o details · ctrl+d leave';
const SUDO_NOTICE =
  'Tilde needs administrator rights for this plan. sudo will ask for your password directly — Tilde never sees it.';
const AUTH_FAILED_NOTICE =
  'sudo did not authorize this plan.  [r] Retry   [l] Leave paused   [s] Skip';
const RECONNECT_NOTICE = 'Lost connection to tilde-agentd — reconnecting…';
const CANCEL_CONFIRM_NOTICE = 'Press ctrl+c again to cancel this task';
const BACKGROUND_TASKS_EXIT_NOTICE =
  'Tasks keep running in the background · tilde tasks';
const HELP_NOTICE =
  'Commands: /new · /switch · /tasks · /memory [on|off|undo|clear] · /earlier · /rename <title> · /pin · /unpin · /archive · /unarchive · /cancel · /help · /quit  |  Keys: ctrl+t switch · ctrl+n new · ctrl+o details · ctrl+c cancel · ctrl+d leave';

const MAX_EVENT_BUFFER = 256;
const DEFAULT_RECONNECT_INTERVAL_MS = 1000;
const DEFAULT_RECONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_TASK_REFRESH_DEBOUNCE_MS = 250;
const DEFAULT_CANCEL_CONFIRM_MS = 2000;

const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'new', description: 'Start a new conversation' },
  { name: 'switch', description: 'Switch or search conversations' },
  { name: 'tasks', description: 'Open the Task Center' },
  { name: 'skill', description: 'Select a skill or use /skill draft <submissionId> for this chat' },
  { name: 'memory', description: 'Review living memory, history, undo, or toggle chat memory' },
  { name: 'models', description: 'List model profiles/favorites or switch model with review' },
  { name: 'earlier', description: 'Load earlier messages in this conversation' },
  { name: 'rename', description: 'Rename the current conversation' },
  { name: 'pin', description: 'Pin the current conversation' },
  { name: 'unpin', description: 'Unpin the current conversation' },
  { name: 'archive', description: 'Archive the current conversation' },
  { name: 'unarchive', description: 'Restore an archived conversation' },
  { name: 'cancel', description: 'Cancel the running task' },
  { name: 'help', description: 'Show shortcuts and commands' },
  { name: 'quit', description: 'Leave without cancelling tasks' },
];

export interface TuiAppOptions {
  connect: () => Promise<DaemonClient>;
  terminal: Terminal;
  theme: TuiTheme;
  initialConversationId?: string;
  newConversation?: boolean;
  handoff: (request: HandoffRequest) => Promise<HandoffResult>;
  onNeedsSetup?: () => Promise<boolean>;
  cwd?: string;
  reconnectIntervalMs?: number;
  reconnectTimeoutMs?: number;
  taskRefreshDebounceMs?: number;
  cancelConfirmMs?: number;
}

class HeaderLine implements Component {
  private readonly theme: TuiTheme;
  private title = 'new conversation';
  private modelLabel: string | undefined;

  constructor(theme: TuiTheme) {
    this.theme = theme;
  }

  setContext(title: string, modelLabel?: string): void {
    this.title = sanitizeSingleLine(title || '(untitled)');
    this.modelLabel = modelLabel ? sanitizeSingleLine(modelLabel) : undefined;
  }

  invalidate(): void {
    // No cached render state.
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const brand = `${this.theme.italic(this.theme.fg.accent('~'))}${this.theme.fg.ink(' tilde')}`;
    const meta = this.modelLabel
      ? ` · ${this.title} · ${this.modelLabel}`
      : ` · ${this.title}`;
    return [clampToWidth(`${brand}${this.theme.fg.muted(meta)}`, width)];
  }
}

class FooterLine implements Component {
  private readonly theme: TuiTheme;
  private notice: string | undefined;

  constructor(theme: TuiTheme) {
    this.theme = theme;
  }

  setNotice(notice: string | undefined): void {
    this.notice = notice;
  }

  invalidate(): void {
    // No cached render state.
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const lines: string[] = [];
    if (this.notice && this.notice.length > 0) {
      for (const line of sanitizeMultiline(this.notice)) {
        for (const wrapped of wrapAndClamp(line, width)) {
          lines.push(this.theme.fg.muted(wrapped));
        }
      }
    }
    lines.push(this.theme.fg.muted(clampToWidth(HINT_LINE, width)));
    return lines;
  }
}

// A submission and its Plan Check have separate task rows. Conversation
// navigation needs a single status, even when the running row arrives first.
function conversationTasks(tasks: readonly TaskSummary[]): TaskSummary[] {
  const priority = { awaiting_plan: 3, awaiting_elevation: 2, running: 1, idle: 0, error: 0 };
  const chats = new Map<string, TaskSummary>();
  for (const task of tasks) {
    const current = chats.get(task.conversationId);
    if (!current || priority[task.status] > priority[current.status]) {
      chats.set(task.conversationId, task);
    }
  }
  return [...chats.values()];
}

class SwitcherOverlay implements Component {
  private list: SelectList;
  private query = '';
  private archived = false;
  private maxVisible: number;

  constructor(
    private readonly theme: TuiTheme,
    private readonly rows: () => number,
    private readonly makeList: (
      query: string, archived: boolean, maxVisible: number, selected?: string,
    ) => SelectList,
  ) {
    this.maxVisible = this.listHeight();
    this.list = this.makeList(this.query, this.archived, this.maxVisible);
  }

  private listHeight(): number {
    // Reserve the frame, filter, key hints and SelectList's scroll indicator.
    return Math.max(1, Math.floor(this.rows() * 0.6) - 5);
  }

  invalidate(): void {
    this.list.invalidate();
  }

  handleInput(data: string): void {
    if (data === '\t') {
      this.archived = !this.archived;
    } else if (data === '\x7f' || data === '\b') {
      if (!this.query) return;
      this.query = this.query.slice(0, -1);
    } else if (data.length === 1 && data >= ' ') {
      this.query += data;
    } else {
      this.list.handleInput(data);
      return;
    }
    this.list = this.makeList(this.query, this.archived, this.maxVisible);
    this.invalidate();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // The list starts below the title and filter, inside the padded border.
    if (event.x < 2 || event.x >= event.width - 2 || event.y < 2 || event.y >= event.height - 2) {
      return undefined;
    }
    return this.list.handleMouse({
      ...event, x: event.x - 2, y: event.y - 2, width: event.width - 4, height: event.height - 4,
    });
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    if (width < 5) return this.list.render(width).map((line) => clampToWidth(line, width));
    const maxVisible = this.listHeight();
    if (maxVisible !== this.maxVisible) {
      this.maxVisible = maxVisible;
      this.list = this.makeList(this.query, this.archived, maxVisible, this.list.getSelectedItem()?.value);
    }
    const { muted, accent, ink } = this.theme.fg;
    const inner = width - 4;
    const row = (text: string): string => {
      const content = clampToWidth(text, inner);
      const padding = ' '.repeat(inner - visibleWidth(content));
      return muted('│ ') + content + padding + muted(' │');
    };
    const mode = this.archived ? 'Archived' : 'Active & recent';
    const filter = `Filter (${mode}): ${this.query || 'type to search'}`;
    const title = clampToWidth('Switch conversation', inner - 1);
    const rule = '─'.repeat(inner - 1 - visibleWidth(title));
    return [
      muted('╭─ ') + accent(title) + muted(` ${rule}╮`),
      row(ink(filter)),
      ...this.list.render(inner).map(row),
      row(muted('enter select · tab archive · esc close')),
      muted(`╰${'─'.repeat(inner + 2)}╯`),
    ];
  }
}

function compareUpdatedDesc(a: ConversationSummary, b: ConversationSummary): number {
  const aMs = Date.parse(a.updatedAt);
  const bMs = Date.parse(b.updatedAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  return b.updatedAt.localeCompare(a.updatedAt);
}

function formatModelLabel(
  providerId?: string,
  modelId?: string,
): string | undefined {
  if (providerId && modelId) {
    return `${providerId}/${modelId}`;
  }
  return providerId ?? modelId;
}

function shouldRefreshTasks(event: TildeEvent): boolean {
  return (
    event.type === 'conversation_updated' ||
    event.type === 'run_started' ||
    event.type === 'run_completed' ||
    event.type === 'run_failed' ||
    event.type === 'run_cancelled' ||
    event.type === 'plan_pending' ||
    event.type === 'plan_updated'
  );
}

function planFocusKey(plan: PlanCheckPayload, hasNotice: boolean): string {
  return `${plan.status}:${plan.elevationMode ?? ''}:${hasNotice ? '1' : '0'}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTtyStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream): boolean {
  return Boolean((stream as { isTTY?: boolean }).isTTY);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TildeTuiApp {
  private readonly options: TuiAppOptions;
  private readonly terminal: Terminal;
  private readonly theme: TuiTheme;
  private readonly tui: TuiMainScreen;
  private readonly header: HeaderLine;
  private readonly view: ConversationView;
  private readonly taskBar: TaskBar;
  private readonly editor: Editor;
  private readonly footer: FooterLine;
  private readonly draftController: TuiDraftController;
  private activeProvisionalKey: string | undefined;
  private readonly reconnectIntervalMs: number;
  private readonly reconnectTimeoutMs: number;
  private readonly taskRefreshDebounceMs: number;
  private readonly cancelConfirmMs: number;

  private client: DaemonClient | undefined;
  private unsubEvent: (() => void) | undefined;
  private unsubClose: (() => void) | undefined;
  private removeInputListener: (() => void) | undefined;

  private config: TildeConfig = {};
  private capabilities: CliDaemonCapabilities = {
    historyPages: false,
    workspacePages: false,
    preferences: false,
    raw: [],
  };
  private knownConversations = new Map<string, ConversationSummary>();
  private state: ConversationState | undefined;
  private tasks: TaskSummary[] = [];
  private allExpanded = false;
  private selectedSkill: { id: string; name: string; digest: string } | undefined;
  private skillReview?: SkillReview;
  private watermark: Stamp | undefined;
  private bufferOverflowed = false;
  private loadingEarlier = false;

  private readonly ownedElevationPlanIds = new Set<string>();
  private readonly handoffRequests = new Map<string, HandoffRequest>();
  private readonly deferredKeys = new Map<string, string>();
  private readonly planRevisions = new Map<string, string>();
  private readonly reviewedPlanRevisions = new Map<string, string>();
  private readonly planReviewBlocked = new Map<string, string>();
  private readonly bufferedEvents: TildeEvent[] = [];

  private loadingConversation = false;
  private loadToken = 0;
  private handoffInFlight = false;
  private reconnecting = false;
  private exiting = false;
  private tuiStarted = false;

  private switcherOverlay: OverlayHandle | undefined;
  private lastMemoryUpdate:
    | { revision: string; previousRevision?: string }
    | undefined;
  private switcherOpenSeq = 0;
  private taskRefreshTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private cancelConfirmTimer: NodeJS.Timeout | undefined;
  private cancelConfirmUntil: number | undefined;
  private resolveRun: ((code: number) => void) | undefined;

  constructor(options: TuiAppOptions) {
    this.options = options;
    this.terminal = options.terminal;
    this.theme = options.theme;
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? DEFAULT_RECONNECT_INTERVAL_MS;
    this.reconnectTimeoutMs = options.reconnectTimeoutMs ?? DEFAULT_RECONNECT_TIMEOUT_MS;
    this.taskRefreshDebounceMs =
      options.taskRefreshDebounceMs ?? DEFAULT_TASK_REFRESH_DEBOUNCE_MS;
    this.cancelConfirmMs = options.cancelConfirmMs ?? DEFAULT_CANCEL_CONFIRM_MS;

    this.tui = new TuiMainScreen(this.terminal);
    this.header = new HeaderLine(this.theme);
    this.view = new ConversationView(this.theme);
    this.taskBar = new TaskBar(this.theme);
    this.editor = new Editor(this.tui, this.theme.editor);
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(SLASH_COMMANDS, options.cwd ?? process.cwd()),
    );
    // pi-tui emits onChange('') immediately before onSubmit. That transient
    // clear must not discard the bound draft while its send is unresolved.
    let change = 0;
    this.editor.onSubmit = (text) => {
      change++;
      void this.handleSubmit(text);
    };
    this.editor.onChange = (text) => {
      const seq = ++change;
      if (!text) {
        const key = this.currentDraftKey();
        queueMicrotask(() => {
          if (seq === change && !this.exiting && key === this.currentDraftKey()) {
            this.draftController.setText(key, '', this.state?.summary.contextRevision);
          }
        });
        return;
      }
      this.draftController.setText(
        this.currentDraftKey(),
        text,
        this.state?.summary.contextRevision,
      );
    };
    this.footer = new FooterLine(this.theme);
    this.draftController = createTuiDraftController({
      isConnected: () => Boolean(this.client) && !this.reconnecting && !this.exiting,
      supportsDrafts: () => this.capabilities.raw.includes('workspace.drafts'),
      getDraft: (conversationId) => this.client!.call('drafts.get', { conversationId }),
      saveDraft: (params) => this.client!.call('drafts.save', params),
      discardDraft: (params) => this.client!.call('drafts.discard', params),
      lookupSubmission: (conversationId, requestId) =>
        this.client!.call('submissions.lookup', { conversationId, requestId }),
      onConflict: (conflict) => {
        if (this.state?.summary.id === conflict.conversationId && !this.exiting) {
          this.footer.setNotice(
            'Draft conflict detected: use /draft mine, /draft saved, or /draft copy.',
          );
          this.requestRender();
        }
      },
    });

    this.tui.addChild(this.header);
    this.tui.addChild(this.view);
    this.tui.addChild(this.taskBar);
    this.tui.addChild(this.editor);
    this.tui.addChild(this.footer);
    this.tui.setFocus(this.editor);
  }

  async run(): Promise<number> {
    let initialClient: DaemonClient | undefined;
    try {
      initialClient = await this.options.connect();
      this.config = await initialClient.call('config.get', undefined);
      if (!this.config.defaultProvider) {
        if (!this.options.onNeedsSetup) {
          initialClient.close();
          return ExitCode.Error;
        }
        const configured = await this.options.onNeedsSetup();
        if (!configured) {
          initialClient.close();
          return ExitCode.Error;
        }
        this.config = await initialClient.call('config.get', undefined);
        if (!this.config.defaultProvider) {
          initialClient.close();
          return ExitCode.Error;
        }
      }

      this.attachClient(initialClient);
      this.loadingConversation = true;
      this.bufferedEvents.length = 0;
      this.bufferOverflowed = false;

      // Subscribe to all conversations before loading snapshots so no event is missed.
      await initialClient.call('events.subscribe', undefined);
      this.capabilities = await detectCliCapabilities(initialClient);
      this.tasks = await this.fetchActiveTasks(initialClient);

      let initialConvId = this.options.initialConversationId;
      if (!initialConvId && !this.options.newConversation) {
        const conversations = await this.fetchConversations(initialClient);
        const latest = [...conversations].sort(compareUpdatedDesc)[0];
        initialConvId = latest?.id;
      }

      if (initialConvId) {
        await this.fetchAndApplyThread(initialClient, initialConvId, undefined, this.loadToken);
      } else {
        this.state = undefined;
      }

      this.loadingConversation = false;
      this.replayBufferedEvents();
      this.syncHeader();
      this.syncView();
      this.syncFocus();
    } catch (err) {
      this.loadingConversation = false;
      this.bufferedEvents.length = 0;
      this.detachClient();
      initialClient?.close();
      throw err;
    }

    const done = new Promise<number>((resolve) => {
      this.resolveRun = resolve;
    });

    this.removeInputListener = this.tui.addInputListener((data) =>
      this.handleGlobalInput(data),
    );
    this.tuiStarted = true;
    this.tui.start();
    return await done;
  }

  private attachClient(client: DaemonClient): void {
    this.detachClient();
    this.client = client;
    this.unsubEvent = client.onEvent((event) => {
      if (this.client !== client || this.exiting) {
        return;
      }
      this.handleEvent(event);
    });
    this.unsubClose = client.onClose(() => {
      if (this.client !== client || this.exiting || this.reconnecting) {
        return;
      }
      this.handleDisconnect(client);
    });
  }

  private detachClient(): void {
    this.unsubEvent?.();
    this.unsubEvent = undefined;
    this.unsubClose?.();
    this.unsubClose = undefined;
    this.client = undefined;
  }

  private handleGlobalInput(data: string): { consume?: boolean } | undefined {
    if (this.exiting) {
      return { consume: true };
    }

    const id = this.state?.summary.id;
    if (id && this.draftController.hasUncertainSend(id) && matchesKey(data, Key.ctrl('g'))) {
      this.draftController.acknowledgeUncertainty(id);
      this.footer.setNotice('You can now send a new request.');
      this.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl('t'))) {
      if (this.switcherOverlay) {
        this.closeSwitcher();
        this.tui.requestRender();
      } else {
        void this.openSwitcher();
      }
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl('n'))) {
      this.closeSwitcher();
      this.startNewConversation();
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl('o'))) {
      this.allExpanded = !this.allExpanded;
      this.view.setAllExpanded(this.allExpanded);
      this.tui.requestRender();
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl('c'))) {
      if (this.switcherOverlay) {
        this.closeSwitcher();
        this.tui.requestRender();
        return { consume: true };
      }
      if (this.editor.getText().length > 0) {
        this.editor.setText('');
        this.clearCancelConfirm();
        this.tui.requestRender();
        return { consume: true };
      }
      if (this.state?.running) {
        this.handleCancelKeypress();
        return { consume: true };
      }
      this.clearCancelConfirm();
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl('d'))) {
      if (!this.switcherOverlay && this.editor.getText().length === 0) {
        this.exit(ExitCode.Ok);
        return { consume: true };
      }
    }

    return undefined;
  }

  private handleCancelKeypress(): void {
    const now = Date.now();
    if (this.cancelConfirmUntil !== undefined && now <= this.cancelConfirmUntil) {
      this.clearCancelConfirm();
      void this.cancelCurrentConversation();
      return;
    }

    this.cancelConfirmUntil = now + this.cancelConfirmMs;
    this.footer.setNotice(CANCEL_CONFIRM_NOTICE);
    this.requestRender();

    if (this.cancelConfirmTimer !== undefined) {
      clearTimeout(this.cancelConfirmTimer);
    }
    this.cancelConfirmTimer = setTimeout(() => {
      this.cancelConfirmTimer = undefined;
      if (this.cancelConfirmUntil !== undefined && Date.now() >= this.cancelConfirmUntil) {
        this.cancelConfirmUntil = undefined;
        if (!this.reconnecting) {
          this.footer.setNotice(undefined);
          this.requestRender();
        }
      }
    }, this.cancelConfirmMs);
  }

  private clearCancelConfirm(): void {
    this.cancelConfirmUntil = undefined;
    if (this.cancelConfirmTimer !== undefined) {
      clearTimeout(this.cancelConfirmTimer);
      this.cancelConfirmTimer = undefined;
    }
    if (!this.reconnecting) {
      this.footer.setNotice(undefined);
    }
  }

  private async cancelCurrentConversation(): Promise<void> {
    const client = this.client;
    const conversationId = this.state?.summary.id;
    if (!client || !conversationId) {
      return;
    }
    try {
      const res = await client.call('conversations.cancel', { conversationId });
      const notes: string[] = [];
      if (res && typeof res.withdrawnQueued === 'number' && res.withdrawnQueued > 0) {
        notes.push(`Withdrew ${res.withdrawnQueued} queued message${res.withdrawnQueued === 1 ? '' : 's'}.`);
      }
      if (res && Array.isArray(res.detachedRunningPlans) && res.detachedRunningPlans.length > 0) {
        notes.push('Detached elevated work continues until it finishes.');
      }
      if (notes.length > 0 && !this.exiting && !this.reconnecting) {
        this.footer.setNotice(notes.join(' '));
        this.requestRender();
      }
    } catch (err) {
      if (!this.exiting && !this.reconnecting) {
        this.footer.setNotice(`Could not cancel task: ${errorMessage(err)}`);
        this.requestRender();
      }
    }
  }

  private currentDraftKey(): string {
    const id = this.state?.summary.id;
    if (id) return id;
    if (!this.activeProvisionalKey) {
      this.activeProvisionalKey = this.draftController.createProvisionalKey();
    }
    return this.activeProvisionalKey;
  }

  private async handleSubmit(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (text.length === 0 || this.exiting) {
      return;
    }

    if (text === '/new') {
      this.startNewConversation();
      return;
    }
    if (text === '/switch') {
      await this.openSwitcher();
      return;
    }
    if (text === '/tasks') {
      await this.openTasksCenter();
      return;
    }
    if (text === '/memory') {
      await this.openMemoryOverlay();
      return;
    }
    if (text === '/memory off' || text === '/memory on') {
      await this.toggleConversationMemory(text === '/memory on');
      return;
    }
    if (text === '/memory undo') {
      await this.undoLastMemoryUpdate();
      return;
    }
    if (text === '/memory clear') {
      await this.clearCurrentMemory();
      return;
    }
    if (text === '/models' || text.startsWith('/models ')) {
      await this.handleModelsSlashCommand(text.slice('/models'.length).trim());
      return;
    }
    if (text === '/skills on' || text === '/skills off') {
      await this.toggleConversationSkills(text === '/skills on');
      return;
    }
    if (text === '/skills suggestions on' || text === '/skills suggestions off') {
      await this.setSkillSuggestions(text === '/skills suggestions on');
      return;
    }
    if (text.startsWith('/skill dismiss ')) {
      await this.dismissSkillOffer(text.slice('/skill dismiss '.length).trim());
      return;
    }
    if (text.startsWith('/skill draft ')) {
      await this.draftSkillOffer(text.slice('/skill draft '.length).trim());
      return;
    }
    if (text === '/skill' || text.startsWith('/skill ')) {
      await this.handleSkillSelectionSlashCommand(text.slice('/skill'.length).trim());
      return;
    }
    if (text === '/schedules' || text === '/schedule' || text.startsWith('/schedule ')) {
      await this.handleScheduleSlashCommand(
        text.startsWith('/schedule ') ? text.slice('/schedule '.length).trim() : '',
      );
      return;
    }
    if (text === '/earlier') {
      await this.loadEarlier();
      return;
    }
    if (text.startsWith('/rename ')) {
      await this.updateCurrentConversation({ title: text.slice('/rename '.length) });
      return;
    }
    if (text === '/pin') {
      await this.updateCurrentConversation({ pinned: true });
      return;
    }
    if (text === '/unpin') {
      await this.updateCurrentConversation({ pinned: false });
      return;
    }
    if (text === '/archive') {
      await this.updateCurrentConversation({ archived: true });
      return;
    }
    if (text === '/unarchive') {
      await this.updateCurrentConversation({ archived: false });
      return;
    }
    if (text === '/draft discard') {
      const key = this.currentDraftKey();
      await this.draftController.discard(key);
      this.editor.setText('');
      this.footer.setNotice('Draft discarded.');
      this.requestRender();
      return;
    }
    if (text === '/draft mine' || text === '/draft saved' || text === '/draft copy') {
      const convId = this.state?.summary.id;
      const conflict = convId ? this.draftController.getConflict(convId) : undefined;
      if (!conflict) {
        this.footer.setNotice('No active draft conflict.');
        this.requestRender();
        return;
      }
      const choice = text.slice('/draft '.length) as 'mine' | 'saved' | 'copy';
      this.resolveDraft(choice, conflict.saved);
      return;
    }
    if (text === '/cancel') {
      await this.cancelCurrentConversation();
      return;
    }
    if (text === '/help') {
      this.footer.setNotice(HELP_NOTICE);
      this.requestRender();
      return;
    }
    if (text === '/quit') {
      this.exit(ExitCode.Ok);
      return;
    }

    const client = this.client;
    if (!client || this.reconnecting) {
      this.footer.setNotice(RECONNECT_NOTICE);
      this.requestRender();
      return;
    }

    this.clearCancelConfirm();
    const token = this.loadToken;
    const supportsIdempotent = this.capabilities.raw.includes('submissions.idempotent');
    const supportsContextGate =
      this.capabilities.raw.includes('send.context_gate') ||
      this.capabilities.raw.includes('context.policy');
    let conversationId = this.state?.summary.id;
    let prepared: { requestId: string; draftRevision?: string } | undefined;
    try {
      if (!conversationId) {
        const provKey = this.activeProvisionalKey;
        const created = await client.call('conversations.create', undefined);
        if (this.exiting || token !== this.loadToken) {
          return;
        }
        if (provKey) {
          this.draftController.promoteProvisional(provKey, created.id, created.contextRevision);
          this.activeProvisionalKey = undefined;
        }
        this.state = initConversationState({
          summary: created,
          messages: [],
          pendingPlans: [],
        });
        conversationId = created.id;
        this.syncHeader();
        this.syncView();
        this.requestRender();
      }

      if (this.draftController.hasUncertainSend(conversationId)) {
        this.editor.setText(text);
        this.footer.setNotice('Send outcome unknown. Inspect the chat, then Ctrl+G to allow a new send.');
        this.requestRender();
        return;
      }
      let contextRevision: string | undefined;
      if (supportsContextGate) {
        contextRevision =
          this.draftController.getBoundContextRevision(conversationId) ??
          this.state?.summary.contextRevision;
        if (!contextRevision) {
          const ctx = await client.call('context.get', { conversationId });
          contextRevision = ctx.revision;
        }
      }

      prepared = this.draftController.prepareSend(conversationId, text);
      const skillToSend = this.selectedSkill
        ? { id: this.selectedSkill.id, digest: this.selectedSkill.digest }
        : undefined;
      await client.call('conversations.send', {
        conversationId,
        content: text,
        ...(supportsIdempotent || supportsContextGate ? { requestId: prepared.requestId } : {}),
        ...(supportsContextGate && contextRevision !== undefined ? { contextRevision } : {}),
        ...(supportsIdempotent && prepared.draftRevision !== undefined
          ? { draftRevision: prepared.draftRevision }
          : {}),
        ...(skillToSend !== undefined ? { skill: skillToSend } : {}),
      });
      this.selectedSkill = undefined;
      this.draftController.completeSend(conversationId, prepared.requestId);
    } catch (err) {
      if (conversationId && prepared) {
        const isDisconnect =
          this.reconnecting ||
          !this.client ||
          (err instanceof Error && /closed|disconnect|socket|pipe|EPIPE|ECONNRESET|timed? ?out/i.test(err.message));
        if (isDisconnect) {
          this.draftController.markSendUncertain(conversationId, prepared.requestId);
        } else {
          this.draftController.failSend(conversationId, prepared.requestId);
        }
        // Only restore submitted text if the user has NOT typed newer text while send was in-flight!
        if (this.draftController.getText(conversationId).length === 0) {
          this.draftController.setText(conversationId, text);
        }
        if (this.state?.summary.id === conversationId && this.editor.getText().length === 0) {
          this.editor.setText(this.draftController.getText(conversationId));
        }
      }
      if (
        !this.exiting &&
        !this.reconnecting &&
        conversationId &&
        err instanceof DaemonRpcError &&
        err.code === 'CONFIRMATION_REQUIRED'
      ) {
        void this.openStaleContextReview(conversationId, text);
        return;
      }
      if (!this.exiting && !this.reconnecting) {
        this.footer.setNotice(`Could not send message: ${errorMessage(err)}`);
        this.requestRender();
      }
    }
  }

  private async openStaleContextReview(conversationId: string, draftText: string): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      const latestCtx = await client.call('context.get', { conversationId });
      if (this.exiting || this.client !== client) {
        return;
      }
      this.closeSwitcher();
      const prevProvider = this.state?.summary.providerId ?? '';
      const prevModel = this.state?.summary.modelId ?? '';
      const hasToolResults = Boolean(
        this.state?.messages.some((m) => (m.activities?.length ?? 0) > 0),
      );
      const overlay = new ContextReviewOverlay(
        {
          conversationId,
          conversationTitle: this.state?.summary.title,
          from: { providerId: prevProvider, modelId: prevModel, endpointId: '' },
          to: latestCtx.destination,
          categories: [
            'machine_profile',
            ...(this.state && this.state.messages.length > 0 ? (['messages'] as const) : []),
            ...(hasToolResults ? (['tool_results'] as const) : []),
            ...(latestCtx.memory ? (['shared_memory'] as const) : []),
            ...(latestCtx.skills ? (['skills'] as const) : []),
          ],
          messageCount: this.state?.messages.length ?? 0,
          memoryEnabled: latestCtx.memory,
          skillsEnabled: latestCtx.skills,
          staleDraftNotice:
            'Destination or context changed while you were editing. Your draft was preserved.',
        },
        this.theme,
        {
          onStartNewChat: () => {
            this.closeSwitcher();
            void this.startNewConversationWithDestination(latestCtx.destination);
          },
          onConfirmSwitch: () => {
            this.closeSwitcher();
            this.draftController.rebindContextRevision(conversationId, latestCtx.revision);
            if (this.state?.summary.id === conversationId) {
              this.state = {
                ...this.state,
                summary: {
                  ...this.state.summary,
                  contextRevision: latestCtx.revision,
                  providerId: latestCtx.destination.providerId || this.state.summary.providerId,
                  modelId: latestCtx.destination.modelId || this.state.summary.modelId,
                },
              };
              if (this.editor.getText().length === 0) {
                this.editor.setText(draftText);
              }
              this.syncHeader();
            }
            this.footer.setNotice(
              `Reviewed destination (${latestCtx.destination.providerId} / ${latestCtx.destination.modelId}). Press Enter to send.`,
            );
            this.requestRender();
          },
          onCancel: () => {
            this.closeSwitcher();
            this.footer.setNotice('Send cancelled; draft preserved.');
            this.requestRender();
          },
        },
      );
      this.switcherOverlay = this.tui.showOverlay(overlay, {
        width: '85%',
        maxHeight: '60%',
      });
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Destination changed: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private handleEvent(event: TildeEvent): void {
    if (event.type === 'events_resync') {
      if (this.state?.summary.id) {
        void this.openThread(this.state.summary.id, this.state.firstVisibleMessageId);
      }
      return;
    }

    if (shouldRefreshTasks(event)) {
      this.scheduleTaskRefresh();
    }

    if (this.loadingConversation) {
      if (this.bufferedEvents.length >= MAX_EVENT_BUFFER) {
        this.bufferOverflowed = true;
        this.bufferedEvents.shift();
      }
      this.bufferedEvents.push(event);
      return;
    }

    if (
      this.watermark &&
      event.type !== 'oauth_completed' &&
      event.type !== 'oauth_failed' &&
      event.stamp
    ) {
      if (event.stamp.epoch !== this.watermark.epoch) {
        if (this.state?.summary.id) {
          void this.openThread(this.state.summary.id, this.state.firstVisibleMessageId);
        }
        return;
      }
      if (event.stamp.sequence <= this.watermark.sequence) {
        return;
      }
    }

    this.applyEvent(event);
  }

  private replayBufferedEvents(): void {
    if (this.bufferOverflowed) {
      this.bufferOverflowed = false;
      this.bufferedEvents.length = 0;
      if (this.state?.summary.id) {
        void this.openThread(this.state.summary.id, this.state.firstVisibleMessageId);
      }
      return;
    }
    if (this.bufferedEvents.length === 0) {
      return;
    }
    const events = this.bufferedEvents.splice(0);
    for (const event of events) {
      if (
        this.watermark &&
        event.type !== 'oauth_completed' &&
        event.type !== 'oauth_failed' &&
        event.stamp &&
        event.stamp.epoch === this.watermark.epoch &&
        event.stamp.sequence <= this.watermark.sequence
      ) {
        continue;
      }
      this.applyEvent(event);
    }
  }

  private applyEvent(event: TildeEvent): void {
    if (event.type === 'memory_updated') {
      this.lastMemoryUpdate = {
        revision: event.revision,
        ...(event.previousRevision !== undefined
          ? { previousRevision: event.previousRevision }
          : {}),
      };
      if (event.origin === 'assistant') {
        this.footer.setNotice('Memory updated · /memory to Review · /memory undo to Undo');
        this.requestRender();
      }
      return;
    }
    if (event.type === 'skill_offer') {
      this.footer.setNotice(
        `Save "${event.sourceTitle}" as a skill? · /skill draft ${event.submissionId} · /skill dismiss ${event.submissionId}`,
      );
      this.requestRender();
      return;
    }

    if (!this.state) {
      return;
    }

    // Avoid duplicating a completed message already present in a fetched snapshot.
    if (
      event.type === 'run_completed' &&
      event.conversationId === this.state.summary.id &&
      event.message &&
      this.state.messages.some((message) => message.id === event.message!.id)
    ) {
      this.state = {
        ...this.state,
        streamingText: '',
        running: false,
      };
      this.syncView();
      this.syncFocus();
      this.requestRender();
      return;
    }

    // Broadcast elevation_handoff never triggers sudo automatically in this client.
    const next = reduceEvent(this.state, event);
    if (next === this.state) {
      return;
    }

    this.state = next;
    this.syncHeader();
    this.syncView();
    this.syncFocus();
    this.requestRender();
  }

  private scheduleTaskRefresh(): void {
    if (this.exiting || !this.client || this.reconnecting) {
      return;
    }
    if (this.taskRefreshTimer !== undefined) {
      clearTimeout(this.taskRefreshTimer);
    }
    this.taskRefreshTimer = setTimeout(() => {
      this.taskRefreshTimer = undefined;
      void this.refreshTasks();
    }, this.taskRefreshDebounceMs);
  }

  private async fetchActiveTasks(client: DaemonClient): Promise<TaskSummary[]> {
    if (this.capabilities.workspacePages) {
      try {
        const page = await client.call('tasks.page', { filter: 'active' });
        return conversationTasks(page.items.map((t) => ({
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
        })));
      } catch (err) {
        if (!isMethodNotFoundError(err)) throw err;
      }
    }
    return conversationTasks(await client.call('tasks.list', undefined));
  }

  private async fetchConversations(
    client: DaemonClient,
    options?: { query?: string; archived?: boolean },
  ): Promise<ConversationSummary[]> {
    if (this.capabilities.workspacePages) {
      try {
        const page = await client.call('conversations.page', {
          filter: options?.archived ? 'archived' : 'all',
          ...(options?.query?.trim() ? { query: options.query } : {}),
        });
        for (const item of page.items) {
          this.knownConversations.set(item.id, item);
        }
        return page.items;
      } catch (err) {
        if (!isMethodNotFoundError(err)) throw err;
      }
    }
    const list = await client.call('conversations.list', undefined);
    for (const item of list) {
      this.knownConversations.set(item.id, item);
    }
    return list;
  }

  private async fetchAndApplyThread(
    client: DaemonClient,
    conversationId: string,
    anchor: string | undefined,
    token: number,
  ): Promise<boolean> {
    if (this.capabilities.historyPages) {
      try {
        const fetchPendingPlans = async () => {
          const rows = new Map<string, import('@tilde/protocol').PlanRow>();
          for (const status of ['pending', 'awaiting_elevation'] as const) {
            let cursor: string | undefined;
            do {
              const page = await client.call('plans.page', {
                conversationId, status, ...(cursor ? { cursor } : {}),
              });
              for (const row of page.items) rows.set(row.planId, row);
              cursor = page.later;
            } while (cursor);
          }
          return [...rows.values()];
        };
        let plansError: string | undefined;
        const [msgPage, planRows] = await Promise.all([
          client.call('messages.page', {
            conversationId,
            ...(anchor !== undefined ? { anchor } : {}),
          }),
          fetchPendingPlans().catch((err: unknown) => {
            plansError = errorMessage(err);
            return [];
          }),
        ]);
        if (this.exiting || token !== this.loadToken || this.client !== client) {
          return false;
        }
        if (plansError && !this.reconnecting) {
          this.footer.setNotice(
            `Could not load pending plans (reopen chat to retry): ${plansError}`,
          );
        }
        const messages = msgPage.items.map(messageRowToCliMessage);
        const pendingRows = planRows.filter(
          (p) => p.status === 'pending' || p.status === 'awaiting_elevation',
        );
        const pendingPlans = pendingRows.map(planRowToPayload);
        for (const row of pendingRows) {
          if (row.revision) {
            this.planRevisions.set(row.planId, row.revision);
          }
          if (
            planRowHasExternalizedSteps(row) &&
            (!row.revision || this.reviewedPlanRevisions.get(row.planId) !== row.revision)
          ) {
            this.planReviewBlocked.set(
              row.planId,
              'Press [i] to inspect every step before proceeding',
            );
          } else if (!planRowHasExternalizedSteps(row)) {
            this.planReviewBlocked.delete(row.planId);
          }
        }
        const existing = this.knownConversations.get(conversationId);
        const now = new Date().toISOString();
        const summary: ConversationSummary = existing ?? {
          id: conversationId,
          title: `Conversation #${conversationId}`,
          status: pendingPlans.some((p) => p.status === 'awaiting_elevation')
            ? 'awaiting_elevation'
            : pendingPlans.length > 0
              ? 'awaiting_plan'
              : 'idle',
          createdAt: messages[0]?.createdAt ?? now,
          updatedAt: messages[messages.length - 1]?.createdAt ?? now,
        };
        this.watermark = msgPage.stamp;
        this.state = initConversationState({
          summary,
          messages,
          pendingPlans,
          earlierCursor: msgPage.earlier,
          firstVisibleMessageId: anchor ?? messages[0]?.id,
        });
        return true;
      } catch (err) {
        if (!isMethodNotFoundError(err)) {
          throw err;
        }
      }
    }
    const snapshot = await client.call('conversations.get', { conversationId });
    if (this.exiting || token !== this.loadToken || this.client !== client) {
      return false;
    }
    this.knownConversations.set(snapshot.summary.id, snapshot.summary);
    this.state = initConversationState(snapshot);
    return true;
  }

  private async updateCurrentConversation(patch: {
    title?: string;
    pinned?: boolean;
    archived?: boolean;
  }): Promise<void> {
    if (!this.capabilities.preferences) {
      this.footer.setNotice('Conversation preferences require a Tilde 0.3 daemon.');
      this.requestRender();
      return;
    }
    const client = this.client;
    const summary = this.state?.summary;
    if (!client || !summary || this.exiting || this.reconnecting) {
      this.footer.setNotice('Open a conversation first.');
      this.requestRender();
      return;
    }
    try {
      const updated = await client.call('conversations.update', {
        conversationId: summary.id,
        expectedRevision: summary.revision ?? `pref:${summary.id}:0`,
        patch,
      });
      if (this.exiting || this.client !== client) return;
      this.knownConversations.set(updated.id, updated);
      if (this.state && this.state.summary.id === updated.id) {
        this.state = { ...this.state, summary: updated };
        this.syncHeader();
      }
      this.footer.setNotice(
        patch.archived === true
          ? 'Conversation archived.'
          : patch.archived === false
            ? 'Conversation restored.'
            : patch.pinned === true
              ? 'Conversation pinned.'
              : patch.pinned === false
                ? 'Conversation unpinned.'
                : `Renamed to "${updated.title}".`,
      );
      this.requestRender();
    } catch (err) {
      if (!this.exiting && !this.reconnecting) {
        this.footer.setNotice(`Could not update conversation: ${errorMessage(err)}`);
        this.requestRender();
      }
    }
  }

  private async refreshTasks(): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      const tasks = await this.fetchActiveTasks(client);
      if (this.exiting || this.client !== client) {
        return;
      }
      this.tasks = tasks;
      this.taskBar.setTasks(this.tasks, this.state?.summary.id);
      this.requestRender();
    } catch {
      // Transient refresh failures will be handled by disconnect/reconnect.
    }
  }

  private startNewConversation(): void {
    const prevId = this.state?.summary.id;
    if (prevId) {
      this.draftController.setText(prevId, this.editor.getText());
      void this.draftController.flush(prevId);
    }
    this.loadToken += 1;
    this.loadingConversation = false;
    this.loadingEarlier = false;
    this.bufferedEvents.length = 0;
    this.bufferOverflowed = false;
    this.deferredKeys.clear();
    this.clearCancelConfirm();
    this.selectedSkill = undefined;
    this.state = undefined;
    this.activeProvisionalKey = this.draftController.createProvisionalKey();
    this.editor.setText('');
    this.syncHeader();
    this.syncView();
    this.syncFocus();
    this.requestRender();
  }

  resolveDraft(choice: 'mine' | 'saved' | 'copy', saved: Draft): void {
    const convId = this.state?.summary.id ?? saved.conversationId;
    if (!convId) return;
    this.draftController.setText(convId, this.editor.getText());
    this.draftController.resolveDraft(convId, choice, saved);
    if (this.state?.summary.id === convId) {
      this.editor.setText(this.draftController.getText(convId));
      this.footer.setNotice(
        choice === 'copy'
          ? 'Copied both drafts into editor for manual review.'
          : choice === 'saved'
            ? 'Loaded saved draft.'
            : 'Kept local draft.',
      );
      this.requestRender();
    }
  }

  async openThread(conversationId: string, anchor?: string): Promise<void> {
    const prevId = this.state?.summary.id;
    if (prevId && prevId !== conversationId) {
      this.draftController.setText(prevId, this.editor.getText());
      await this.draftController.flush(prevId);
    }
    await this.loadConversation(conversationId, anchor);
    if (!this.exiting && this.state?.summary.id === conversationId) {
      await this.draftController.loadConversation(conversationId, this.state.summary.contextRevision);
      if (!this.exiting && this.state?.summary.id === conversationId) {
        const savedText = this.draftController.getText(conversationId);
        if (this.editor.getText() !== savedText) {
          this.editor.setText(savedText);
          this.requestRender();
        }
      }
    }
  }

  async loadEarlier(): Promise<void> {
    const client = this.client;
    const current = this.state;
    if (
      !client ||
      !current ||
      !current.earlierCursor ||
      this.loadingEarlier ||
      this.loadingConversation ||
      this.exiting ||
      this.reconnecting
    ) {
      return;
    }
    const token = this.loadToken;
    const convId = current.summary.id;
    const anchor = current.firstVisibleMessageId;
    this.loadingEarlier = true;
    try {
      const page = await client.call('messages.page', {
        conversationId: convId,
        cursor: current.earlierCursor,
      });
      if (
        this.exiting ||
        token !== this.loadToken ||
        this.client !== client ||
        this.state?.summary.id !== convId
      ) {
        return;
      }
      this.state = prependConversationMessages(
        this.state,
        page.items.map(messageRowToCliMessage),
        page.earlier,
      );
      this.syncView();
      this.requestRender();
    } catch (err) {
      if (token === this.loadToken && isErrorCode(err, 'STALE_CURSOR')) {
        await this.openThread(convId, anchor);
        return;
      }
      if (!this.exiting && !this.reconnecting) {
        this.footer.setNotice(`Could not load earlier messages: ${errorMessage(err)}`);
        this.requestRender();
      }
    } finally {
      if (token === this.loadToken) {
        this.loadingEarlier = false;
      }
    }
  }

  private async loadConversation(conversationId: string, anchor?: string): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    const token = ++this.loadToken;
    if (this.state?.summary.id !== conversationId) {
      this.selectedSkill = undefined;
    }
    this.loadingConversation = true;
    this.loadingEarlier = false;
    this.bufferedEvents.length = 0;
    this.bufferOverflowed = false;
    this.deferredKeys.clear();
    this.clearCancelConfirm();

    try {
      const applied = await this.fetchAndApplyThread(client, conversationId, anchor, token);
      if (!applied) {
        return;
      }
      this.loadingConversation = false;
      this.replayBufferedEvents();
      this.syncHeader();
      this.syncView();
      this.syncFocus();
      this.requestRender();
    } catch (err) {
      if (token === this.loadToken) {
        this.loadingConversation = false;
        this.bufferedEvents.length = 0;
      }
      if (!this.exiting && !this.reconnecting) {
        this.footer.setNotice(`Could not load conversation #${conversationId}: ${errorMessage(err)}`);
        this.requestRender();
      }
    }
  }

  private async toggleConversationMemory(enabled: boolean): Promise<void> {
    const client = this.client;
    const convId = this.state?.summary.id;
    if (!client || !convId || this.exiting || this.reconnecting) {
      this.footer.setNotice('Open a conversation first to change its shared memory setting.');
      this.requestRender();
      return;
    }
    try {
      const ctx = await client.call('context.get', { conversationId: convId });
      const updated = await client.call('context.update', {
        conversationId: convId,
        expectedRevision: ctx.revision,
        memory: enabled,
      });
      if (this.state?.summary.id === convId) {
        this.state = {
          ...this.state,
          summary: { ...this.state.summary, contextRevision: updated.revision },
        };
      }
      this.footer.setNotice(
        updated.memory
          ? 'Shared memory turned on for this conversation.'
          : 'Shared memory turned off for future turns (earlier messages remain in history; start a new chat for separate context).',
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not update memory setting: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async toggleConversationSkills(enabled: boolean): Promise<void> {
    const client = this.client;
    const convId = this.state?.summary.id;
    if (!client || !convId || this.exiting || this.reconnecting) {
      this.footer.setNotice('Open a conversation first to change its local skills setting.');
      this.requestRender();
      return;
    }
    try {
      const ctx = await client.call('context.get', { conversationId: convId });
      const updated = await client.call('context.update', {
        conversationId: convId,
        expectedRevision: ctx.revision,
        skills: enabled,
      });
      if (this.state?.summary.id === convId) {
        this.state = {
          ...this.state,
          summary: { ...this.state.summary, contextRevision: updated.revision },
        };
      }
      if (!updated.skills) {
        this.selectedSkill = undefined;
      }
      this.footer.setNotice(
        updated.skills
          ? 'Local skills turned on for this conversation.'
          : 'Local skills turned off for future turns (earlier messages remain in history; start a new chat for separate context).',
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not update skills setting: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async handleScheduleSlashCommand(arg: string): Promise<void> {
    const client = this.client;
    if (!client || this.reconnecting) {
      this.footer.setNotice('Not connected to daemon.');
      this.requestRender();
      return;
    }
    try {
      if (!arg || arg === 'list') {
        const list = await client.call('schedules.list', undefined);
        this.footer.setNotice(formatSchedulesSummary(list));
      } else if (arg.startsWith('show ')) {
        const id = arg.slice('show '.length).trim();
        const detail = await client.call('schedules.show', { id });
        this.footer.setNotice(formatScheduleDetail(detail));
      } else if (arg.startsWith('pause ')) {
        const id = arg.slice('pause '.length).trim();
        const detail = await client.call('schedules.show', { id });
        const paused = await client.call('schedules.pause', {
          id: detail.view.schedule.id,
          expectedRevision: detail.view.schedule.revision,
        });
        this.footer.setNotice(
          `Paused schedule ${paused.id}. Re-arming requires 'tilde schedule install ${paused.id}' in a host terminal.`,
        );
      } else {
        this.footer.setNotice(
          "Usage: /schedules | /schedule show <id> | /schedule pause <id> (use 'tilde schedule install|remove <id>' in host TTY).",
        );
      }
    } catch (err) {
      this.footer.setNotice(`Schedule error: ${errorMessage(err)}`);
    }
    this.requestRender();
  }

  private async handleSkillSelectionSlashCommand(arg: string): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      this.footer.setNotice(RECONNECT_NOTICE);
      this.requestRender();
      return;
    }
    if (!arg || arg === 'clear' || arg === 'off' || arg === 'none') {
      this.selectedSkill = undefined;
      this.footer.setNotice('Cleared selected skill for next prompt.');
      this.requestRender();
      return;
    }
    try {
      const allSkills: Array<{
        id: string;
        name: string;
        digest: string;
        state: string;
        enabled: boolean;
      }> = [];
      let cursor: string | undefined;
      do {
        const res = await client.call('skills.list', {
          ...(cursor ? { cursor } : {}),
          limit: 100,
        });
        allSkills.push(...res.items);
        cursor = res.nextCursor;
      } while (cursor);
      const match = allSkills.find((s) => s.id === arg || s.name === arg);
      if (!match) {
        this.footer.setNotice(`Skill "${arg}" not found. Run 'tilde skills list'.`);
        this.requestRender();
        return;
      }
      if (!match.enabled || match.state !== 'enabled') {
        this.footer.setNotice(
          `Skill "${match.name}" is ${match.state}; enable it before selecting.`,
        );
        this.requestRender();
        return;
      }
      this.selectedSkill = { id: match.id, name: match.name, digest: match.digest };
      this.footer.setNotice(
        `Selected skill "${match.name}" (${match.digest.slice(0, 19)}) for next prompt.`,
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not load skills: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async dismissSkillOffer(submissionId: string): Promise<void> {
    const client = this.client;
    if (!client || !submissionId || this.exiting || this.reconnecting) {
      this.footer.setNotice('Specify a submission id to dismiss.');
      this.requestRender();
      return;
    }
    try {
      await client.call('skills.dismiss', { submissionId });
      this.footer.setNotice(`Dismissed skill suggestion for ${submissionId}.`);
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not dismiss skill suggestion: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async setSkillSuggestions(enabled: boolean): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      this.footer.setNotice(RECONNECT_NOTICE);
      this.requestRender();
      return;
    }
    try {
      const res = await client.call('skills.setSuggestions', { enabled });
      this.footer.setNotice(
        `Skill suggestions turned ${res.suggestionsEnabled ? 'on' : 'off'}.`,
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not update skill suggestions: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async draftSkillOffer(submissionId: string, conversationId = this.state?.summary.id): Promise<void> {
    const client = this.client;
    if (!client || !submissionId || this.exiting || this.reconnecting) return;
    const seq = ++this.switcherOpenSeq;
    try {
      const review = await SkillReview.open(client, submissionId, conversationId);
      if (this.exiting || this.client !== client || seq !== this.switcherOpenSeq) {
        await review.discard();
        return;
      }
      this.closeSwitcher();
      this.skillReview = review;
      const overlay = new SkillReviewOverlay(
        review, this.tui, this.theme, () => Math.floor(this.terminal.rows * 0.9),
        (notice, saved) => {
          if (this.skillReview !== review) return;
          if (saved) this.skillReview = undefined;
          this.closeSwitcher();
          this.footer.setNotice(notice);
          this.requestRender();
        },
      );
      this.switcherOverlay = this.tui.showOverlay(overlay, { width: '95%', maxHeight: '90%' });
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not draft skill: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async undoLastMemoryUpdate(): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      const current = await client.call('memory.get', undefined);
      const target = this.lastMemoryUpdate?.previousRevision;
      if (!target) {
        this.footer.setNotice('No recent memory revision to undo — use /memory to inspect history.');
        this.requestRender();
        return;
      }
      const res = await client.call('memory.undo', {
        targetRevision: target,
        expectedRevision: current.revision,
      });
      this.lastMemoryUpdate = { revision: res.revision, previousRevision: current.revision };
      this.footer.setNotice(`Memory restored (${res.revision}).`);
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not undo memory update: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async clearCurrentMemory(): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      const current = await client.call('memory.get', undefined);
      const res = await client.call('memory.set', {
        content: '',
        expectedRevision: current.revision,
      });
      this.lastMemoryUpdate = { revision: res.revision, previousRevision: current.revision };
      this.footer.setNotice(
        'Cleared current memory.md. History stays available for undo; backups may still retain older notes.',
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not clear memory: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async startNewConversationWithDestination(dest: {
    providerId?: string;
    modelId?: string;
  }): Promise<void> {
    const client = this.client;
    this.startNewConversation();
    if (!client || this.exiting || this.reconnecting || !dest.providerId || !dest.modelId) {
      this.footer.setNotice('Started a new chat with no prior history copied.');
      this.requestRender();
      return;
    }
    try {
      const created = await client.call('conversations.create', {
        providerId: dest.providerId,
        modelId: dest.modelId,
      });
      if (this.exiting || this.client !== client) return;
      this.state = initConversationState({
        summary: created,
        messages: [],
        pendingPlans: [],
      });
      await this.draftController.loadConversation(created.id, created.contextRevision);
      this.syncHeader();
      this.syncView();
      this.footer.setNotice(
        `Started a new chat on ${dest.providerId} / ${dest.modelId} (no prior history copied).`,
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not start new chat: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async handleModelsSlashCommand(arg: string): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      if (arg.startsWith('switch ')) {
        const parts = arg.slice('switch '.length).trim().split(/\s+/);
        const providerId = parts[0];
        const modelId = parts[1];
        const convId = this.state?.summary.id;
        if (!providerId || !modelId || !convId) {
          this.footer.setNotice('Usage: /models switch <provider> <model> (inside a conversation)');
          this.requestRender();
          return;
        }
        const ctx = await client.call('context.get', { conversationId: convId });
        const preview = await client.call('models.previewSwitch', {
          conversationId: convId,
          expectedRevision: ctx.revision,
          destination: { providerId, modelId },
        });
        this.closeSwitcher();
        const overlay = new ContextReviewOverlay(
          {
            conversationId: convId,
            conversationTitle: this.state?.summary.title,
            from: preview.from,
            to: preview.to,
            categories: preview.categories,
            messageCount: preview.messageCount,
            memoryEnabled: preview.memoryEnabled,
            skillsEnabled: preview.skillsEnabled,
          },
          this.theme,
          {
            onStartNewChat: () => {
              this.closeSwitcher();
              void this.startNewConversationWithDestination(preview.to);
            },
            onConfirmSwitch: () => {
              this.closeSwitcher();
              void client
                .call('models.commitSwitch', { token: preview.token })
                .then((updated) => {
                  this.draftController.rebindContextRevision(convId, updated.revision);
                  if (this.state?.summary.id === convId) {
                    this.state = {
                      ...this.state,
                      summary: {
                        ...this.state.summary,
                        contextRevision: updated.revision,
                        providerId: updated.destination.providerId,
                        modelId: updated.destination.modelId,
                      },
                    };
                    this.syncHeader();
                  }
                  this.footer.setNotice(
                    `Switched destination to ${updated.destination.providerId} / ${updated.destination.modelId}.`,
                  );
                  this.requestRender();
                })
                .catch((err) => {
                  this.footer.setNotice(`Model switch failed: ${errorMessage(err)}`);
                  this.requestRender();
                });
            },
            onCancel: () => {
              this.closeSwitcher();
              this.footer.setNotice('Model switch cancelled.');
              this.requestRender();
            },
          },
        );
        this.switcherOverlay = this.tui.showOverlay(overlay, { width: '85%', maxHeight: '60%' });
        this.requestRender();
        return;
      }

      if (arg.startsWith('fav ') || arg.startsWith('unfav ')) {
        const enabled = arg.startsWith('fav ');
        const parts = arg.slice(enabled ? 4 : 6).trim().split(/\s+/);
        const providerId = parts[0];
        const modelId = parts[1];
        if (!providerId || !modelId) {
          this.footer.setNotice('Usage: /models fav|unfav <provider> <model>');
          this.requestRender();
          return;
        }
        await client.call('models.favorite', { providerId, modelId, enabled });
        this.footer.setNotice(
          `${enabled ? 'Favorited' : 'Unfavorited'} ${providerId} / ${modelId}.`,
        );
        this.requestRender();
        return;
      }

      if (arg.startsWith('use ')) {
        const profileId = arg.slice('use '.length).trim();
        if (!profileId) {
          this.footer.setNotice('Usage: /models use <profileId>');
          this.requestRender();
          return;
        }
        const summary = await client.call('conversations.create', { profileId });
        if (this.exiting || this.client !== client) return;
        await this.loadConversation(summary.id);
        this.footer.setNotice(
          `Started chat with profile "${profileId}" (${summary.providerId ?? 'default'} / ${summary.modelId ?? 'default'}).`,
        );
        this.requestRender();
        return;
      }

      const [profiles, favorites] = await Promise.all([
        client.call('models.profiles', {}).catch(() => []),
        client.call('models.favorites', {}).catch(() => []),
      ]);
      const profileSummary =
        profiles.length > 0
          ? profiles.map((p) => `${p.name} [${p.id}]${p.unavailable ? ' (unavailable)' : ''}`).join(', ')
          : 'none';
      const favSummary =
        favorites.length > 0
          ? favorites.map((f) => `${f.providerId}/${f.modelId}`).join(', ')
          : 'none';
      this.footer.setNotice(
        `Profiles: ${profileSummary} · Favorites: ${favSummary} · Usage/cost: Unavailable · /models switch|use|fav|unfav`,
      );
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not inspect models: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async openMemoryOverlay(): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      const convId = this.state?.summary.id;
      const [memory, history, profile, context] = await Promise.all([
        client.call('memory.get', undefined),
        client.call('memory.history', undefined),
        client.call('profile.get', undefined).catch(() => undefined),
        convId
          ? client.call('context.get', { conversationId: convId }).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (this.exiting || this.client !== client) {
        return;
      }
      this.closeSwitcher();
      const overlay = new MemoryOverlay(
        {
          memory,
          revisions: history.revisions,
          ...(context !== undefined ? { context } : {}),
          ...(profile !== undefined ? { profile } : {}),
        },
        this.theme,
        {
          onToggleMemory: convId
            ? (enabled) => {
                this.closeSwitcher();
                void this.toggleConversationMemory(enabled).then(() => this.openMemoryOverlay());
              }
            : undefined,
          onUndo: (targetRevision, expectedRevision) => {
            this.closeSwitcher();
            void client
              .call('memory.undo', { targetRevision, expectedRevision })
              .then((res) => {
                this.lastMemoryUpdate = {
                  revision: res.revision,
                  previousRevision: expectedRevision,
                };
                this.footer.setNotice(`Memory restored to ${targetRevision} (${res.revision}).`);
                return this.openMemoryOverlay();
              })
              .catch((err) => {
                this.footer.setNotice(`Could not undo memory: ${errorMessage(err)}`);
                this.requestRender();
              });
          },
          onClearCurrent: (expectedRevision) => {
            this.closeSwitcher();
            void client
              .call('memory.set', { content: '', expectedRevision })
              .then((res) => {
                this.lastMemoryUpdate = {
                  revision: res.revision,
                  previousRevision: expectedRevision,
                };
                this.footer.setNotice('Cleared current memory.md (retained history stays available for undo).');
                return this.openMemoryOverlay();
              })
              .catch((err) => {
                this.footer.setNotice(`Could not clear memory: ${errorMessage(err)}`);
                this.requestRender();
              });
          },
          onRefreshProfile: () => {
            this.closeSwitcher();
            void client
              .call('profile.refresh', undefined)
              .then(() => this.openMemoryOverlay())
              .catch((err) => {
                this.footer.setNotice(`Could not refresh profile: ${errorMessage(err)}`);
                this.requestRender();
              });
          },
          onClose: () => {
            this.closeSwitcher();
            this.requestRender();
          },
        },
      );
      this.switcherOverlay = this.tui.showOverlay(overlay, {
        width: '85%',
        maxHeight: '75%',
      });
      this.requestRender();
    } catch (err) {
      this.footer.setNotice(`Could not open memory review: ${errorMessage(err)}`);
      this.requestRender();
    }
  }

  private async openTasksCenter(
    attention = false,
    cursors: string[] = [],
  ): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    try {
      const page = this.capabilities.workspacePages
        ? await client.call('tasks.page', {
            filter: attention ? 'attention' : 'all',
            limit: Math.max(1, Math.min(40, Math.floor(this.terminal.rows * 0.7) - 7)),
            ...(cursors.length ? { cursor: cursors.at(-1) } : {}),
          })
        : {
            items: (await client.call('tasks.list', undefined)).map((t) => ({
              taskKey: `${t.conversationId}:legacy`,
              conversationId: t.conversationId,
              title: t.title,
              state:
                t.status === 'awaiting_plan'
                  ? ('approval_needed' as const)
                  : t.status === 'awaiting_elevation'
                    ? ('auth_needed' as const)
                    : ('running' as const),
              needsAttention:
                t.status === 'awaiting_plan' || t.status === 'awaiting_elevation',
              ...(t.activePlanId ? { activePlanId: t.activePlanId } : {}),
              planIds: t.activePlanId ? [t.activePlanId] : [],
              updatedAt: t.updatedAt,
            })),
          };
      if (this.exiting || this.client !== client) return;
      this.closeSwitcher();
      const later = 'later' in page ? page.later : undefined;
      const overlay = new TasksOverlay(page.items, this.theme, {
        attentionOnly: attention,
        onFilter: this.capabilities.workspacePages ? (filter) => void this.openTasksCenter(filter) : undefined,
        onNext: later ? () => void this.openTasksCenter(attention, [...cursors, later]) : undefined,
        onPrevious: cursors.length ? () => void this.openTasksCenter(attention, cursors.slice(0, -1)) : undefined,
        onOpen: (task) => {
          this.closeSwitcher();
          void this.openThread(task.conversationId);
        },
        onSaveAsSkill: this.capabilities.raw.includes('skills.local') ? (task) => {
          this.closeSwitcher();
          if (task.submissionId) void this.draftSkillOffer(task.submissionId, task.conversationId);
        } : undefined,
        onAcknowledge: (task) => {
          if (!task.revision || !this.capabilities.workspacePages) return;
          void client
            .call('tasks.acknowledge', {
              conversationId: task.conversationId,
              submissionId: task.submissionId ?? task.taskKey,
              expectedRevision: task.revision,
            })
            .then(() => this.openTasksCenter())
            .catch((err) => {
              if (!this.exiting && !this.reconnecting) {
                this.footer.setNotice(`Could not close alert: ${errorMessage(err)}`);
                this.requestRender();
              }
            });
        },
        onStopConversation: (convId) => {
          void client
            .call('conversations.cancel', { conversationId: convId })
            .then((res) => {
              if (!this.exiting && !this.reconnecting) {
                const notes: string[] = [];
                if (res && typeof res.withdrawnQueued === 'number' && res.withdrawnQueued > 0) {
                  notes.push(
                    `Withdrew ${res.withdrawnQueued} queued message${res.withdrawnQueued === 1 ? '' : 's'}.`,
                  );
                }
                if (
                  res &&
                  Array.isArray(res.detachedRunningPlans) &&
                  res.detachedRunningPlans.length > 0
                ) {
                  notes.push('Detached elevated work continues until it finishes.');
                }
                if (notes.length > 0) {
                  this.footer.setNotice(notes.join(' '));
                }
              }
              return this.openTasksCenter();
            })
            .catch((err) => {
              if (!this.exiting && !this.reconnecting) {
                this.footer.setNotice(`Could not stop conversation: ${errorMessage(err)}`);
                this.requestRender();
              }
            });
        },
        onClose: () => {
          this.closeSwitcher();
          this.requestRender();
        },
      });
      this.switcherOverlay = this.tui.showOverlay(overlay, {
        width: '85%',
        maxHeight: '70%',
      });
      this.requestRender();
    } catch (err) {
      if (cursors.length && isErrorCode(err, 'STALE_CURSOR')) {
        return this.openTasksCenter(attention);
      }
      if (!this.exiting && !this.reconnecting) {
        this.footer.setNotice(`Could not open Task Center: ${errorMessage(err)}`);
        this.requestRender();
      }
    }
  }

  private async openSwitcher(): Promise<void> {
    const client = this.client;
    if (!client || this.exiting || this.reconnecting) {
      return;
    }
    const seq = ++this.switcherOpenSeq;
    try {
      const [tasks, activeConversations, archivedConversations] = await Promise.all([
        this.fetchActiveTasks(client),
        this.fetchConversations(client, { archived: false }),
        this.capabilities.workspacePages
          ? this.fetchConversations(client, { archived: true }).catch(() => [] as ConversationSummary[])
          : Promise.resolve([] as ConversationSummary[]),
      ]);
      if (this.exiting || seq !== this.switcherOpenSeq || this.client !== client) {
        return;
      }
      const allConversations = [...activeConversations, ...archivedConversations];
      this.tasks = tasks;
      this.taskBar.setTasks(this.tasks, this.state?.summary.id);
      const makeList = (
        query: string, archived: boolean, maxVisible: number, selected?: string,
      ): SelectList => {
        const items = buildSwitcherItems(tasks, allConversations, { query, archived });
        const list = createSwitcher(
          items,
          this.theme,
          (value) => {
            this.closeSwitcher();
            if (value === 'new') {
              this.startNewConversation();
            } else {
              void this.openThread(value);
            }
          },
          () => {
            this.closeSwitcher();
            this.requestRender();
          },
          maxVisible,
        );
        if (selected !== undefined) {
          list.setSelectedIndex(items.findIndex((item) => item.value === selected));
        }
        return list;
      };
      this.closeSwitcher();
      const overlay = new SwitcherOverlay(this.theme, () => this.terminal.rows, makeList);
      this.switcherOverlay = this.tui.showOverlay(overlay, { width: '80%' });
      this.requestRender();
    } catch (err) {
      if (!this.exiting && !this.reconnecting && seq === this.switcherOpenSeq) {
        this.footer.setNotice(`Could not open switcher: ${errorMessage(err)}`);
        this.requestRender();
      }
    }
  }

  private closeSwitcher(): void {
    this.switcherOpenSeq += 1;
    if (this.skillReview) {
      void this.skillReview.discard();
      this.skillReview = undefined;
    }
    if (!this.switcherOverlay) {
      return;
    }
    const handle = this.switcherOverlay;
    this.switcherOverlay = undefined;
    handle.hide();
  }

  private syncHeader(): void {
    if (!this.state) {
      this.header.setContext(
        'new conversation',
        formatModelLabel(this.config.defaultProvider, this.config.defaultModel),
      );
      return;
    }
    const providerId = this.state.summary.providerId ?? this.config.defaultProvider;
    const modelId = this.state.summary.modelId ?? this.config.defaultModel;
    this.header.setContext(
      this.state.summary.title || '(untitled)',
      formatModelLabel(providerId, modelId),
    );
  }

  private syncView(): void {
    if (this.state) {
      this.view.sync(this.state);
      this.bindPlanViews();
    } else {
      this.view.clear();
      this.view.invalidate();
    }
    this.taskBar.setTasks(this.tasks, this.state?.summary.id);
  }

  private bindPlanViews(): void {
    if (!this.state) {
      return;
    }
    for (const plan of this.state.plans.values()) {
      const planView = this.view.getPlanView(plan.planId);
      if (!planView) {
        continue;
      }

      if (plan.status !== 'awaiting_elevation') {
        this.ownedElevationPlanIds.delete(plan.planId);
        this.handoffRequests.delete(plan.planId);
        this.deferredKeys.delete(plan.planId);
        planView.setElevationOwner(false);
        planView.setNotice(undefined);
      } else {
        planView.setElevationOwner(this.ownedElevationPlanIds.has(plan.planId));
      }

      const blockedReason = this.planReviewBlocked.get(plan.planId);
      planView.setReviewComplete(!blockedReason, blockedReason);
      planView.onToggleInspect = (inspecting) => {
        if (inspecting) {
          void this.inspectPlanForView(plan.planId);
        }
      };

      planView.onDecision = (decision) => {
        void this.handlePlanDecision(plan.planId, decision);
      };
      planView.onDefer = () => {
        const currentPlan = planView.getPlan();
        this.deferredKeys.set(
          currentPlan.planId,
          planFocusKey(currentPlan, planView.hasNotice()),
        );
        this.syncFocus();
        this.requestRender();
      };
      planView.onRetry = () => {
        void this.handlePlanRetry(plan.planId);
      };
    }
  }

  private syncFocus(): void {
    if (this.exiting || this.handoffInFlight || this.switcherOverlay) {
      return;
    }
    const focusable = this.state ? this.view.getFocusablePlan() : undefined;
    if (focusable) {
      const plan = focusable.getPlan();
      const key = planFocusKey(plan, focusable.hasNotice());
      if (this.deferredKeys.get(plan.planId) !== key) {
        this.tui.setFocus(focusable);
        return;
      }
    }

    if (this.state) {
      let newestOtherSudo: PlanCheckPayload | undefined;
      for (const plan of this.state.plans.values()) {
        if (
          plan.status === 'awaiting_elevation' &&
          plan.elevationMode === 'tty_sudo' &&
          !this.ownedElevationPlanIds.has(plan.planId)
        ) {
          if (!newestOtherSudo || plan.createdAt >= newestOtherSudo.createdAt) {
            newestOtherSudo = plan;
          }
        }
      }
      if (newestOtherSudo) {
        const planView = this.view.getPlanView(newestOtherSudo.planId);
        if (planView) {
          const key = planFocusKey(newestOtherSudo, planView.hasNotice());
          if (this.deferredKeys.get(newestOtherSudo.planId) !== key) {
            this.tui.setFocus(planView);
            return;
          }
        }
      }
    }

    this.tui.setFocus(this.editor);
  }

  private async inspectPlanForView(planId: string): Promise<void> {
    const client = this.client;
    const convId = this.state?.summary.id;
    const rev = this.planRevisions.get(planId);
    if (!client || !convId || !rev || !this.capabilities.historyPages || this.exiting) {
      return;
    }
    try {
      const fullPlan = await inspectPlan(client, convId, planId, rev);
      if (
        this.exiting ||
        this.client !== client ||
        this.state?.summary.id !== convId ||
        this.planRevisions.get(planId) !== rev
      ) {
        return;
      }
      this.reviewedPlanRevisions.set(planId, rev);
      this.planReviewBlocked.delete(planId);
      if (this.state && this.state.summary.id === fullPlan.conversationId) {
        const plans = new Map(this.state.plans);
        plans.set(fullPlan.planId, fullPlan);
        this.state = { ...this.state, plans };
      }
      const planView = this.view.getPlanView(planId);
      if (planView) {
        planView.setPlan(fullPlan);
        planView.setReviewComplete(true);
        planView.setNotice(undefined);
      }
      this.requestRender();
    } catch (err) {
      if (
        this.exiting ||
        this.client !== client ||
        this.state?.summary.id !== convId ||
        this.planRevisions.get(planId) !== rev
      ) {
        return;
      }
      const reason = errorMessage(err);
      this.planReviewBlocked.set(planId, reason);
      const planView = this.view.getPlanView(planId);
      planView?.setReviewComplete(false, reason);
      this.requestRender();
    }
  }

  private async handlePlanDecision(
    planId: string,
    decision: 'proceed' | 'skip',
  ): Promise<void> {
    const client = this.client;
    const plan = this.state?.plans.get(planId);
    if (!client || !plan || this.exiting || this.reconnecting) {
      return;
    }
    if (decision === 'proceed' && this.planReviewBlocked.has(planId)) {
      const planView = this.view.getPlanView(planId);
      planView?.setNotice(
        this.planReviewBlocked.get(planId) ??
          'Complete review of all plan steps before proceeding',
      );
      this.requestRender();
      return;
    }

    const expectedRevision = this.planRevisions.get(planId);
    try {
      const updated = await client.call(
        'plans.decide',
        decision === 'proceed' && plan.requiresRoot
          ? {
              planId,
              decision: 'proceed',
              elevationMode: 'tty_sudo',
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            }
          : {
              planId,
              decision,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            },
      );

      if (this.exiting) {
        return;
      }

      const sameConversation =
        this.state !== undefined && this.state.summary.id === updated.conversationId;
      if (sameConversation && this.state) {
        const plans = new Map(this.state.plans);
        plans.set(updated.planId, updated);
        this.state = { ...this.state, plans };
      }

      if (decision === 'skip') {
        this.ownedElevationPlanIds.delete(planId);
        this.handoffRequests.delete(planId);
        this.deferredKeys.delete(planId);
        if (sameConversation) {
          this.view.getPlanView(planId)?.setNotice(undefined);
          this.syncView();
          this.syncFocus();
          this.requestRender();
        }
        return;
      }

      // Only the client whose own plans.decide returned the handoff runs sudo.
      const request = handoffFromPlan(updated);
      if (!request) {
        if (sameConversation) {
          this.deferredKeys.delete(planId);
          this.syncView();
          this.syncFocus();
          this.requestRender();
        }
        return;
      }

      this.ownedElevationPlanIds.add(planId);
      this.handoffRequests.set(planId, request);
      if (sameConversation) {
        this.deferredKeys.delete(planId);
        this.syncView();
        const planView = this.view.getPlanView(planId);
        planView?.setElevationOwner(true);
        planView?.setNotice(undefined);
      }
      if (this.exiting) {
        return;
      }
      await this.runHandoff(planId, request);
    } catch (err) {
      if (!this.exiting && !this.reconnecting) {
        if (
          isErrorCode(err, 'PLAN_ALREADY_SETTLED') ||
          isErrorCode(err, 'REVISION_CONFLICT') ||
          isErrorCode(err, 'PLAN_REVIEW_REQUIRED')
        ) {
          this.footer.setNotice(
            isErrorCode(err, 'PLAN_REVIEW_REQUIRED')
              ? 'Full plan inspection required before proceeding; refreshing plan.'
              : 'Plan was already decided or updated elsewhere; refreshed conversation.',
          );
          void this.openThread(plan.conversationId);
          void this.refreshTasks();
          this.requestRender();
          return;
        }
        const planView = this.view.getPlanView(planId);
        if (planView) {
          planView.setNotice(`Plan decision failed: ${errorMessage(err)}`);
        } else {
          this.footer.setNotice(`Plan decision failed: ${errorMessage(err)}`);
        }
        this.syncFocus();
        this.requestRender();
      }
    }
  }

  private async handlePlanRetry(planId: string): Promise<void> {
    const planView = this.view.getPlanView(planId);
    const plan = this.state?.plans.get(planId) ?? planView?.getPlan();
    if (!plan || this.exiting || this.handoffInFlight) {
      return;
    }

    const request = this.ownedElevationPlanIds.has(planId)
      ? (this.handoffRequests.get(planId) ?? handoffFromPlan(plan))
      : handoffFromPlan(plan);
    if (!request) {
      if (planView) {
        planView.setNotice('Cannot run sudo handoff: missing handoff artifacts.');
        this.deferredKeys.set(planId, planFocusKey(planView.getPlan(), true));
      }
      this.syncFocus();
      this.requestRender();
      return;
    }

    this.ownedElevationPlanIds.add(planId);
    this.handoffRequests.set(planId, request);
    this.deferredKeys.delete(planId);
    planView?.setElevationOwner(true);
    planView?.setNotice(undefined);
    await this.runHandoff(planId, request);
  }

  private async runHandoff(planId: string, request: HandoffRequest): Promise<void> {
    if (this.handoffInFlight || this.exiting) {
      return;
    }
    this.handoffInFlight = true;

    let result: HandoffResult;
    try {
      await this.terminal.drainInput(200, 50);
      if (this.exiting) {
        return;
      }
      this.tui.stop();
      this.terminal.write(`${SUDO_NOTICE}\n`);
      result = await this.options.handoff(request);
    } catch (err) {
      result = {
        status: 'unavailable',
        reason: errorMessage(err),
      };
    } finally {
      this.handoffInFlight = false;
      if (!this.exiting && this.tuiStarted) {
        this.tui.start();
        this.tui.requestRender(true);
      }
    }

    if (this.exiting) {
      return;
    }

    const planView = this.view.getPlanView(planId);
    if (result.status === 'started') {
      this.deferredKeys.delete(planId);
      planView?.setNotice(undefined);
      const client = this.client;
      if (client && !this.reconnecting) {
        try {
          await client.call(
            'plans.notifyElevationStarted',
            result.pid !== undefined ? { planId, pid: result.pid } : { planId },
          );
        } catch (err) {
          this.footer.setNotice(
            `Could not notify daemon that sudo started: ${errorMessage(err)}`,
          );
        }
      }
      this.syncFocus();
      this.requestRender();
      return;
    }

    if (result.status === 'auth_failed') {
      if (planView) {
        planView.setElevationOwner(true);
        planView.setNotice(AUTH_FAILED_NOTICE);
      }
      this.deferredKeys.delete(planId);
      this.syncFocus();
      this.requestRender();
      return;
    }

    if (planView) {
      planView.setElevationOwner(true);
      planView.setNotice(`Cannot run sudo handoff: ${result.reason}`);
      this.deferredKeys.set(planId, planFocusKey(planView.getPlan(), true));
    } else {
      this.footer.setNotice(`Cannot run sudo handoff: ${result.reason}`);
    }
    this.syncFocus();
    this.requestRender();
  }

  private handleDisconnect(closedClient: DaemonClient): void {
    if (this.client !== closedClient || this.exiting || this.reconnecting) {
      return;
    }
    if (this.taskRefreshTimer !== undefined) {
      clearTimeout(this.taskRefreshTimer);
      this.taskRefreshTimer = undefined;
    }
    this.clearCancelConfirm();
    if (this.skillReview) this.closeSwitcher();
    this.detachClient();
    this.reconnecting = true;
    this.footer.setNotice(RECONNECT_NOTICE);
    this.requestRender();
    void this.reconnectLoop();
  }

  private waitForReconnectDelay(ms: number): Promise<void> {
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        resolve();
      }, ms);
    });
  }

  private async reconnectLoop(): Promise<void> {
    const deadline = Date.now() + this.reconnectTimeoutMs;
    const targetConversationId = this.state?.summary.id;

    while (!this.exiting) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.exit(ExitCode.DaemonUnavailable);
        return;
      }

      await this.waitForReconnectDelay(Math.min(this.reconnectIntervalMs, remaining));
      if (this.exiting) {
        return;
      }

      let candidate: DaemonClient | undefined;
      try {
        candidate = await this.options.connect();
        if (this.exiting) {
          candidate.close();
          return;
        }

        this.attachClient(candidate);
        this.loadingConversation = true;
        this.bufferedEvents.length = 0;
        this.bufferOverflowed = false;

        await candidate.call('events.subscribe', undefined);
        this.capabilities = await detectCliCapabilities(candidate);
        const tasks = await this.fetchActiveTasks(candidate);

        if (targetConversationId) {
          try {
            await this.fetchAndApplyThread(
              candidate,
              targetConversationId,
              this.state?.firstVisibleMessageId,
              this.loadToken,
            );
          } catch (err) {
            if (err instanceof DaemonRpcError) {
              this.state = undefined;
            } else {
              throw err;
            }
          }
        }

        if (this.exiting) {
          return;
        }

        this.tasks = tasks;
        this.loadingConversation = false;
        this.reconnecting = false;
        this.footer.setNotice(undefined);
        if (targetConversationId && this.capabilities.raw.includes('submissions.idempotent')) {
          const result = await this.draftController.reconcilePendingSend(targetConversationId);
          if (result.state === 'unknown') {
            this.footer.setNotice('Send outcome unknown. Inspect the chat, then Ctrl+G to allow a new send.');
          }
          if (!this.exiting && this.state?.summary.id === targetConversationId) {
            const reconciledText = this.draftController.getText(targetConversationId);
            if (this.editor.getText() !== reconciledText) {
              this.editor.setText(reconciledText);
            }
          }
        }
        if (!this.exiting) {
          await this.draftController.flushAll();
        }
        this.replayBufferedEvents();
        this.syncHeader();
        this.syncView();
        this.syncFocus();
        this.requestRender();
        return;
      } catch {
        this.loadingConversation = false;
        this.bufferedEvents.length = 0;
        if (candidate && this.client === candidate) {
          this.detachClient();
        }
        candidate?.close();
        if (Date.now() >= deadline) {
          this.exit(ExitCode.DaemonUnavailable);
          return;
        }
      }
    }
  }

  private hasActiveTasks(): boolean {
    if (this.state?.running) {
      return true;
    }
    return this.tasks.some(
      (task) =>
        task.status === 'running' ||
        task.status === 'awaiting_plan' ||
        task.status === 'awaiting_elevation',
    );
  }

  private requestRender(): void {
    if (!this.exiting && !this.handoffInFlight && this.tuiStarted) {
      this.tui.requestRender();
    }
  }

  private exit(code: number): void {
    if (this.exiting) {
      return;
    }
    const shouldFlush =
      !this.reconnecting && Boolean(this.client) && this.draftController.hasDirtyDrafts();
    const finishExit = (): void => {
      this.exiting = true;
      this.draftController.clearAll();

      if (this.taskRefreshTimer !== undefined) {
        clearTimeout(this.taskRefreshTimer);
        this.taskRefreshTimer = undefined;
      }
      if (this.reconnectTimer !== undefined) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      if (this.cancelConfirmTimer !== undefined) {
        clearTimeout(this.cancelConfirmTimer);
        this.cancelConfirmTimer = undefined;
      }

      this.closeSwitcher();
      this.removeInputListener?.();
      this.removeInputListener = undefined;

      const client = this.client;
      this.detachClient();
      client?.close();

      if (this.tuiStarted) {
        this.tui.stop();
      }

      if (code === ExitCode.Ok && this.hasActiveTasks()) {
        this.terminal.write(`${BACKGROUND_TASKS_EXIT_NOTICE}\n`);
      }

      this.resolveRun?.(code);
    };

    if (shouldFlush) {
      const flushPromise = this.draftController.flushAll().catch(() => undefined);
      let settled = false;
      const doneOnce = (): void => {
        if (settled) return;
        settled = true;
        finishExit();
      };
      const timer = setTimeout(doneOnce, 250);
      void flushPromise.finally(() => {
        clearTimeout(timer);
        doneOnce();
      });
      return;
    }

    finishExit();
  }
}

export async function runTui(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'tui' | 'attach' }>,
): Promise<number> {
  if (
    cmd.kind === 'attach' &&
    (!isTtyStream(ctx.stdin) || !isTtyStream(ctx.stdout))
  ) {
    ctx.stderr.write(
      `attach needs a terminal; try: tilde logs ${cmd.conversationId} --follow\n`,
    );
    return ExitCode.Usage;
  }

  const colorMode = shouldUseColor(ctx.stdout, ctx.env)
    ? getTerminalColorMode()
    : 'none';
  const theme = createTuiTheme(detectThemeName(ctx.env), colorMode);
  const terminal = new ProcessTerminal();

  const app = new TildeTuiApp({
    connect: () => ctx.connect({ autostart: true }),
    terminal,
    theme,
    initialConversationId: cmd.conversationId,
    newConversation: cmd.kind === 'tui' ? cmd.newConversation : false,
    handoff: (request) =>
      runSudoHandoff(request, {
        runsDir: ctx.paths.runsDir,
        env: ctx.env,
        hasTty: true,
      }),
    onNeedsSetup: async () => {
      const code = await runSetup(ctx, { kind: 'setup', apiKeyFromStdin: false });
      return code === ExitCode.Ok;
    },
  });

  return await app.run();
}
