import type {
  ConversationMessage,
  ConversationSummary,
  MessageRow,
  PlanCheckPayload,
  PlanRow,
  PlanStep,
  Revision,
  Stamp,
  TildeEvent,
} from '@tilde/protocol';
import type { TildeTransport } from './transport.js';

export const MAX_EVENT_BUFFER = 256;
export const MAX_SEEN_EVENT_IDS = 512;

export interface DaemonCapabilities {
  historyPages: boolean;
  workspacePages: boolean;
  preferences: boolean;
  raw: string[];
}

export function detectCapabilities(health: unknown): DaemonCapabilities {
  const raw =
    typeof health === 'object' &&
    health !== null &&
    Array.isArray((health as { capabilities?: unknown }).capabilities)
      ? ((health as { capabilities: unknown[] }).capabilities.filter(
          (c): c is string => typeof c === 'string',
        ))
      : [];
  return {
    historyPages: raw.includes('history.pages'),
    workspacePages: raw.includes('workspace.pages'),
    preferences: raw.includes('workspace.preferences'),
    raw,
  };
}

export function isErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === code
  );
}

export function isMethodNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { rpcCode?: unknown; code?: unknown };
  return e.rpcCode === -32601 || e.code === 'METHOD_NOT_FOUND';
}

export function messageRowToConversationMessage(row: MessageRow): ConversationMessage & {
  contentRef?: MessageRow['contentRef'];
} {
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role,
    content: row.content,
    ...(row.contentRef ? { contentRef: row.contentRef } : {}),
    createdAt: row.createdAt,
    ...(row.activities ? { activities: row.activities } : {}),
    ...(row.planId ? { planId: row.planId } : {}),
  };
}

export function planRowToPayload(row: PlanRow): PlanCheckPayload {
  return {
    planId: row.planId,
    conversationId: row.conversationId,
    summary: row.summary,
    ...(row.warning !== undefined ? { warning: row.warning } : {}),
    requiresRoot: row.requiresRoot,
    steps: row.steps.map((s) => {
      if (s.kind === 'shell') {
        return { kind: 'shell', command: s.command, ...(s.cwd ? { cwd: s.cwd } : {}) };
      }
      if (s.kind === 'write_file') {
        return { kind: 'write_file', path: s.path, content: s.content };
      }
      return { kind: 'edit_file', path: s.path, oldText: s.oldText, newText: s.newText };
    }),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.decidedAt !== undefined ? { decidedAt: row.decidedAt } : {}),
    ...(row.completedAt !== undefined ? { completedAt: row.completedAt } : {}),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.elevationMode !== undefined ? { elevationMode: row.elevationMode } : {}),
    ...(row.pid !== undefined ? { pid: row.pid } : {}),
    ...(row.exitCode !== undefined ? { exitCode: row.exitCode } : {}),
    ...(row.outputTail !== undefined ? { outputTail: row.outputTail } : {}),
    ...(row.error !== undefined ? { error: row.error } : {}),
    ...(row.outcomeState !== undefined ? { outcomeState: row.outcomeState } : {}),
    ...(row.writerState !== undefined ? { writerState: row.writerState } : {}),
    ...(row.lateExitCode !== undefined ? { lateExitCode: row.lateExitCode } : {}),
    ...(row.lateResolvedAt !== undefined ? { lateResolvedAt: row.lateResolvedAt } : {}),
  };
}

export function planRowHasExternalizedSteps(row: PlanRow): boolean {
  if (row.stepsRef) return true;
  if (row.totalSteps !== undefined && row.totalSteps !== row.steps.length) return true;
  for (const step of row.steps) {
    if (step.kind === 'shell' && step.commandRef) return true;
    if (step.kind === 'write_file' && step.contentRef) return true;
    if (step.kind === 'edit_file' && (step.oldTextRef || step.newTextRef)) return true;
  }
  return false;
}

async function readAllContentRefChunks(
  transport: TildeTransport,
  conversationId: string,
  ref: string,
): Promise<string> {
  let offset = 0;
  const chunks: string[] = [];
  while (true) {
    const res = await transport.call('content.read', {
      conversationId,
      ref,
      offset,
    });
    chunks.push(res.text);
    if (res.eof) {
      return chunks.join('');
    }
    if (res.nextOffset <= offset) {
      throw new Error(`Incomplete content read for reference "${ref}"`);
    }
    offset = res.nextOffset;
  }
}

/**
 * Resolves EVERY step (including every externalized ContentRef) of a frozen plan
 * for the exact revision before enabling approval. Fails closed if any step or chunk
 * is unavailable or if the revision no longer matches.
 */
export async function inspectPlan(
  transport: TildeTransport,
  conversationId: string,
  id: string,
  revision: Revision,
): Promise<PlanCheckPayload> {
  let cursor: string | undefined;
  let targetRow: PlanRow | undefined;

  while (true) {
    const page = await transport.call('plans.page', {
      conversationId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const match = page.items.find((p) => p.planId === id);
    if (match) {
      targetRow = match;
      break;
    }
    if (!page.later) {
      break;
    }
    cursor = page.later;
  }

  if (!targetRow) {
    throw new Error(`PLAN_NOT_FOUND: plan "${id}" is not available`);
  }
  if (targetRow.revision !== revision) {
    const err = Object.assign(
      new Error(`REVISION_CONFLICT: plan "${id}" revision changed`),
      { code: 'REVISION_CONFLICT', currentRevision: targetRow.revision },
    );
    throw err;
  }

  if (targetRow.stepsRef) {
    const rawSteps = await readAllContentRefChunks(
      transport,
      conversationId,
      targetRow.stepsRef.ref,
    );
    const parsedSteps = JSON.parse(rawSteps) as PlanStep[];
    if (
      !Array.isArray(parsedSteps) ||
      (targetRow.totalSteps !== undefined && parsedSteps.length !== targetRow.totalSteps)
    ) {
      throw new Error(`INCOMPLETE_PLAN_STEPS: plan "${id}" steps could not be fully verified`);
    }
    const base = planRowToPayload(targetRow);
    return {
      ...base,
      steps: parsedSteps,
    };
  }
  if (targetRow.totalSteps !== undefined && targetRow.steps.length < targetRow.totalSteps) {
    throw new Error(`INCOMPLETE_PLAN_STEPS: plan "${id}" steps are truncated without a stepsRef`);
  }

  const resolvedSteps: PlanStep[] = [];
  for (const step of targetRow.steps) {
    if (step.kind === 'shell') {
      const command = step.commandRef
        ? await readAllContentRefChunks(transport, conversationId, step.commandRef.ref)
        : step.command;
      resolvedSteps.push({
        kind: 'shell',
        command,
        ...(step.cwd !== undefined ? { cwd: step.cwd } : {}),
      });
    } else if (step.kind === 'write_file') {
      const content = step.contentRef
        ? await readAllContentRefChunks(transport, conversationId, step.contentRef.ref)
        : step.content;
      resolvedSteps.push({
        kind: 'write_file',
        path: step.path,
        content,
      });
    } else {
      const oldText = step.oldTextRef
        ? await readAllContentRefChunks(transport, conversationId, step.oldTextRef.ref)
        : step.oldText;
      const newText = step.newTextRef
        ? await readAllContentRefChunks(transport, conversationId, step.newTextRef.ref)
        : step.newText;
      resolvedSteps.push({
        kind: 'edit_file',
        path: step.path,
        oldText,
        newText,
      });
    }
  }

  const base = planRowToPayload(targetRow);
  return {
    ...base,
    steps: resolvedSteps,
  };
}

/**
 * Prepends earlier messages before current messages while strictly deduplicating by stable ID.
 */
export function mergeUniqueMessages<T extends { id: string }>(
  earlier: readonly T[],
  existing: readonly T[],
): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const msg of earlier) {
    if (!seen.has(msg.id)) {
      seen.add(msg.id);
      merged.push(msg);
    }
  }
  for (const msg of existing) {
    if (!seen.has(msg.id)) {
      seen.add(msg.id);
      merged.push(msg);
    }
  }
  return merged;
}

export interface ThreadSnapshotPayload {
  summary: ConversationSummary;
  messages: ConversationMessage[];
  pendingPlans: PlanCheckPayload[];
  pendingPlanRevisions?: Record<string, string>;
  incompletePlanIds?: string[];
  plansError?: string;
  earlier?: string;
  anchor?: string;
}

export interface PagedThreadControllerDeps {
  transport: TildeTransport;
  getCapabilities(): DaemonCapabilities;
  getConversationSummary(id: string): ConversationSummary | undefined;
  onSelectPending(id: string): void;
  onThreadLoaded(snapshot: ThreadSnapshotPayload): void;
  onEarlierLoaded(payload: {
    conversationId: string;
    messages: ConversationMessage[];
    earlier?: string;
    anchor?: string;
  }): void;
  onLoadingEarlierChange(loading: boolean): void;
  onEventReady(event: TildeEvent): void;
  onResyncNeeded(reason: 'gap' | 'overflow' | 'epoch'): void;
}

export interface PagedThreadController {
  openThread(id: string, anchor?: string): Promise<void>;
  loadEarlier(): Promise<void>;
  handleEvent(event: TildeEvent): void;
  setFirstVisibleId(id: string | undefined): void;
  getFirstVisibleId(): string | undefined;
  getActiveConversationId(): string | undefined;
  readFullContent(conversationId: string, ref: string): Promise<string>;
  invalidate(): void;
  reset(): void;
}

export function createPagedThreadController(
  deps: PagedThreadControllerDeps,
): PagedThreadController {
  let generation = 0;
  let activeConversationId: string | undefined;
  let firstVisibleId: string | undefined;
  let earlierCursor: string | undefined;
  let watermark: Stamp | undefined;
  let lastSeenStamp: Stamp | undefined;
  let loadingSnapshot = false;
  let loadingEarlier = false;
  let bufferOverflowed = false;
  const eventBuffer: TildeEvent[] = [];
  const seenEventIds: string[] = [];
  const seenEventIdSet = new Set<string>();

  const rememberEventId = (eventId: string | undefined): boolean => {
    if (!eventId) return false;
    if (seenEventIdSet.has(eventId)) return true;
    seenEventIdSet.add(eventId);
    seenEventIds.push(eventId);
    if (seenEventIds.length > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.shift();
      if (oldest) seenEventIdSet.delete(oldest);
    }
    return false;
  };

  const shouldIgnoreEventByWatermark = (event: TildeEvent): boolean => {
    if (
      event.type === 'oauth_completed' ||
      event.type === 'oauth_failed' ||
      event.type === 'events_resync'
    ) {
      return false;
    }
    const stamp = event.stamp;
    if (!stamp || !watermark) return false;
    return stamp.epoch === watermark.epoch && stamp.sequence <= watermark.sequence;
  };

  const checkStampContinuity = (event: TildeEvent): 'gap' | 'epoch' | undefined => {
    if (
      event.type === 'oauth_completed' ||
      event.type === 'oauth_failed' ||
      event.type === 'events_resync'
    ) {
      return undefined;
    }
    const stamp = event.stamp;
    if (!stamp) return undefined;
    const prev = lastSeenStamp ?? watermark;
    if (!prev) {
      lastSeenStamp = stamp;
      return undefined;
    }
    if (stamp.epoch !== prev.epoch) {
      return 'epoch';
    }
    if (stamp.sequence > prev.sequence + 1) {
      return 'gap';
    }
    if (stamp.sequence > prev.sequence) {
      lastSeenStamp = stamp;
    }
    return undefined;
  };

  const openThread = async (id: string, anchor?: string): Promise<void> => {
    const gen = ++generation;
    activeConversationId = id;
    firstVisibleId = anchor;
    earlierCursor = undefined;
    loadingSnapshot = true;
    loadingEarlier = false;
    bufferOverflowed = false;
    eventBuffer.length = 0;
    deps.onSelectPending(id);

    const caps = deps.getCapabilities();
    try {
      if (caps.historyPages) {
        const fetchPendingPlans = async () => {
          const rows = new Map<string, PlanRow>();
          for (const status of ['pending', 'awaiting_elevation'] as const) {
            let cursor: string | undefined;
            do {
              const page = await deps.transport.call('plans.page', {
                conversationId: id, status, ...(cursor ? { cursor } : {}),
              });
              for (const row of page.items) rows.set(row.planId, row);
              cursor = page.later;
            } while (cursor);
          }
          return [...rows.values()];
        };
        let plansError: string | undefined;
        const [msgPage, planRows] = await Promise.all([
          deps.transport.call('messages.page', {
            conversationId: id,
            ...(anchor !== undefined ? { anchor } : {}),
          }),
          fetchPendingPlans().catch((err: unknown) => {
            plansError = err instanceof Error ? err.message : String(err);
            return [] as PlanRow[];
          }),
        ]);
        if (gen !== generation || activeConversationId !== id) {
          return;
        }
        const messages = msgPage.items.map(messageRowToConversationMessage);
        const pendingRows = planRows.filter(
          (p) => p.status === 'pending' || p.status === 'awaiting_elevation',
        );
        const pendingPlans = pendingRows.map(planRowToPayload);
        const pendingPlanRevisions: Record<string, string> = {};
        const incompletePlanIds: string[] = [];
        for (const row of pendingRows) {
          if (row.revision) {
            pendingPlanRevisions[row.planId] = row.revision;
          }
          if (planRowHasExternalizedSteps(row)) {
            incompletePlanIds.push(row.planId);
          }
        }
        const existingSummary = deps.getConversationSummary(id);
        const now = new Date().toISOString();
        const summary: ConversationSummary = existingSummary ?? {
          id,
          title: 'Conversation',
          status: pendingPlans.some((p) => p.status === 'awaiting_elevation')
            ? 'awaiting_elevation'
            : pendingPlans.length > 0
              ? 'awaiting_plan'
              : 'idle',
          createdAt: messages[0]?.createdAt ?? now,
          updatedAt: messages[messages.length - 1]?.createdAt ?? now,
        };

        earlierCursor = msgPage.earlier;
        watermark = msgPage.stamp;
        lastSeenStamp = msgPage.stamp;
        if (anchor && messages.some((m) => m.id === anchor)) {
          firstVisibleId = anchor;
        } else if (!firstVisibleId && messages.length > 0) {
          firstVisibleId = messages[0]!.id;
        }
        loadingSnapshot = false;

        deps.onThreadLoaded({
          summary,
          messages,
          pendingPlans,
          pendingPlanRevisions,
          incompletePlanIds,
          ...(plansError !== undefined ? { plansError } : {}),
          earlier: msgPage.earlier,
          anchor: firstVisibleId,
        });
      } else {
        const result = await deps.transport.call('conversations.get', { conversationId: id });
        if (gen !== generation || activeConversationId !== id) {
          return;
        }
        earlierCursor = undefined;
        if (!firstVisibleId && result.messages.length > 0) {
          firstVisibleId = result.messages[0]!.id;
        }
        loadingSnapshot = false;
        deps.onThreadLoaded({
          summary: result.summary,
          messages: result.messages,
          pendingPlans: result.pendingPlans,
          anchor: firstVisibleId,
        });
      }

      if (bufferOverflowed) {
        bufferOverflowed = false;
        eventBuffer.length = 0;
        deps.onResyncNeeded('overflow');
        return;
      }

      const pendingEvents = eventBuffer.splice(0);
      for (const ev of pendingEvents) {
        if (gen !== generation) return;
        handleEvent(ev);
      }
    } catch (err) {
      if (gen === generation) {
        loadingSnapshot = false;
        eventBuffer.length = 0;
        if (isMethodNotFound(err) && caps.historyPages) {
          // Fallback cleanly if an older daemon rejected messages.page.
          try {
            const legacy = await deps.transport.call('conversations.get', { conversationId: id });
            if (gen !== generation || activeConversationId !== id) return;
            deps.onThreadLoaded({
              summary: legacy.summary,
              messages: legacy.messages,
              pendingPlans: legacy.pendingPlans,
              anchor: firstVisibleId,
            });
          } catch {
            // Keep selection so user can retry.
          }
        }
      }
    }
  };

  const loadEarlier = async (): Promise<void> => {
    const id = activeConversationId;
    const cursor = earlierCursor;
    if (!id || !cursor || loadingEarlier || loadingSnapshot) {
      return;
    }
    const gen = generation;
    const anchor = firstVisibleId;
    loadingEarlier = true;
    deps.onLoadingEarlierChange(true);
    try {
      const page = await deps.transport.call('messages.page', {
        conversationId: id,
        cursor,
      });
      if (gen !== generation || activeConversationId !== id) {
        return;
      }
      earlierCursor = page.earlier;
      const messages = page.items.map(messageRowToConversationMessage);
      loadingEarlier = false;
      deps.onLoadingEarlierChange(false);
      deps.onEarlierLoaded({
        conversationId: id,
        messages,
        earlier: page.earlier,
        anchor,
      });
    } catch (err) {
      if (gen !== generation || activeConversationId !== id) {
        return;
      }
      loadingEarlier = false;
      deps.onLoadingEarlierChange(false);
      if (isErrorCode(err, 'STALE_CURSOR')) {
        await openThread(id, anchor);
      }
    }
  };

  const handleEvent = (event: TildeEvent): void => {
    if (event.type === 'events_resync') {
      deps.onResyncNeeded(event.reason);
      return;
    }
    if (loadingSnapshot) {
      if (eventBuffer.length >= MAX_EVENT_BUFFER) {
        bufferOverflowed = true;
        eventBuffer.shift();
      }
      eventBuffer.push(event);
      return;
    }
    if (
      event.type !== 'oauth_completed' &&
      event.type !== 'oauth_failed' &&
      rememberEventId(event.eventId)
    ) {
      return;
    }
    if (shouldIgnoreEventByWatermark(event)) {
      return;
    }
    const discontinuity = checkStampContinuity(event);
    if (discontinuity) {
      deps.onResyncNeeded(discontinuity);
      return;
    }
    deps.onEventReady(event);
  };

  const readFullContent = async (conversationId: string, ref: string): Promise<string> => {
    let offset = 0;
    const parts: string[] = [];
    while (true) {
      const chunk = await deps.transport.call('content.read', {
        conversationId,
        ref,
        offset,
      });
      parts.push(chunk.text);
      if (chunk.eof || chunk.nextOffset <= offset) {
        break;
      }
      offset = chunk.nextOffset;
    }
    return parts.join('');
  };

  return {
    openThread,
    loadEarlier,
    handleEvent,
    setFirstVisibleId(id: string | undefined): void {
      firstVisibleId = id;
    },
    getFirstVisibleId(): string | undefined {
      return firstVisibleId;
    },
    getActiveConversationId(): string | undefined {
      return activeConversationId;
    },
    readFullContent,
    invalidate(): void {
      generation += 1;
      loadingSnapshot = false;
      loadingEarlier = false;
      eventBuffer.length = 0;
    },
    reset(): void {
      generation += 1;
      activeConversationId = undefined;
      firstVisibleId = undefined;
      earlierCursor = undefined;
      watermark = undefined;
      lastSeenStamp = undefined;
      loadingSnapshot = false;
      loadingEarlier = false;
      bufferOverflowed = false;
      eventBuffer.length = 0;
      seenEventIds.length = 0;
      seenEventIdSet.clear();
    },
  };
}
