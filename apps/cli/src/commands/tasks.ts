import type { ConversationSummary, TaskSummary } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';
import { formatTaskTable } from '../format.js';

function compareUpdatedAtDesc(a: ConversationSummary, b: ConversationSummary): number {
  const ta = Date.parse(a.updatedAt);
  const tb = Date.parse(b.updatedAt);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return tb - ta;
  }
  return a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0;
}

/**
 * Runs `tilde tasks [--all] [--json]`.
 */
export async function runTasks(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'tasks' }>,
): Promise<number> {
  const client = await ctx.connect();
  try {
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
