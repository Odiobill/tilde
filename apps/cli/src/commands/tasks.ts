import type { ConversationSummary, TaskRow, TaskSummary } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';
import { formatTaskTable } from '../format.js';
import { isMethodNotFoundError } from '../pages.js';

function compareUpdatedAtDesc(a: ConversationSummary, b: ConversationSummary): number {
  const ta = Date.parse(a.updatedAt);
  const tb = Date.parse(b.updatedAt);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return tb - ta;
  }
  return a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0;
}

function formatAttentionLabel(state: TaskRow['state']): string {
  switch (state) {
    case 'approval_needed':
      return 'Approval needed';
    case 'auth_needed':
      return 'Authentication needed';
    case 'outcome_unknown':
      return 'Outcome unknown';
    case 'interrupted':
      return 'Interrupted';
    case 'cancelling':
      return 'Cancelling';
    case 'queued':
      return 'Queued';
    case 'running':
      return 'Running';
    case 'completed_with_warnings':
      return 'Completed with warnings';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'completed':
      return 'Completed';
  }
}

function renderAttentionRows(ctx: CliContext, rows: readonly TaskRow[]): void {
  if (rows.length === 0) {
    ctx.stdout.write(`${ctx.style.muted('No tasks need attention.')}\n`);
    return;
  }
  for (const row of rows) {
    const marker = row.state === 'outcome_unknown' ? '!' : '◆';
    const label = formatAttentionLabel(row.state);
    const planHint = row.activePlanId ? ` · plan ${row.activePlanId}` : '';
    const detail = row.latestEvent ? ` · ${row.latestEvent}` : '';
    ctx.stdout.write(
      `${ctx.style.accent(marker)} #${row.conversationId} ${ctx.style.ink(row.title)} — ${label}${planHint}${detail}\n`,
    );
  }
}

/**
 * Runs `tilde tasks [--all] [--attention] [--json]`.
 */
export async function runTasks(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'tasks' }>,
): Promise<number> {
  const client = await ctx.connect();
  try {
    if (cmd.attention) {
      let rows: TaskRow[];
      try {
        rows = [];
        let cursor: string | undefined;
        do {
          const page = await client.call('tasks.page', { filter: 'attention', ...(cursor ? { cursor } : {}) });
          rows.push(...page.items);
          cursor = page.later;
        } while (cursor);
      } catch (err) {
        if (!isMethodNotFoundError(err)) {
          throw err;
        }
        const legacy = await client.call('tasks.list', undefined);
        rows = legacy
          .filter((t) => t.status === 'awaiting_plan' || t.status === 'awaiting_elevation')
          .map((t) => ({
            taskKey: `${t.conversationId}:legacy`,
            conversationId: t.conversationId,
            title: t.title,
            state: t.status === 'awaiting_elevation' ? 'auth_needed' : 'approval_needed',
            needsAttention: true,
            ...(t.activePlanId ? { activePlanId: t.activePlanId } : {}),
            planIds: t.activePlanId ? [t.activePlanId] : [],
            updatedAt: t.updatedAt,
          }));
      }
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
        return ExitCode.Ok;
      }
      renderAttentionRows(ctx, rows);
      return ExitCode.Ok;
    }

    if (cmd.all) {
      const conversations = await client.call('conversations.list', undefined);
      const recent = [...conversations].sort(compareUpdatedAtDesc).slice(0, 20);
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(recent, null, 2)}\n`);
        return ExitCode.Ok;
      }
      if (recent.length === 0) {
        ctx.stdout.write(`${ctx.style.muted('No tasks running.')}\n`);
        return ExitCode.Ok;
      }
      const rows: TaskSummary[] = recent.map((conv) => ({
        conversationId: conv.id,
        title: conv.title,
        status: conv.status,
        updatedAt: conv.updatedAt,
      }));
      ctx.stdout.write(`${formatTaskTable(rows, ctx.style, new Date())}\n`);
      return ExitCode.Ok;
    }

    const tasks = await client.call('tasks.list', undefined);
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify(tasks, null, 2)}\n`);
      return ExitCode.Ok;
    }
    if (tasks.length === 0) {
      ctx.stdout.write(`${ctx.style.muted('No tasks running.')}\n`);
      return ExitCode.Ok;
    }
    ctx.stdout.write(`${formatTaskTable(tasks, ctx.style, new Date())}\n`);
    return ExitCode.Ok;
  } finally {
    client.close();
  }
}
