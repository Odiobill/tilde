import type { CliCommand } from '../args.js';
import { DaemonRpcError } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';

function isMethodNotFoundError(err: unknown): boolean {
  return (
    err instanceof DaemonRpcError &&
    (err.rpcCode === -32601 || err.code === 'METHOD_NOT_FOUND')
  );
}

/**
 * Runs `tilde cancel <conversation-id>`.
 */
export async function runCancel(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'cancel' }>,
): Promise<number> {
  const client = await ctx.connect();
  try {
    let hasRunningRootPlan = false;
    try {
      const plans = await client.call('plans.list', { conversationId: cmd.conversationId });
      hasRunningRootPlan = plans.some((plan) => plan.requiresRoot && plan.status === 'running');
    } catch (err) {
      if (!isMethodNotFoundError(err)) {
        throw err;
      }
    }

    await client.call('conversations.cancel', { conversationId: cmd.conversationId });
    ctx.stdout.write(`Cancelled #${cmd.conversationId}.\n`);
    if (hasRunningRootPlan) {
      ctx.stdout.write(
        `${ctx.style.accent('!')} Note: a root process already launched by sudo keeps running.\n`,
      );
    }
    return ExitCode.Ok;
  } finally {
    client.close();
  }
}
