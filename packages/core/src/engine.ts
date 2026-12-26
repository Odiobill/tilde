import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  AnyModel,
  Api,
  AssistantMessage,
  Models,
  ModelType,
  ModelTypeMap,
  Provider,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { contentText, createModels } from '@earendil-works/pi-ai';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import {
  AgentDoc,
  AssistantEntry,
  createRegistry,
  defineDoc,
  defineExtension,
  Harness,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
  UserEntry,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type Observation,
  type Storage,
  type Submission,
  type SubmissionId,
  type TaskId,
} from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import {
  collectMachineProfile,
  createLinuxCodemodeTools,
  ElevationBroker,
  PlanAlreadySettledError,
  PlanNotFoundError,
  PlanStore,
  type MemoryStore,
} from '@tilde/linux';
import {
  ensurePrivateDir,
  type ActivityItem,
  type ContentReadParams,
  type ContentReadResult,
  type ContextUpdateParams,
  type ContextView,
  type ConversationCancelResult,
  type ConversationMessage,
  type ConversationRow,
  type ConversationStatus,
  type ConversationSummary,
  type ConversationUpdateParams,
  type ConversationsPageParams,
  type DaemonEvent,
  type Draft,
  type DraftDiscardParams,
  type DraftGetResult,
  type DraftSaveParams,
  type ElevationMode,
  type ExportsPageParams,
  type ExportsPageResult,
  type MachineProfile,
  type MessageRow,
  type MessagesPageParams,
  type ModelFavorite,
  type ModelFavoriteParams,
  type ModelProfile,
  type ModelProfileSaveParams,
  type ModelSwitchDisclosureCategory,
  type ModelSwitchPreviewParams,
  type PlanCheckPayload,
  type PlanDecision,
  type PlanRow,
  type PlansPageParams,
  type RuntimePaths,
  type Schedule,
  type ScheduleView,
  type SchedulesArmParams,
  type SchedulesListResult,
  type SchedulesPauseParams,
  type SchedulesPrepareParams,
  type SchedulesPrepareResult,
  type SchedulesProposeParams,
  type SchedulesRemoveParams,
  type SchedulesRemoveResult,
  type SchedulesShowResult,
  type SchedulesTriggerResult,
  type SkillBundle,
  type SkillDraft,
  type SkillOffer,
  type SkillRef,
  type SkillView,
  type SkillsAddRootResult,
  type SkillsConfirmSuccessParams,
  type SkillsDiscardResult,
  type SkillsDismissResult,
  type SkillsDraftParams,
  type SkillsListParams,
  type SkillsListResult,
  type SkillsOffersResult,
  type SkillsPreviewSaveParams,
  type SkillsPreviewSaveResult,
  type SkillsSaveParams,
  type SkillsSetEnabledParams,
  type SkillsSetSuggestionsResult,
  type SkillsShowResult,
  type SkillsValidateResult,
  type Stamp,
  type TaskAcknowledgeParams,
  type TaskRow,
  type TaskSummary,
  type TasksPageParams,
  type Window,
  type WorkspaceStatusInfo,
} from '@tilde/protocol';
import type { AuthManager } from './auth.js';
import type { ConfigStore } from './config.js';
import {
  createOpaqueTokenCodec,
  InvalidContentRefError,
  readUtf8Chunk,
  truncateUtf8Preview,
  verifyContentRefToken,
} from './content.js';
import { createExportPager, computeExportRevision } from './export.js';
import {
  computeEntryRevision,
  computePlanRevision,
  extractEntryTextForRef,
  INLINE_PREVIEW_BYTES,
  INLINE_TEXT_MAX_BYTES,
  pageConversationMessages,
  pageConversationPlans,
  readEntryRangeIncremental,
  readSingleEntry,
  type HistoryHelpers,
} from './history.js';
import {
  ClientUpgradeRequiredError,
  createContextStore,
  type ContextStore,
} from './context.js';
import {
  ConfirmationRequiredError,
  destinationsEqual,
  resolveDestination,
  SwitchBlockedError,
} from './destination.js';
import {
  createMemoryJournal,
  type MemoryJournal,
} from './memory-history.js';
import {
  createModelProfileStore,
  InvalidModelProfileError,
  type ModelProfileStore,
} from './model-profiles.js';
import {
  createDraftStore,
  type DraftStore,
} from './drafts.js';
import {
  ConversationArchivedError,
  ConversationHasOpenWorkError,
  createPreferencesStore,
  initialPreferenceRevision,
  RevisionConflictError,
  validateAndTrimTitle,
  type PreferencesStore,
} from './preferences.js';
import {
  createWorkspaceProjector,
  type BackfillOptions,
  type WorkspaceProjector,
} from './projections.js';
import {
  computeRequestFingerprint,
  ContextRevisionConflictError,
  createSubmissionCoordinator,
  RequestConflictError,
  type SubmissionCoordinator,
  type SubmissionLookupResult,
} from './submissions.js';
import {
  createTaskAcknowledgementStore,
  deriveTask,
  TaskNotFoundError,
  type TaskAcknowledgementStore,
} from './task-evidence.js';
import {
  formatLocalDateTime,
  nextExpected,
  resolveHostTimeZone,
} from './occurrences.js';
import {
  createReportRunner,
  type ReportRunner,
} from './report-runner.js';
import {
  createScheduleStore,
  type ScheduleStore,
} from './schedules.js';
import {
  createSkillContext,
  type SkillContext,
} from './skill-context.js';
import {
  createSkillDraftCoordinator,
  type SkillDraftCoordinator,
} from './skill-draft.js';
import {
  createSkillProposalStore,
  type SkillProposalStore,
} from './skill-proposals.js';
import {
  createSkillRegistry,
  SkillApprovalError,
  type SkillRegistry,
} from './skill-registry.js';
import {
  createTildeToolsExtension,
  PLAN_DECISION_SIGNAL,
  type PlanSignalPayload,
} from './tools.js';
import { openWorkspace, type WorkspaceStore } from './workspace.js';

const SCAN_PAGE_SIZE = 256;
const MAX_PREVIEW_CHARS = 120;
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const CODEMODE_INLINE_BUDGET = 2000;

type TildeMetaState = {
  title: string;
  createdAt: string;
  updatedAt: string;
  lastMessagePreview?: string;
};

const TildeMetaDoc = defineDoc<TildeMetaState>({
  kind: 'tilde.meta',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => {
    const now = new Date().toISOString();
    return {
      title: 'New conversation',
      createdAt: now,
      updatedAt: now,
    };
  },
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32,
});

export interface CreateTildeEngineOptions {
  paths: RuntimePaths;
  config: ConfigStore;
  auth: AuthManager;
  memory: MemoryStore;
  memoryJournal?: MemoryJournal;
  storage?: Storage;
  workspace?: WorkspaceStore;
  /** Verified installation identity for a workspace that has no scheduler ID yet. */
  installationId?: string;
  legacyPreflightVerified?: boolean;
  modelsFactory?: (providerId: string) => Promise<Models>;
  profile?: MachineProfile;
  pkexecBin?: string;
  /** Optional schedule store overrides (e.g., host zone or dispatch gate in tests). */
  scheduleDispatchEnabled?: boolean;
  scheduleHostZone?: () => string;
  scheduleReadCrontab?: () => Promise<string>;
  scheduleNow?: () => Date;
  /** Test-only injection hook invoked after reserving a requestId and before Pi commit. */
  onAfterReserveBeforeSubmit?: () => void;
  /** Test-only injection hook invoked after Pi commits a submission and before workspace ack. */
  onAfterSubmitBeforeAck?: () => void;
  /** Test-only injection hook invoked after persisting rename intent and before Pi meta commit. */
  onAfterRenameIntentBeforeMetaCommit?: () => void;
}

export interface ModelSwitchPreviewData {
  from: { providerId: string; modelId: string; endpointId: string };
  to: { providerId: string; modelId: string; endpointId: string };
  categories: ModelSwitchDisclosureCategory[];
  historyRevision: string;
  messageCount: number;
  memoryEnabled: boolean;
  skillsEnabled: boolean;
  priorRoutingUnknown?: boolean;
}

export interface CommitModelSwitchInput {
  conversationId: string;
  expectedRevision: string;
  historyRevision: string;
  to: { providerId: string; modelId: string; endpointId: string };
}

export interface SendInput {
  conversationId: string;
  content: string;
  providerId?: string;
  modelId?: string;
  requestId?: string;
  contextRevision?: string;
  draftRevision?: string;
  skill?: SkillRef;
}

export interface TildeEngine {
  readonly epoch: string;
  start(): Promise<void>;
  close(): Promise<void>;
  getWorkspaceStatus(): WorkspaceStatusInfo;
  getMemoryJournal(): MemoryJournal;
  invalidateModelCache(providerId?: string): void;
  getContext(conversationId: string): Promise<ContextView>;
  updateContext(params: ContextUpdateParams): Promise<ContextView>;
  previewModelSwitch(params: ModelSwitchPreviewParams): Promise<ModelSwitchPreviewData>;
  commitModelSwitch(input: CommitModelSwitchInput): Promise<ContextView>;
  admitSend(input: SendInput): Promise<{ submissionId: string }>;
  assertDispatchContext(
    conversationId: string,
    expectedRevision: string,
    submissionId?: string,
  ): Promise<void>;
  getProfile(refresh?: boolean): Promise<MachineProfile>;
  listConversations(): Promise<ConversationSummary[]>;
  createConversation(options?: {
    title?: string;
    providerId?: string;
    modelId?: string;
    profileId?: string;
  }): Promise<ConversationSummary>;
  listModelProfiles(): Promise<ModelProfile[]>;
  saveModelProfile(params: ModelProfileSaveParams): Promise<ModelProfile>;
  listModelFavorites(): Promise<ModelFavorite[]>;
  setModelFavorite(params: ModelFavoriteParams): Promise<{ ok: true }>;
  getConversation(conversationId: string): Promise<{
    summary: ConversationSummary;
    messages: ConversationMessage[];
    pendingPlans: PlanCheckPayload[];
  }>;
  pageMessages(
    params: MessagesPageParams,
    options?: { envelopeBudgetBytes?: number; stamp?: Stamp },
  ): Promise<Window<MessageRow>>;
  pagePlans(
    params: PlansPageParams,
    options?: { envelopeBudgetBytes?: number; stamp?: Stamp },
  ): Promise<Window<PlanRow>>;
  pageConversations(
    params?: ConversationsPageParams,
    options?: { envelopeBudgetBytes?: number; stamp?: Stamp },
  ): Promise<Window<ConversationRow>>;
  updateConversation(params: ConversationUpdateParams): Promise<ConversationRow>;
  getDraft(conversationId: string): Promise<DraftGetResult>;
  saveDraft(params: DraftSaveParams): Promise<Draft>;
  discardDraft(params: DraftDiscardParams): Promise<{ ok: true }>;
  acknowledgeDraft(conversationId: string, submittedRevision: string): boolean;
  pageTasks(
    params?: TasksPageParams,
    options?: { envelopeBudgetBytes?: number; stamp?: Stamp },
  ): Promise<Window<TaskRow>>;
  rebuildProjections(options?: BackfillOptions): Promise<{ processed: number }>;
  resumeProjections(options?: BackfillOptions): Promise<{ processed: number }>;
  readContent(params: ContentReadParams): Promise<ContentReadResult>;
  exportConversationPage(
    params: ExportsPageParams,
    options?: { maxChunkBytes?: number },
  ): Promise<ExportsPageResult>;
  /**
   * @deprecated Legacy ungated send helper retained only for internal unit tests.
   * Use `admitSend()` with a reviewed `contextRevision` and `requestId`.
   */
  sendMessage(
    conversationId: string,
    content: string,
    options?: {
      providerId?: string;
      modelId?: string;
      requestId?: string;
      contextRevision?: string;
      draftRevision?: string;
    },
  ): Promise<{ submissionId: string }>;
  lookupSubmission(conversationId: string, requestId: string): Promise<SubmissionLookupResult>;
  cancelRun(conversationId: string): Promise<ConversationCancelResult>;
  acknowledgeTask(params: TaskAcknowledgeParams): Promise<TaskRow>;
  decidePlan(
    planId: string,
    decision: PlanDecision,
    options?: { elevationMode?: ElevationMode; expectedRevision?: string },
  ): Promise<PlanCheckPayload>;
  notifyClientElevationStarted(planId: string, pid?: number): Promise<void>;
  listPlans(conversationId?: string): Promise<PlanCheckPayload[]>;
  listActiveTasks(): Promise<TaskSummary[]>;
  listSkills(params?: SkillsListParams): Promise<SkillsListResult>;
  showSkill(id: string): Promise<SkillsShowResult>;
  validateSkills(id?: string): Promise<SkillsValidateResult>;
  setSkillEnabled(params: SkillsSetEnabledParams): Promise<SkillView>;
  addSkillRoot(rootPath: string): Promise<SkillsAddRootResult>;
  requireApprovedSkill(ref: SkillRef): Promise<SkillBundle>;
  listSkillOffers(): Promise<SkillsOffersResult>;
  dismissSkillOffer(submissionId: string): Promise<SkillsDismissResult>;
  setSkillSuggestionsEnabled(enabled: boolean): Promise<SkillsSetSuggestionsResult>;
  draftSkill(connectionId: string, params: SkillsDraftParams): Promise<SkillDraft>;
  previewSkillSave(
    connectionId: string,
    params: SkillsPreviewSaveParams,
  ): Promise<SkillsPreviewSaveResult>;
  saveSkill(connectionId: string, params: SkillsSaveParams): Promise<SkillView>;
  discardSkillDraft(connectionId: string, reviewId: string): SkillsDiscardResult;
  confirmSkillSuccess(params: SkillsConfirmSuccessParams): Promise<SkillOffer>;
  disposeSkillDraftConnection(connectionId: string): void;
  getSkillRegistry(): SkillRegistry;
  getSkillContext(): SkillContext;
  getSkillProposalStore(): SkillProposalStore;
  proposeSchedule(params: SchedulesProposeParams): Promise<Schedule>;
  prepareSchedule(params: SchedulesPrepareParams): Promise<SchedulesPrepareResult>;
  armSchedule(params: SchedulesArmParams): Promise<Schedule>;
  listSchedules(): SchedulesListResult;
  showSchedule(id: string): SchedulesShowResult;
  pauseSchedule(params: SchedulesPauseParams): Schedule;
  removeSchedule(params: SchedulesRemoveParams): SchedulesRemoveResult;
  triggerSchedule(bindingId: string): Promise<SchedulesTriggerResult>;
  getScheduleStore(): ScheduleStore;
  getReportRunner(): ReportRunner;
  subscribe(listener: (event: DaemonEvent) => void): () => void;
}

export class ConversationNotFoundError extends Error {
  readonly code = 'CONVERSATION_NOT_FOUND';

  constructor(conversationId: string) {
    super(`CONVERSATION_NOT_FOUND: conversation "${conversationId}" does not exist`);
    this.name = 'ConversationNotFoundError';
  }
}

export class ElevationAlreadyStartedError extends Error {
  readonly code = 'ELEVATION_ALREADY_STARTED';

  constructor(planId: string) {
    super(`ELEVATION_ALREADY_STARTED: plan "${planId}" has already started elevated execution`);
    this.name = 'ElevationAlreadyStartedError';
  }
}

export class PlanReviewRequiredError extends Error {
  readonly code = 'PLAN_REVIEW_REQUIRED';
  readonly currentRevision: string;

  constructor(planId: string, currentRevision: string) {
    super(
      `PLAN_REVIEW_REQUIRED: plan "${planId}" contains oversized steps and requires complete frozen review with expectedRevision`,
    );
    this.name = 'PlanReviewRequiredError';
    this.currentRevision = currentRevision;
  }
}

function stepFieldExceedsInline(text: string): boolean {
  return (
    Buffer.byteLength(text, 'utf8') > INLINE_TEXT_MAX_BYTES ||
    Buffer.byteLength(JSON.stringify(text), 'utf8') > INLINE_TEXT_MAX_BYTES * 2
  );
}

function hasOversizedPlanStep(plan: PlanCheckPayload): boolean {
  for (const step of plan.steps) {
    if (step.kind === 'shell' && stepFieldExceedsInline(step.command)) return true;
    if (step.kind === 'write_file' && stepFieldExceedsInline(step.content)) return true;
    if (
      step.kind === 'edit_file' &&
      (stepFieldExceedsInline(step.oldText) || stepFieldExceedsInline(step.newText))
    ) {
      return true;
    }
  }
  // Multi-step plans whose serialized steps exceed the inline ceiling or page envelope
  // are compacted/sliced in plans.page and also require complete frozen review.
  if (plan.steps.length > 1 && Buffer.byteLength(JSON.stringify(plan.steps), 'utf8') > INLINE_TEXT_MAX_BYTES) {
    return true;
  }
  return false;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function throwSkipConflictError(
  planId: string,
  latestStatus: PlanCheckPayload['status'] | undefined,
  settledErr?: PlanAlreadySettledError,
): never {
  if (latestStatus === 'skipped' || latestStatus === 'interrupted') {
    throw (
      settledErr ??
      new PlanAlreadySettledError(planId, latestStatus, ['pending', 'awaiting_elevation'])
    );
  }
  throw new ElevationAlreadyStartedError(planId);
}

function nowIso(): string {
  return new Date().toISOString();
}

function toIso(timestamp?: number): string {
  return timestamp !== undefined && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : nowIso();
}

function truncatePreview(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxChars - 3)}...`;
}

function parseConversationId(conversationId: string): ConversationId | undefined {
  if (!/^[1-9][0-9]*$/.test(conversationId)) {
    return undefined;
  }
  const num = Number(conversationId);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return undefined;
  }
  return num as unknown as ConversationId;
}

function classifyToolKind(toolName: string): ActivityItem['kind'] {
  if (toolName === 'shell_run') return 'shell';
  if (
    toolName === 'file_read' ||
    toolName === 'file_write' ||
    toolName === 'file_edit' ||
    toolName === 'dir_list'
  ) {
    return 'file';
  }
  if (toolName === 'codemode') return 'codemode';
  if (toolName === 'propose_plan') return 'plan';
  return 'tool';
}

function formatActivityTitle(toolName: string, args: Record<string, unknown> | undefined): string {
  if (!args) return toolName;
  if (toolName === 'shell_run' && typeof args.command === 'string') {
    return truncatePreview(args.command, 80);
  }
  if (
    (toolName === 'file_read' ||
      toolName === 'file_write' ||
      toolName === 'file_edit' ||
      toolName === 'dir_list') &&
    typeof args.path === 'string'
  ) {
    return `${toolName}: ${args.path}`;
  }
  if (toolName === 'propose_plan' && typeof args.summary === 'string') {
    return truncatePreview(args.summary, 80);
  }
  if (toolName === 'codemode') {
    return 'CodeMode script';
  }
  return toolName;
}

function extractTextFromUserContent(content: UserMessage['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function extractTextFromAssistantContent(content: AssistantMessage['content']): string {
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function extractTextFromToolResultContent(content: ToolResultMessage['content']): string {
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function stripHarnessFooter(text: string): string {
  return text.replace(/\n?<harness>[\s\S]*?<\/harness>\s*$/, '').trimEnd();
}

function extractExitCode(details: unknown): number | null | undefined {
  if (typeof details !== 'object' || details === null || !('exitCode' in details)) {
    return undefined;
  }
  const value = (details as { exitCode?: unknown }).exitCode;
  if (value === null || (typeof value === 'number' && Number.isInteger(value))) {
    return value;
  }
  return undefined;
}

function extractPlanId(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || !('planId' in details)) {
    return undefined;
  }
  const value = (details as { planId?: unknown }).planId;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isTerminalPlanStatus(status: PlanCheckPayload['status']): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'skipped' ||
    status === 'interrupted'
  );
}

function toSignalPayload(plan: PlanCheckPayload): PlanSignalPayload {
  return {
    planId: plan.planId,
    status: plan.status,
    ...(plan.decision !== undefined ? { decision: plan.decision } : {}),
    ...(plan.exitCode !== undefined ? { exitCode: plan.exitCode } : {}),
    ...(plan.outputTail !== undefined ? { outputTail: plan.outputTail } : {}),
    ...(plan.error !== undefined ? { error: plan.error } : {}),
  };
}

function createRoutingModels(cache: Map<string, Models>): Models {
  const fallback = createModels();

  const resolveForProvider = (providerId?: string): Models => {
    if (providerId) {
      const hit = cache.get(providerId);
      if (hit) return hit;
    }
    return fallback;
  };

  const uniqueInstances = (): Models[] => {
    const seen = new Set<Models>();
    for (const m of cache.values()) {
      seen.add(m);
    }
    return Array.from(seen);
  };

  return {
    getProviders(): readonly Provider[] {
      const map = new Map<string, Provider>();
      for (const m of uniqueInstances()) {
        for (const p of m.getProviders()) {
          map.set(p.id, p);
        }
      }
      return Array.from(map.values());
    },
    getProvider(id: string): Provider | undefined {
      return cache.get(id)?.getProvider(id) ?? fallback.getProvider(id);
    },
    getModels(provider?: string): readonly ReturnType<Models['getModels']>[number][] {
      if (provider !== undefined) {
        return resolveForProvider(provider).getModels(provider);
      }
      return uniqueInstances().flatMap((m) => m.getModels());
    },
    getModel(provider: string, id: string) {
      return resolveForProvider(provider).getModel(provider, id);
    },
    getModelsOfType<TType extends ModelType>(
      type: TType,
      provider?: string,
    ): readonly ModelTypeMap[TType][] {
      if (provider !== undefined) {
        return resolveForProvider(provider).getModelsOfType(type, provider);
      }
      return uniqueInstances().flatMap((m) => m.getModelsOfType(type));
    },
    getModelOfType<TType extends ModelType>(
      type: TType,
      provider: string,
      id: string,
    ): ModelTypeMap[TType] | undefined {
      return resolveForProvider(provider).getModelOfType(type, provider, id);
    },
    getAllModels(provider?: string): readonly AnyModel[] {
      if (provider !== undefined) {
        return resolveForProvider(provider).getAllModels(provider);
      }
      return uniqueInstances().flatMap((m) => m.getAllModels());
    },
    async refresh(options) {
      const results = await Promise.all(uniqueInstances().map((m) => m.refresh(options)));
      const mergedErrors = new Map<string, Error>();
      let aborted = false;
      for (const res of results) {
        if (res.aborted) aborted = true;
        for (const [k, v] of res.errors) mergedErrors.set(k, v);
      }
      return { aborted, errors: mergedErrors };
    },
    checkAuth(providerId, options) {
      return resolveForProvider(providerId).checkAuth(providerId, options);
    },
    async getAvailable(providerId, options) {
      if (providerId !== undefined) {
        return resolveForProvider(providerId).getAvailable(providerId, options);
      }
      const lists = await Promise.all(uniqueInstances().map((m) => m.getAvailable(undefined, options)));
      return lists.flat();
    },
    async getAvailableOfType<TType extends ModelType>(
      type: TType,
      providerId?: string,
      options?: Parameters<Models['getAvailableOfType']>[2],
    ): Promise<readonly ModelTypeMap[TType][]> {
      if (providerId !== undefined) {
        return resolveForProvider(providerId).getAvailableOfType(type, providerId, options);
      }
      const lists = await Promise.all(
        uniqueInstances().map((m) => m.getAvailableOfType(type, undefined, options)),
      );
      return lists.flat();
    },
    async getAllAvailable(providerId, options) {
      if (providerId !== undefined) {
        return resolveForProvider(providerId).getAllAvailable(providerId, options);
      }
      const lists = await Promise.all(
        uniqueInstances().map((m) => m.getAllAvailable(undefined, options)),
      );
      return lists.flat();
    },
    getAuth(target: string | AnyModel, overrides?: Parameters<Models['getAuth']>[1]) {
      const providerId = typeof target === 'string' ? target : target.provider;
      const targetModels = resolveForProvider(providerId);
      return typeof target === 'string'
        ? targetModels.getAuth(target, overrides)
        : targetModels.getAuth(target, overrides);
    },
    login(providerId, type, interaction, options) {
      return resolveForProvider(providerId).login(providerId, type, interaction, options);
    },
    logout(providerId, options) {
      return resolveForProvider(providerId).logout(providerId, options);
    },
    stream: ((model, context, options) => {
      return resolveForProvider(model.provider).stream(model, context, options);
    }) as Models['stream'],
    complete: ((model, context, options) => {
      return resolveForProvider(model.provider).complete(model, context, options);
    }) as Models['complete'],
    streamSimple(model, context, options) {
      return resolveForProvider(model.provider).streamSimple(model, context, options);
    },
    completeSimple(model, context, options) {
      return resolveForProvider(model.provider).completeSimple(model, context, options);
    },
    streamDeferred(model, handle, options) {
      return resolveForProvider(model.provider).streamDeferred(model, handle, options);
    },
    fetchDeferred(model, handle, options) {
      return resolveForProvider(model.provider).fetchDeferred(model, handle, options);
    },
    cancelDeferred(model, handle, options) {
      return resolveForProvider(model.provider).cancelDeferred(model, handle, options);
    },
    generateImages(model, context, options) {
      return resolveForProvider(model.provider).generateImages(model, context, options);
    },
    classify(model, context, options) {
      return resolveForProvider(model.provider).classify(model, context, options);
    },
  };
}

interface ObservedConversation {
  piId: ConversationId;
  id: string;
  observation?: Observation<ConversationView>;
  emittedRunStartedForSubIds: Set<string>;
  activeSubmissionId?: string;
  lastGenerationAttempt?: number;
  streamedTextByBlock: Map<number, string>;
  seenEntryIds: Set<EntryId>;
  startedCallIds: Set<string>;
  completedCallIds: Set<string>;
  slotOutputs: Map<string, number>;
  callMeta: Map<string, { name: string; title: string; kind: ActivityItem['kind']; startedAt: string }>;
}

interface ActiveElevationRun {
  planId: string;
  conversationId: string;
  requiresRoot: boolean;
  controller: AbortController;
  promise: Promise<PlanCheckPayload>;
  mode: ElevationMode;
}

async function openStateDatabase(dbPath: string): Promise<Storage> {
  // CLI help and duplicate daemon processes never need to initialize node:sqlite.
  const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');
  return openNodeSqliteStorage(dbPath);
}

const DIRECT_OUTPUT_TOOLS = new Set(['shell_run', 'propose_plan']);

/**
 * Creates a `TildeEngine` powered by Pi Durable, CodeMode, and `@tilde/linux`.
 */
export async function createTildeEngine(
  options: CreateTildeEngineOptions,
): Promise<TildeEngine> {
  const planStore = new PlanStore(options.paths.runsDir);
  const broker = new ElevationBroker(planStore);

  let started = false;
  let closing = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let cachedProfile: MachineProfile | undefined = options.profile;
  let storage: Storage | undefined = options.storage;
  let workspace: WorkspaceStore | undefined;
  let projector: WorkspaceProjector | undefined;
  let preferences: PreferencesStore | undefined;
  let drafts: DraftStore | undefined;
  let taskAcks: TaskAcknowledgementStore | undefined;
  let submissions: SubmissionCoordinator | undefined;
  let memoryJournal: MemoryJournal | undefined;
  let contextStore: ContextStore | undefined;
  let modelProfiles: ModelProfileStore | undefined;
  let skillRegistry: SkillRegistry | undefined;
  let skillContext: SkillContext | undefined;
  let skillProposals: SkillProposalStore | undefined;
  let skillDrafts: SkillDraftCoordinator | undefined;
  let scheduleStore: ScheduleStore | undefined;
  let reportRunner: ReportRunner | undefined;
  const selectedSkillPromptCache = new Map<string, string>();
  const pendingDispatchByConv = new Map<
    string,
    {
      conversationId: string;
      submissionId: string;
      contextRevision: string;
      providerId?: string;
      modelId?: string;
      endpointId?: string;
      memoryEnabled: boolean;
      skillsEnabled: boolean;
      selectedSkill?: SkillRef;
    }
  >();
  const submissionEvidenceCache = new Map<
    string,
    Array<{ id: string; summary: string }>
  >();
  const MAX_EVIDENCE_CACHE = 64;
  let unsubConfigChange: (() => void) | undefined;
  let unsubAuthChange: (() => void) | undefined;
  let modelCacheGeneration = 0;

  function invalidateModelCacheInternal(providerId?: string): void {
    modelCacheGeneration += 1;
    if (providerId !== undefined) {
      modelsByProvider.delete(providerId);
      inflightModelLoads.delete(providerId);
    } else {
      modelsByProvider.clear();
      inflightModelLoads.clear();
    }
  }
  let ownsWorkspace = false;
  let harness: Harness | undefined;
  let sandbox: CodemodeSandbox | undefined;
  const epoch = crypto.randomUUID();
  const tokenCodec = createOpaqueTokenCodec(epoch);
  const contentBufferCache = new Map<string, Buffer>();
  const MAX_CACHED_CONTENT_BUFFERS = 2;
  let eventSequence = 0;
  const detachController = new AbortController();

  const historyHelpers: HistoryHelpers = {
    toIso,
    extractTextFromUserContent,
    extractTextFromAssistantContent,
    extractTextFromToolResultContent,
    stripHarnessFooter,
    classifyToolKind,
    formatActivityTitle,
    extractExitCode,
    extractPlanId,
  };

  const modelsByProvider = new Map<string, Models>();
  const inflightModelLoads = new Map<string, Promise<Models>>();
  const routingModels = createRoutingModels(modelsByProvider);

  const listeners = new Set<(event: DaemonEvent) => void>();
  const observedConversations = new Map<number, ObservedConversation>();
  const observedAttaching = new Map<number, Promise<ObservedConversation>>();
  const trackedSubmissions = new Set<SubmissionId>();

  const planToTaskId = new Map<string, TaskId>();
  const planToCallId = new Map<string, string>();
  const planToSubmissionId = new Map<string, string>();
  const activeSubmissionByConv = new Map<string, string>();
  const queuedSubmissionsByConv = new Map<string, string[]>();
  const enqueueTrackedSubmission = (convId: string, submissionId: string): void => {
    const queue = queuedSubmissionsByConv.get(convId) ?? [];
    if (!queue.includes(submissionId)) {
      queue.push(submissionId);
      queuedSubmissionsByConv.set(convId, queue);
    }
    if (!activeSubmissionByConv.has(convId)) {
      activeSubmissionByConv.set(convId, queue[0]!);
    }
  };
  const finishTrackedSubmission = (convId: string, submissionId: string): void => {
    skillContext?.clearTurn(submissionId);
    selectedSkillPromptCache.delete(submissionId);
    const parsedId = parseConversationId(convId);
    if (parsedId !== undefined) {
      const obs = observedConversations.get(parsedId);
      if (obs?.activeSubmissionId === submissionId) {
        obs.activeSubmissionId = undefined;
      }
    }
    const queue = queuedSubmissionsByConv.get(convId);
    if (queue) {
      const idx = queue.indexOf(submissionId);
      if (idx >= 0) queue.splice(idx, 1);
      if (queue.length === 0) {
        queuedSubmissionsByConv.delete(convId);
      }
    }
    if (activeSubmissionByConv.get(convId) === submissionId) {
      const next = queuedSubmissionsByConv.get(convId)?.[0];
      if (next !== undefined) {
        activeSubmissionByConv.set(convId, next);
      } else {
        activeSubmissionByConv.delete(convId);
      }
    }
  };
  const inflightPlanDecisions = new Map<string, symbol>();
  const activeElevations = new Map<string, ActiveElevationRun>();
  const exportPager = createExportPager();

  function emit(event: DaemonEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Listener errors must never destabilize the engine.
      }
    }
  }

  function assertStarted(): Harness {
    if (!started || closed || !harness) {
      throw new Error('TildeEngine is not started or has been closed');
    }
    return harness;
  }

  async function resolveProfile(refresh = false): Promise<MachineProfile> {
    if (refresh || !cachedProfile) {
      if (refresh || !options.profile) {
        cachedProfile = await collectMachineProfile();
      } else {
        cachedProfile = options.profile;
      }
    }
    return cachedProfile;
  }

  async function ensureModelsForProvider(providerId: string): Promise<Models> {
    if (options.modelsFactory && modelsByProvider.has(providerId)) {
      return modelsByProvider.get(providerId)!;
    }

    const existingInflight = inflightModelLoads.get(providerId);
    if (existingInflight) {
      return await existingInflight;
    }

    const genAtStart = modelCacheGeneration;
    const loadPromise = (async () => {
      const loaded = options.modelsFactory
        ? await options.modelsFactory(providerId)
        : await options.auth.createModelsForProvider(providerId);
      if (genAtStart === modelCacheGeneration) {
        modelsByProvider.set(providerId, loaded);
        for (const provider of loaded.getProviders()) {
          if (!modelsByProvider.has(provider.id)) {
            modelsByProvider.set(provider.id, loaded);
          }
        }
      }
      return loaded;
    })();

    inflightModelLoads.set(providerId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      inflightModelLoads.delete(providerId);
    }
  }

  async function scanAllConversations(activeHarness: Harness): Promise<ConversationRecord[]> {
    if (storage) {
      const items: ConversationRecord[] = [];
      let cursor: Record<string, never> | undefined;
      do {
        const page = await storage.scanConversations(
          { order: 'ascending' },
          SCAN_PAGE_SIZE,
          cursor,
          BACKGROUND_CONTEXT,
        );
        items.push(...page.items);
        cursor = page.next as Record<string, never> | undefined;
      } while (cursor !== undefined);
      return items;
    }

    return await activeHarness.commit(async (tx) => {
      const items: ConversationRecord[] = [];
      let cursor: Parameters<typeof tx.scanConversations>[2];
      do {
        const page = await tx.scanConversations({ order: 'ascending' }, SCAN_PAGE_SIZE, cursor);
        items.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      return items;
    }, BACKGROUND_CONTEXT);
  }

  async function scanAllEntries(conversation: Conversation): Promise<EntryRecord[]> {
    const entries: EntryRecord[] = [];
    let cursor: Parameters<Conversation['entries']>[2];
    do {
      const page = await conversation.entries(
        { order: 'ascending' },
        SCAN_PAGE_SIZE,
        cursor,
        BACKGROUND_CONTEXT,
      );
      entries.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return entries;
  }

  function deriveStatus(
    conversationPlans: readonly PlanCheckPayload[],
    live: { run?: unknown; runFailure?: { reason: string } } | undefined,
    inboxCount: number,
  ): ConversationStatus {
    if (conversationPlans.some((p) => p.status === 'awaiting_elevation')) {
      return 'awaiting_elevation';
    }
    if (conversationPlans.some((p) => p.status === 'pending')) {
      return 'awaiting_plan';
    }
    if (live?.run !== undefined || inboxCount > 0) {
      return 'running';
    }
    if (
      live?.runFailure !== undefined &&
      live.runFailure.reason !== 'aborted' &&
      live.runFailure.reason !== 'reset'
    ) {
      return 'error';
    }
    return 'idle';
  }

  async function groupPlans(): Promise<Map<string, PlanCheckPayload[]>> {
    const grouped = new Map<string, PlanCheckPayload[]>();
    for (const plan of await planStore.list()) {
      const group = grouped.get(plan.conversationId);
      if (group) group.push(plan);
      else grouped.set(plan.conversationId, [plan]);
    }
    return grouped;
  }

  async function buildSummary(
    activeHarness: Harness,
    piId: ConversationId,
    knownPlans?: readonly PlanCheckPayload[],
  ): Promise<ConversationRow> {
    const convId = String(piId);
    const [meta, agent, live, inbox, plans] = await Promise.all([
      activeHarness.snapshot(TildeMetaDoc, piId, BACKGROUND_CONTEXT),
      activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT),
      activeHarness.snapshot(LiveDoc, piId, BACKGROUND_CONTEXT),
      activeHarness.snapshot(InboxDoc, piId, BACKGROUND_CONTEXT),
      knownPlans ?? planStore.list(convId),
    ]);

    const status = deriveStatus(plans, live, inbox?.items.length ?? 0);
    const fallbackNow = nowIso();
    const contextRevision = contextStore
      ? contextStore.ensure(convId, {
          providerId: agent?.model?.provider ?? '',
          modelId: agent?.model?.modelId ?? '',
          endpointId: '',
        }).revision
      : submissions?.ensureSelectionRevision(
          convId,
          agent?.model?.provider,
          agent?.model?.modelId,
        );
    const pref = preferences?.get(convId);
    const title = pref?.pendingTitle ?? pref?.explicitTitle ?? meta?.title ?? 'New conversation';
    const revision = pref?.revision ?? initialPreferenceRevision(convId);

    return {
      id: convId,
      title,
      status,
      revision,
      ...(agent?.model?.provider ? { providerId: agent.model.provider } : {}),
      ...(agent?.model?.modelId ? { modelId: agent.model.modelId } : {}),
      ...(contextRevision !== undefined ? { contextRevision } : {}),
      ...(pref?.pinnedAt !== undefined ? { pinnedAt: pref.pinnedAt } : {}),
      ...(pref?.archivedAt !== undefined ? { archivedAt: pref.archivedAt } : {}),
      createdAt: meta?.createdAt ?? fallbackNow,
      updatedAt: meta?.updatedAt ?? fallbackNow,
      ...(meta?.lastMessagePreview !== undefined
        ? { lastMessagePreview: meta.lastMessagePreview }
        : {}),
    };
  }

  async function emitConversationUpdated(piId: ConversationId): Promise<void> {
    if (!harness || closing || closed) return;
    try {
      const plans = await planStore.list(String(piId));
      const summary = await buildSummary(harness, piId, plans);
      projector?.upsertConversation(summary, plans);
      emit({
        type: 'conversation_updated',
        conversation: summary,
        timestamp: nowIso(),
      });
    } catch {
      // Ignore during shutdown or missing conversation.
    }
  }

  function buildMessagesFromEntries(
    conversationId: string,
    entries: readonly EntryRecord[],
    liveTools: readonly { callId: string; name: string; status: string; output?: string; details?: unknown }[] | undefined,
    plans: readonly PlanCheckPayload[],
  ): ConversationMessage[] {
    const messages: ConversationMessage[] = [];
    const activitiesByCallId = new Map<string, ActivityItem>();
    let pendingActivities: ActivityItem[] = [];
    let pendingPlanId: string | undefined;
    let pendingTimestamp: string | undefined;
    let pendingAssistantId: string | undefined;
    let pendingCommentary = '';

    const liveSlotByCallId = new Map(
      (liveTools ?? []).map((slot) => [slot.callId, slot]),
    );

    const flushPendingAsAssistant = (): void => {
      if (pendingActivities.length === 0 && !pendingCommentary) {
        return;
      }
      messages.push({
        id: pendingAssistantId ?? `pending_${messages.length + 1}`,
        conversationId,
        role: 'assistant',
        content: pendingCommentary,
        createdAt: pendingTimestamp ?? nowIso(),
        ...(pendingActivities.length > 0 ? { activities: pendingActivities } : {}),
        ...(pendingPlanId !== undefined ? { planId: pendingPlanId } : {}),
      });
      pendingActivities = [];
      pendingPlanId = undefined;
      pendingTimestamp = undefined;
      pendingAssistantId = undefined;
      pendingCommentary = '';
    };

    for (const entry of entries) {
      if (UserEntry.is(entry)) {
        flushPendingAsAssistant();
        const msg = entry.model?.[0] as UserMessage | undefined;
        if (!msg) continue;
        messages.push({
          id: String(entry.id),
          conversationId,
          role: 'user',
          content: extractTextFromUserContent(msg.content),
          createdAt: toIso(msg.timestamp),
        });
        continue;
      }

      if (AssistantEntry.is(entry)) {
        const msg = entry.model?.[0] as AssistantMessage | undefined;
        if (!msg || msg.role !== 'assistant') continue;

        const toolCalls = msg.content.filter(
          (block): block is ToolCall => block.type === 'toolCall',
        );
        const text = extractTextFromAssistantContent(msg.content);
        const createdAt = toIso(msg.timestamp);

        if (toolCalls.length > 0) {
          pendingAssistantId = String(entry.id);
          pendingTimestamp = createdAt;
          if (text.length > 0) {
            pendingCommentary = pendingCommentary ? `${pendingCommentary}\n${text}` : text;
          }
          for (const call of toolCalls) {
            const liveSlot = liveSlotByCallId.get(call.id);
            const activity: ActivityItem = {
              id: call.id,
              conversationId,
              kind: classifyToolKind(call.name),
              name: call.name,
              title: formatActivityTitle(call.name, call.arguments),
              status: 'running',
              ...(liveSlot?.output ? { output: liveSlot.output } : {}),
              startedAt: createdAt,
            };
            if (call.name === 'propose_plan') {
              const slotPlanId = extractPlanId(liveSlot?.details);
              if (slotPlanId) {
                pendingPlanId = slotPlanId;
              }
            }
            activitiesByCallId.set(call.id, activity);
            pendingActivities.push(activity);
          }
          continue;
        }

        const content =
          text ||
          (msg.stopReason === 'error' && msg.errorMessage
            ? `Error: ${msg.errorMessage}`
            : '');

        if (msg.stopReason === 'aborted' && content.length === 0 && pendingActivities.length === 0) {
          continue;
        }

        messages.push({
          id: String(entry.id),
          conversationId,
          role: 'assistant',
          content: pendingCommentary && content ? `${pendingCommentary}\n${content}` : content || pendingCommentary,
          createdAt,
          ...(pendingActivities.length > 0 ? { activities: pendingActivities } : {}),
          ...(pendingPlanId !== undefined ? { planId: pendingPlanId } : {}),
        });
        pendingActivities = [];
        pendingPlanId = undefined;
        pendingTimestamp = undefined;
        pendingAssistantId = undefined;
        pendingCommentary = '';
        continue;
      }

      if (ToolResultEntry.is(entry)) {
        const msg = entry.model?.[0] as ToolResultMessage | undefined;
        if (!msg) continue;
        const diagnostics = entry.data?.diagnostics ?? [];
        const interrupted = diagnostics.some(
          (d) => d.code === 'interrupted' || d.code === 'aborted' || d.code === 'abandoned',
        );
        const rawText = stripHarnessFooter(extractTextFromToolResultContent(msg.content));
        const exitCode = extractExitCode(msg.details);
        const planIdFromDetails = extractPlanId(msg.details);
        if (planIdFromDetails) {
          pendingPlanId = planIdFromDetails;
        }

        const existing = activitiesByCallId.get(msg.toolCallId);
        if (existing) {
          existing.status = interrupted
            ? 'interrupted'
            : msg.isError
              ? 'failed'
              : 'completed';
          if (rawText.length > 0) {
            existing.output = rawText;
          }
          existing.completedAt = toIso(msg.timestamp);
          if (exitCode !== undefined) {
            existing.exitCode = exitCode;
          }
        }
      }
    }

    if (pendingActivities.length > 0 && pendingPlanId === undefined) {
      const latestActivePlan = plans.findLast(
        (p) => p.status === 'pending' || p.status === 'awaiting_elevation' || p.status === 'running',
      );
      if (latestActivePlan) {
        pendingPlanId = latestActivePlan.planId;
      }
    }
    flushPendingAsAssistant();

    return messages;
  }

  function emitUnstreamedTextDeltas(
    state: ObservedConversation,
    content: readonly AssistantMessage['content'][number][],
  ): void {
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (block?.type !== 'text' || block.text.length === 0) continue;
      const already = state.streamedTextByBlock.get(i) ?? '';
      if (block.text.startsWith(already) && block.text.length > already.length) {
        const delta = block.text.slice(already.length);
        state.streamedTextByBlock.set(i, block.text);
        // Keep live text_delta frames bounded so giant single-shot responses never breach IPC framing.
        const deltaBuf = Buffer.from(delta, 'utf8');
        if (deltaBuf.length <= INLINE_TEXT_MAX_BYTES) {
          emit({
            type: 'text_delta',
            conversationId: state.id,
            ...(state.activeSubmissionId !== undefined
              ? { submissionId: state.activeSubmissionId }
              : {}),
            delta,
            timestamp: nowIso(),
          });
        } else {
          const preview = truncateUtf8Preview(delta, INLINE_PREVIEW_BYTES, INLINE_PREVIEW_BYTES * 2);
          emit({
            type: 'text_delta',
            conversationId: state.id,
            ...(state.activeSubmissionId !== undefined
              ? { submissionId: state.activeSubmissionId }
              : {}),
            delta: preview,
            timestamp: nowIso(),
          });
        }
      }
    }
  }

  function handleConversationAdvance(state: ObservedConversation, view: ConversationView): void {
    const live = view.docs[LiveDoc.definition.kind] as
      | {
          run?: { taskId: TaskId; inputs: SubmissionId[] };
          generation?: { attempt: number; message?: AssistantMessage };
          tools?: {
            callId: string;
            name: string;
            status: string;
            output?: string;
            details?: unknown;
            entry?: EntryId;
          }[];
        }
      | undefined;

    if (live?.run) {
      const subId =
        live.run.inputs[0] !== undefined ? String(live.run.inputs[0]) : state.activeSubmissionId;
      if (subId !== undefined) {
        state.activeSubmissionId = subId;
        if (!state.emittedRunStartedForSubIds.has(subId)) {
          state.emittedRunStartedForSubIds.add(subId);
          emit({
            type: 'run_started',
            conversationId: state.id,
            submissionId: subId,
            timestamp: nowIso(),
          });
          void emitConversationUpdated(state.piId);
        }
      }
    } else if (state.activeSubmissionId !== undefined) {
      state.activeSubmissionId = undefined;
    }

    if (live?.generation?.message) {
      if (state.lastGenerationAttempt !== live.generation.attempt) {
        state.streamedTextByBlock.clear();
        state.lastGenerationAttempt = live.generation.attempt;
      }
      emitUnstreamedTextDeltas(state, live.generation.message.content ?? []);
    }

    for (const entry of view.entries) {
      if (state.seenEntryIds.has(entry.id)) {
        continue;
      }
      state.seenEntryIds.add(entry.id);

      if (AssistantEntry.is(entry)) {
        const msg = entry.model?.[0] as AssistantMessage | undefined;
        if (!msg || msg.role !== 'assistant') continue;

        if (msg.stopReason !== 'aborted' && msg.stopReason !== 'error') {
          emitUnstreamedTextDeltas(state, msg.content);
        }

        for (const block of msg.content) {
          if (block.type === 'toolCall') {
            state.callMeta.set(block.id, {
              name: block.name,
              title: formatActivityTitle(block.name, block.arguments),
              kind: classifyToolKind(block.name),
              startedAt: toIso(msg.timestamp),
            });
          }
        }

        state.streamedTextByBlock.clear();
        state.lastGenerationAttempt = undefined;
        continue;
      }

      if (ToolResultEntry.is(entry)) {
        const msg = entry.model?.[0] as ToolResultMessage | undefined;
        if (!msg) continue;
        if (state.completedCallIds.has(msg.toolCallId)) continue;
        state.completedCallIds.add(msg.toolCallId);

        const meta = state.callMeta.get(msg.toolCallId);
        const diagnostics = entry.data?.diagnostics ?? [];
        const interrupted = diagnostics.some(
          (d) => d.code === 'interrupted' || d.code === 'aborted' || d.code === 'abandoned',
        );
        const rawText = stripHarnessFooter(extractTextFromToolResultContent(msg.content));
        const exitCode = extractExitCode(msg.details);

        const startedAt = meta?.startedAt ?? toIso(msg.timestamp);
        if (!state.startedCallIds.has(msg.toolCallId)) {
          state.startedCallIds.add(msg.toolCallId);
          emit({
            type: 'activity_started',
            conversationId: state.id,
            activity: {
              id: msg.toolCallId,
              conversationId: state.id,
              kind: meta?.kind ?? classifyToolKind(msg.toolName),
              name: msg.toolName,
              title: meta?.title ?? msg.toolName,
              status: 'running',
              startedAt,
            },
            timestamp: startedAt,
          });
        }

        emit({
          type: 'activity_completed',
          conversationId: state.id,
          activity: {
            id: msg.toolCallId,
            conversationId: state.id,
            kind: meta?.kind ?? classifyToolKind(msg.toolName),
            name: msg.toolName,
            title: meta?.title ?? msg.toolName,
            status: interrupted ? 'interrupted' : msg.isError ? 'failed' : 'completed',
            ...(rawText.length > 0 ? { output: rawText } : {}),
            startedAt,
            completedAt: toIso(msg.timestamp),
            ...(exitCode !== undefined ? { exitCode } : {}),
          },
          timestamp: toIso(msg.timestamp),
        });
      }
    }

    const slots = live?.tools ?? [];
    for (const slot of slots) {
      const meta = state.callMeta.get(slot.callId);
      if (
        !state.startedCallIds.has(slot.callId) &&
        slot.status !== 'pending' &&
        !state.completedCallIds.has(slot.callId)
      ) {
        state.startedCallIds.add(slot.callId);
        const startedAt = meta?.startedAt ?? nowIso();
        emit({
          type: 'activity_started',
          conversationId: state.id,
          activity: {
            id: slot.callId,
            conversationId: state.id,
            kind: meta?.kind ?? classifyToolKind(slot.name),
            name: slot.name,
            title: meta?.title ?? slot.name,
            status: 'running',
            startedAt,
          },
          timestamp: startedAt,
        });
      }

      if (slot.output && !DIRECT_OUTPUT_TOOLS.has(slot.name)) {
        const prevLen = state.slotOutputs.get(slot.callId) ?? 0;
        if (slot.output.length > prevLen) {
          const chunk = slot.output.slice(prevLen);
          state.slotOutputs.set(slot.callId, slot.output.length);
          emit({
            type: 'activity_output',
            conversationId: state.id,
            activityId: slot.callId,
            chunk,
            timestamp: nowIso(),
          });
        }
      }
    }
    if (slots.length === 0) {
      state.slotOutputs.clear();
    }
  }

  async function ensureObserved(piId: ConversationId): Promise<ObservedConversation> {
    const activeHarness = assertStarted();
    const key = Number(piId);
    const existing = observedConversations.get(key);
    if (existing?.observation) {
      return existing;
    }

    const inflight = observedAttaching.get(key);
    if (inflight) {
      return await inflight;
    }

    const attachPromise = (async (): Promise<ObservedConversation> => {
      const state: ObservedConversation = {
        piId,
        id: String(piId),
        emittedRunStartedForSubIds: new Set(),
        streamedTextByBlock: new Map(),
        seenEntryIds: new Set(),
        startedCallIds: new Set(),
        completedCallIds: new Set(),
        slotOutputs: new Map(),
        callMeta: new Map(),
      };

      const obs = await activeHarness.observeConversation(
        piId,
        {
          advance: (call) => {
            if (call.kind !== 'value') return;
            handleConversationAdvance(state, call.value);
          },
          end: () => {
            observedConversations.delete(key);
          },
        },
        BACKGROUND_CONTEXT,
      );

      const initialLive = obs.value.docs[LiveDoc.definition.kind] as
        | { generation?: { attempt: number; message?: AssistantMessage } }
        | undefined;
      if (initialLive?.generation) {
        state.lastGenerationAttempt = initialLive.generation.attempt;
        const initialContent = initialLive.generation.message?.content ?? [];
        for (let i = 0; i < initialContent.length; i++) {
          const block = initialContent[i];
          if (block?.type === 'text' && block.text.length > 0) {
            state.streamedTextByBlock.set(i, block.text);
          }
        }
      }

      for (const entry of obs.value.entries) {
        state.seenEntryIds.add(entry.id);
        if (AssistantEntry.is(entry)) {
          const msg = entry.model?.[0] as AssistantMessage | undefined;
          if (msg?.role === 'assistant') {
            for (const block of msg.content) {
              if (block.type === 'toolCall') {
                state.callMeta.set(block.id, {
                  name: block.name,
                  title: formatActivityTitle(block.name, block.arguments),
                  kind: classifyToolKind(block.name),
                  startedAt: toIso(msg.timestamp),
                });
              }
            }
          }
        }
      }

      state.observation = obs;
      observedConversations.set(key, state);
      return state;
    })();

    observedAttaching.set(key, attachPromise);
    try {
      return await attachPromise;
    } finally {
      observedAttaching.delete(key);
    }
  }

  function trackSubmission(
    activeHarness: Harness,
    conversation: Conversation,
    submission: Submission,
  ): void {
    if (trackedSubmissions.has(submission.id)) {
      return;
    }
    trackedSubmissions.add(submission.id);
    const convId = String(conversation.id);
    const submissionId = String(submission.id);
    const submissionStartedAt = nowIso();
    enqueueTrackedSubmission(convId, submissionId);

    const filterSubmissionPlans = (allPlans: readonly PlanCheckPayload[]): PlanCheckPayload[] =>
      allPlans.filter((p) => {
        const linked = planToSubmissionId.get(p.planId);
        if (linked !== undefined) {
          return linked === submissionId;
        }
        return p.createdAt >= submissionStartedAt;
      });

    void submission
      .wait(BACKGROUND_CONTEXT)
      .then(async (settled) => {
        trackedSubmissions.delete(submission.id);
        finishTrackedSubmission(convId, submissionId);
        if (closing || closed) return;

        if (settled.status === 'done' && settled.type !== 'write') {
          const minId = settled.type === 'input' ? settled.entry : undefined;
          const runEntries = await readEntryRangeIncremental(
            conversation,
            minId,
            settled.answer,
          );
          const built = buildMessagesFromEntries(convId, runEntries, undefined, []);
          const assistantMessages = built.filter((m) => m.role === 'assistant');
          const finalMsg = assistantMessages.at(-1);

          if (finalMsg) {
            await activeHarness
              .commit(async (tx) => {
                const meta = await tx.doc(TildeMetaDoc, conversation.id);
                meta.updatedAt = nowIso();
                if (finalMsg.content.length > 0) {
                  meta.lastMessagePreview = truncatePreview(finalMsg.content);
                }
              }, BACKGROUND_CONTEXT)
              .catch(() => undefined);
          }

          // Bound emitted event payload so oversized assistant replies never breach framing.
          const boundedFinalMsg: ConversationMessage | undefined = finalMsg
            ? {
                ...finalMsg,
                content:
                  Buffer.byteLength(finalMsg.content, 'utf8') > INLINE_TEXT_MAX_BYTES
                    ? truncateUtf8Preview(finalMsg.content, INLINE_PREVIEW_BYTES, INLINE_PREVIEW_BYTES * 2)
                    : finalMsg.content,
                ...(finalMsg.activities
                  ? {
                      activities: finalMsg.activities.map((a) => ({
                        ...a,
                        ...(a.output && Buffer.byteLength(a.output, 'utf8') > INLINE_TEXT_MAX_BYTES
                          ? {
                              output: truncateUtf8Preview(
                                a.output,
                                INLINE_PREVIEW_BYTES,
                                INLINE_PREVIEW_BYTES * 2,
                              ),
                            }
                          : {}),
                      })),
                    }
                  : {}),
              }
            : undefined;

          const doneMeta = await activeHarness
            .snapshot(TildeMetaDoc, conversation.id, BACKGROUND_CONTEXT)
            .catch(() => undefined);
          const donePlans = filterSubmissionPlans(await planStore.list(convId).catch(() => []));
          const doneAck = taskAcks?.get(convId, submissionId);
          const completedNow = nowIso();
          const completedTask = deriveTask({
            conversationId: convId,
            submissionId,
            title: doneMeta?.title ?? 'Conversation',
            submissionState: 'completed',
            plans: donePlans,
            acknowledgedAt: doneAck?.acknowledgedAt,
            updatedAt: completedNow,
            completedAt: completedNow,
            ...(boundedFinalMsg?.content ? { latestEvent: truncatePreview(boundedFinalMsg.content) } : {}),
          });
          projector?.upsertTask(completedTask);
          emit({
            type: 'run_completed',
            conversationId: convId,
            submissionId,
            ...(boundedFinalMsg ? { message: boundedFinalMsg } : {}),
            timestamp: completedNow,
          });
          // Evaluate verified diagnostic evidence for a quiet reusable-skill suggestion (zero model calls).
          if (skillProposals && completedTask.state === 'completed') {
            const verifiedEvidenceIds: string[] = [];
            const evidenceSummaries: Array<{ id: string; summary: string }> = [];
            for (const act of boundedFinalMsg?.activities ?? []) {
              const isVerifiedShell =
                act.kind === 'shell' && act.status === 'completed' && act.exitCode === 0;
              const isVerifiedReadFile =
                act.kind === 'file' &&
                act.status === 'completed' &&
                (act.name === 'file_read' || act.name === 'dir_list');
              const isVerifiedCodemode =
                act.kind === 'codemode' &&
                act.status === 'completed' &&
                (act.exitCode === undefined || act.exitCode === 0);
              if (
                act.name !== 'skill_load' &&
                (isVerifiedShell || isVerifiedReadFile || isVerifiedCodemode)
              ) {
                verifiedEvidenceIds.push(act.id);
                evidenceSummaries.push({
                  id: act.id,
                  summary: `${act.name}: ${act.title}`,
                });
              }
            }
            for (const p of donePlans) {
              if (p.status === 'completed' && p.exitCode === 0) {
                const pid = `plan:${p.planId}`;
                verifiedEvidenceIds.push(pid);
                evidenceSummaries.push({
                  id: pid,
                  summary: `Completed plan: ${p.summary}`,
                });
              }
            }
            if (evidenceSummaries.length > 0) {
              if (submissionEvidenceCache.size >= MAX_EVIDENCE_CACHE) {
                const oldestKey = submissionEvidenceCache.keys().next().value;
                if (oldestKey !== undefined) {
                  submissionEvidenceCache.delete(oldestKey);
                }
              }
              submissionEvidenceCache.set(submissionId, evidenceSummaries);
            }
            if (verifiedEvidenceIds.length > 0) {
              await skillProposals
                .offerSkill(completedTask, false, {
                  evidenceIds: verifiedEvidenceIds,
                  scheduled: false,
                })
                .catch(() => undefined);
            }
          }
          await emitConversationUpdated(conversation.id);
          return;
        }

        if (settled.status === 'unanswered') {
          if (settled.reason === 'aborted') {
            const cancelMeta = await activeHarness
              .snapshot(TildeMetaDoc, conversation.id, BACKGROUND_CONTEXT)
              .catch(() => undefined);
            const cancelPlans = filterSubmissionPlans(await planStore.list(convId).catch(() => []));
            const cancelAck = taskAcks?.get(convId, submissionId);
            const cancelNow = nowIso();
            projector?.upsertTask(
              deriveTask({
                conversationId: convId,
                submissionId,
                title: cancelMeta?.title ?? 'Conversation',
                submissionState: 'cancelled',
                plans: cancelPlans,
                acknowledgedAt: cancelAck?.acknowledgedAt,
                updatedAt: cancelNow,
                completedAt: cancelNow,
                latestEvent: 'Cancelled',
              }),
            );
            emit({
              type: 'run_cancelled',
              conversationId: convId,
              submissionId,
              timestamp: cancelNow,
            });
            await emitConversationUpdated(conversation.id);
            return;
          }

          const live = await activeHarness
            .snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT)
            .catch(() => undefined);
          const errorText =
            typeof settled.detail === 'string' && settled.detail.length > 0
              ? settled.detail
              : live?.runFailure?.detail || settled.reason;

          const failMeta = await activeHarness
            .snapshot(TildeMetaDoc, conversation.id, BACKGROUND_CONTEXT)
            .catch(() => undefined);
          const failPlans = filterSubmissionPlans(await planStore.list(convId).catch(() => []));
          const failAck = taskAcks?.get(convId, submissionId);
          const failNow = nowIso();
          projector?.upsertTask(
            deriveTask({
              conversationId: convId,
              submissionId,
              title: failMeta?.title ?? 'Conversation',
              submissionState: 'failed',
              plans: failPlans,
              acknowledgedAt: failAck?.acknowledgedAt,
              updatedAt: failNow,
              completedAt: failNow,
              latestEvent: truncatePreview(errorText),
              error: errorText,
            }),
          );
          emit({
            type: 'run_failed',
            conversationId: convId,
            submissionId,
            error: errorText,
            timestamp: failNow,
          });
          await emitConversationUpdated(conversation.id);
        }
      })
      .catch(() => {
        trackedSubmissions.delete(submission.id);
      });
  }

  async function findPlanTaskId(planId: string): Promise<TaskId | undefined> {
    const cached = planToTaskId.get(planId);
    if (cached !== undefined) {
      return cached;
    }
    if (!harness) {
      return undefined;
    }
    const inspection = await harness.inspect(BACKGROUND_CONTEXT);
    for (const item of inspection.tasks) {
      const state = item.record.state;
      if (state.status === 'sleeping' && state.signals) {
        if (
          state.signals.some(
            (sig) => sig.signal === PLAN_DECISION_SIGNAL.name && sig.key === planId,
          )
        ) {
          planToTaskId.set(planId, item.record.id);
          return item.record.id;
        }
      }
    }
    return undefined;
  }

  async function signalPlanOutcome(plan: PlanCheckPayload): Promise<void> {
    if (!harness || closing || closed) {
      return;
    }
    const taskId = await findPlanTaskId(plan.planId);
    if (taskId === undefined) {
      return;
    }
    await harness
      .signal(
        taskId,
        PLAN_DECISION_SIGNAL,
        plan.planId,
        toSignalPayload(plan),
        BACKGROUND_CONTEXT,
      )
      .catch(() => undefined);
  }

  function trackElevationRun(
    basePlan: PlanCheckPayload,
    mode: ElevationMode,
    controller: AbortController,
    runPromise: Promise<PlanCheckPayload>,
    handoffState?: {
      isAsyncTtySudo: boolean;
      isResolved: () => boolean;
      resolve: (payload: PlanCheckPayload) => void;
      reject: (err: unknown) => void;
    },
  ): Promise<PlanCheckPayload> {
    const piId = parseConversationId(basePlan.conversationId);

    const tracked = runPromise.then(
      async (settled) => {
        activeElevations.delete(basePlan.planId);
        if (closing || closed || detachController.signal.aborted) {
          if (handoffState?.isAsyncTtySudo && !handoffState.isResolved()) {
            handoffState.reject(new Error('TildeEngine closing'));
          }
          return settled;
        }
        emit({
          type: 'plan_updated',
          conversationId: settled.conversationId,
          plan: settled,
          timestamp: nowIso(),
        });
        if (piId !== undefined) {
          await emitConversationUpdated(piId);
        }
        if (settled.status !== 'awaiting_elevation') {
          await signalPlanOutcome(settled);
        }
        if (handoffState?.isAsyncTtySudo && !handoffState.isResolved()) {
          handoffState.resolve(settled);
        }
        return settled;
      },
      async (err) => {
        activeElevations.delete(basePlan.planId);
        if (closing || closed || detachController.signal.aborted) {
          if (handoffState?.isAsyncTtySudo && !handoffState.isResolved()) {
            handoffState.reject(err);
          }
          return basePlan;
        }

        const errorMsg = err instanceof Error ? err.message : String(err);

        if (!handoffState || (handoffState.isAsyncTtySudo && handoffState.isResolved())) {
          let latest = await planStore.get(basePlan.planId).catch(() => undefined);
          if (
            latest &&
            (latest.status === 'pending' ||
              latest.status === 'awaiting_elevation' ||
              latest.status === 'running')
          ) {
            latest = await planStore
              .transition(basePlan.planId, ['pending', 'awaiting_elevation', 'running'], {
                status: 'failed',
                exitCode: null,
                error: errorMsg,
              })
              .catch(() => latest);
          }

          const settledFailure: PlanCheckPayload =
            latest && isTerminalPlanStatus(latest.status)
              ? latest
              : {
                  ...(latest ?? basePlan),
                  status: 'failed',
                  decision: 'proceed',
                  elevationMode: mode,
                  exitCode: null,
                  error: errorMsg,
                  updatedAt: nowIso(),
                };

          emit({
            type: 'plan_updated',
            conversationId: settledFailure.conversationId,
            plan: settledFailure,
            timestamp: nowIso(),
          });
          if (piId !== undefined) {
            await emitConversationUpdated(piId);
          }
          await signalPlanOutcome(settledFailure);
          return settledFailure;
        }

        if (piId !== undefined) {
          await emitConversationUpdated(piId);
        }
        if (handoffState.isAsyncTtySudo && !handoffState.isResolved()) {
          handoffState.reject(err);
        }
        throw err;
      },
    );

    activeElevations.set(basePlan.planId, {
      planId: basePlan.planId,
      conversationId: basePlan.conversationId,
      requiresRoot: basePlan.requiresRoot,
      controller,
      promise: tracked,
      mode,
    });

    return tracked;
  }

  function attachRunningPlanWatch(plan: PlanCheckPayload): void {
    if (activeElevations.has(plan.planId) || closing || closed || detachController.signal.aborted) {
      return;
    }
    const controller = new AbortController();
    const activityId = planToCallId.get(plan.planId) ?? plan.planId;
    const mode: ElevationMode = plan.elevationMode ?? 'tty_sudo';
    const watchPromise = broker.watchRunningPlan(plan.planId, {
      signal: controller.signal,
      detachSignal: detachController.signal,
      onOutput: (chunk) => {
        emit({
          type: 'activity_output',
          conversationId: plan.conversationId,
          activityId,
          chunk,
          timestamp: nowIso(),
        });
      },
    });
    const tracked = trackElevationRun(plan, mode, controller, watchPromise);
    tracked.catch(() => undefined);
  }

  let backgroundBackfillPromise: Promise<void> | undefined;

  async function runProjectionBackfill(
    activeHarness: Harness,
    backfillOptions?: BackfillOptions & { reset?: boolean },
  ): Promise<{ processed: number }> {
    if (!projector) {
      return { processed: 0 };
    }
    return await projector.backfill(
      async (cursorRaw, limit) => {
        if (closing) {
          return { items: [] };
        }
        const piCursor = cursorRaw ? JSON.parse(cursorRaw) : undefined;
        const page = await activeHarness.commit(
          async (tx) => await tx.scanConversations({}, limit, piCursor),
          BACKGROUND_CONTEXT,
        );
        const batchIds = new Set(page.items.map((rec) => String(rec.id)));
        const batchPlans =
          batchIds.size > 0
            ? (await planStore.list()).filter((p) => batchIds.has(p.conversationId))
            : [];
        const plansByConv = new Map<string, PlanCheckPayload[]>();
        for (const p of batchPlans) {
          const list = plansByConv.get(p.conversationId);
          if (list) list.push(p);
          else plansByConv.set(p.conversationId, [p]);
        }
        const items = await Promise.all(
          page.items.map(async (rec) => {
            const plans = plansByConv.get(String(rec.id)) ?? [];
            const summary = await buildSummary(activeHarness, rec.id, plans);
            return { summary, plans };
          }),
        );
        return {
          items,
          ...(page.next !== undefined ? { nextCursor: JSON.stringify(page.next) } : {}),
        };
      },
      backfillOptions,
    );
  }

  async function resolveDefaultElevationMode(): Promise<ElevationMode> {
    const cfg = await options.config.load();
    if (cfg.elevationMode) {
      return cfg.elevationMode;
    }
    if (options.pkexecBin) {
      return 'pkexec';
    }
    return process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? 'pkexec' : 'none';
  }

  const engine: TildeEngine = {
    epoch,

    getWorkspaceStatus(): WorkspaceStatusInfo {
      assertStarted();
      if (!workspace) {
        throw new Error('WorkspaceStore is not initialized');
      }
      return workspace.status();
    },

    getMemoryJournal(): MemoryJournal {
      assertStarted();
      if (!memoryJournal) {
        throw new Error('MemoryJournal is not initialized');
      }
      return memoryJournal;
    },

    invalidateModelCache(providerId?: string): void {
      invalidateModelCacheInternal(providerId);
    },

    async getContext(conversationId: string): Promise<ContextView> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(conversationId);
      }
      const agent = await activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT);
      const providerId = agent?.model?.provider ?? '';
      const modelId = agent?.model?.modelId ?? '';
      const existing = contextStore!.get(conversationId, { providerId, modelId, endpointId: '' });
      return contextStore!.ensure(conversationId, {
        providerId: existing.destination.providerId || providerId,
        modelId: existing.destination.modelId || modelId,
        endpointId: existing.destination.endpointId,
      });
    },

    async updateContext(params: ContextUpdateParams): Promise<ContextView> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      return await submissions!.serialize(params.conversationId, async () => {
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(params.conversationId);
        }
        const agent = await activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT);
        const providerId = agent?.model?.provider ?? '';
        const modelId = agent?.model?.modelId ?? '';
        contextStore!.ensure(params.conversationId, {
          providerId,
          modelId,
          endpointId: '',
        });
        const updated = contextStore!.update({
          conversationId: params.conversationId,
          expectedRevision: params.expectedRevision,
          ...(params.memory !== undefined ? { memory: params.memory } : {}),
          ...(params.skills !== undefined ? { skills: params.skills } : {}),
        });
        emit({
          type: 'context_updated',
          conversationId: params.conversationId,
          context: updated,
          timestamp: nowIso(),
        });
        await emitConversationUpdated(piId);
        return updated;
      });
    },

    async previewModelSwitch(
      params: ModelSwitchPreviewParams,
    ): Promise<ModelSwitchPreviewData> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }

      return await submissions!.serialize(params.conversationId, async () => {
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(params.conversationId);
        }

        // Block switches during live runs, queued follow-ups, or pending/running/awaiting_elevation plans.
        const [agent, live, inbox, plans] = await Promise.all([
          activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT),
          activeHarness.snapshot(LiveDoc, piId, BACKGROUND_CONTEXT),
          activeHarness.snapshot(InboxDoc, piId, BACKGROUND_CONTEXT),
          planStore.list(params.conversationId),
        ]);
        if (
          live?.run !== undefined ||
          (inbox?.items.length ?? 0) > 0 ||
          plans.some(
            (p) =>
              p.status === 'pending' ||
              p.status === 'running' ||
              p.status === 'awaiting_elevation',
          )
        ) {
          throw new SwitchBlockedError(
            'Cannot switch model while a run, queued message, or pending plan is active',
          );
        }

        const currentProviderId = agent?.model?.provider ?? '';
        const currentModelId = agent?.model?.modelId ?? '';
        const existingRec = contextStore!.getRecord(params.conversationId, {
          providerId: currentProviderId,
          modelId: currentModelId,
          endpointId: '',
        });
        const ensured = contextStore!.ensure(params.conversationId, {
          providerId: existingRec.view.destination.providerId || currentProviderId,
          modelId: existingRec.view.destination.modelId || currentModelId,
          endpointId: existingRec.view.destination.endpointId,
        });

        if (ensured.revision !== params.expectedRevision) {
          throw new ContextRevisionConflictError(
            `Expected context revision "${params.expectedRevision}" does not match current "${ensured.revision}"`,
            ensured.revision,
          );
        }

        // Resolve target destination live against current config & auth (no implicit fallback).
        const resolvedTo = await resolveDestination({
          providerId: params.destination.providerId,
          modelId: params.destination.modelId,
          config: options.config,
          auth: options.auth,
          ...(options.modelsFactory ? { modelsFactory: ensureModelsForProvider } : {}),
        });
        if (
          params.destination.endpointId !== undefined &&
          params.destination.endpointId !== resolvedTo.endpointId
        ) {
          throw new ConfirmationRequiredError(
            'Target provider endpoint changed before switch preview; refresh and review again',
          );
        }

        // Compute O(1)-bounded history revision and disclosure categories using a single descending page.
        const page = await activeHarness.commit(
          async (tx) =>
            await tx.scanEntries(
              { conversationId: piId, order: 'descending' },
              SCAN_PAGE_SIZE,
              undefined,
            ),
          BACKGROUND_CONTEXT,
        );
        const lastEntryId =
          page.items.length > 0 && Number.isFinite(Number(page.items[0]!.id))
            ? Number(page.items[0]!.id)
            : 0;
        let messageCount = 0;
        let hasToolResults = false;
        for (const entry of page.items) {
          if (entry.kind === UserEntry.kind || entry.kind === AssistantEntry.kind) {
            messageCount += 1;
          } else if (entry.kind === ToolResultEntry.kind) {
            hasToolResults = true;
          }
        }
        // If history spans beyond the bounded page, conservatively disclose tool_results rather than scanning all entries.
        if (page.next !== undefined) {
          hasToolResults = true;
        }

        const historyRevision = `hist:${params.conversationId}:${lastEntryId}`;

        const categories: ModelSwitchDisclosureCategory[] = ['machine_profile'];
        if (messageCount > 0) {
          categories.push('messages');
        }
        if (hasToolResults) {
          categories.push('tool_results');
        }
        if (ensured.memory) {
          categories.push('shared_memory');
        }
        if (ensured.skills) {
          categories.push('skills');
        }

        const priorRoutingUnknown =
          !existingRec.destinationVerified ||
          !ensured.destination.providerId ||
          !ensured.destination.endpointId;

        return {
          from: { ...ensured.destination },
          to: {
            providerId: resolvedTo.providerId,
            modelId: resolvedTo.modelId,
            endpointId: resolvedTo.endpointId,
          },
          categories,
          historyRevision,
          messageCount,
          memoryEnabled: ensured.memory,
          skillsEnabled: ensured.skills,
          ...(priorRoutingUnknown ? { priorRoutingUnknown: true } : {}),
        };
      });
    },

    async commitModelSwitch(input: CommitModelSwitchInput): Promise<ContextView> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(input.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(input.conversationId);
      }

      return await submissions!.serialize(input.conversationId, async () => {
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(input.conversationId);
        }

        const [live, inbox, plans] = await Promise.all([
          activeHarness.snapshot(LiveDoc, piId, BACKGROUND_CONTEXT),
          activeHarness.snapshot(InboxDoc, piId, BACKGROUND_CONTEXT),
          planStore.list(input.conversationId),
        ]);
        if (
          live?.run !== undefined ||
          (inbox?.items.length ?? 0) > 0 ||
          plans.some(
            (p) =>
              p.status === 'pending' ||
              p.status === 'running' ||
              p.status === 'awaiting_elevation',
          )
        ) {
          throw new SwitchBlockedError(
            'Cannot commit model switch while a run, queued message, or pending plan is active',
          );
        }

        const currentCtx = contextStore!.get(input.conversationId);
        if (currentCtx.revision !== input.expectedRevision) {
          throw new ConfirmationRequiredError(
            'Conversation context changed since switch preview; review again before committing',
          );
        }

        // Recompute latest entry ID in O(1) under serialization to catch any concurrent message arrival.
        const latestPage = await activeHarness.commit(
          async (tx) =>
            await tx.scanEntries(
              { conversationId: piId, order: 'descending' },
              1,
              undefined,
            ),
          BACKGROUND_CONTEXT,
        );
        const lastEntryId =
          latestPage.items.length > 0 && Number.isFinite(Number(latestPage.items[0]!.id))
            ? Number(latestPage.items[0]!.id)
            : 0;
        const liveHistoryRevision = `hist:${input.conversationId}:${lastEntryId}`;
        if (liveHistoryRevision !== input.historyRevision) {
          throw new ConfirmationRequiredError(
            'Conversation history changed since switch preview; review again before committing',
          );
        }

        // Re-resolve actual destination live to catch custom endpoint replacement under the same provider ID.
        const resolvedTo = await resolveDestination({
          providerId: input.to.providerId,
          modelId: input.to.modelId,
          config: options.config,
          auth: options.auth,
          ...(options.modelsFactory ? { modelsFactory: ensureModelsForProvider } : {}),
        });
        if (
          resolvedTo.providerId !== input.to.providerId ||
          resolvedTo.modelId !== input.to.modelId ||
          resolvedTo.endpointId !== input.to.endpointId
        ) {
          throw new ConfirmationRequiredError(
            'Provider endpoint or model changed since switch preview; review again before committing',
          );
        }

        // Persist Pi AgentDoc model first, then commit WorkspaceStore context revision.
        // Roll back Pi AgentDoc best-effort if WorkspaceStore update fails so stores stay aligned.
        const priorAgent = await activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT);
        await conversation.configure(
          { model: { provider: resolvedTo.providerId, modelId: resolvedTo.modelId } },
          BACKGROUND_CONTEXT,
        );

        let updated: ContextView;
        try {
          updated = contextStore!.update({
            conversationId: input.conversationId,
            expectedRevision: input.expectedRevision,
            destination: {
              providerId: resolvedTo.providerId,
              modelId: resolvedTo.modelId,
              endpointId: resolvedTo.endpointId,
            },
            destinationVerified: true,
          });
        } catch (err) {
          if (priorAgent?.model) {
            await conversation
              .configure(
                {
                  model: {
                    provider: priorAgent.model.provider,
                    modelId: priorAgent.model.modelId,
                  },
                },
                BACKGROUND_CONTEXT,
              )
              .catch(() => undefined);
          }
          throw err;
        }

        emit({
          type: 'context_updated',
          conversationId: input.conversationId,
          context: updated,
          timestamp: nowIso(),
        });
        await emitConversationUpdated(piId);
        return updated;
      });
    },

    async assertDispatchContext(
      conversationId: string,
      expectedRevision: string,
      submissionId?: string,
    ): Promise<void> {
      assertStarted();
      const rec = contextStore!.getRecord(conversationId);
      const persistedDispatch =
        submissionId !== undefined
          ? submissions?.getDispatchContext(conversationId, submissionId)
          : undefined;
      const requiredRevision = persistedDispatch?.contextRevision ?? expectedRevision;
      if (rec.view.revision !== requiredRevision) {
        throw new ConfirmationRequiredError(
          `Conversation context revision changed from "${requiredRevision}" to "${rec.view.revision}"; review before dispatching`,
          rec.view.revision,
        );
      }
      const { providerId, modelId, endpointId } = rec.view.destination;
      if (providerId && modelId) {
        if (!endpointId && !rec.destinationVerified) {
          throw new ConfirmationRequiredError(
            `Conversation destination endpoint for "${providerId}" is unverified; review before dispatching`,
            rec.view.revision,
          );
        }
        const resolved = await resolveDestination({
          providerId,
          modelId,
          config: options.config,
          auth: options.auth,
          ...(options.modelsFactory ? { modelsFactory: ensureModelsForProvider } : {}),
        });
        if (endpointId && resolved.endpointId !== endpointId) {
          throw new ConfirmationRequiredError(
            `Provider "${providerId}" endpoint changed since review; review destination before dispatching`,
            rec.view.revision,
          );
        }
        if (
          persistedDispatch?.endpointId &&
          persistedDispatch.endpointId !== resolved.endpointId
        ) {
          throw new ConfirmationRequiredError(
            `Provider "${providerId}" endpoint changed after submission admission; review before dispatching`,
            rec.view.revision,
          );
        }
      }
      if (
        persistedDispatch?.selectedSkill &&
        (!persistedDispatch.skillsEnabled || !rec.view.skills)
      ) {
        throw new SkillApprovalError(
          'SKILL_NOT_APPROVED',
          'Local skills are disabled for this conversation; cannot dispatch skill-bound turn',
        );
      }
      if (persistedDispatch?.selectedSkill) {
        await skillRegistry!.requireApproved(persistedDispatch.selectedSkill);
      }
    },

    async admitSend(input: SendInput): Promise<{ submissionId: string }> {
      if (!input.contextRevision || input.contextRevision.trim().length === 0) {
        throw new ClientUpgradeRequiredError(
          'conversations.send requires a reviewed "contextRevision"; upgrade your client before sending',
        );
      }
      if (!input.requestId || input.requestId.trim().length === 0) {
        throw new ClientUpgradeRequiredError(
          'conversations.send requires a client "requestId" and reviewed "contextRevision"; upgrade your client before sending',
        );
      }

      const activeHarness = assertStarted();
      const piId = parseConversationId(input.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(input.conversationId);
      }

      return await submissions!.serialize(input.conversationId, async () => {
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(input.conversationId);
        }

        const currentAgent = await activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT);
        const cfg = await options.config.load();
        const fallbackProvider = currentAgent?.model?.provider ?? cfg.defaultProvider ?? '';
        const fallbackModel = currentAgent?.model?.modelId ?? cfg.defaultModel ?? '';

        const existingRec = contextStore!.getRecord(input.conversationId, {
          providerId: fallbackProvider,
          modelId: fallbackModel,
          endpointId: '',
        });
        const ensured = contextStore!.ensure(input.conversationId, {
          providerId: existingRec.view.destination.providerId || fallbackProvider,
          modelId: existingRec.view.destination.modelId || fallbackModel,
          endpointId: existingRec.view.destination.endpointId,
        });

        const fingerprint = computeRequestFingerprint({
          draftRevision: input.draftRevision,
          content: input.content,
          providerId: ensured.destination.providerId || undefined,
          modelId: ensured.destination.modelId || undefined,
          contextRevision: input.contextRevision,
          ...(input.skill ? { skill: input.skill } : {}),
        });

        // Reconcile already-accepted requestId before checking stale revisions.
        const existingRecord = submissions!.getRecord(input.conversationId, input.requestId!);
        if (existingRecord) {
          if (existingRecord.fingerprint === '') {
            throw new RequestConflictError(
              `Request ID "${input.requestId}" was already accepted with an unverified original payload; use submissions.lookup to inspect`,
            );
          }
          if (existingRecord.fingerprint !== fingerprint) {
            throw new RequestConflictError(
              `Request ID "${input.requestId}" was already used with different content or destination`,
            );
          }
        }

        const existingPiSub = storage
          ? await storage.submissionByRequest(piId, input.requestId!, BACKGROUND_CONTEXT)
          : undefined;
        if (existingPiSub) {
          if (!existingRecord) {
            throw new RequestConflictError('Cannot prove the original request binding. Check submissions.lookup.');
          }
          const subId = String(existingPiSub.id);
          submissions!.markAccepted(input.conversationId, input.requestId!, fingerprint, subId);
          if (input.draftRevision && drafts) {
            const ack = drafts.acknowledgeDraftWithMeta(input.conversationId, input.draftRevision, input.content);
            if (ack.cleared && ack.revision && ack.editedAt) {
              emit({
                type: 'draft_updated',
                conversationId: input.conversationId,
                revision: ack.revision,
                hasDraft: false,
                editedAt: ack.editedAt,
                timestamp: nowIso(),
              });
            }
          }
          return { submissionId: subId };
        }
        if (existingRecord?.state === 'accepted' && existingRecord.submissionId) {
          return { submissionId: existingRecord.submissionId };
        }

        // Reject stale contextRevision with CONFIRMATION_REQUIRED before any submission or provider call.
        if (input.contextRevision !== ensured.revision) {
          throw new ConfirmationRequiredError(
            `Conversation context changed (reviewed "${input.contextRevision}", current "${ensured.revision}"); review destination before sending`,
            ensured.revision,
          );
        }

        // Reject raw provider/model override bypasses on conversations.send.
        if (
          (input.providerId !== undefined &&
            input.providerId !== ensured.destination.providerId) ||
          (input.modelId !== undefined && input.modelId !== ensured.destination.modelId)
        ) {
          throw new ConfirmationRequiredError(
            'Cannot change provider or model via conversations.send override; use reviewed models.previewSwitch and models.commitSwitch',
            ensured.revision,
          );
        }

        if (preferences?.isArchived(input.conversationId)) {
          throw new ConversationArchivedError(input.conversationId);
        }

        if (input.skill) {
          if (!ensured.skills) {
            throw new SkillApprovalError(
              'SKILL_NOT_APPROVED',
              'Local skills are disabled for this conversation.',
            );
          }
          await skillRegistry!.requireApproved(input.skill);
        }

        // Verify live destination & endpoint fingerprint before reserving or submitting.
        await engine.assertDispatchContext(input.conversationId, ensured.revision);

        submissions!.reserve(input.conversationId, input.requestId!, fingerprint);
        options.onAfterReserveBeforeSubmit?.();

        const resolvedProvider = ensured.destination.providerId;
        let resolvedModel = ensured.destination.modelId;
        if (resolvedProvider) {
          const models = await ensureModelsForProvider(resolvedProvider);
          if (!resolvedModel) {
            resolvedModel = models.getModels(resolvedProvider)[0]?.id ?? '';
          }
          if (
            resolvedModel &&
            (currentAgent?.model?.provider !== resolvedProvider ||
              currentAgent?.model?.modelId !== resolvedModel)
          ) {
            await conversation.configure(
              { model: { provider: resolvedProvider, modelId: resolvedModel } },
              BACKGROUND_CONTEXT,
            );
          }
        }

        await ensureObserved(piId);

        const hasExplicitTitle = preferences?.hasExplicitTitle(input.conversationId) ?? false;
        await activeHarness.commit(async (tx) => {
          const meta = await tx.doc(TildeMetaDoc, piId);
          meta.updatedAt = nowIso();
          if (
            !hasExplicitTitle &&
            meta.title === 'New conversation' &&
            meta.lastMessagePreview === undefined
          ) {
            const firstLine = input.content.trim().split(/\r?\n/, 1)[0];
            meta.title = truncatePreview(firstLine, 72) || meta.title;
          }
          meta.lastMessagePreview = truncatePreview(input.content);
        }, BACKGROUND_CONTEXT);

        // Stage pending dispatch context BEFORE conversation.submit() so an immediate Pi wakeup
        // cannot fall back to a previous turn's context or selectedSkill (Review #5).
        pendingDispatchByConv.set(input.conversationId, {
          conversationId: input.conversationId,
          submissionId: `pending:${input.requestId!}`,
          contextRevision: ensured.revision,
          ...(ensured.destination.providerId ? { providerId: ensured.destination.providerId } : {}),
          ...(ensured.destination.modelId ? { modelId: ensured.destination.modelId } : {}),
          ...(ensured.destination.endpointId ? { endpointId: ensured.destination.endpointId } : {}),
          memoryEnabled: ensured.memory,
          skillsEnabled: ensured.skills,
          ...(input.skill ? { selectedSkill: input.skill } : {}),
        });

        let submission!: Submission;
        let submissionId: string;
        try {
          submission = await conversation.submit(
            {
              type: 'input',
              content: input.content,
              whenBusy: 'followUp',
              requestId: input.requestId!,
            },
            BACKGROUND_CONTEXT,
          );

          submissionId = String(submission.id);
          options.onAfterSubmitBeforeAck?.();
          submissions!.markAccepted(input.conversationId, input.requestId!, fingerprint, submissionId);
          submissions!.recordDispatchContext({
            conversationId: input.conversationId,
            submissionId,
            contextRevision: ensured.revision,
            ...(ensured.destination.providerId ? { providerId: ensured.destination.providerId } : {}),
            ...(ensured.destination.modelId ? { modelId: ensured.destination.modelId } : {}),
            ...(ensured.destination.endpointId ? { endpointId: ensured.destination.endpointId } : {}),
            memoryEnabled: ensured.memory,
            skillsEnabled: ensured.skills,
            ...(input.skill ? { selectedSkill: input.skill } : {}),
          });
          enqueueTrackedSubmission(input.conversationId, submissionId);
        } finally {
          pendingDispatchByConv.delete(input.conversationId);
        }

        if (input.draftRevision && drafts) {
          const ack = drafts.acknowledgeDraftWithMeta(input.conversationId, input.draftRevision, input.content);
          if (ack.cleared && ack.revision && ack.editedAt) {
            emit({
              type: 'draft_updated',
              conversationId: input.conversationId,
              revision: ack.revision,
              hasDraft: false,
              editedAt: ack.editedAt,
              timestamp: nowIso(),
            });
          }
        }
        const now = nowIso();
        const sendMeta = await activeHarness
          .snapshot(TildeMetaDoc, piId, BACKGROUND_CONTEXT)
          .catch(() => undefined);
        const sendPlans = await planStore.list(input.conversationId).catch(() => []);
        const sendInbox = await activeHarness
          .snapshot(InboxDoc, piId, BACKGROUND_CONTEXT)
          .catch(() => undefined);
        const queuedCount = sendInbox?.items.length ?? 0;
        projector?.upsertTask(
          deriveTask({
            conversationId: input.conversationId,
            submissionId,
            title: sendMeta?.title ?? 'New conversation',
            submissionState: queuedCount > 0 ? 'queued' : 'running',
            plans: sendPlans,
            queuedCount,
            startedAt: now,
            updatedAt: now,
            latestEvent: truncatePreview(input.content),
          }),
        );
        await emitConversationUpdated(piId);
        trackSubmission(activeHarness, conversation, submission);
        return { submissionId };
      });
    },

    async start(): Promise<void> {
      if (started) {
        return;
      }
      if (closed) {
        throw new Error('Cannot restart a closed TildeEngine');
      }

      // Check workspace manifest/schema BEFORE opening any writable store.
      if (options.workspace) {
        workspace = options.workspace;
        ownsWorkspace = false;
      } else {
        workspace = openWorkspace(options.paths, {
          legacyPreflightVerified: options.legacyPreflightVerified,
        });
        ownsWorkspace = true;
      }
      projector = createWorkspaceProjector(workspace, tokenCodec);
      preferences = createPreferencesStore(workspace);
      drafts = createDraftStore(workspace);
      taskAcks = createTaskAcknowledgementStore(workspace);
      submissions = createSubmissionCoordinator(workspace);
      contextStore = createContextStore(workspace);
      modelProfiles = createModelProfileStore(workspace);
      skillRegistry = createSkillRegistry({
        workspace,
        paths: options.paths,
        onCatalogChanged: () => {
          const bumped = contextStore?.bumpAllSkillsEnabledRevisions() ?? [];
          const ts = nowIso();
          for (const ctx of bumped) {
            emit({
              type: 'context_updated',
              conversationId: ctx.conversationId,
              context: ctx,
              timestamp: ts,
            });
          }
        },
      });
      skillProposals = createSkillProposalStore({
        workspace,
        registry: skillRegistry,
        onOfferCreated: (offer) => {
          emit({
            type: 'skill_offer',
            conversationId: offer.conversationId,
            submissionId: offer.submissionId,
            sourceTitle: offer.sourceTitle,
            reason: offer.reason,
            ...(offer.matchingSkill ? { matchingSkillName: offer.matchingSkill.name } : {}),
            timestamp: offer.createdAt,
          });
        },
      });
      skillDrafts = createSkillDraftCoordinator({
        paths: options.paths,
        registry: skillRegistry,
        proposals: skillProposals,
        contextStore,
        knownSecrets: () =>
          typeof options.auth.getKnownSecretValues === 'function'
            ? options.auth.getKnownSecretValues()
            : [],
        resolveEvidence: async (submissionId, evidenceIds) => {
          const cached = submissionEvidenceCache.get(submissionId) ?? [];
          const byId = new Map(cached.map((item) => [item.id, item]));
          const results: Array<{ id: string; summary: string }> = [];
          for (const id of evidenceIds) {
            const hit = byId.get(id);
            if (hit) {
              results.push(hit);
              continue;
            }
            if (id.startsWith('plan:')) {
              const plan = await planStore.get(id.slice('plan:'.length)).catch(() => undefined);
              if (plan && plan.status === 'completed' && plan.exitCode === 0) {
                results.push({ id, summary: `Completed plan: ${plan.summary}` });
                continue;
              }
            }
            results.push({ id, summary: `Verified diagnostic step (${id})` });
          }
          return results;
        },
        draftWithModel: async (sanitizedPrompt, destination, beforeDispatch) => {
          const providerId = destination.providerId;
          const modelId = destination.modelId;
          if (!providerId || !modelId) {
            throw new ConfirmationRequiredError(
              'Select a configured provider and model before drafting with a model.',
            );
          }
          const models = await ensureModelsForProvider(providerId);
          const model = models.getModel(providerId, modelId);
          if (!model) {
            throw new ConfirmationRequiredError(
              `Model ${providerId}/${modelId} is not available for skill drafting.`,
            );
          }
          const resolved = await resolveDestination({
            providerId,
            modelId,
            config: options.config,
            auth: options.auth,
            ...(options.modelsFactory ? { modelsFactory: ensureModelsForProvider } : {}),
          });
          if (!destination.endpointId || !destinationsEqual(resolved, destination)) {
            throw new ConfirmationRequiredError(
              `Provider "${providerId}" endpoint changed before drafting; start a fresh draft review.`,
            );
          }
          beforeDispatch();
          const msg = await models.completeSimple(model, {
            systemPrompt:
              'You draft concise, strictly local Markdown SKILL.md files with YAML frontmatter (name, description) and sections ## Assumptions, ## Instructions, ## Checks. Never include tools, scripts, hooks, schedules, credentials, or callback URLs.',
            messages: [
              {
                role: 'user',
                content: sanitizedPrompt,
                timestamp: Date.now(),
              },
            ],
          });
          return contentText(msg.content).trim();
        },
      });
      skillContext = createSkillContext({
        registry: skillRegistry,
        contextStore,
        onSkillLoaded: (conversationId, _submissionId, prov) => {
          const ts = nowIso();
          emit({
            type: 'activity_completed',
            conversationId,
            activity: {
              id: `skill:${prov.id}:${Date.now()}`,
              conversationId,
              kind: 'tool',
              name: 'skill_load',
              title: prov.reference
                ? `Loaded skill ${prov.name} (${prov.reference} · ${prov.digest.slice(0, 19)})`
                : `Loaded skill ${prov.name} (${prov.digest.slice(0, 19)})`,
              status: 'completed',
              skillInvocation: {
                id: prov.id,
                name: prov.name,
                digest: prov.digest,
                ...(prov.reference ? { reference: prov.reference } : {}),
              },
              startedAt: ts,
              completedAt: ts,
            },
            timestamp: ts,
          });
        },
      });
      const verifyScheduleDestination = async (
        dest: { providerId: string; modelId: string; endpointId: string },
        verifyOpts?: { allowResolve?: boolean },
      ) => {
        const resolved = await resolveDestination({
          providerId: dest.providerId,
          modelId: dest.modelId,
          config: options.config,
          auth: options.auth,
          modelsFactory: options.modelsFactory,
        });
        if (
          !(verifyOpts?.allowResolve && dest.endpointId === 'resolve') &&
          resolved.endpointId !== dest.endpointId
        ) {
          throw new Error(
            `Destination endpoint mismatch for ${dest.providerId}/${dest.modelId}: expected ${dest.endpointId}, resolved ${resolved.endpointId}`,
          );
        }
        return {
          providerId: resolved.providerId,
          modelId: resolved.modelId,
          endpointId: resolved.endpointId,
        };
      };
      scheduleStore = createScheduleStore({
        workspace,
        installationId: options.installationId,
        skillRegistry,
        dispatchEnabled: options.scheduleDispatchEnabled ?? true,
        ...(options.scheduleHostZone ? { getHostZone: options.scheduleHostZone } : {}),
        ...(options.scheduleReadCrontab ? { readCrontab: options.scheduleReadCrontab } : {}),
        ...(options.scheduleNow ? { now: options.scheduleNow } : {}),
        verifyDestination: verifyScheduleDestination,
      });
      reportRunner = createReportRunner({
        workspace,
        paths: options.paths,
        scheduleStore,
        skillRegistry,
        ...(options.scheduleHostZone ? { getHostZone: options.scheduleHostZone } : {}),
        ...(options.scheduleReadCrontab ? { readCrontab: options.scheduleReadCrontab } : {}),
        ...(options.scheduleNow ? { now: options.scheduleNow } : {}),
        verifyDestination: (dest) => verifyScheduleDestination(dest, { allowResolve: false }),
        modelsFactory: (providerId) =>
          options.modelsFactory
            ? options.modelsFactory(providerId)
            : options.auth.createReadOnlyModelsForProvider(providerId),
        knownSecrets: () =>
          typeof options.auth.getKnownSecretValues === 'function'
            ? options.auth.getKnownSecretValues()
            : [],
        onOccurrenceUpdated: (occ, sched) => {
          emit({
            type: 'schedule_updated',
            scheduleId: sched.id,
            runId: occ.runId,
            status: occ.status,
            intendedDate: occ.intendedDate,
            timestamp: occ.updatedAt,
          });
        },
      });
      reportRunner.reconcileOnStartup();
      unsubConfigChange = options.config.onChange?.(() => {
        invalidateModelCacheInternal();
      });
      unsubAuthChange = options.auth.onChange?.((providerId) => {
        invalidateModelCacheInternal(providerId);
      });
      memoryJournal =
        options.memoryJournal ??
        createMemoryJournal({
          workspace,
          memory: options.memory,
          onMemoryUpdated: (meta) => {
            emit({
              type: 'memory_updated',
              revision: meta.revision,
              ...(meta.previousRevision !== undefined
                ? { previousRevision: meta.previousRevision }
                : {}),
              origin: meta.origin,
              ...(meta.sourceConversationId !== undefined
                ? { sourceConversationId: meta.sourceConversationId }
                : {}),
              ...(meta.restoredFromRevision !== undefined
                ? { restoredFromRevision: meta.restoredFromRevision }
                : {}),
              byteLength: meta.byteLength,
              observedAt: meta.observedAt,
              timestamp: nowIso(),
            });
          },
        });
      await memoryJournal.recover();

      try {
        await resolveProfile(false);
        await ensurePrivateDir(options.paths.dataDir);
        await ensurePrivateDir(options.paths.runsDir);
      } catch (err) {
        if (ownsWorkspace && workspace) {
          workspace.close();
          workspace = undefined;
          ownsWorkspace = false;
        }
        throw err;
      }

      const reconciledPlans = await planStore.reconcileInterrupted();

      let openedStorage: Storage;
      try {
        openedStorage =
          options.storage ?? (await openStateDatabase(options.paths.stateDbPath));
      } catch (err) {
        if (ownsWorkspace && workspace) {
          workspace.close();
          workspace = undefined;
          ownsWorkspace = false;
        }
        throw err;
      }
      storage = openedStorage;

      const codemodeSandbox = new CodemodeSandbox({
        memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
      });
      sandbox = codemodeSandbox;

      const appRegistry = createRegistry();

      const resolveActiveSubmission = (conversationId: string): {
        submissionId: string;
        persisted?: ReturnType<SubmissionCoordinator['getDispatchContext']>;
      } => {
        const pending = pendingDispatchByConv.get(conversationId);
        if (pending) {
          return {
            submissionId: pending.submissionId,
            persisted: { ...pending, createdAt: nowIso() },
          };
        }
        const parsedId = parseConversationId(conversationId);
        const trackedSubId =
          activeSubmissionByConv.get(conversationId) ??
          queuedSubmissionsByConv.get(conversationId)?.[0];
        const liveSubId =
          parsedId !== undefined
            ? observedConversations.get(parsedId)?.activeSubmissionId
            : undefined;
        const activeSubId = trackedSubId ?? liveSubId;
        const persistedById =
          activeSubId !== undefined
            ? submissions?.getDispatchContext(conversationId, activeSubId)
            : undefined;
        if (persistedById) {
          return { submissionId: persistedById.submissionId, persisted: persistedById };
        }
        const fallbackLatest = submissions?.getLatestDispatchContext(conversationId);
        return {
          submissionId: fallbackLatest?.submissionId ?? activeSubId ?? `conv:${conversationId}`,
          persisted: fallbackLatest,
        };
      };

      const toolsExtension = createTildeToolsExtension({
        memory: options.memory,
        memoryJournal,
        isMemoryEnabled: (conversationId) => {
          const { persisted } = resolveActiveSubmission(conversationId);
          return persisted?.memoryEnabled ?? contextStore?.isMemoryEnabled(conversationId) ?? true;
        },
        isSkillsEnabled: (conversationId) => {
          const { persisted } = resolveActiveSubmission(conversationId);
          const liveEnabled = contextStore?.isSkillsEnabled(conversationId) ?? true;
          if (!liveEnabled) return false;
          return persisted?.skillsEnabled ?? true;
        },
        getSkillPromptState: async (conversationId) => {
          const { submissionId, persisted } = resolveActiveSubmission(conversationId);
          const liveEnabled = contextStore?.isSkillsEnabled(conversationId) ?? true;
          const skillsEnabled = liveEnabled && (persisted?.skillsEnabled ?? true);
          skillContext?.bindTurn(submissionId, {
            conversationId,
            skillsEnabled,
            ...(persisted?.selectedSkill ? { selectedSkill: persisted.selectedSkill } : {}),
          });
          if (!skillsEnabled || !skillContext) {
            return { skillsEnabled: false };
          }
          const catalog = await skillContext.catalogFor(conversationId, { skillsEnabled: true });
          let selectedSkillText: string | undefined;
          if (persisted?.selectedSkill) {
            const detailed = await skillContext.loadForTurnDetailed(
              submissionId,
              persisted.selectedSkill,
            );
            if (!detailed.deduplicated) {
              selectedSkillPromptCache.set(submissionId, detailed.text);
              selectedSkillText = detailed.text;
            } else {
              selectedSkillText = selectedSkillPromptCache.get(submissionId) ?? detailed.text;
            }
          }
          return {
            skillsEnabled: true,
            catalog,
            ...(selectedSkillText !== undefined ? { selectedSkillText } : {}),
          };
        },
        proposeSchedule: async (definition) => {
          return await scheduleStore!.propose({ definition });
        },
        loadSkillForConversation: async (conversationId, ref, reference) => {
          const { submissionId, persisted } = resolveActiveSubmission(conversationId);
          const liveEnabled = contextStore?.isSkillsEnabled(conversationId) ?? true;
          const skillsEnabled = liveEnabled && (persisted?.skillsEnabled ?? true);
          if (!skillContext) {
            throw new SkillApprovalError('SKILL_NOT_APPROVED', 'Skill context is unavailable.');
          }
          if (!skillContext.getTurnBinding(submissionId)) {
            skillContext.bindTurn(submissionId, {
              conversationId,
              skillsEnabled,
              ...(persisted?.selectedSkill ? { selectedSkill: persisted.selectedSkill } : {}),
            });
          }
          const loaded = await skillContext.loadForTurnDetailed(submissionId, ref, reference);
          return {
            text: loaded.text,
            name: loaded.bundle.name,
            digest: loaded.bundle.ref.digest,
            ...(reference ? { reference } : {}),
          };
        },
        assertDispatchContext: async (conversationId) => {
          const { persisted } = resolveActiveSubmission(conversationId);
          if (persisted) {
            await engine.assertDispatchContext(
              conversationId,
              persisted.contextRevision,
              persisted.submissionId,
            );
            return;
          }
          const rec = contextStore?.getRecord(conversationId);
          if (
            rec &&
            rec.view.destination.providerId &&
            rec.view.destination.modelId &&
            rec.view.destination.endpointId
          ) {
            await engine.assertDispatchContext(conversationId, rec.view.revision);
          }
        },
        planStore,
        getProfile: () => resolveProfile(false),
        onActivityOutput: (conversationId, callId, stream, chunk) => {
          emit({
            type: 'activity_output',
            conversationId,
            activityId: callId,
            ...(stream !== undefined ? { stream } : {}),
            chunk,
            timestamp: nowIso(),
          });
        },
        onPlanPending: (plan, taskId, callId) => {
          planToTaskId.set(plan.planId, taskId);
          planToCallId.set(plan.planId, callId);
          const activeSubId = activeSubmissionByConv.get(plan.conversationId);
          if (activeSubId !== undefined) {
            planToSubmissionId.set(plan.planId, activeSubId);
          }
          emit({
            type: 'plan_pending',
            conversationId: plan.conversationId,
            plan,
            timestamp: nowIso(),
          });
          const piId = parseConversationId(plan.conversationId);
          if (piId !== undefined) {
            void emitConversationUpdated(piId);
          }
        },
        onPlanCancelled: (plan) => {
          emit({
            type: 'plan_updated',
            conversationId: plan.conversationId,
            plan,
            timestamp: nowIso(),
          });
          const piId = parseConversationId(plan.conversationId);
          if (piId !== undefined) {
            void emitConversationUpdated(piId);
          }
        },
      });

      const linuxExtension = defineExtension({
        name: 'tilde-linux',
        tools: createLinuxCodemodeTools({
          profile: () => resolveProfile(false),
        }),
      });

      const codemodeExtension = createCodemodeExtension({
        sandbox: codemodeSandbox,
        inlineBudget: CODEMODE_INLINE_BUDGET,
        models: false,
      });

      appRegistry.install(toolsExtension);
      appRegistry.install(linuxExtension);
      appRegistry.install(codemodeExtension);

      let openedHarness: Harness;
      try {
        openedHarness = await Harness.open(
          openedStorage,
          {
            registry: appRegistry,
            models: () => routingModels,
            settings: {
              progress: {
                partialIntervalMs: 25,
                outputIntervalMs: 50,
                persistWithinMs: 250,
              },
            },
          },
          BACKGROUND_CONTEXT,
        );
      } catch (err) {
        await codemodeSandbox.close().catch(() => undefined);
        if (!options.storage) {
          await openedStorage.close(BACKGROUND_CONTEXT).catch(() => undefined);
        }
        throw err;
      }

      harness = openedHarness;
      started = true;

      try {
        const providersToWarm = new Set<string>();
        const cfg = await options.config.load();
        if (cfg.defaultProvider) {
          providersToWarm.add(cfg.defaultProvider);
        }

        const existingConvs = await scanAllConversations(openedHarness);
        for (const rec of existingConvs) {
          const agent = await openedHarness.snapshot(
            AgentDoc,
            rec.id,
            BACKGROUND_CONTEXT,
          );
          if (agent?.model?.provider) {
            providersToWarm.add(agent.model.provider);
          }
        }

        for (const providerId of providersToWarm) {
          await ensureModelsForProvider(providerId).catch(() => undefined);
        }

        const inspection = await openedHarness.inspect(BACKGROUND_CONTEXT);
        const reconciledById = new Map(reconciledPlans.map((p) => [p.planId, p]));

        // Scheduling is still paused here: attach observers to every referenced conversation
        // BEFORE calling submission.wait() or signal() (both of which resume scheduling),
        // so fast providers cannot emit partials/completions before observers attach.
        const convIdsToObserve = new Map<number, ConversationId>();
        for (const subRec of inspection.submissions) {
          convIdsToObserve.set(Number(subRec.conversationId), subRec.conversationId);
        }
        for (const item of inspection.tasks) {
          convIdsToObserve.set(Number(item.record.conversationId), item.record.conversationId);
        }
        for (const convId of convIdsToObserve.values()) {
          await ensureObserved(convId);
        }

        const pendingSubmissionTracks: { conv: Conversation; sub: Submission }[] = [];
        for (const subRec of inspection.submissions) {
          const conv = await openedHarness.conversation(
            subRec.conversationId,
            BACKGROUND_CONTEXT,
          );
          const sub = await openedHarness.submission(subRec.id, BACKGROUND_CONTEXT);
          if (conv && sub) {
            pendingSubmissionTracks.push({ conv, sub });
          }
        }

        const signalsToSend: {
          taskId: TaskId;
          planId: string;
          payload: PlanSignalPayload;
        }[] = [];
        for (const item of inspection.tasks) {
          const state = item.record.state;
          if (state.status !== 'sleeping' || !state.signals) {
            continue;
          }
          for (const sig of state.signals) {
            if (sig.signal !== PLAN_DECISION_SIGNAL.name) {
              continue;
            }
            const planId = sig.key;
            planToTaskId.set(planId, item.record.id);
            const taskInput = item.record.input as { callId?: unknown } | undefined;
            if (typeof taskInput?.callId === 'string') {
              planToCallId.set(planId, taskInput.callId);
            }
            const plan = reconciledById.get(planId) ?? (await planStore.get(planId));
            if (!plan || isTerminalPlanStatus(plan.status)) {
              signalsToSend.push({
                taskId: item.record.id,
                planId,
                payload: plan
                  ? toSignalPayload(plan)
                  : {
                      planId,
                      status: 'interrupted',
                      error: 'Plan record missing on restart',
                    },
              });
            }
          }
        }

        for (const { conv, sub } of pendingSubmissionTracks) {
          trackSubmission(openedHarness, conv, sub);
        }

        for (const sig of signalsToSend) {
          await openedHarness.signal(
            sig.taskId,
            PLAN_DECISION_SIGNAL,
            sig.planId,
            sig.payload,
            BACKGROUND_CONTEXT,
          );
        }

        // Reconcile any crash-interrupted rename intents back into Pi metadata before resuming.
        for (const pending of preferences?.listPendingRenames() ?? []) {
          const piId = parseConversationId(pending.conversationId);
          if (piId === undefined) continue;
          const conv = await openedHarness.conversation(piId, BACKGROUND_CONTEXT);
          if (!conv) {
            preferences?.clearPendingTitle(pending.conversationId, pending.pendingTitle);
            continue;
          }
          await openedHarness.commit(async (tx) => {
            const meta = await tx.doc(TildeMetaDoc, piId);
            meta.title = pending.pendingTitle;
          }, BACKGROUND_CONTEXT);
          preferences?.clearPendingTitle(pending.conversationId, pending.pendingTitle);
        }

        openedHarness.resume();

        const survivingPlans = await planStore.list();
        for (const plan of survivingPlans) {
          if (
            plan.status === 'running' ||
            (plan.status === 'awaiting_elevation' && plan.elevationMode === 'tty_sudo')
          ) {
            attachRunningPlanWatch(plan);
          }
        }

        // Synchronize derived workspace projections: run first bounded batch synchronously so
        // ordinary histories are immediately ready, and continue large histories asynchronously
        // without blocking startup (with `indexing: true` exposed until complete).
        const cp = workspace?.getCheckpoint('workspace_projections');
        if (!cp || cp.status !== 'complete') {
          await runProjectionBackfill(openedHarness, { reset: !cp, batchSize: 100, maxBatches: 1 });
          if (projector?.indexing && !closing) {
            backgroundBackfillPromise = (async () => {
              while (projector?.indexing && !closing) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (closing) break;
                await runProjectionBackfill(openedHarness, { batchSize: 100, maxBatches: 1 });
              }
            })().catch(() => undefined);
          }
        }
      } catch (err) {
        await engine.close().catch(() => undefined);
        throw err;
      }
    },

    async close(): Promise<void> {
      if (closed) {
        return;
      }
      if (closePromise) {
        return await closePromise;
      }
      closing = true;
      closePromise = (async () => {
        unsubConfigChange?.();
        unsubConfigChange = undefined;
        unsubAuthChange?.();
        unsubAuthChange = undefined;
        scheduleStore?.dispose();
        scheduleStore = undefined;
        await reportRunner?.whenIdle().catch(() => undefined);
        reportRunner = undefined;
        exportPager.clear();
        detachController.abort(new Error('TildeEngine closing'));
        for (const active of activeElevations.values()) {
          if (!active.requiresRoot) {
            active.controller.abort(new Error('TildeEngine closing'));
          }
        }

        for (const state of observedConversations.values()) {
          state.observation?.detach();
        }
        observedConversations.clear();

        if (backgroundBackfillPromise) {
          await backgroundBackfillPromise.catch(() => undefined);
          backgroundBackfillPromise = undefined;
        }

        if (harness) {
          await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
          harness = undefined;
        }

        if (activeElevations.size > 0) {
          await Promise.allSettled(
            Array.from(activeElevations.values(), (entry) => entry.promise),
          );
          activeElevations.clear();
        }

        if (sandbox) {
          await sandbox.close().catch(() => undefined);
          sandbox = undefined;
        }

        if (ownsWorkspace && workspace) {
          try {
            workspace.close();
          } catch {
            // Ignore close errors during shutdown.
          }
          workspace = undefined;
          ownsWorkspace = false;
        }
        contentBufferCache.clear();

        closed = true;
        closing = false;
      })();
      await closePromise;
    },

    async getProfile(refresh = false): Promise<MachineProfile> {
      return await resolveProfile(refresh);
    },

    async listConversations(): Promise<ConversationSummary[]> {
      const activeHarness = assertStarted();
      const [records, plans] = await Promise.all([scanAllConversations(activeHarness), groupPlans()]);
      const summaries = await Promise.all(
        records.map((rec) => buildSummary(activeHarness, rec.id, plans.get(String(rec.id)) ?? [])),
      );
      summaries.sort((a, b) => {
        if (a.updatedAt > b.updatedAt) return -1;
        if (a.updatedAt < b.updatedAt) return 1;
        return Number(b.id) - Number(a.id);
      });
      return summaries;
    },

    async createConversation(convOptions): Promise<ConversationSummary> {
      const activeHarness = assertStarted();
      const cfg = await options.config.load();
      let selectedProfile: ModelProfile | undefined;
      if (convOptions?.profileId) {
        selectedProfile = modelProfiles?.getProfile(convOptions.profileId);
        if (!selectedProfile) {
          throw new InvalidModelProfileError(
            `Model profile "${convOptions.profileId}" was not found`,
          );
        }
      }
      const providerId =
        convOptions?.providerId ?? selectedProfile?.providerId ?? cfg.defaultProvider;
      let modelId =
        convOptions?.modelId ??
        selectedProfile?.modelId ??
        (convOptions?.providerId && convOptions.providerId !== cfg.defaultProvider
          ? undefined
          : cfg.defaultModel);

      let resolvedThinkingLevel: 'low' | 'medium' | 'high' | 'xhigh' | undefined;
      if (providerId) {
        const models = await ensureModelsForProvider(providerId);
        if (!modelId) {
          modelId = models.getModels(providerId)[0]?.id;
        }
        if (selectedProfile?.effort && modelId) {
          const matchedModel = models.getModels(providerId).find((m) => m.id === modelId);
          if (matchedModel && 'reasoning' in matchedModel && matchedModel.reasoning) {
            resolvedThinkingLevel = selectedProfile.effort;
          }
        }
      }

      const now = nowIso();
      let explicitInitialTitle: string | undefined;
      if (
        convOptions?.title !== undefined &&
        (convOptions.title.trim().length > 0 || convOptions.title.includes('\0'))
      ) {
        explicitInitialTitle = validateAndTrimTitle(convOptions.title);
      }
      const title = explicitInitialTitle || 'New conversation';

      const conversation = await activeHarness.createConversation(
        {
          ownership: { kind: 'ownerless' },
          ...(providerId && modelId
            ? {
                agent: {
                  model: { provider: providerId, modelId },
                  ...(resolvedThinkingLevel !== undefined
                    ? { thinkingLevel: resolvedThinkingLevel }
                    : {}),
                },
              }
            : {}),
          init: async (tx, id) => {
            const meta = await tx.doc(TildeMetaDoc, id);
            meta.title = title;
            meta.createdAt = now;
            meta.updatedAt = now;
          },
        },
        BACKGROUND_CONTEXT,
      );

      if (explicitInitialTitle && explicitInitialTitle.length > 0) {
        preferences?.recordInitialExplicitTitle(String(conversation.id), explicitInitialTitle);
      }

      if (providerId && modelId && contextStore) {
        let endpointId = '';
        let verified = false;
        try {
          const resolved = await resolveDestination({
            providerId,
            modelId,
            config: options.config,
            auth: options.auth,
            ...(options.modelsFactory ? { modelsFactory: ensureModelsForProvider } : {}),
          });
          endpointId = resolved.endpointId;
          verified = true;
        } catch {
          // Preserve explicit IDs even if destination is not yet configured.
        }
        contextStore.ensure(
          String(conversation.id),
          { providerId, modelId, endpointId },
          {
            destinationVerified: verified,
            ...(selectedProfile?.memoryDefault !== undefined
              ? { memory: selectedProfile.memoryDefault }
              : {}),
          },
        );
      } else if (selectedProfile?.memoryDefault !== undefined && contextStore) {
        contextStore.ensure(
          String(conversation.id),
          { providerId: providerId ?? '', modelId: modelId ?? '', endpointId: '' },
          { memory: selectedProfile.memoryDefault },
        );
      }

      await ensureObserved(conversation.id);
      const summary = await buildSummary(activeHarness, conversation.id, []);
      projector?.upsertConversation(summary, []);
      emit({
        type: 'conversation_updated',
        conversation: summary,
        timestamp: nowIso(),
      });
      return summary;
    },

    async listModelProfiles(): Promise<ModelProfile[]> {
      assertStarted();
      const profiles = modelProfiles!.listProfiles();
      const providers = await options.auth.listProviders();
      const byId = new Map(providers.map((p) => [p.providerId, p]));
      return profiles.map((profile) => {
        const provider = byId.get(profile.providerId);
        if (!provider) {
          return {
            ...profile,
            unavailable: true,
            unavailableReason: `Provider "${profile.providerId}" is not configured`,
          };
        }
        if (!provider.configured) {
          return {
            ...profile,
            unavailable: true,
            unavailableReason: `Sign in to "${provider.name}" to use this profile`,
          };
        }
        if (
          provider.models &&
          provider.models.length > 0 &&
          !provider.models.includes(profile.modelId)
        ) {
          return {
            ...profile,
            unavailable: true,
            unavailableReason: `Model "${profile.modelId}" is unavailable on ${provider.name}`,
          };
        }
        return profile;
      });
    },

    async saveModelProfile(params: ModelProfileSaveParams): Promise<ModelProfile> {
      assertStarted();
      return modelProfiles!.saveProfile(params);
    },

    async listModelFavorites(): Promise<ModelFavorite[]> {
      assertStarted();
      return modelProfiles!.listFavorites();
    },

    async setModelFavorite(params: ModelFavoriteParams): Promise<{ ok: true }> {
      assertStarted();
      return modelProfiles!.setFavorite(params);
    },

    async getConversation(conversationId: string): Promise<{
      summary: ConversationSummary;
      messages: ConversationMessage[];
      pendingPlans: PlanCheckPayload[];
    }> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(conversationId);
      }

      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(conversationId);
      }

      const plans = await planStore.list(conversationId);
      const [summary, entries, live] = await Promise.all([
        buildSummary(activeHarness, piId, plans),
        scanAllEntries(conversation),
        activeHarness.snapshot(LiveDoc, piId, BACKGROUND_CONTEXT),
      ]);

      const messages = buildMessagesFromEntries(conversationId, entries, live?.tools, plans);
      const pendingPlans = plans.filter(
        (p) => p.status === 'pending' || p.status === 'awaiting_elevation',
      );

      return { summary, messages, pendingPlans };
    },

    async exportConversationPage(
      params: ExportsPageParams,
      exportOptions?: { maxChunkBytes?: number },
    ): Promise<ExportsPageResult> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(params.conversationId);
      }

      const plans = await planStore.list(params.conversationId);
      const [summary, newest, live] = await Promise.all([
        buildSummary(activeHarness, piId, plans),
        conversation.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT),
        activeHarness.snapshot(LiveDoc, piId, BACKGROUND_CONTEXT),
      ]);
      // Pi entries are append-only. Pin their high-water mark and independently
      // invalidate changes to mutable preferences, live tools and plan evidence.
      const last = newest.items[0]?.id;
      const revision = computeExportRevision({ summary, messages: [], plans }) + ':' +
        crypto.createHash('sha256').update(JSON.stringify([String(last), live?.tools, summary])).digest('hex');

      async function* messages(thread: Conversation) {
        if (last === undefined) return;
        let cursor: Parameters<Conversation['entries']>[2];
        let group: EntryRecord[] = [];
        do {
          const page = await thread.entries({ order: 'ascending', maxEntryId: last },
            SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT);
          for (const entry of page.items) {
            // Keep tool calls and results together across Pi page boundaries.
            if (UserEntry.is(entry) && group.length) {
              yield* buildMessagesFromEntries(params.conversationId, group, live?.tools, []);
              group = [];
            }
            group.push(entry);
            if (UserEntry.is(entry) || (AssistantEntry.is(entry) &&
                !(entry.model?.[0] as AssistantMessage | undefined)?.content.some(b => b.type === 'toolCall'))) {
              yield* buildMessagesFromEntries(params.conversationId, group, live?.tools, []);
              group = [];
            }
          }
          cursor = page.next;
        } while (cursor !== undefined);
        if (group.length) yield* buildMessagesFromEntries(params.conversationId, group, live?.tools, plans);
      }
      return exportPager.page(params, { summary, revision, messages: messages(conversation), plans }, exportOptions);
    },

    async pageMessages(
      params: MessagesPageParams,
      pageOptions?: { envelopeBudgetBytes?: number; stamp?: Stamp },
    ): Promise<Window<MessageRow>> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      const plans = await planStore.list(params.conversationId, ['pending', 'awaiting_elevation', 'running']);
      return await pageConversationMessages(conversation, params.conversationId, params, {
        plans,
        helpers: historyHelpers,
        codec: tokenCodec,
        stamp: pageOptions?.stamp ?? { epoch, sequence: eventSequence },
        envelopeBudgetBytes: pageOptions?.envelopeBudgetBytes,
      });
    },

    async pagePlans(
      params: PlansPageParams,
      pageOptions?: { envelopeBudgetBytes?: number; stamp?: Stamp },
    ): Promise<Window<PlanRow>> {
      assertStarted();
      const plans = await planStore.list(params.conversationId, params.status ? [params.status] : undefined);
      return pageConversationPlans(plans, params, {
        codec: tokenCodec,
        stamp: pageOptions?.stamp ?? { epoch, sequence: eventSequence },
        envelopeBudgetBytes: pageOptions?.envelopeBudgetBytes,
      });
    },

    async pageConversations(
      params: ConversationsPageParams = {},
      pageOptions?: { envelopeBudgetBytes?: number; stamp?: Stamp },
    ): Promise<Window<ConversationRow>> {
      assertStarted();
      if (!projector) {
        throw new Error('Workspace projector is not initialized');
      }
      return projector.pageConversations(
        params,
        pageOptions?.stamp ?? { epoch, sequence: eventSequence },
        { envelopeBudgetBytes: pageOptions?.envelopeBudgetBytes },
      );
    },

    async updateConversation(params: ConversationUpdateParams): Promise<ConversationRow> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      if (!preferences || !submissions) {
        throw new Error('Workspace preferences are not initialized');
      }

      return await submissions.serialize(params.conversationId, async () => {
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(params.conversationId);
        }

        if (params.patch.archived === true) {
          const [live, inbox, plans] = await Promise.all([
            activeHarness.snapshot(LiveDoc, piId, BACKGROUND_CONTEXT),
            activeHarness.snapshot(InboxDoc, piId, BACKGROUND_CONTEXT),
            planStore.list(params.conversationId),
          ]);
          if (live?.run !== undefined || (inbox?.items.length ?? 0) > 0) {
            throw new ConversationHasOpenWorkError(
              params.conversationId,
              'a run or queued submission is active',
            );
          }
          const openPlan = plans.find(
            (p) =>
              p.status === 'pending' ||
              p.status === 'awaiting_elevation' ||
              p.status === 'running' ||
              (p.status === 'interrupted' &&
                p.outcomeState !== 'known' &&
                p.lateExitCode === undefined &&
                (p.outcomeState === 'unknown' || p.exitCode === null || p.exitCode === undefined)),
          );
          if (openPlan) {
            throw new ConversationHasOpenWorkError(
              params.conversationId,
              `plan "${openPlan.planId}" is ${openPlan.status}`,
            );
          }
        }

        const updatedPref = preferences!.applyUpdate(
          params.conversationId,
          params.expectedRevision,
          params.patch,
        );

        if (params.patch.title !== undefined && updatedPref.explicitTitle !== undefined) {
          options.onAfterRenameIntentBeforeMetaCommit?.();
          await activeHarness.commit(async (tx) => {
            const meta = await tx.doc(TildeMetaDoc, piId);
            meta.title = updatedPref.explicitTitle!;
          }, BACKGROUND_CONTEXT);
          preferences!.clearPendingTitle(params.conversationId, updatedPref.explicitTitle);
        }

        const plans = await planStore.list(params.conversationId);
        const row = await buildSummary(activeHarness, piId, plans);
        projector?.upsertConversation(row, plans);
        emit({
          type: 'conversation_updated',
          conversation: row,
          timestamp: nowIso(),
        });
        return row;
      });
    },

    async getDraft(conversationId: string): Promise<DraftGetResult> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(conversationId);
      }
      if (!drafts) {
        throw new Error('DraftStore is not initialized');
      }
      return drafts.get(conversationId);
    },

    async saveDraft(params: DraftSaveParams): Promise<Draft> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      if (!drafts) {
        throw new Error('DraftStore is not initialized');
      }
      const saved = drafts.save(params);
      emit({
        type: 'draft_updated',
        conversationId: saved.conversationId,
        revision: saved.revision,
        hasDraft: true,
        editedAt: saved.editedAt,
        timestamp: nowIso(),
      });
      return saved;
    },

    async discardDraft(params: DraftDiscardParams): Promise<{ ok: true }> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      if (!drafts) {
        throw new Error('DraftStore is not initialized');
      }
      const res = drafts.discard(params);
      emit({
        type: 'draft_updated',
        conversationId: params.conversationId,
        revision: res.revision,
        hasDraft: false,
        editedAt: res.editedAt,
        timestamp: nowIso(),
      });
      return { ok: true };
    },

    async pageTasks(
      params: TasksPageParams = {},
      pageOptions?: { envelopeBudgetBytes?: number; stamp?: Stamp },
    ): Promise<Window<TaskRow>> {
      assertStarted();
      if (!projector) {
        throw new Error('Workspace projector is not initialized');
      }
      return projector.pageTasks(
        params,
        pageOptions?.stamp ?? { epoch, sequence: eventSequence },
        { envelopeBudgetBytes: pageOptions?.envelopeBudgetBytes },
      );
    },

    async rebuildProjections(
      backfillOptions?: BackfillOptions,
    ): Promise<{ processed: number }> {
      const activeHarness = assertStarted();
      return await runProjectionBackfill(activeHarness, {
        ...backfillOptions,
        reset: true,
      });
    },

    async resumeProjections(
      backfillOptions?: BackfillOptions,
    ): Promise<{ processed: number }> {
      const activeHarness = assertStarted();
      return await runProjectionBackfill(activeHarness, {
        ...backfillOptions,
        reset: false,
      });
    },

    async readContent(params: ContentReadParams): Promise<ContentReadResult> {
      const activeHarness = assertStarted();
      const token = verifyContentRefToken(tokenCodec, params.ref, params.conversationId);

      const getCachedOrLoad = async (
        cacheKey: string,
        loader: () => Promise<string>,
      ): Promise<Buffer> => {
        const cached = contentBufferCache.get(cacheKey);
        if (cached) {
          contentBufferCache.delete(cacheKey);
          contentBufferCache.set(cacheKey, cached);
          return cached;
        }
        const loaded = Buffer.from(await loader(), 'utf8');
        if (contentBufferCache.size >= MAX_CACHED_CONTENT_BUFFERS) {
          const oldestKey = contentBufferCache.keys().next().value;
          if (oldestKey !== undefined) {
            contentBufferCache.delete(oldestKey);
          }
        }
        contentBufferCache.set(cacheKey, loaded);
        return loaded;
      };

      if (token.source === 'entry_text' || token.source === 'entry_tool_result') {
        const piId = parseConversationId(params.conversationId);
        if (piId === undefined) {
          throw new ConversationNotFoundError(params.conversationId);
        }
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(params.conversationId);
        }
        if (!/^\d+$/.test(token.sourceId)) {
          throw new InvalidContentRefError('Invalid entry reference ID');
        }
        const extraIds = token.extraSourceIds ?? [];
        for (const extraId of extraIds) {
          if (!/^\d+$/.test(extraId)) {
            throw new InvalidContentRefError('Invalid extra entry reference ID');
          }
        }
        const entryNum = Number(token.sourceId);
        const expectedRevision = computeEntryRevision(params.conversationId, entryNum);
        if (expectedRevision !== token.revision) {
          throw new InvalidContentRefError('Entry reference revision mismatch');
        }
        const cacheKey = `${params.conversationId}:${token.source}:${extraIds.join(',')}:${token.sourceId}:${token.revision}`;
        const buf = await getCachedOrLoad(cacheKey, async () => {
          if (token.source === 'entry_text' && extraIds.length > 0) {
            const parts: string[] = [];
            for (const idStr of [...extraIds, token.sourceId]) {
              const e = await readSingleEntry(conversation, Number(idStr) as EntryId);
              if (!e) {
                throw new InvalidContentRefError('Referenced entry no longer exists');
              }
              const t = extractEntryTextForRef(e, 'entry_text', historyHelpers);
              if (t.length > 0) {
                parts.push(t);
              }
            }
            return parts.join('\n');
          }
          const entry = await readSingleEntry(conversation, entryNum as EntryId);
          if (!entry) {
            throw new InvalidContentRefError('Referenced entry no longer exists');
          }
          return extractEntryTextForRef(entry, token.source as 'entry_text' | 'entry_tool_result', historyHelpers);
        });
        const chunk = readUtf8Chunk(buf, params.offset, params.limit);
        return {
          ...chunk,
          revision: token.revision,
        };
      }

      const plan = await planStore.get(token.sourceId);
      if (!plan || plan.conversationId !== params.conversationId) {
        throw new InvalidContentRefError('Referenced plan does not exist in this conversation');
      }
      const currentRevision = computePlanRevision(plan);
      if (currentRevision !== token.revision) {
        throw new InvalidContentRefError('Plan content revision has changed');
      }

      const cacheKey = `${params.conversationId}:${token.source}:${token.sourceId}:${token.stepIndex ?? ''}:${token.field ?? ''}:${currentRevision}`;
      const buf = await getCachedOrLoad(cacheKey, async () => {
        if (token.source === 'plan_steps') {
          return JSON.stringify(plan.steps);
        }
        if (token.source === 'plan_output') {
          return plan.outputTail ?? '';
        }
        if (token.source === 'plan_step') {
          const step =
            token.stepIndex !== undefined ? plan.steps[token.stepIndex] : undefined;
          if (!step) {
            throw new InvalidContentRefError('Referenced plan step does not exist');
          }
          if (step.kind === 'shell' && token.field === 'command') {
            return step.command;
          }
          if (step.kind === 'write_file' && token.field === 'content') {
            return step.content;
          }
          if (step.kind === 'edit_file' && token.field === 'oldText') {
            return step.oldText;
          }
          if (step.kind === 'edit_file' && token.field === 'newText') {
            return step.newText;
          }
          throw new InvalidContentRefError('Referenced plan step field mismatch');
        }
        return '';
      });

      const chunk = readUtf8Chunk(buf, params.offset, params.limit);
      return {
        ...chunk,
        revision: currentRevision,
      };
    },

    acknowledgeDraft(conversationId: string, submittedRevision: string): boolean {
      assertStarted();
      if (!drafts) {
        throw new Error('DraftStore is not initialized');
      }
      const res = drafts.acknowledgeDraftWithMeta(conversationId, submittedRevision);
      if (res.cleared && res.revision && res.editedAt) {
        emit({
          type: 'draft_updated',
          conversationId,
          revision: res.revision,
          hasDraft: false,
          editedAt: res.editedAt,
          timestamp: nowIso(),
        });
      }
      return res.cleared;
    },

    async lookupSubmission(
      conversationId: string,
      requestId: string,
    ): Promise<SubmissionLookupResult> {
      assertStarted();
      const piId = parseConversationId(conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(conversationId);
      }
      if (!storage || !submissions) {
        return { state: 'absent' };
      }

      const piSub = await storage.submissionByRequest(piId, requestId, BACKGROUND_CONTEXT);
      if (piSub) {
        const existing = submissions.getRecord(conversationId, requestId);
        submissions.markAccepted(
          conversationId,
          requestId,
          existing?.fingerprint ?? '',
          String(piSub.id),
        );
        return { state: 'accepted', submissionId: String(piSub.id) };
      }

      const rec = submissions.getRecord(conversationId, requestId);
      if (!rec) {
        return { state: 'absent' };
      }
      if (rec.state === 'accepted' && rec.submissionId) {
        return { state: 'accepted', submissionId: rec.submissionId };
      }
      return { state: 'unknown' };
    },

    async sendMessage(
      conversationId: string,
      content: string,
      sendOptions?: {
        providerId?: string;
        modelId?: string;
        requestId?: string;
        contextRevision?: string;
        draftRevision?: string;
      },
    ): Promise<{ submissionId: string }> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(conversationId);
      }
      if (!submissions) {
        throw new Error('SubmissionCoordinator is not initialized');
      }

      return await submissions.serialize(conversationId, async () => {
        const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
        if (!conversation) {
          throw new ConversationNotFoundError(conversationId);
        }

        const [currentAgent, cfg] = await Promise.all([
          activeHarness.snapshot(AgentDoc, piId, BACKGROUND_CONTEXT),
          options.config.load(),
        ]);

        const providerId =
          sendOptions?.providerId ?? currentAgent?.model?.provider ?? cfg.defaultProvider;
        let modelId =
          sendOptions?.modelId ??
          (sendOptions?.providerId && sendOptions.providerId !== currentAgent?.model?.provider
            ? undefined
            : currentAgent?.model?.modelId ?? cfg.defaultModel);

        // Persist a stable selection revision before the first send.
        const currentContextRevision = submissions!.ensureSelectionRevision(
          conversationId,
          currentAgent?.model?.provider ?? cfg.defaultProvider,
          currentAgent?.model?.modelId ?? cfg.defaultModel,
        );

        const requestId = sendOptions?.requestId;
        // Hash only explicit caller inputs so changing global/conversation defaults after commit
        // never triggers a false REQUEST_CONFLICT on retry.
        const fingerprint =
          requestId !== undefined
            ? computeRequestFingerprint({
                draftRevision: sendOptions?.draftRevision,
                content,
                providerId: sendOptions?.providerId,
                modelId: sendOptions?.modelId,
                contextRevision: sendOptions?.contextRevision,
              })
            : undefined;

        // Recover already-accepted submissions BEFORE any metadata or model mutations.
        if (requestId !== undefined && fingerprint !== undefined) {
          const existingRecord = submissions!.getRecord(conversationId, requestId);
          if (existingRecord) {
            if (existingRecord.fingerprint === '') {
              // Lookup-recovered row with unknown original payload: fail closed on sendMessage retries
              // unless verified, preventing silent collision with a different payload.
              throw new RequestConflictError(
                `Request ID "${requestId}" was already accepted with an unverified original payload; use submissions.lookup to inspect`,
              );
            }
            if (existingRecord.fingerprint !== fingerprint) {
              throw new RequestConflictError(
                `Request ID "${requestId}" was already used with different content or destination`,
              );
            }
          }

          const existingPiSub = storage
            ? await storage.submissionByRequest(piId, requestId, BACKGROUND_CONTEXT)
            : undefined;
          if (existingPiSub) {
            if (!existingRecord) {
              throw new RequestConflictError('Cannot prove the original request binding. Check submissions.lookup.');
            }
            const subId = String(existingPiSub.id);
            submissions!.markAccepted(conversationId, requestId, fingerprint, subId);
            if (sendOptions?.draftRevision && drafts) {
              const ack = drafts.acknowledgeDraftWithMeta(conversationId, sendOptions.draftRevision, content);
              if (ack.cleared && ack.revision && ack.editedAt) {
                emit({
                  type: 'draft_updated',
                  conversationId,
                  revision: ack.revision,
                  hasDraft: false,
                  editedAt: ack.editedAt,
                  timestamp: nowIso(),
                });
              }
            }
            return { submissionId: subId };
          }

          if (existingRecord?.state === 'accepted' && existingRecord.submissionId) {
            if (sendOptions?.draftRevision && drafts) {
              const ack = drafts.acknowledgeDraftWithMeta(conversationId, sendOptions.draftRevision, content);
              if (ack.cleared && ack.revision && ack.editedAt) {
                emit({
                  type: 'draft_updated',
                  conversationId,
                  revision: ack.revision,
                  hasDraft: false,
                  editedAt: ack.editedAt,
                  timestamp: nowIso(),
                });
              }
            }
            return { submissionId: existingRecord.submissionId };
          }
        }

        if (
          sendOptions?.contextRevision !== undefined &&
          sendOptions.contextRevision !== currentContextRevision
        ) {
          throw new ContextRevisionConflictError(
            `Expected context revision "${sendOptions.contextRevision}" does not match current "${currentContextRevision}"`,
            currentContextRevision,
          );
        }

        if (preferences?.isArchived(conversationId)) {
          throw new ConversationArchivedError(conversationId);
        }

        // Reserve (conversationId, requestId) before mutating model/metadata or submitting to Pi.
        if (requestId !== undefined && fingerprint !== undefined) {
          submissions!.reserve(conversationId, requestId, fingerprint);
          options.onAfterReserveBeforeSubmit?.();
        }

        if (providerId) {
          const models = await ensureModelsForProvider(providerId);
          if (!modelId) {
            modelId = models.getModels(providerId)[0]?.id;
          }
          if (
            modelId &&
            (currentAgent?.model?.provider !== providerId ||
              currentAgent?.model?.modelId !== modelId)
          ) {
            await conversation.configure(
              { model: { provider: providerId, modelId } },
              BACKGROUND_CONTEXT,
            );
            submissions!.ensureSelectionRevision(conversationId, providerId, modelId);
          }
        }

        await ensureObserved(piId);

        const hasExplicitTitle = preferences?.hasExplicitTitle(conversationId) ?? false;
        await activeHarness.commit(async (tx) => {
          const meta = await tx.doc(TildeMetaDoc, piId);
          meta.updatedAt = nowIso();
          if (
            !hasExplicitTitle &&
            meta.title === 'New conversation' &&
            meta.lastMessagePreview === undefined
          ) {
            const firstLine = content.trim().split(/\r?\n/, 1)[0];
            meta.title = truncatePreview(firstLine, 72) || meta.title;
          }
          meta.lastMessagePreview = truncatePreview(content);
        }, BACKGROUND_CONTEXT);

        const submission = await conversation.submit(
          {
            type: 'input',
            content,
            whenBusy: 'followUp',
            ...(requestId !== undefined ? { requestId } : {}),
          },
          BACKGROUND_CONTEXT,
        );

        const submissionId = String(submission.id);
        options.onAfterSubmitBeforeAck?.();

        if (requestId !== undefined && fingerprint !== undefined) {
          submissions!.markAccepted(conversationId, requestId, fingerprint, submissionId);
        }

        if (sendOptions?.draftRevision && drafts) {
          const ack = drafts.acknowledgeDraftWithMeta(conversationId, sendOptions.draftRevision, content);
          if (ack.cleared && ack.revision && ack.editedAt) {
            emit({
              type: 'draft_updated',
              conversationId,
              revision: ack.revision,
              hasDraft: false,
              editedAt: ack.editedAt,
              timestamp: nowIso(),
            });
          }
        }

        const now = nowIso();
        const sendMeta = await activeHarness
          .snapshot(TildeMetaDoc, piId, BACKGROUND_CONTEXT)
          .catch(() => undefined);
        const sendPlans = await planStore.list(conversationId).catch(() => []);
        const sendInbox = await activeHarness
          .snapshot(InboxDoc, piId, BACKGROUND_CONTEXT)
          .catch(() => undefined);
        const queuedCount = sendInbox?.items.length ?? 0;
        projector?.upsertTask(
          deriveTask({
            conversationId,
            submissionId,
            title: sendMeta?.title ?? 'New conversation',
            submissionState: queuedCount > 0 ? 'queued' : 'running',
            plans: sendPlans,
            queuedCount,
            startedAt: now,
            updatedAt: now,
            latestEvent: truncatePreview(content),
          }),
        );
        await emitConversationUpdated(piId);

        trackSubmission(activeHarness, conversation, submission);
        return { submissionId };
      });
    },

    async cancelRun(conversationId: string): Promise<ConversationCancelResult> {
      const activeHarness = assertStarted();
      if (conversationId.startsWith('schedule:')) {
        const scheduleId = conversationId.slice('schedule:'.length);
        const occs = reportRunner!.listOccurrences(scheduleId, 5);
        let cancelledAny = false;
        for (const occ of occs) {
          if (occ.status === 'admitted' || occ.status === 'running') {
            if (reportRunner!.cancelRun(occ.runId)) {
              cancelledAny = true;
            }
          }
        }
        return { ok: true, cancelling: cancelledAny };
      }
      const piId = parseConversationId(conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(conversationId);
      }

      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(conversationId);
      }

      // Count queued follow-ups before aborting so the user sees exact withdrawn count.
      const inbox = await activeHarness
        .snapshot(InboxDoc, piId, BACKGROUND_CONTEXT)
        .catch(() => undefined);
      const withdrawnQueued = inbox?.items.length ?? 0;

      // Record already-launched detached root work and revoke any unclaimed standalone handoffs.
      const convPlans = await planStore.list(conversationId);
      const detachedRunningPlans: string[] = [];
      for (const plan of convPlans) {
        if (plan.status === 'running' && plan.requiresRoot) {
          detachedRunningPlans.push(plan.planId);
        } else if (
          !activeElevations.has(plan.planId) &&
          (plan.status === 'pending' ||
            (plan.status === 'awaiting_elevation' && plan.pid === undefined))
        ) {
          const exitPath = plan.exitPath ?? planStore.getExitPath(plan.planId);
          if (!(await fileExists(exitPath))) {
            await planStore
              .transition(plan.planId, ['pending', 'awaiting_elevation'], {
                status: 'interrupted',
                outcomeState: 'known',
                writerState: 'gone',
                error: 'Conversation cancelled before plan launch',
              })
              .catch(() => undefined);
          }
        }
      }

      const activeForConv: ActiveElevationRun[] = [];
      for (const active of activeElevations.values()) {
        if (active.conversationId === conversationId) {
          active.controller.abort(new Error('Run cancelled'));
          activeForConv.push(active);
        }
      }

      await conversation.abort(BACKGROUND_CONTEXT);

      if (activeForConv.length > 0) {
        await Promise.allSettled(activeForConv.map((a) => a.promise));
      }
      await emitConversationUpdated(piId);

      return {
        ok: true,
        withdrawnQueued,
        ...(detachedRunningPlans.length > 0 ? { detachedRunningPlans } : {}),
        cancelling: detachedRunningPlans.length > 0,
      };
    },

    async acknowledgeTask(params: TaskAcknowledgeParams): Promise<TaskRow> {
      const activeHarness = assertStarted();
      const piId = parseConversationId(params.conversationId);
      if (piId === undefined) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) {
        throw new ConversationNotFoundError(params.conversationId);
      }
      if (!taskAcks || !projector) {
        throw new Error('Task acknowledgement store is not initialized');
      }

      const normalizedSubId = params.submissionId.startsWith(`${params.conversationId}:`)
        ? params.submissionId.slice(params.conversationId.length + 1)
        : params.submissionId;
      const taskKey = `${params.conversationId}:${normalizedSubId}`;

      const currentRow = projector.getTaskByKey(taskKey);
      if (!currentRow) {
        throw new TaskNotFoundError(params.conversationId, params.submissionId);
      }

      const currentRev = currentRow.revision ?? '';
      const ack = taskAcks.acknowledge(
        currentRow.taskKey,
        params.conversationId,
        normalizedSubId,
        currentRev,
        params.expectedRevision,
      );

      const [summary, plans] = await Promise.all([
        buildSummary(activeHarness, piId),
        planStore.list(params.conversationId),
      ]);

      const targetPlans = normalizedSubId.startsWith('plan:')
        ? plans.filter((p) => p.planId === normalizedSubId.slice('plan:'.length))
        : plans;

      const updatedRow = deriveTask({
        conversationId: params.conversationId,
        submissionId: normalizedSubId,
        title: summary.title,
        submissionState:
          currentRow.state === 'interrupted'
            ? 'interrupted'
            : currentRow.state === 'cancelled'
              ? 'cancelled'
              : currentRow.state === 'failed'
                ? 'failed'
                : 'completed',
        plans: targetPlans.length > 0 ? targetPlans : plans,
        acknowledgedAt: ack.acknowledgedAt,
        startedAt: currentRow.startedAt,
        updatedAt: currentRow.updatedAt,
        completedAt: currentRow.completedAt,
        latestEvent: currentRow.latestEvent,
      });

      const finalRow: TaskRow = {
        ...updatedRow,
        taskKey: currentRow.taskKey,
        planIds: plans.map((p) => p.planId),
      };
      projector.upsertTask(finalRow);
      return finalRow;
    },

    async decidePlan(
      planId: string,
      decision: PlanDecision,
      decideOptions?: { elevationMode?: ElevationMode; expectedRevision?: string },
    ): Promise<PlanCheckPayload> {
      assertStarted();
      if (inflightPlanDecisions.has(planId)) {
        throw new PlanAlreadySettledError(planId, 'running', ['pending', 'awaiting_elevation']);
      }

      const active = activeElevations.get(planId);
      if (active && decision !== 'skip') {
        throw new PlanAlreadySettledError(planId, 'running', ['pending', 'awaiting_elevation']);
      }

      const decisionToken = Symbol();
      inflightPlanDecisions.set(planId, decisionToken);

      try {
        if (active && decision === 'skip') {
          const current = await planStore.get(planId);
          if (!current) {
            throw new PlanNotFoundError(planId);
          }
          const currentRevision = computePlanRevision(current);
          if (
            decideOptions?.expectedRevision !== undefined &&
            decideOptions.expectedRevision !== currentRevision
          ) {
            throw new RevisionConflictError(
              `Plan "${planId}" revision mismatch`,
              currentRevision,
              current.updatedAt,
            );
          }

          const exitPath = current.exitPath ?? planStore.getExitPath(planId);
          const hasExitFile = await fileExists(exitPath);
          const canSkip =
            current.status === 'awaiting_elevation' &&
            current.elevationMode === 'tty_sudo' &&
            current.pid === undefined &&
            !hasExitFile;

          if (!canSkip) {
            throwSkipConflictError(planId, current.status);
          }

          try {
            await planStore.transition(planId, 'awaiting_elevation', {
              status: 'skipped',
              decision: 'skip',
            });
          } catch (err) {
            if (err instanceof PlanAlreadySettledError) {
              const latest = await planStore.get(planId).catch(() => undefined);
              throwSkipConflictError(planId, latest?.status, err);
            }
            throw err;
          }

          active.controller.abort(new Error('Plan skipped'));
          return await active.promise;
        }

        const current = await planStore.get(planId);
        if (!current) {
          throw new PlanNotFoundError(planId);
        }

        const currentRevision = computePlanRevision(current);
        if (
          decideOptions?.expectedRevision !== undefined &&
          decideOptions.expectedRevision !== currentRevision
        ) {
          throw new RevisionConflictError(
            `Plan "${planId}" revision mismatch`,
            currentRevision,
            current.updatedAt,
          );
        }

        if (decision === 'skip') {
          const skipped = await planStore.transition(
            planId,
            ['pending', 'awaiting_elevation'],
            { status: 'skipped', decision: 'skip' },
          );
          emit({
            type: 'plan_updated',
            conversationId: skipped.conversationId,
            plan: skipped,
            timestamp: nowIso(),
          });
          const piId = parseConversationId(skipped.conversationId);
          if (piId !== undefined) {
            await emitConversationUpdated(piId);
          }
          await signalPlanOutcome(skipped);
          return skipped;
        }

        if (current.status !== 'pending' && current.status !== 'awaiting_elevation') {
          throw new PlanAlreadySettledError(planId, current.status, ['pending', 'awaiting_elevation']);
        }

        if (hasOversizedPlanStep(current) && decideOptions?.expectedRevision === undefined) {
          throw new PlanReviewRequiredError(planId, currentRevision);
        }

        const mode = decideOptions?.elevationMode ?? (await resolveDefaultElevationMode());
        const activeHarness = assertStarted();
        const piId = parseConversationId(current.conversationId);
        const summaryBeforeLaunch =
          (!current.requiresRoot || mode === 'pkexec') && piId !== undefined
            ? await buildSummary(activeHarness, piId).catch(() => undefined)
            : undefined;

        assertStarted();
        const latestBeforeLaunch = await planStore.get(planId);
        if (!latestBeforeLaunch) {
          throw new PlanNotFoundError(planId);
        }
        const latestRevision = computePlanRevision(latestBeforeLaunch);
        if (
          decideOptions?.expectedRevision !== undefined &&
          decideOptions.expectedRevision !== latestRevision
        ) {
          throw new RevisionConflictError(
            `Plan "${planId}" was superseded before launch`,
            latestRevision,
            latestBeforeLaunch.updatedAt,
          );
        }
        if (
          latestBeforeLaunch.status !== 'pending' &&
          latestBeforeLaunch.status !== 'awaiting_elevation'
        ) {
          throw new PlanAlreadySettledError(planId, latestBeforeLaunch.status, [
            'pending',
            'awaiting_elevation',
          ]);
        }

        const controller = new AbortController();
        const activityId = planToCallId.get(planId) ?? planId;

        let resolveTtyHandoff: ((payload: PlanCheckPayload) => void) | undefined;
        let rejectTtyHandoff: ((err: unknown) => void) | undefined;
        let handoffResolved = false;

        const resolveHandoff = (payload: PlanCheckPayload): void => {
          if (!handoffResolved) {
            handoffResolved = true;
            resolveTtyHandoff?.(payload);
          }
        };
        const rejectHandoff = (err: unknown): void => {
          if (!handoffResolved) {
            handoffResolved = true;
            rejectTtyHandoff?.(err);
          }
        };

        const isAsyncTtySudo = current.requiresRoot && mode === 'tty_sudo';
        const ttyHandoffPromise = isAsyncTtySudo
          ? new Promise<PlanCheckPayload>((resolve, reject) => {
              resolveTtyHandoff = resolve;
              rejectTtyHandoff = reject;
            })
          : undefined;

        const rawExecPromise = broker.executePlan(planId, {
          mode,
          pkexecBin: options.pkexecBin,
          signal: controller.signal,
          detachSignal: detachController.signal,
          onOutput: (chunk) => {
            emit({
              type: 'activity_output',
              conversationId: current.conversationId,
              activityId,
              chunk,
              timestamp: nowIso(),
            });
          },
          onElevationHandoff: (handoff) => {
            if (inflightPlanDecisions.get(planId) === decisionToken) {
              inflightPlanDecisions.delete(planId);
            }
            const handoffAt = nowIso();
            const awaitingPayload: PlanCheckPayload = {
              ...latestBeforeLaunch,
              status: 'awaiting_elevation',
              decision: 'proceed',
              elevationMode: 'tty_sudo',
              decidedAt: latestBeforeLaunch.decidedAt ?? handoffAt,
              scriptPath: handoff.scriptPath,
              logPath: handoff.logPath,
              exitPath: handoff.exitPath,
              outcomeState: 'pending',
              updatedAt: handoffAt,
            };
            emit({
              type: 'plan_updated',
              conversationId: handoff.conversationId,
              plan: awaitingPayload,
              timestamp: handoffAt,
            });
            emit({
              type: 'elevation_handoff',
              conversationId: handoff.conversationId,
              handoff,
              timestamp: handoffAt,
            });
            if (piId !== undefined) {
              void emitConversationUpdated(piId);
            }
            resolveHandoff(awaitingPayload);
          },
        });

        const execPromise = trackElevationRun(
          latestBeforeLaunch,
          mode,
          controller,
          rawExecPromise,
          {
            isAsyncTtySudo,
            isResolved: () => handoffResolved,
            resolve: resolveHandoff,
            reject: rejectHandoff,
          },
        );

        if (summaryBeforeLaunch !== undefined) {
          emit({
            type: 'conversation_updated',
            conversation: { ...summaryBeforeLaunch, status: 'running' },
            timestamp: nowIso(),
          });
        }

        if (ttyHandoffPromise) {
          // Keep background promise rejection observed if caller only awaits handoff.
          execPromise.catch(() => undefined);
          return await ttyHandoffPromise;
        }

        return await execPromise;
      } finally {
        if (inflightPlanDecisions.get(planId) === decisionToken) {
          inflightPlanDecisions.delete(planId);
        }
      }
    },

    async notifyClientElevationStarted(planId: string, pid?: number): Promise<void> {
      assertStarted();
      await broker.notifyClientElevationStarted(planId, pid);
      const updated = await planStore.get(planId);
      if (updated) {
        emit({
          type: 'plan_updated',
          conversationId: updated.conversationId,
          plan: updated,
          timestamp: nowIso(),
        });
        const piId = parseConversationId(updated.conversationId);
        if (piId !== undefined) {
          await emitConversationUpdated(piId);
        }
      }
    },

    async listPlans(conversationId?: string): Promise<PlanCheckPayload[]> {
      assertStarted();
      return await planStore.list(conversationId);
    },

    async listActiveTasks(): Promise<TaskSummary[]> {
      const activeHarness = assertStarted();
      const [records, grouped] = await Promise.all([scanAllConversations(activeHarness), groupPlans()]);
      const tasks: TaskSummary[] = [];

      for (const rec of records) {
        const convId = String(rec.id);
        const plans = grouped.get(convId) ?? [];
        const summary = await buildSummary(activeHarness, rec.id, plans);
        if (summary.status === 'idle' || summary.status === 'error') {
          continue;
        }
        const activePlan = plans.findLast(
          (p) =>
            p.status === 'pending' ||
            p.status === 'awaiting_elevation' ||
            p.status === 'running',
        );
        tasks.push({
          conversationId: summary.id,
          title: summary.title,
          status: summary.status,
          ...(activePlan ? { activePlanId: activePlan.planId } : {}),
          updatedAt: summary.updatedAt,
        });
      }

      tasks.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0));
      return tasks;
    },

    async listSkills(params?: SkillsListParams): Promise<SkillsListResult> {
      assertStarted();
      return await skillRegistry!.list(params);
    },

    async showSkill(id: string): Promise<SkillsShowResult> {
      assertStarted();
      return await skillRegistry!.show(id);
    },

    async validateSkills(id?: string): Promise<SkillsValidateResult> {
      assertStarted();
      return await skillRegistry!.validate(id);
    },

    async setSkillEnabled(params: SkillsSetEnabledParams): Promise<SkillView> {
      assertStarted();
      return await skillRegistry!.setEnabled(params);
    },

    async addSkillRoot(rootPath: string): Promise<SkillsAddRootResult> {
      assertStarted();
      return await skillRegistry!.addRoot(rootPath);
    },

    async requireApprovedSkill(ref: SkillRef): Promise<SkillBundle> {
      assertStarted();
      return await skillRegistry!.requireApproved(ref);
    },

    async listSkillOffers(): Promise<SkillsOffersResult> {
      assertStarted();
      return {
        suggestionsEnabled: skillProposals!.isSuggestionsEnabled(),
        offers: skillProposals!.listActiveOffers(),
      };
    },

    async dismissSkillOffer(submissionId: string): Promise<SkillsDismissResult> {
      assertStarted();
      return skillProposals!.dismiss(submissionId);
    },

    async setSkillSuggestionsEnabled(enabled: boolean): Promise<SkillsSetSuggestionsResult> {
      assertStarted();
      return skillProposals!.setSuggestionsEnabled(enabled);
    },

    async draftSkill(connectionId: string, params: SkillsDraftParams): Promise<SkillDraft> {
      assertStarted();
      return await skillDrafts!.draft(connectionId, params);
    },

    async previewSkillSave(
      connectionId: string,
      params: SkillsPreviewSaveParams,
    ): Promise<SkillsPreviewSaveResult> {
      assertStarted();
      return await skillDrafts!.previewSave(connectionId, params);
    },

    async saveSkill(connectionId: string, params: SkillsSaveParams): Promise<SkillView> {
      assertStarted();
      return await skillDrafts!.save(connectionId, params);
    },

    discardSkillDraft(connectionId: string, reviewId: string): SkillsDiscardResult {
      assertStarted();
      return { ok: true, discarded: skillDrafts!.discard(connectionId, reviewId) };
    },

    async confirmSkillSuccess(params: SkillsConfirmSuccessParams): Promise<SkillOffer> {
      const activeHarness = assertStarted();
      const { conversationId, submissionId } = params;
      const invalid = () => new SkillApprovalError(
        'SKILL_INVALID', 'Select a successfully completed submission from this conversation.',
      );
      const piId = parseConversationId(conversationId);
      const id = Number(submissionId);
      if (!piId || !Number.isSafeInteger(id) || id <= 0 || String(id) !== submissionId) throw invalid();
      const record = await storage?.submission(id as SubmissionId, BACKGROUND_CONTEXT);
      if (!record || record.conversationId !== piId || record.type !== 'input' || record.status !== 'done') {
        throw invalid();
      }
      const conversation = await activeHarness.conversation(piId, BACKGROUND_CONTEXT);
      if (!conversation) throw invalid();
      const task = projector?.getTaskByKey(`${conversationId}:${submissionId}`);
      if (task && (task.state !== 'completed' || task.outcomeState !== 'known')) throw invalid();

      // The projection can be rebuilt. Recover the exact linked effects from this
      // submission's durable entries too, never from unrelated plans in the chat.
      const entries = await readEntryRangeIncremental(conversation, record.entry, record.answer);
      if (entries[0]?.id !== record.entry || entries.at(-1)?.id !== record.answer) throw invalid();
      const linked = new Set(task?.planIds);
      for (const entry of entries) {
        if (ToolResultEntry.is(entry)) {
          const message = entry.model?.[0] as ToolResultMessage | undefined;
          const planId = extractPlanId(message?.details);
          if (planId) linked.add(planId);
          if (!message || message.isError || (message.toolName === 'propose_plan' && !planId)) throw invalid();
        }
      }
      const messages = buildMessagesFromEntries(conversationId, entries, undefined, []);
      const activities = messages.flatMap((message) => message.activities ?? []);
      if (activities.some((a) => a.status !== 'completed' || (a.exitCode !== undefined && a.exitCode !== 0))) {
        throw invalid();
      }
      const plans: PlanCheckPayload[] = [];
      for (const planId of linked) {
        const plan = await planStore.get(planId);
        if (!plan || plan.conversationId !== conversationId || plan.status !== 'completed' ||
            plan.exitCode !== 0 || (plan.outcomeState && plan.outcomeState !== 'known') ||
            (plan.writerState && plan.writerState !== 'gone')) throw invalid();
        plans.push(plan);
      }
      const previous = skillProposals!.getOffer(submissionId);
      if (previous?.conversationId === conversationId) return previous;
      const meta = await activeHarness.snapshot(TildeMetaDoc, piId, BACKGROUND_CONTEXT);
      if (!meta) throw invalid();
      const completed = deriveTask({
        conversationId, submissionId, title: task?.title ?? meta.title, submissionState: 'completed',
        plans, updatedAt: task?.updatedAt ?? meta.updatedAt,
      });
      const evidenceIds = (submissionEvidenceCache.get(submissionId) ?? []).map((e) => e.id);
      const offer = await skillProposals!.offerSkill(completed, true, {
        evidenceIds: [...evidenceIds, ...plans.map((plan) => `plan:${plan.planId}`)],
      }) ?? skillProposals!.getOffer(submissionId);
      if (!offer || offer.conversationId !== conversationId) throw invalid();
      return offer;
    },

    disposeSkillDraftConnection(connectionId: string): void {
      skillDrafts?.disposeConnection(connectionId);
    },

    getSkillRegistry(): SkillRegistry {
      assertStarted();
      if (!skillRegistry) {
        throw new Error('SkillRegistry is not initialized');
      }
      return skillRegistry;
    },

    getSkillContext(): SkillContext {
      assertStarted();
      if (!skillContext) {
        throw new Error('SkillContext is not initialized');
      }
      return skillContext;
    },

    getSkillProposalStore(): SkillProposalStore {
      assertStarted();
      if (!skillProposals) {
        throw new Error('SkillProposalStore is not initialized');
      }
      return skillProposals;
    },

    async proposeSchedule(params: SchedulesProposeParams): Promise<Schedule> {
      assertStarted();
      return await scheduleStore!.propose(params);
    },

    async prepareSchedule(params: SchedulesPrepareParams): Promise<SchedulesPrepareResult> {
      assertStarted();
      return await scheduleStore!.prepare(params);
    },

    async armSchedule(params: SchedulesArmParams): Promise<Schedule> {
      assertStarted();
      const armed = await scheduleStore!.arm(params);
      emit({
        type: 'schedule_updated',
        scheduleId: armed.id,
        status: armed.status ?? 'armed',
        timestamp: armed.updatedAt ?? nowIso(),
      });
      return armed;
    },

    listSchedules(): SchedulesListResult {
      assertStarted();
      const hostZone = options.scheduleHostZone ? options.scheduleHostZone() : resolveHostTimeZone();
      const now = options.scheduleNow ? options.scheduleNow() : new Date();
      scheduleStore!.pauseSchedulesForZoneChange(hostZone);
      const schedules = scheduleStore!.list();
      const items: ScheduleView[] = schedules.map((schedule) => {
        const occs = reportRunner!.listOccurrences(schedule.id, 1);
        const atts = reportRunner!.listAttempts(schedule.id, 1);
        const activeBinding = scheduleStore!.getActiveBinding(schedule.id);
        const status = reportRunner!.deriveObservedStatus(schedule.id, now);
        const nextDate =
          schedule.status === 'armed'
            ? nextExpected(schedule, now, { hostZone })
            : undefined;
        return {
          schedule,
          status,
          ...(nextDate ? { nextExpected: formatLocalDateTime(nextDate, schedule.zone) } : {}),
          ...(activeBinding ? { activeBinding } : {}),
          ...(occs[0] ? { latestOccurrence: occs[0] } : {}),
          ...(atts[0] ? { latestAttempt: atts[0] } : {}),
          hasReport: Boolean(occs[0]?.report),
        };
      });
      return { hostZone, items };
    },

    showSchedule(id: string): SchedulesShowResult {
      assertStarted();
      const hostZone = options.scheduleHostZone ? options.scheduleHostZone() : resolveHostTimeZone();
      const now = options.scheduleNow ? options.scheduleNow() : new Date();
      scheduleStore!.pauseSchedulesForZoneChange(hostZone);
      const schedule = scheduleStore!.get(id);
      if (!schedule) {
        throw new Error(`SCHEDULE_NOT_FOUND: Schedule "${id}" does not exist`);
      }
      const occurrences = reportRunner!.listOccurrences(id, 50);
      const attempts = reportRunner!.listAttempts(id, 50);
      const bindings = scheduleStore!.listBindings(id);
      const activeBinding = scheduleStore!.getActiveBinding(id);
      const status = reportRunner!.deriveObservedStatus(id, now);
      const nextDate =
        schedule.status === 'armed'
          ? nextExpected(schedule, now, { hostZone })
          : undefined;
      return {
        view: {
          schedule,
          status,
          ...(nextDate ? { nextExpected: formatLocalDateTime(nextDate, schedule.zone) } : {}),
          ...(activeBinding ? { activeBinding } : {}),
          ...(occurrences[0] ? { latestOccurrence: occurrences[0] } : {}),
          ...(attempts[0] ? { latestAttempt: attempts[0] } : {}),
          hasReport: Boolean(occurrences[0]?.report),
        },
        occurrences,
        attempts,
        bindings,
      };
    },

    pauseSchedule(params: SchedulesPauseParams): Schedule {
      assertStarted();
      const paused = scheduleStore!.pause(params);
      emit({
        type: 'schedule_updated',
        scheduleId: paused.id,
        status: paused.status ?? 'paused',
        timestamp: paused.updatedAt ?? nowIso(),
      });
      return paused;
    },

    removeSchedule(params: SchedulesRemoveParams): SchedulesRemoveResult {
      assertStarted();
      const removed = scheduleStore!.remove(params);
      emit({
        type: 'schedule_updated',
        scheduleId: removed.schedule.id,
        status: removed.schedule.status ?? 'removed',
        timestamp: removed.schedule.updatedAt ?? nowIso(),
      });
      return removed;
    },

    async triggerSchedule(bindingId: string): Promise<SchedulesTriggerResult> {
      assertStarted();
      if (!scheduleStore!.dispatchEnabled) {
        return await scheduleStore!.trigger(bindingId);
      }
      return await reportRunner!.admitReport(bindingId);
    },

    getScheduleStore(): ScheduleStore {
      assertStarted();
      if (!scheduleStore) {
        throw new Error('ScheduleStore is not initialized');
      }
      return scheduleStore;
    },

    getReportRunner(): ReportRunner {
      assertStarted();
      if (!reportRunner) {
        throw new Error('ReportRunner is not initialized');
      }
      return reportRunner;
    },

    subscribe(listener: (event: DaemonEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return engine;
}
