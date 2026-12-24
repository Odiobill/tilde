import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage, ToolCall, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Page,
} from '@earendil-works/pi-durable';
import {
  DEFAULT_MESSAGES_PAGE_LIMIT,
  DEFAULT_PLANS_PAGE_LIMIT,
  MAX_PAGE_ENVELOPE_BYTES,
  MAX_PAGE_LIMIT,
  type ActivityItem,
  type ActivityRow,
  type MessageRow,
  type MessagesPageParams,
  type PlanCheckPayload,
  type PlanRow,
  type PlanStatus,
  type PlanStep,
  type PlanStepRow,
  type PlansPageParams,
  type Revision,
  type Stamp,
  type Window,
} from '@tilde/protocol';
import {
  buildContentRef,
  StaleCursorError,
  truncateUtf8Preview,
  type ContentSourceKind,
  type OpaqueTokenCodec,
  type PlanStepField,
} from './content.js';

export const INLINE_TEXT_MAX_BYTES = 16 * 1024;
export const INLINE_PREVIEW_BYTES = 1024;
export const COMPACT_PREVIEW_BYTES = 256;
const ENTRY_SCAN_BATCH_SIZE = 128;
const MAX_STITCH_LOOKBACK_ENTRIES = 512;
const ENVELOPE_OVERHEAD_RESERVE_BYTES = 1024;

interface MessagesCursorPayload {
  kind: 'messages_cursor';
  epoch: string;
  conversationId: string;
  direction: 'earlier' | 'later';
  boundaryEntryId: number;
  snapshotMaxEntryId: number;
  exp: number;
}

interface PlansCursorPayload {
  kind: 'plans_cursor';
  epoch: string;
  conversationId: string;
  statusFilter?: PlanStatus;
  offset: number;
  snapshotRevision: Revision;
  exp: number;
}

export interface HistoryHelpers {
  toIso(timestamp: number | undefined): string;
  extractTextFromUserContent(content: UserMessage['content']): string;
  extractTextFromAssistantContent(content: AssistantMessage['content']): string;
  extractTextFromToolResultContent(content: ToolResultMessage['content']): string;
  stripHarnessFooter(text: string): string;
  classifyToolKind(name: string): ActivityItem['kind'];
  formatActivityTitle(name: string, args: unknown): string;
  extractExitCode(details: unknown): number | null | undefined;
  extractPlanId(details: unknown): string | undefined;
}

interface LogicalMessageUnit {
  startEntryId: number;
  endEntryId: number;
  row: MessageRow;
  rawTextEntryId?: number;
  rawTextExtraEntryIds?: number[];
  rawContentText: string;
  rawActivityOutputs: Map<string, { entryId: number; text: string }>;
}

function sha256Short(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);
}

export function computePlanRevision(plan: PlanCheckPayload): Revision {
  return `plan:${plan.planId}:${sha256Short(
    JSON.stringify({
      status: plan.status,
      updatedAt: plan.updatedAt,
      exitCode: plan.exitCode ?? null,
      decision: plan.decision ?? null,
      outputLen: plan.outputTail?.length ?? 0,
    }),
  )}`;
}

export function computeEntryRevision(conversationId: string, entryId: number): Revision {
  return `entry:${conversationId}:${entryId}`;
}

export function computeSnapshotRevision(conversationId: string, maxEntryId: number): Revision {
  return `conv:${conversationId}:e${maxEntryId}`;
}

function needsExternalization(text: string, maxInlineBytes: number): boolean {
  const rawBytes = Buffer.byteLength(text, 'utf8');
  if (rawBytes > maxInlineBytes) {
    return true;
  }
  return Buffer.byteLength(JSON.stringify(text), 'utf8') > maxInlineBytes * 2;
}

/**
 * Incrementally reads entries in the inclusive `[minEntryId, maxEntryId]` range in ascending order.
 */
export async function readEntryRangeIncremental(
  conversation: Conversation,
  minEntryId: EntryId | undefined,
  maxEntryId: EntryId | undefined,
): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  while (true) {
    const page: Page<EntryRecord, Cursor> = await conversation.entries(
      {
        order: 'ascending',
        ...(minEntryId !== undefined ? { minEntryId } : {}),
        ...(maxEntryId !== undefined ? { maxEntryId } : {}),
      },
      ENTRY_SCAN_BATCH_SIZE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    entries.push(...page.items);
    if (!page.next) {
      break;
    }
    cursor = page.next;
  }
  return entries;
}

/**
 * Reads a single entry by ID via bounded inclusive range scan `[entryId, entryId]`.
 */
export async function readSingleEntry(
  conversation: Conversation,
  entryId: EntryId,
): Promise<EntryRecord | undefined> {
  const page = await conversation.entries(
    {
      minEntryId: entryId,
      maxEntryId: entryId,
      order: 'ascending',
    },
    1,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return page.items[0];
}

/**
 * Extracts the complete raw text for a `content.read` entry reference.
 */
export function extractEntryTextForRef(
  entry: EntryRecord,
  source: Extract<ContentSourceKind, 'entry_text' | 'entry_tool_result'>,
  helpers: HistoryHelpers,
): string {
  if (source === 'entry_tool_result') {
    if (!ToolResultEntry.is(entry)) {
      return '';
    }
    const msg = entry.model?.[0] as ToolResultMessage | undefined;
    if (!msg) return '';
    return helpers.stripHarnessFooter(helpers.extractTextFromToolResultContent(msg.content));
  }

  if (UserEntry.is(entry)) {
    const msg = entry.model?.[0] as UserMessage | undefined;
    return msg ? helpers.extractTextFromUserContent(msg.content) : '';
  }

  if (AssistantEntry.is(entry)) {
    const msg = entry.model?.[0] as AssistantMessage | undefined;
    if (!msg || msg.role !== 'assistant') return '';
    const text = helpers.extractTextFromAssistantContent(msg.content);
    return (
      text ||
      (msg.stopReason === 'error' && msg.errorMessage ? `Error: ${msg.errorMessage}` : '')
    );
  }

  return '';
}

function buildLogicalUnitsFromEntries(
  conversationId: string,
  entriesAsc: readonly EntryRecord[],
  plans: readonly PlanCheckPayload[],
  helpers: HistoryHelpers,
  codec: OpaqueTokenCodec,
): LogicalMessageUnit[] {
  const units: LogicalMessageUnit[] = [];
  const activitiesByCallId = new Map<string, ActivityRow>();
  const activityRawByCallId = new Map<string, { entryId: number; text: string }>();

  let pendingStartId: number | undefined;
  let pendingEndId: number | undefined;
  let pendingActivities: ActivityRow[] = [];
  let pendingPlanId: string | undefined;
  let pendingTimestamp: string | undefined;
  let pendingAssistantId: number | undefined;
  let pendingCommentary = '';
  let pendingCommentaryEntryIds: number[] = [];

  const maybeExternalizeContent = (
    text: string,
    entryId: number,
    source: 'entry_text' | 'entry_tool_result',
    maxInlineBytes: number = INLINE_TEXT_MAX_BYTES,
    previewBytes: number = INLINE_PREVIEW_BYTES,
    extraEntryIds?: readonly number[],
  ): { text: string; ref?: ReturnType<typeof buildContentRef> } => {
    if (!needsExternalization(text, maxInlineBytes)) {
      return { text };
    }
    const totalBytes = Buffer.byteLength(text, 'utf8');
    const revision = computeEntryRevision(conversationId, entryId);
    const ref = buildContentRef(codec, {
      conversationId,
      source,
      sourceId: String(entryId),
      ...(extraEntryIds && extraEntryIds.length > 0
        ? { extraSourceIds: extraEntryIds.map(String) }
        : {}),
      revision,
      totalBytes,
    });
    return {
      text: truncateUtf8Preview(text, previewBytes, previewBytes * 2),
      ref,
    };
  };

  const flushPendingAsAssistant = (): void => {
    if (pendingActivities.length === 0 && !pendingCommentary) {
      return;
    }
    const endId = pendingEndId ?? pendingAssistantId ?? pendingStartId ?? 0;
    const startId = pendingStartId ?? endId;
    const contentSourceId =
      pendingCommentaryEntryIds.length > 0
        ? pendingCommentaryEntryIds[pendingCommentaryEntryIds.length - 1]!
        : (pendingAssistantId ?? endId);
    const extraIds =
      pendingCommentaryEntryIds.length > 1
        ? pendingCommentaryEntryIds.slice(0, -1)
        : undefined;
    const externalized = maybeExternalizeContent(
      pendingCommentary,
      contentSourceId,
      'entry_text',
      INLINE_TEXT_MAX_BYTES,
      INLINE_PREVIEW_BYTES,
      extraIds,
    );
    const rawActivityOutputs = new Map<string, { entryId: number; text: string }>();
    for (const act of pendingActivities) {
      const raw = activityRawByCallId.get(act.id);
      if (raw) {
        rawActivityOutputs.set(act.id, raw);
      }
    }

    units.push({
      startEntryId: startId,
      endEntryId: endId,
      rawTextEntryId: contentSourceId,
      ...(extraIds && extraIds.length > 0 ? { rawTextExtraEntryIds: extraIds } : {}),
      rawContentText: pendingCommentary,
      rawActivityOutputs,
      row: {
        id: String(contentSourceId),
        conversationId,
        role: 'assistant',
        content: externalized.text,
        ...(externalized.ref ? { contentRef: externalized.ref } : {}),
        createdAt: pendingTimestamp ?? helpers.toIso(undefined),
        revision: computeEntryRevision(conversationId, endId),
        ...(pendingActivities.length > 0 ? { activities: pendingActivities } : {}),
        ...(pendingPlanId !== undefined ? { planId: pendingPlanId } : {}),
      },
    });

    pendingStartId = undefined;
    pendingEndId = undefined;
    pendingActivities = [];
    pendingPlanId = undefined;
    pendingTimestamp = undefined;
    pendingAssistantId = undefined;
    pendingCommentary = '';
    pendingCommentaryEntryIds = [];
  };

  for (const entry of entriesAsc) {
    const entryNum = Number(entry.id);

    if (UserEntry.is(entry)) {
      flushPendingAsAssistant();
      const msg = entry.model?.[0] as UserMessage | undefined;
      if (!msg) continue;
      const rawContent = helpers.extractTextFromUserContent(msg.content);
      const externalized = maybeExternalizeContent(rawContent, entryNum, 'entry_text');
      units.push({
        startEntryId: entryNum,
        endEntryId: entryNum,
        rawTextEntryId: entryNum,
        rawContentText: rawContent,
        rawActivityOutputs: new Map(),
        row: {
          id: String(entryNum),
          conversationId,
          role: 'user',
          content: externalized.text,
          ...(externalized.ref ? { contentRef: externalized.ref } : {}),
          createdAt: helpers.toIso(msg.timestamp),
          revision: computeEntryRevision(conversationId, entryNum),
        },
      });
      continue;
    }

    if (AssistantEntry.is(entry)) {
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (!msg || msg.role !== 'assistant') continue;

      const toolCalls = msg.content.filter(
        (block): block is ToolCall => block.type === 'toolCall',
      );
      const text = helpers.extractTextFromAssistantContent(msg.content);
      const createdAt = helpers.toIso(msg.timestamp);

      if (toolCalls.length > 0) {
        if (pendingStartId === undefined) {
          pendingStartId = entryNum;
        }
        pendingEndId = entryNum;
        pendingAssistantId = entryNum;
        pendingTimestamp = createdAt;
        if (text.length > 0) {
          pendingCommentary = pendingCommentary ? `${pendingCommentary}\n${text}` : text;
          pendingCommentaryEntryIds.push(entryNum);
        }
        for (const call of toolCalls) {
          const activity: ActivityRow = {
            id: call.id,
            conversationId,
            kind: helpers.classifyToolKind(call.name),
            name: call.name,
            title: helpers.formatActivityTitle(call.name, call.arguments),
            status: 'running',
            startedAt: createdAt,
          };
          activitiesByCallId.set(call.id, activity);
          pendingActivities.push(activity);
        }
        continue;
      }

      const content =
        text ||
        (msg.stopReason === 'error' && msg.errorMessage ? `Error: ${msg.errorMessage}` : '');

      if (msg.stopReason === 'aborted' && content.length === 0 && pendingActivities.length === 0) {
        continue;
      }

      const startId = pendingStartId ?? entryNum;
      const fullContent =
        pendingCommentary && content
          ? `${pendingCommentary}\n${content}`
          : content || pendingCommentary;
      // Record every contributing commentary entry ID so `content.read` reproduces fullContent verbatim.
      const primarySourceId =
        content.length > 0
          ? entryNum
          : (pendingCommentaryEntryIds[pendingCommentaryEntryIds.length - 1] ?? entryNum);
      const extraSourceIds =
        content.length > 0
          ? [...pendingCommentaryEntryIds]
          : pendingCommentaryEntryIds.slice(0, -1);
      const externalized = maybeExternalizeContent(
        fullContent,
        primarySourceId,
        'entry_text',
        INLINE_TEXT_MAX_BYTES,
        INLINE_PREVIEW_BYTES,
        extraSourceIds,
      );

      const rawActivityOutputs = new Map<string, { entryId: number; text: string }>();
      for (const act of pendingActivities) {
        const raw = activityRawByCallId.get(act.id);
        if (raw) {
          rawActivityOutputs.set(act.id, raw);
        }
      }

      units.push({
        startEntryId: startId,
        endEntryId: entryNum,
        rawTextEntryId: primarySourceId,
        ...(extraSourceIds.length > 0 ? { rawTextExtraEntryIds: extraSourceIds } : {}),
        rawContentText: fullContent,
        rawActivityOutputs,
        row: {
          id: String(entryNum),
          conversationId,
          role: 'assistant',
          content: externalized.text,
          ...(externalized.ref ? { contentRef: externalized.ref } : {}),
          createdAt,
          revision: computeEntryRevision(conversationId, entryNum),
          ...(pendingActivities.length > 0 ? { activities: pendingActivities } : {}),
          ...(pendingPlanId !== undefined ? { planId: pendingPlanId } : {}),
        },
      });

      pendingStartId = undefined;
      pendingEndId = undefined;
      pendingActivities = [];
      pendingPlanId = undefined;
      pendingTimestamp = undefined;
      pendingAssistantId = undefined;
      pendingCommentary = '';
      pendingCommentaryEntryIds = [];
      continue;
    }

    if (ToolResultEntry.is(entry)) {
      const msg = entry.model?.[0] as ToolResultMessage | undefined;
      if (!msg) continue;
      if (pendingStartId === undefined) {
        pendingStartId = entryNum;
      }
      pendingEndId = entryNum;
      const diagnostics = entry.data?.diagnostics ?? [];
      const interrupted = diagnostics.some(
        (d) => d.code === 'interrupted' || d.code === 'aborted' || d.code === 'abandoned',
      );
      const rawText = helpers.stripHarnessFooter(
        helpers.extractTextFromToolResultContent(msg.content),
      );
      const exitCode = helpers.extractExitCode(msg.details);
      const planIdFromDetails = helpers.extractPlanId(msg.details);
      if (planIdFromDetails) {
        pendingPlanId = planIdFromDetails;
      }

      const existing = activitiesByCallId.get(msg.toolCallId);
      const externalized = maybeExternalizeContent(rawText, entryNum, 'entry_tool_result');
      activityRawByCallId.set(msg.toolCallId, { entryId: entryNum, text: rawText });

      if (existing) {
        existing.status = interrupted
          ? 'interrupted'
          : msg.isError
            ? 'failed'
            : 'completed';
        if (rawText.length > 0) {
          existing.output = externalized.text;
          if (externalized.ref) {
            existing.outputRef = externalized.ref;
          }
        }
        existing.completedAt = helpers.toIso(msg.timestamp);
        if (exitCode !== undefined) {
          existing.exitCode = exitCode;
        }
      } else {
        // Orphan tool result (e.g., beyond stitch lookback): represent stably by toolCallId without duplication.
        const fallback: ActivityRow = {
          id: msg.toolCallId,
          conversationId,
          kind: helpers.classifyToolKind(msg.toolName),
          name: msg.toolName,
          title: msg.toolName,
          status: interrupted ? 'interrupted' : msg.isError ? 'failed' : 'completed',
          ...(rawText.length > 0 ? { output: externalized.text } : {}),
          ...(externalized.ref ? { outputRef: externalized.ref } : {}),
          startedAt: helpers.toIso(msg.timestamp),
          completedAt: helpers.toIso(msg.timestamp),
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
        activitiesByCallId.set(msg.toolCallId, fallback);
        pendingActivities.push(fallback);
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

  return units;
}

function compactMessageRow(
  unit: LogicalMessageUnit,
  codec: OpaqueTokenCodec,
  maxBytes?: number,
): MessageRow {
  const row: MessageRow = {
    ...unit.row,
    ...(unit.row.activities ? { activities: unit.row.activities.map((a) => ({ ...a })) } : {}),
  };

  if (unit.rawTextEntryId !== undefined && unit.rawContentText.length > 0) {
    const totalBytes = Buffer.byteLength(unit.rawContentText, 'utf8');
    if (totalBytes > COMPACT_PREVIEW_BYTES || Buffer.byteLength(JSON.stringify(row.content), 'utf8') > COMPACT_PREVIEW_BYTES * 2) {
      row.content = truncateUtf8Preview(unit.rawContentText, COMPACT_PREVIEW_BYTES, COMPACT_PREVIEW_BYTES * 2);
      row.contentRef =
        row.contentRef ??
        buildContentRef(codec, {
          conversationId: row.conversationId,
          source: 'entry_text',
          sourceId: String(unit.rawTextEntryId),
          ...(unit.rawTextExtraEntryIds && unit.rawTextExtraEntryIds.length > 0
            ? { extraSourceIds: unit.rawTextExtraEntryIds.map(String) }
            : {}),
          revision: computeEntryRevision(row.conversationId, unit.rawTextEntryId),
          totalBytes,
        });
    }
  }

  if (row.activities) {
    for (const act of row.activities) {
      const raw = unit.rawActivityOutputs.get(act.id);
      if (raw && raw.text.length > 0) {
        const totalBytes = Buffer.byteLength(raw.text, 'utf8');
        if (totalBytes > COMPACT_PREVIEW_BYTES || (act.output && Buffer.byteLength(JSON.stringify(act.output), 'utf8') > COMPACT_PREVIEW_BYTES * 2)) {
          act.output = truncateUtf8Preview(raw.text, COMPACT_PREVIEW_BYTES, COMPACT_PREVIEW_BYTES * 2);
          act.outputRef =
            act.outputRef ??
            buildContentRef(codec, {
              conversationId: row.conversationId,
              source: 'entry_tool_result',
              sourceId: String(raw.entryId),
              revision: computeEntryRevision(row.conversationId, raw.entryId),
              totalBytes,
            });
        }
      }
    }
    if (maxBytes !== undefined && Buffer.byteLength(JSON.stringify(row), 'utf8') > maxBytes) {
      for (const act of row.activities) {
        if (act.output && act.output.length > 120) {
          act.output = truncateUtf8Preview(act.output, 120, 240);
        }
        if (act.title.length > 160) {
          act.title = truncateUtf8Preview(act.title, 160, 320);
        }
      }
      while (row.activities.length > 1 && Buffer.byteLength(JSON.stringify(row), 'utf8') > maxBytes) {
        row.activities.pop();
      }
    }
  }

  return row;
}

/**
 * Bounded descending/ascending pagination over a conversation's transcript.
 * Stitches tool calls across entry boundaries, returns chronological `Window<MessageRow>`,
 * enforces item cap (100) and escaped envelope byte ceiling (512 KiB), and always makes progress.
 */
export async function pageConversationMessages(
  conversation: Conversation,
  conversationId: string,
  params: MessagesPageParams,
  deps: {
    plans: readonly PlanCheckPayload[];
    helpers: HistoryHelpers;
    codec: OpaqueTokenCodec;
    stamp: Stamp;
    envelopeBudgetBytes?: number;
  },
): Promise<Window<MessageRow>> {
  const requestedLimit = params.limit ?? DEFAULT_MESSAGES_PAGE_LIMIT;
  if (!Number.isInteger(requestedLimit) || requestedLimit <= 0) {
    throw new RangeError(`limit must be a positive integer, got ${requestedLimit}`);
  }
  const limit = Math.min(requestedLimit, MAX_PAGE_LIMIT);
  const budgetBytes = Math.min(
    deps.envelopeBudgetBytes ?? MAX_PAGE_ENVELOPE_BYTES - ENVELOPE_OVERHEAD_RESERVE_BYTES,
    MAX_PAGE_ENVELOPE_BYTES - 256,
  );

  // Determine current snapshot upper bound (newest entry ID) in O(1).
  const newestPage = await conversation.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT);
  const currentMaxEntryId = newestPage.items[0] ? Number(newestPage.items[0].id) : 0;

  let direction: 'earlier' | 'later' = 'earlier';
  let boundaryEntryId: number | undefined;
  let snapshotMaxEntryId = currentMaxEntryId;

  if (params.cursor !== undefined) {
    const decoded = deps.codec.verify<MessagesCursorPayload>(
      params.cursor,
      'messages_cursor',
      (msg) => new StaleCursorError(msg),
    );
    if (decoded.conversationId !== conversationId) {
      throw new StaleCursorError('Cursor belongs to a different conversation');
    }
    if (decoded.snapshotMaxEntryId > currentMaxEntryId) {
      throw new StaleCursorError('Cursor snapshot is ahead of current conversation state');
    }
    direction = decoded.direction;
    boundaryEntryId = decoded.boundaryEntryId;
    snapshotMaxEntryId = decoded.snapshotMaxEntryId;
  } else if (params.anchor !== undefined) {
    if (!/^\d+$/.test(params.anchor)) {
      throw new StaleCursorError(`Invalid anchor message ID: ${params.anchor}`);
    }
    const anchorNum = Number(params.anchor);
    if (!Number.isSafeInteger(anchorNum) || anchorNum <= 0) {
      throw new StaleCursorError(`Invalid anchor message ID: ${params.anchor}`);
    }
    boundaryEntryId = Math.min(anchorNum, currentMaxEntryId);
    direction = 'earlier';
  }

  const snapshotRevision = computeSnapshotRevision(conversationId, snapshotMaxEntryId);

  if (snapshotMaxEntryId === 0) {
    return {
      items: [],
      revision: snapshotRevision,
      stamp: deps.stamp,
    };
  }

  // Collect enough raw entries to satisfy `limit` logical message units, keeping reads bounded.
  const collectedEntries: EntryRecord[] = [];
  let hasMoreOlderEntries = false;
  let hasMoreNewerEntries = false;

  if (direction === 'earlier') {
    const upperBound =
      boundaryEntryId !== undefined ? Math.min(boundaryEntryId, snapshotMaxEntryId) : snapshotMaxEntryId;
    if (upperBound < snapshotMaxEntryId) {
      hasMoreNewerEntries = true;
    }

    if (upperBound >= 1) {
      let scanCursor: Cursor | undefined;
      let unitsEstimate = 0;
      let fetchedEntries = 0;
      const maxEntriesToScan = Math.max(limit * 4 + 32, ENTRY_SCAN_BATCH_SIZE);

      while (fetchedEntries < maxEntriesToScan) {
        const page: Page<EntryRecord, Cursor> = await conversation.entries(
          {
            order: 'descending',
            maxEntryId: upperBound as EntryId,
          },
          ENTRY_SCAN_BATCH_SIZE,
          scanCursor,
          BACKGROUND_CONTEXT,
        );
        if (page.items.length === 0) {
          hasMoreOlderEntries = false;
          break;
        }
        collectedEntries.push(...page.items);
        fetchedEntries += page.items.length;

        for (const item of page.items) {
          if (UserEntry.is(item)) {
            unitsEstimate += 1;
          } else if (AssistantEntry.is(item)) {
            const msg = item.model?.[0] as AssistantMessage | undefined;
            const hasCalls =
              msg?.role === 'assistant' &&
              msg.content.some((b) => b.type === 'toolCall');
            if (!hasCalls) {
              unitsEstimate += 1;
            }
          }
        }

        scanCursor = page.next;
        hasMoreOlderEntries = scanCursor !== undefined;
        if (!scanCursor) {
          break;
        }
        if (unitsEstimate >= limit + 1) {
          break;
        }
      }

      // Stitch lookback: if the oldest collected entry is inside a split assistant/tool turn,
      // scan backward slightly further to capture the owning toolCall AssistantEntry cleanly.
      let stitchExtra = 0;
      while (
        scanCursor !== undefined &&
        stitchExtra < MAX_STITCH_LOOKBACK_ENTRIES &&
        collectedEntries.length > 0 &&
        !UserEntry.is(collectedEntries[collectedEntries.length - 1]!)
      ) {
        const lastEntry = collectedEntries[collectedEntries.length - 1]!;
        const isCleanBoundary =
          AssistantEntry.is(lastEntry) &&
          !(lastEntry.model?.[0] as AssistantMessage | undefined)?.content.some(
            (b) => b.type === 'toolCall',
          );
        if (isCleanBoundary && unitsEstimate > limit) {
          break;
        }
        const page: Page<EntryRecord, Cursor> = await conversation.entries(
          {
            order: 'descending',
            maxEntryId: upperBound as EntryId,
          },
          32,
          scanCursor,
          BACKGROUND_CONTEXT,
        );
        if (page.items.length === 0) {
          hasMoreOlderEntries = false;
          break;
        }
        collectedEntries.push(...page.items);
        stitchExtra += page.items.length;
        scanCursor = page.next;
        hasMoreOlderEntries = scanCursor !== undefined;
      }
    }

    // Reverse into ascending order so logical grouping stitches tool calls -> results -> final answer cleanly.
    collectedEntries.reverse();
  } else {
    // direction === 'later': scan ascending starting at boundaryEntryId up to snapshotMaxEntryId.
    const lowerBound = Math.max(1, boundaryEntryId ?? 1);
    if (lowerBound > 1) {
      hasMoreOlderEntries = true;
    }
    if (lowerBound <= snapshotMaxEntryId) {
      let scanCursor: Cursor | undefined;
      let unitsEstimate = 0;
      let fetchedEntries = 0;
      const maxEntriesToScan = Math.max(limit * 4 + 32, ENTRY_SCAN_BATCH_SIZE);

      while (fetchedEntries < maxEntriesToScan) {
        const page: Page<EntryRecord, Cursor> = await conversation.entries(
          {
            order: 'ascending',
            minEntryId: lowerBound as EntryId,
            maxEntryId: snapshotMaxEntryId as EntryId,
          },
          ENTRY_SCAN_BATCH_SIZE,
          scanCursor,
          BACKGROUND_CONTEXT,
        );
        if (page.items.length === 0) {
          hasMoreNewerEntries = false;
          break;
        }
        collectedEntries.push(...page.items);
        fetchedEntries += page.items.length;
        for (const item of page.items) {
          if (UserEntry.is(item)) {
            unitsEstimate += 1;
          } else if (AssistantEntry.is(item)) {
            const msg = item.model?.[0] as AssistantMessage | undefined;
            const hasCalls =
              msg?.role === 'assistant' &&
              msg.content.some((b) => b.type === 'toolCall');
            if (!hasCalls) {
              unitsEstimate += 1;
            }
          }
        }
        scanCursor = page.next;
        hasMoreNewerEntries = scanCursor !== undefined;
        if (!scanCursor || unitsEstimate >= limit + 1) {
          break;
        }
      }
    }
  }

  const allUnits = buildLogicalUnitsFromEntries(
    conversationId,
    collectedEntries,
    deps.plans,
    deps.helpers,
    deps.codec,
  );

  // Select up to `limit` units from the requested edge while staying strictly within `budgetBytes`.
  const selectedUnits: LogicalMessageUnit[] = [];
  const selectedRows: MessageRow[] = [];
  let droppedOlder = false;
  let droppedNewer = false;

  const baseEnvelopeBytes = Buffer.byteLength(
    JSON.stringify({
      items: [],
      earlier: 'x'.repeat(220),
      later: 'x'.repeat(220),
      revision: snapshotRevision,
      stamp: deps.stamp,
    }),
    'utf8',
  );
  let usedBytes = baseEnvelopeBytes;

  if (direction === 'earlier') {
    for (let i = allUnits.length - 1; i >= 0; i -= 1) {
      if (selectedRows.length >= limit) {
        droppedOlder = true;
        break;
      }
      const unit = allUnits[i]!;
      let candidate = unit.row;
      let itemBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 1;

      if (usedBytes + itemBytes > budgetBytes) {
        if (selectedRows.length > 0) {
          droppedOlder = true;
          break;
        }
        // First item alone exceeds budget: compact previews so page ALWAYS makes forward progress.
        candidate = compactMessageRow(unit, deps.codec, Math.max(1024, budgetBytes - usedBytes));
        itemBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 1;
      }

      selectedUnits.push(unit);
      selectedRows.push(candidate);
      usedBytes += itemBytes;
    }
    selectedUnits.reverse();
    selectedRows.reverse();
  } else {
    for (let i = 0; i < allUnits.length; i += 1) {
      if (selectedRows.length >= limit) {
        droppedNewer = true;
        break;
      }
      const unit = allUnits[i]!;
      let candidate = unit.row;
      let itemBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 1;

      if (usedBytes + itemBytes > budgetBytes) {
        if (selectedRows.length > 0) {
          droppedNewer = true;
          break;
        }
        candidate = compactMessageRow(unit, deps.codec, Math.max(1024, budgetBytes - usedBytes));
        itemBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 1;
      }

      selectedUnits.push(unit);
      selectedRows.push(candidate);
      usedBytes += itemBytes;
    }
  }

  const firstUnit = selectedUnits[0];
  const lastUnit = selectedUnits[selectedUnits.length - 1];

  let earlier: string | undefined;
  if (firstUnit && (droppedOlder || hasMoreOlderEntries) && firstUnit.startEntryId > 1) {
    earlier = deps.codec.sign<MessagesCursorPayload>({
      kind: 'messages_cursor',
      conversationId,
      direction: 'earlier',
      boundaryEntryId: firstUnit.startEntryId - 1,
      snapshotMaxEntryId,
    });
  }

  let later: string | undefined;
  if (lastUnit && (droppedNewer || hasMoreNewerEntries) && lastUnit.endEntryId < snapshotMaxEntryId) {
    later = deps.codec.sign<MessagesCursorPayload>({
      kind: 'messages_cursor',
      conversationId,
      direction: 'later',
      boundaryEntryId: lastUnit.endEntryId + 1,
      snapshotMaxEntryId,
    });
  }

  return {
    items: selectedRows,
    ...(earlier !== undefined ? { earlier } : {}),
    ...(later !== undefined ? { later } : {}),
    revision: snapshotRevision,
    stamp: deps.stamp,
  };
}

function buildPlanStepRow(
  plan: PlanCheckPayload,
  step: PlanStep,
  stepIndex: number,
  planRevision: Revision,
  codec: OpaqueTokenCodec,
  maxInlineBytes: number,
  previewBytes: number,
): PlanStepRow {
  const ext = (text: string, field: PlanStepField) => {
    if (!needsExternalization(text, maxInlineBytes)) {
      return { text };
    }
    const totalBytes = Buffer.byteLength(text, 'utf8');
    return {
      text: truncateUtf8Preview(text, previewBytes, previewBytes * 2),
      ref: buildContentRef(codec, {
        conversationId: plan.conversationId,
        source: 'plan_step',
        sourceId: plan.planId,
        stepIndex,
        field,
        revision: planRevision,
        totalBytes,
      }),
    };
  };

  if (step.kind === 'shell') {
    const cmd = ext(step.command, 'command');
    return {
      kind: 'shell',
      command: cmd.text,
      ...(cmd.ref ? { commandRef: cmd.ref } : {}),
      ...(step.cwd !== undefined ? { cwd: step.cwd } : {}),
    };
  }
  if (step.kind === 'write_file') {
    const body = ext(step.content, 'content');
    return {
      kind: 'write_file',
      path: step.path,
      content: body.text,
      ...(body.ref ? { contentRef: body.ref } : {}),
    };
  }
  const oldT = ext(step.oldText, 'oldText');
  const newT = ext(step.newText, 'newText');
  return {
    kind: 'edit_file',
    path: step.path,
    oldText: oldT.text,
    ...(oldT.ref ? { oldTextRef: oldT.ref } : {}),
    newText: newT.text,
    ...(newT.ref ? { newTextRef: newT.ref } : {}),
  };
}

export function buildBoundedPlanRow(
  plan: PlanCheckPayload,
  codec: OpaqueTokenCodec,
  compact: boolean = false,
): PlanRow {
  const planRevision = computePlanRevision(plan);
  const maxInline = compact ? COMPACT_PREVIEW_BYTES : INLINE_TEXT_MAX_BYTES;
  const preview = compact ? COMPACT_PREVIEW_BYTES : INLINE_PREVIEW_BYTES;

  const steps = plan.steps.map((step, idx) =>
    buildPlanStepRow(plan, step, idx, planRevision, codec, maxInline, preview),
  );

  let outputTail = plan.outputTail;
  let outputRef: ReturnType<typeof buildContentRef> | undefined;
  if (outputTail !== undefined && needsExternalization(outputTail, maxInline)) {
    const totalBytes = Buffer.byteLength(outputTail, 'utf8');
    outputRef = buildContentRef(codec, {
      conversationId: plan.conversationId,
      source: 'plan_output',
      sourceId: plan.planId,
      revision: planRevision,
      totalBytes,
    });
    outputTail = truncateUtf8Preview(outputTail, preview, preview * 2);
  }

  return {
    planId: plan.planId,
    conversationId: plan.conversationId,
    summary: plan.summary,
    ...(plan.warning !== undefined ? { warning: plan.warning } : {}),
    requiresRoot: plan.requiresRoot,
    steps,
    status: plan.status,
    revision: planRevision,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    ...(plan.decidedAt !== undefined ? { decidedAt: plan.decidedAt } : {}),
    ...(plan.completedAt !== undefined ? { completedAt: plan.completedAt } : {}),
    ...(plan.decision !== undefined ? { decision: plan.decision } : {}),
    ...(plan.elevationMode !== undefined ? { elevationMode: plan.elevationMode } : {}),
    ...(plan.pid !== undefined ? { pid: plan.pid } : {}),
    ...(plan.exitCode !== undefined ? { exitCode: plan.exitCode } : {}),
    ...(outputTail !== undefined ? { outputTail } : {}),
    ...(outputRef !== undefined ? { outputRef } : {}),
    ...(plan.error !== undefined ? { error: plan.error } : {}),
    ...(plan.outcomeState !== undefined ? { outcomeState: plan.outcomeState } : {}),
    ...(plan.writerState !== undefined ? { writerState: plan.writerState } : {}),
    ...(plan.lateExitCode !== undefined ? { lateExitCode: plan.lateExitCode } : {}),
    ...(plan.lateResolvedAt !== undefined ? { lateResolvedAt: plan.lateResolvedAt } : {}),
  };
}

/**
 * Bounded pagination over a conversation's frozen plans, externalizing oversized steps and output.
 */
export function pageConversationPlans(
  plans: readonly PlanCheckPayload[],
  params: PlansPageParams,
  deps: {
    codec: OpaqueTokenCodec;
    stamp: Stamp;
    envelopeBudgetBytes?: number;
  },
): Window<PlanRow> {
  const requestedLimit = params.limit ?? DEFAULT_PLANS_PAGE_LIMIT;
  if (!Number.isInteger(requestedLimit) || requestedLimit <= 0) {
    throw new RangeError(`limit must be a positive integer, got ${requestedLimit}`);
  }
  const limit = Math.min(requestedLimit, MAX_PAGE_LIMIT);
  const budgetBytes = Math.min(
    deps.envelopeBudgetBytes ?? MAX_PAGE_ENVELOPE_BYTES - ENVELOPE_OVERHEAD_RESERVE_BYTES,
    MAX_PAGE_ENVELOPE_BYTES - 256,
  );

  const filtered = plans.filter(
    (p) =>
      p.conversationId === params.conversationId &&
      (params.status === undefined || p.status === params.status),
  );
  // Deterministic chronological order with planId tie-breaker.
  filtered.sort((a, b) => {
    if (a.createdAt < b.createdAt) return -1;
    if (a.createdAt > b.createdAt) return 1;
    return a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0;
  });

  const snapshotRevision = `plans:${params.conversationId}:${sha256Short(
    filtered.map((p) => computePlanRevision(p)).join('|'),
  )}`;

  let startOffset = 0;
  if (params.cursor !== undefined) {
    const decoded = deps.codec.verify<PlansCursorPayload>(
      params.cursor,
      'plans_cursor',
      (msg) => new StaleCursorError(msg),
    );
    if (
      decoded.conversationId !== params.conversationId ||
      decoded.statusFilter !== params.status ||
      decoded.snapshotRevision !== snapshotRevision
    ) {
      throw new StaleCursorError('Plan cursor does not match current query or snapshot');
    }
    startOffset = decoded.offset;
  }

  const baseEnvelopeBytes = Buffer.byteLength(
    JSON.stringify({
      items: [],
      later: 'x'.repeat(220),
      revision: snapshotRevision,
      stamp: deps.stamp,
    }),
    'utf8',
  );
  let usedBytes = baseEnvelopeBytes;
  const items: PlanRow[] = [];

  for (let i = startOffset; i < filtered.length && items.length < limit; i += 1) {
    const plan = filtered[i]!;
    let row = buildBoundedPlanRow(plan, deps.codec, false);
    let rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
    if (usedBytes + rowBytes > budgetBytes) {
      if (items.length > 0) {
        break;
      }
      row = buildBoundedPlanRow(plan, deps.codec, true);
      rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
      const remainingBudget = Math.max(1024, budgetBytes - usedBytes);
      if (rowBytes > remainingBudget && row.steps.length > 0) {
        const planRevision = row.revision;
        const shrunkSteps = plan.steps.map((step, idx) =>
          buildPlanStepRow(
            plan,
            step,
            idx,
            planRevision,
            deps.codec,
            step.kind === 'edit_file' ? 80 : 120,
            step.kind === 'edit_file' ? 80 : 120,
          ),
        );
        row = { ...row, steps: shrunkSteps };
        if (Buffer.byteLength(JSON.stringify(row), 'utf8') + 1 > remainingBudget && row.steps.length > 1) {
          const fullStepsBytes = Buffer.byteLength(JSON.stringify(plan.steps), 'utf8');
          const stepsRef = buildContentRef(deps.codec, {
            conversationId: plan.conversationId,
            source: 'plan_steps',
            sourceId: plan.planId,
            revision: planRevision,
            totalBytes: fullStepsBytes,
          });
          row = { ...row, stepsRef, totalSteps: plan.steps.length };
          while (
            row.steps.length > 1 &&
            Buffer.byteLength(JSON.stringify(row), 'utf8') + 1 > remainingBudget
          ) {
            row = { ...row, steps: row.steps.slice(0, Math.max(1, Math.floor(row.steps.length / 2))) };
          }
        }
        rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
      }
    }
    items.push(row);
    usedBytes += rowBytes;
  }

  const nextOffset = startOffset + items.length;
  const later =
    nextOffset < filtered.length
      ? deps.codec.sign<PlansCursorPayload>({
          kind: 'plans_cursor',
          conversationId: params.conversationId,
          ...(params.status !== undefined ? { statusFilter: params.status } : {}),
          offset: nextOffset,
          snapshotRevision,
        })
      : undefined;

  return {
    items,
    ...(later !== undefined ? { later } : {}),
    revision: snapshotRevision,
    stamp: deps.stamp,
  };
}
