import crypto from 'node:crypto';
import type {
  ConversationMessage,
  ConversationStatus,
  ConversationSummary,
  ExportFormat,
  ExportsPageParams,
  ExportsPageResult,
  PlanCheckPayload,
  PlanStep,
  Revision,
} from '@tilde/protocol';
import { readUtf8Chunk } from './content.js';

export const EXPORT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_EXPORT_CHUNK_BYTES = 128 * 1024;
export const EXPORT_SENSITIVE_WARNING =
  'Warning: This export may contain sensitive commands, file contents, or host details from your conversation. Review carefully before sharing.';

export class ExportSnapshotInvalidatedError extends Error {
  readonly code = 'EXPORT_SNAPSHOT_INVALIDATED';
  readonly currentRevision: Revision;

  constructor(conversationId: string, currentRevision: Revision) {
    super(
      `EXPORT_SNAPSHOT_INVALIDATED: conversation "${conversationId}" changed during export; restart export from the beginning`,
    );
    this.name = 'ExportSnapshotInvalidatedError';
    this.currentRevision = currentRevision;
  }
}

export class InvalidExportCursorError extends Error {
  readonly code = 'INVALID_EXPORT_CURSOR';

  constructor(message = 'INVALID_EXPORT_CURSOR: malformed or mismatched export cursor') {
    super(message);
    this.name = 'InvalidExportCursorError';
  }
}

export interface ExportedActivity {
  id: string;
  kind: string;
  name: string;
  title: string;
  status: string;
  exitCode?: number | null;
  startedAt?: string;
  completedAt?: string;
  output?: string;
  outputOmitted?: boolean;
  omittedBytes?: number;
  omittedReason?: string;
}

export interface ExportedMessage {
  id: string;
  role: ConversationMessage['role'];
  content: string;
  createdAt: string;
  planId?: string;
  activities?: ExportedActivity[];
}

export interface ExportedPlan {
  planId: string;
  summary: string;
  warning?: string;
  requiresRoot: boolean;
  status: PlanCheckPayload['status'];
  decision?: PlanCheckPayload['decision'];
  elevationMode?: PlanCheckPayload['elevationMode'];
  exitCode?: number | null;
  error?: string;
  outcomeState?: PlanCheckPayload['outcomeState'];
  writerState?: PlanCheckPayload['writerState'];
  createdAt: string;
  updatedAt: string;
  steps: PlanStep[];
  outputTail?: string;
  outputOmitted?: boolean;
  omittedBytes?: number;
}

export interface ExportedTranscriptV1 {
  schemaVersion: typeof EXPORT_SCHEMA_VERSION;
  exportedAt: string;
  warning: string;
  conversation: {
    id: string;
    title: string;
    status: ConversationStatus;
    createdAt: string;
    updatedAt: string;
    pinnedAt?: string;
    archivedAt?: string;
    providerId?: string;
    modelId?: string;
  };
  options: {
    includeTools: boolean;
  };
  omissions: string[];
  messages: ExportedMessage[];
  plans: ExportedPlan[];
}

export interface ExportSourceSnapshot {
  summary: ConversationSummary;
  messages: readonly ConversationMessage[];
  plans: readonly PlanCheckPayload[];
}

interface ExportCursorPayload {
  v: 1;
  cid: string;
  fmt: ExportFormat;
  tools: boolean;
  rev: Revision;
  offset: number;
}

function encodeExportCursor(payload: ExportCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeExportCursor(raw: string): ExportCursorPayload {
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<ExportCursorPayload>;
    if (
      decoded.v !== 1 ||
      typeof decoded.cid !== 'string' ||
      decoded.cid.length === 0 ||
      (decoded.fmt !== 'markdown' && decoded.fmt !== 'json') ||
      typeof decoded.tools !== 'boolean' ||
      typeof decoded.rev !== 'string' ||
      decoded.rev.length === 0 ||
      typeof decoded.offset !== 'number' ||
      !Number.isInteger(decoded.offset) ||
      decoded.offset < 0
    ) {
      throw new InvalidExportCursorError();
    }
    return decoded as ExportCursorPayload;
  } catch (err) {
    if (err instanceof InvalidExportCursorError) {
      throw err;
    }
    throw new InvalidExportCursorError();
  }
}

/**
 * Computes a deterministic snapshot revision for a conversation's exportable state.
 * Any title/pin/archive change, message addition, or plan transition invalidates the revision.
 */
export function computeExportRevision(snapshot: ExportSourceSnapshot): Revision {
  const hash = crypto.createHash('sha256');
  hash.update(
    JSON.stringify({
      id: snapshot.summary.id,
      title: snapshot.summary.title,
      status: snapshot.summary.status,
      updatedAt: snapshot.summary.updatedAt,
      pinnedAt: snapshot.summary.pinnedAt ?? null,
      archivedAt: snapshot.summary.archivedAt ?? null,
      prefRev: snapshot.summary.revision ?? null,
    }),
  );
  for (const m of snapshot.messages) {
    hash.update('\x1em:');
    hash.update(m.id);
    hash.update('\x1f');
    hash.update(m.role);
    hash.update('\x1f');
    hash.update(m.createdAt);
    hash.update('\x1f');
    hash.update(m.content);
    if (m.activities) {
      for (const a of m.activities) {
        hash.update('\x1fa:');
        hash.update(a.id);
        hash.update('\x1f');
        hash.update(a.status);
        hash.update('\x1f');
        hash.update(String(a.exitCode ?? ''));
        hash.update('\x1f');
        hash.update(a.output ?? '');
      }
    }
  }
  for (const p of snapshot.plans) {
    hash.update('\x1ep:');
    hash.update(p.planId);
    hash.update('\x1f');
    hash.update(p.status);
    hash.update('\x1f');
    hash.update(p.updatedAt);
    hash.update('\x1f');
    hash.update(String(p.exitCode ?? ''));
    hash.update('\x1f');
    hash.update(JSON.stringify(p.steps));
    hash.update('\x1f');
    hash.update(p.outputTail ?? '');
  }
  return `exp:${hash.digest('hex').slice(0, 24)}`;
}

function safeFence(content: string): string {
  let maxRun = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return '`'.repeat(maxRun + 1);
}

function escapeHeadingInline(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/[#*_`[\]]/g, '\\$&');
}

function buildExportObject(
  snapshot: ExportSourceSnapshot,
  includeTools: boolean,
  exportedAt: string,
): ExportedTranscriptV1 {
  const omissions: string[] = [
    'Private drafts, memory revisions, and credentials are never included in exports.',
  ];
  if (!includeTools) {
    omissions.push(
      'Raw tool and plan execution outputs are omitted by default (re-export with --include-tools / includeTools=true to include them).',
    );
  }

  const messages: ExportedMessage[] = snapshot.messages.map((msg) => {
    const activities: ExportedActivity[] | undefined = msg.activities?.map((act) => {
      const hasOutput = act.output !== undefined && act.output.length > 0;
      const base: ExportedActivity = {
        id: act.id,
        kind: act.kind,
        name: act.name,
        title: act.title,
        status: act.status,
        ...(act.exitCode !== undefined ? { exitCode: act.exitCode } : {}),
        ...(act.startedAt !== undefined ? { startedAt: act.startedAt } : {}),
        ...(act.completedAt !== undefined ? { completedAt: act.completedAt } : {}),
      };
      if (includeTools) {
        return {
          ...base,
          ...(hasOutput ? { output: act.output } : {}),
        };
      }
      if (hasOutput) {
        return {
          ...base,
          outputOmitted: true,
          omittedBytes: Buffer.byteLength(act.output!, 'utf8'),
          omittedReason: 'raw_tool_output_excluded_by_default',
        };
      }
      return base;
    });

    return {
      id: msg.id,
      role: msg.role,
      content: msg.content,
      createdAt: msg.createdAt,
      ...(msg.planId !== undefined ? { planId: msg.planId } : {}),
      ...(activities && activities.length > 0 ? { activities } : {}),
    };
  });

  const plans: ExportedPlan[] = snapshot.plans.map((p) => {
    const hasOutput = p.outputTail !== undefined && p.outputTail.length > 0;
    const base: ExportedPlan = {
      planId: p.planId,
      summary: p.summary,
      ...(p.warning !== undefined ? { warning: p.warning } : {}),
      requiresRoot: p.requiresRoot,
      status: p.status,
      ...(p.decision !== undefined ? { decision: p.decision } : {}),
      ...(p.elevationMode !== undefined ? { elevationMode: p.elevationMode } : {}),
      ...(p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
      ...(p.error !== undefined ? { error: p.error } : {}),
      ...(p.outcomeState !== undefined ? { outcomeState: p.outcomeState } : {}),
      ...(p.writerState !== undefined ? { writerState: p.writerState } : {}),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      steps: p.steps,
    };
    if (includeTools) {
      return {
        ...base,
        ...(hasOutput ? { outputTail: p.outputTail } : {}),
      };
    }
    if (hasOutput) {
      return {
        ...base,
        outputOmitted: true,
        omittedBytes: Buffer.byteLength(p.outputTail!, 'utf8'),
      };
    }
    return base;
  });

  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt,
    warning: EXPORT_SENSITIVE_WARNING,
    conversation: {
      id: snapshot.summary.id,
      title: snapshot.summary.title,
      status: snapshot.summary.status,
      createdAt: snapshot.summary.createdAt,
      updatedAt: snapshot.summary.updatedAt,
      ...(snapshot.summary.pinnedAt !== undefined ? { pinnedAt: snapshot.summary.pinnedAt } : {}),
      ...(snapshot.summary.archivedAt !== undefined
        ? { archivedAt: snapshot.summary.archivedAt }
        : {}),
      ...(snapshot.summary.providerId !== undefined
        ? { providerId: snapshot.summary.providerId }
        : {}),
      ...(snapshot.summary.modelId !== undefined ? { modelId: snapshot.summary.modelId } : {}),
    },
    options: {
      includeTools,
    },
    omissions,
    messages,
    plans,
  };
}

function renderMarkdownFromObject(doc: ExportedTranscriptV1): string {
  const lines: string[] = [];
  lines.push(`# ${escapeHeadingInline(doc.conversation.title || 'Untitled conversation')}`);
  lines.push('');
  lines.push(`> ${doc.warning}`);
  lines.push('');
  lines.push(`- **Conversation ID:** \`${doc.conversation.id}\``);
  lines.push(`- **Status:** ${doc.conversation.status}`);
  lines.push(`- **Created:** ${doc.conversation.createdAt}`);
  lines.push(`- **Updated:** ${doc.conversation.updatedAt}`);
  if (doc.conversation.pinnedAt) {
    lines.push(`- **Pinned:** ${doc.conversation.pinnedAt}`);
  }
  if (doc.conversation.archivedAt) {
    lines.push(`- **Archived:** ${doc.conversation.archivedAt}`);
  }
  lines.push(`- **Raw tool output included:** ${doc.options.includeTools ? 'yes' : 'no'}`);
  lines.push('');
  lines.push('## Omissions');
  lines.push('');
  for (const omission of doc.omissions) {
    lines.push(`- ${omission}`);
  }
  lines.push('');
  lines.push('## Transcript');
  lines.push('');

  for (const msg of doc.messages) {
    const roleTitle = msg.role.charAt(0).toUpperCase() + msg.role.slice(1);
    lines.push(`### ${roleTitle} (\`${msg.id}\` · ${msg.createdAt})`);
    lines.push('');
    if (msg.activities && msg.activities.length > 0) {
      for (const act of msg.activities) {
        const exitSuffix =
          act.exitCode !== undefined && act.exitCode !== null ? ` · exit ${act.exitCode}` : '';
        lines.push(`- **Activity** (\`${act.id}\`): ${act.title} — ${act.status}${exitSuffix}`);
        if (act.output !== undefined && act.output.length > 0) {
          const fence = safeFence(act.output);
          lines.push('');
          lines.push(`${fence}text`);
          lines.push(act.output);
          lines.push(fence);
          lines.push('');
        } else if (act.outputOmitted) {
          lines.push(`  _Raw tool output omitted (${act.omittedBytes ?? 0} bytes)._`);
        }
      }
      lines.push('');
    }
    if (msg.content.length > 0) {
      lines.push(msg.content);
      lines.push('');
    }
  }

  if (doc.plans.length > 0) {
    lines.push('## Plans');
    lines.push('');
    for (const plan of doc.plans) {
      lines.push(
        `### Plan \`${plan.planId}\` — ${escapeHeadingInline(plan.summary)} (${plan.status})`,
      );
      lines.push('');
      if (plan.requiresRoot) {
        lines.push('- Requires administrator privileges (`requiresRoot: true`)');
      }
      if (plan.warning) {
        lines.push(`- Warning: ${plan.warning}`);
      }
      if (plan.error) {
        lines.push(`- Error: ${plan.error}`);
      }
      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i]!;
        if (step.kind === 'shell') {
          const fence = safeFence(step.command);
          lines.push(`${i + 1}. Shell command${step.cwd ? ` in \`${step.cwd}\`` : ''}:`);
          lines.push('');
          lines.push(`${fence}sh`);
          lines.push(step.command);
          lines.push(fence);
        } else if (step.kind === 'write_file') {
          const fence = safeFence(step.content);
          lines.push(`${i + 1}. Write file \`${step.path}\`:`);
          lines.push('');
          lines.push(`${fence}text`);
          lines.push(step.content);
          lines.push(fence);
        } else {
          const body = `--- old\n${step.oldText}\n+++ new\n${step.newText}`;
          const fence = safeFence(body);
          lines.push(`${i + 1}. Edit file \`${step.path}\`:`);
          lines.push('');
          lines.push(`${fence}diff`);
          lines.push(body);
          lines.push(fence);
        }
        lines.push('');
      }
      if (plan.outputTail !== undefined && plan.outputTail.length > 0) {
        const fence = safeFence(plan.outputTail);
        lines.push('Output:');
        lines.push('');
        lines.push(`${fence}text`);
        lines.push(plan.outputTail);
        lines.push(fence);
        lines.push('');
      } else if (plan.outputOmitted) {
        lines.push(`_Raw plan output omitted (${plan.omittedBytes ?? 0} bytes)._`);
        lines.push('');
      }
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Renders the full ordered transcript document as UTF-8 text (versioned JSON or Markdown).
 */
export function renderExportDocument(
  snapshot: ExportSourceSnapshot,
  format: ExportFormat,
  includeTools: boolean,
  exportedAt = snapshot.summary.updatedAt,
): string {
  const obj = buildExportObject(snapshot, includeTools, exportedAt);
  if (format === 'json') {
    return `${JSON.stringify(obj, null, 2)}\n`;
  }
  return renderMarkdownFromObject(obj);
}

export interface ExportPager {
  page(
    params: ExportsPageParams,
    snapshot: ExportSourceSnapshot,
    options?: { maxChunkBytes?: number },
  ): ExportsPageResult;
  clear(): void;
}

const MAX_CACHED_EXPORTS = 4;
const MAX_CACHED_EXPORT_BYTES = 2 * 1024 * 1024;

/**
 * Creates a bounded snapshot-pinned export pager. Every page verifies that the
 * conversation's export revision still matches the pinned cursor before slicing.
 */
export function createExportPager(): ExportPager {
  const cache = new Map<string, { revision: Revision; buffer: Buffer }>();
  let cachedBytes = 0;

  const evictUntilWithinBudget = (incomingBytes: number): void => {
    while (
      cache.size > 0 &&
      (cache.size >= MAX_CACHED_EXPORTS || cachedBytes + incomingBytes > MAX_CACHED_EXPORT_BYTES)
    ) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) {
        cachedBytes -= oldest.buffer.byteLength;
      }
    }
  };

  const getOrRenderBuffer = (
    snapshot: ExportSourceSnapshot,
    format: ExportFormat,
    includeTools: boolean,
    revision: Revision,
  ): Buffer => {
    const key = `${snapshot.summary.id}:${format}:${includeTools ? '1' : '0'}:${revision}`;
    const existing = cache.get(key);
    if (existing) {
      cache.delete(key);
      cache.set(key, existing);
      return existing.buffer;
    }
    const text = renderExportDocument(snapshot, format, includeTools, snapshot.summary.updatedAt);
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.byteLength <= MAX_CACHED_EXPORT_BYTES) {
      evictUntilWithinBudget(buffer.byteLength);
      cache.set(key, { revision, buffer });
      cachedBytes += buffer.byteLength;
    }
    return buffer;
  };

  return {
    page(
      params: ExportsPageParams,
      snapshot: ExportSourceSnapshot,
      options?: { maxChunkBytes?: number },
    ): ExportsPageResult {
      const maxChunkBytes = Math.max(
        64,
        Math.min(DEFAULT_EXPORT_CHUNK_BYTES, options?.maxChunkBytes ?? DEFAULT_EXPORT_CHUNK_BYTES),
      );
      const currentRevision = computeExportRevision(snapshot);

      let offset = 0;
      if (params.cursor !== undefined) {
        const decoded = decodeExportCursor(params.cursor);
        if (
          decoded.cid !== params.conversationId ||
          decoded.fmt !== params.format ||
          decoded.tools !== params.includeTools
        ) {
          throw new InvalidExportCursorError(
            'INVALID_EXPORT_CURSOR: cursor does not match conversationId, format, or includeTools',
          );
        }
        if (decoded.rev !== currentRevision) {
          throw new ExportSnapshotInvalidatedError(params.conversationId, currentRevision);
        }
        offset = decoded.offset;
      }

      const buffer = getOrRenderBuffer(snapshot, params.format, params.includeTools, currentRevision);
      const chunk = readUtf8Chunk(buffer, offset, maxChunkBytes);
      const next = chunk.eof
        ? undefined
        : encodeExportCursor({
            v: 1,
            cid: params.conversationId,
            fmt: params.format,
            tools: params.includeTools,
            rev: currentRevision,
            offset: chunk.nextOffset,
          });

      return {
        text: chunk.text,
        ...(next !== undefined ? { next } : {}),
        revision: currentRevision,
      };
    },

    clear(): void {
      cache.clear();
      cachedBytes = 0;
    },
  };
}
