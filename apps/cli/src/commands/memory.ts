import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MemoryProfileConflict } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { DaemonRpcError } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';

const EMPTY_MEMORY_HINT =
  'memory.md is empty — Tilde adds notes as she learns your machine.';

function runEditor(
  editor: string,
  filePath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', '"$0" "$1"', editor, filePath], {
      env,
      stdio: 'inherit',
    });
    child.once('error', (err) => reject(err));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

function formatConflictNotice(conflicts: MemoryProfileConflict[], ctx: CliContext): string {
  const lines = [
    `${ctx.errStyle.accent('!')} Possible differences between memory.md and refreshed machine profile:`,
  ];
  for (const c of conflicts) {
    const noteDate = c.noteObservedAt ? ` (observed ${c.noteObservedAt})` : '';
    lines.push(
      `  - ${c.field}: note says "${c.noteExcerpt}"${noteDate}; profile says "${c.profileValue}" (collected ${c.profileCollectedAt})`,
    );
  }
  lines.push('  Review or edit memory.md manually; Tilde never deletes notes automatically.');
  return `${lines.join('\n')}\n`;
}

/**
 * Runs `tilde memory [print|edit|path|history|show|clear|undo]`.
 */
export async function runMemory(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'memory' }>,
): Promise<number> {
  if (cmd.action === 'path') {
    ctx.stdout.write(`${ctx.paths.memoryPath}\n`);
    return ExitCode.Ok;
  }

  const client = await ctx.connect();
  try {
    if (cmd.action === 'print') {
      const res = await client.call('memory.get', undefined);
      if (res.content.trim().length === 0) {
        ctx.stdout.write(`${ctx.style.muted(EMPTY_MEMORY_HINT)}\n`);
      } else {
        const suffix = res.content.endsWith('\n') ? '' : '\n';
        ctx.stdout.write(`${res.content}${suffix}`);
      }
      if (res.profileConflicts && res.profileConflicts.length > 0) {
        ctx.stderr.write(formatConflictNotice(res.profileConflicts, ctx));
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'history') {
      const hist = await client.call('memory.history', undefined);
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(hist, null, 2)}\n`);
        return ExitCode.Ok;
      }
      if (hist.revisions.length === 0) {
        ctx.stdout.write(
          `${ctx.style.muted('No retained memory revisions yet (up to 20 revisions or 2 MiB are kept; backups may retain older notes).')}\n`,
        );
        return ExitCode.Ok;
      }
      for (const rev of hist.revisions) {
        const marker = rev.isCurrent ? ctx.style.sage('*') : ' ';
        const source = rev.sourceConversationId ? ` chat:${rev.sourceConversationId}` : '';
        const restored = rev.restoredFromRevision ? ` undo:${rev.restoredFromRevision}` : '';
        ctx.stdout.write(
          `${marker} ${rev.revision}  ${rev.observedAt}  ${rev.origin}${source}${restored}  (${rev.byteLength} B)\n`,
        );
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'show') {
      const detail = await client.call('memory.revision', { revision: cmd.revision! });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
        return ExitCode.Ok;
      }
      ctx.stdout.write(
        `${ctx.style.muted(`# ${detail.meta.revision} · ${detail.meta.origin} · ${detail.meta.observedAt} (${detail.meta.byteLength} B)`)}\n`,
      );
      const suffix = detail.content.endsWith('\n') || detail.content.length === 0 ? '' : '\n';
      ctx.stdout.write(`${detail.content}${suffix}`);
      return ExitCode.Ok;
    }

    if (cmd.action === 'clear') {
      const expectedRevision =
        cmd.expectedRevision ??
        (await client.call('memory.get', undefined)).revision ??
        'mem:legacy:0';
      const res = await client.call('memory.set', {
        content: '',
        expectedRevision,
      });
      ctx.stdout.write(
        `${ctx.style.sage('✓')} Cleared current memory.md (${res.revision}). Retained history remains available for undo; existing backups are unchanged.\n`,
      );
      return ExitCode.Ok;
    }

    if (cmd.action === 'undo') {
      const expectedRevision =
        cmd.expectedRevision ??
        (await client.call('memory.get', undefined)).revision ??
        'mem:legacy:0';
      const res = await client.call('memory.undo', {
        targetRevision: cmd.revision!,
        expectedRevision,
      });
      ctx.stdout.write(
        `${ctx.style.sage('✓')} Restored memory.md to revision ${cmd.revision} as new revision ${res.revision}.\n`,
      );
      return ExitCode.Ok;
    }

    // action === 'edit'
    const initial = await client.call('memory.get', undefined);
    const original = initial.content;
    const expectedRevision = initial.revision;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-memory-'));
    let keepTempDir = false;
    try {
      await fs.chmod(tempDir, 0o700);
      const tempFile = path.join(tempDir, 'memory.md');
      await fs.writeFile(tempFile, original, { encoding: 'utf8', mode: 0o600 });
      await fs.chmod(tempFile, 0o600);

      const editor = ctx.env.VISUAL?.trim() || ctx.env.EDITOR?.trim() || 'vi';
      const result = await runEditor(editor, tempFile, ctx.env);
      if (result.code !== 0) {
        const detail = result.signal
          ? `signal ${result.signal}`
          : `status ${result.code ?? 'null'}`;
        ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} editor exited with ${detail}\n`);
        return result.code !== null && result.code > 0 ? result.code : ExitCode.Error;
      }

      const edited = await fs.readFile(tempFile, 'utf8');
      keepTempDir = true;
      try {
        const latest = await client.call('memory.get', undefined);
        if (
          latest.content !== original ||
          (expectedRevision !== undefined &&
            latest.revision !== undefined &&
            latest.revision !== expectedRevision)
        ) {
          ctx.stderr.write(
            `${ctx.errStyle.accent('!')} memory.md changed while you were editing. Your draft was kept at:\n${tempFile}\n`,
          );
          return ExitCode.Error;
        }
        await client.call('memory.set', {
          content: edited,
          expectedRevision: latest.revision ?? expectedRevision ?? 'mem:legacy:0',
        });
      } catch (err) {
        if (err instanceof DaemonRpcError && err.code === 'REVISION_CONFLICT') {
          ctx.stderr.write(
            `${ctx.errStyle.accent('!')} memory.md changed while saving. Your draft was kept at:\n${tempFile}\n`,
          );
          return ExitCode.Error;
        }
        ctx.stderr.write(
          `${ctx.errStyle.accent('!')} Failed to save memory.md. Your draft was kept at:\n${tempFile}\n`,
        );
        throw err;
      }
      keepTempDir = false;
      ctx.stdout.write(`${ctx.style.sage('✓')} Saved memory.md.\n`);
      return ExitCode.Ok;
    } finally {
      if (!keepTempDir) {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    }
  } finally {
    client.close();
  }
}
