import type {
  ContentRef,
  ConversationMessage,
  MessageRow,
  PlanCheckPayload,
  PlanRow,
  PlanStep,
  Revision,
  Stamp,
  Window,
} from '@tilde/protocol';
import { DaemonRpcError, type DaemonClient } from './client.js';

export interface CliDaemonCapabilities {
  historyPages: boolean;
  workspacePages: boolean;
  preferences: boolean;
  raw: string[];
}

export function isMethodNotFoundError(err: unknown): boolean {
  return (
    err instanceof DaemonRpcError &&
    (err.rpcCode === -32601 || err.code === 'METHOD_NOT_FOUND')
  );
}

export function isErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === code
  );
}

export async function detectCliCapabilities(
  client: DaemonClient,
): Promise<CliDaemonCapabilities> {
  try {
    const health = await client.call('health', undefined);
    const raw = Array.isArray(health?.capabilities)
      ? health.capabilities.filter((c): c is string => typeof c === 'string')
      : [];
    return {
      historyPages: raw.includes('history.pages'),
      workspacePages: raw.includes('workspace.pages'),
      preferences: raw.includes('workspace.preferences'),
      raw,
    };
  } catch {
    return {
      historyPages: false,
      workspacePages: false,
      preferences: false,
      raw: [],
    };
  }
}

export type CliMessage = ConversationMessage & { contentRef?: ContentRef };

export function messageRowToCliMessage(row: MessageRow): CliMessage {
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

export function mergeUniqueMessages<T extends { id: string }>(
  earlier: readonly T[],
  existing: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of earlier) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  for (const item of existing) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

/**
 * Streams a `ContentRef` in bounded UTF-8 chunks via `content.read` without buffering
 * the entire payload in memory.
 */
export async function streamContentRef(
  client: DaemonClient,
  conversationId: string,
  ref: string,
  onChunk: (chunk: string) => void,
  shouldStop?: () => boolean,
): Promise<void> {
  let offset = 0;
  while (true) {
    if (shouldStop?.()) return;
    const res = await client.call('content.read', {
      conversationId,
      ref,
      offset,
    });
    if (shouldStop?.()) return;
    if (res.text.length > 0) {
      onChunk(res.text);
    }
    if (res.eof || res.nextOffset <= offset) {
      break;
    }
    offset = res.nextOffset;
  }
}

/**
 * Streams all message pages for a conversation in chronological order (oldest → newest)
 * without materializing more than one page of messages in memory at a time.
 */
export async function streamConversationPages(
  client: DaemonClient,
  conversationId: string,
  onPage: (page: Window<MessageRow>) => Promise<void> | void,
  shouldStop?: () => boolean,
): Promise<{ stamp?: Stamp }> {
  const pendingCursors: string[] = [];
  let cursor: string | undefined = undefined;
  let watermark: Stamp | undefined;
  let newestPage: Window<MessageRow> | undefined;

  // Walk backward retaining only opaque cursor strings (~200 bytes each), never all message payloads.
  let oldestPage: Window<MessageRow> | undefined;
  while (true) {
    if (shouldStop?.()) return { stamp: watermark };
    const page: Window<MessageRow> = await client.call('messages.page', {
      conversationId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    if (shouldStop?.()) return { stamp: watermark };
    if (!watermark) {
      watermark = page.stamp;
      newestPage = page;
    }
    if (!page.earlier) {
      oldestPage = page;
      break;
    }
    if (cursor !== undefined) {
      pendingCursors.push(cursor);
    }
    cursor = page.earlier;
  }

  if (!oldestPage) {
    return { stamp: watermark };
  }

  // Prefer pinned forward traversal via `later` cursors so concurrent appends never shift the window.
  if (oldestPage.later) {
    newestPage = undefined;
    let current: Window<MessageRow> = oldestPage;
    while (true) {
      await onPage(current);
      if (shouldStop?.() || !current.later) {
        break;
      }
      current = await client.call('messages.page', {
        conversationId,
        cursor: current.later,
      });
      if (shouldStop?.()) {
        break;
      }
    }
    return { stamp: watermark };
  }

  await onPage(oldestPage);
  if (oldestPage === newestPage) {
    return { stamp: watermark };
  }

  while (pendingCursors.length > 0) {
    if (shouldStop?.()) return { stamp: watermark };
    const nextCursor = pendingCursors.pop()!;
    const page = await client.call('messages.page', {
      conversationId,
      cursor: nextCursor,
    });
    if (shouldStop?.()) return { stamp: watermark };
    await onPage(page);
  }

  if (newestPage && !shouldStop?.()) {
    await onPage(newestPage);
  }

  return { stamp: watermark };
}

export async function fetchConversationPlansPaged(
  client: DaemonClient,
  conversationId: string,
): Promise<PlanCheckPayload[]> {
  const out: PlanCheckPayload[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await client.call('plans.page', {
      conversationId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    for (const row of page.items) {
      out.push(planRowToPayload(row));
    }
    if (!page.later) {
      break;
    }
    cursor = page.later;
  }
  return out;
}

async function readFullRef(
  client: DaemonClient,
  conversationId: string,
  ref: string,
): Promise<string> {
  const chunks: string[] = [];
  await streamContentRef(client, conversationId, ref, (c) => chunks.push(c));
  return chunks.join('');
}

/**
 * Resolves EVERY step of a frozen plan for the exact revision before enabling approval.
 * Fails closed if any step or externalized chunk is unavailable or if revision changed.
 */
export async function inspectPlan(
  client: DaemonClient,
  conversationId: string,
  id: string,
  revision: Revision,
): Promise<PlanCheckPayload> {
  let cursor: string | undefined;
  let target: PlanRow | undefined;

  while (true) {
    const page = await client.call('plans.page', {
      conversationId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const match = page.items.find((p) => p.planId === id);
    if (match) {
      target = match;
      break;
    }
    if (!page.later) break;
    cursor = page.later;
  }

  if (!target) {
    throw new Error(`PLAN_NOT_FOUND: plan "${id}" is not available`);
  }
  if (target.revision !== revision) {
    throw Object.assign(new Error(`REVISION_CONFLICT: plan "${id}" changed`), {
      code: 'REVISION_CONFLICT',
      currentRevision: target.revision,
    });
  }

  if (target.stepsRef) {
    const rawSteps = await readFullRef(client, conversationId, target.stepsRef.ref);
    const parsedSteps = JSON.parse(rawSteps) as PlanStep[];
    if (
      !Array.isArray(parsedSteps) ||
      (target.totalSteps !== undefined && parsedSteps.length !== target.totalSteps)
    ) {
      throw new Error(`INCOMPLETE_PLAN_STEPS: plan "${id}" steps could not be fully verified`);
    }
    return {
      ...planRowToPayload(target),
      steps: parsedSteps,
    };
  }
  if (target.totalSteps !== undefined && target.steps.length < target.totalSteps) {
    throw new Error(`INCOMPLETE_PLAN_STEPS: plan "${id}" steps are truncated without a stepsRef`);
  }

  const steps: PlanStep[] = [];
  for (const step of target.steps) {
    if (step.kind === 'shell') {
      const command = step.commandRef
        ? await readFullRef(client, conversationId, step.commandRef.ref)
        : step.command;
      steps.push({ kind: 'shell', command, ...(step.cwd ? { cwd: step.cwd } : {}) });
    } else if (step.kind === 'write_file') {
      const content = step.contentRef
        ? await readFullRef(client, conversationId, step.contentRef.ref)
        : step.content;
      steps.push({ kind: 'write_file', path: step.path, content });
    } else {
      const oldText = step.oldTextRef
        ? await readFullRef(client, conversationId, step.oldTextRef.ref)
        : step.oldText;
      const newText = step.newTextRef
        ? await readFullRef(client, conversationId, step.newTextRef.ref)
        : step.newText;
      steps.push({ kind: 'edit_file', path: step.path, oldText, newText });
    }
  }

  return {
    ...planRowToPayload(target),
    steps,
  };
}
