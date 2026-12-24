import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';

/**
 * Runs `tilde export <id> --format markdown|json [--include-tools]`.
 * Streams bounded transcript pages directly to stdout without writing to any server path.
 */
export async function runExport(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'export' }>,
): Promise<number> {
  const client = await ctx.connect();
  try {
    let cursor: string | undefined;
    let pinnedRevision: string | undefined;

    while (true) {
      const page = await client.call('exports.page', {
        conversationId: cmd.conversationId,
        format: cmd.format,
        includeTools: cmd.includeTools,
        ...(cursor !== undefined ? { cursor } : {}),
      });

      if (pinnedRevision !== undefined && page.revision !== pinnedRevision) {
        ctx.stderr.write(
          `${ctx.errStyle.accent('tilde:')} Conversation #${cmd.conversationId} changed during export; please re-run export.\n`,
        );
        return ExitCode.Error;
      }
      pinnedRevision = page.revision;

      if (page.text.length > 0) {
        ctx.stdout.write(page.text);
      }

      if (!page.next) {
        break;
      }
      cursor = page.next;
    }

    return ExitCode.Ok;
  } finally {
    client.close();
  }
}
