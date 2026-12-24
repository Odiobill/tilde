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

    const res = await client.call('conversations.cancel', { conversationId: cmd.conversationId });
    ctx.stdout.write(`Cancelled #${cmd.conversationId}.\n`);
    if (res && typeof res.withdrawnQueued === 'number' && res.withdrawnQueued > 0) {
      const noun = res.withdrawnQueued === 1 ? 'follow-up' : 'follow-ups';
      ctx.stdout.write(`Withdrew ${res.withdrawnQueued} queued ${noun}.\n`);
    }
    if (
      hasRunningRootPlan ||
      (Array.isArray(res?.detachedRunningPlans) && res.detachedRunningPlans.length > 0)
    ) {
      ctx.stdout.write(
        `${ctx.style.accent('!')} Note: a root process already launched by sudo keeps running.\n`,
      );
    }
    return ExitCode.Ok;
  } finally {
    client.close();
  }
}
