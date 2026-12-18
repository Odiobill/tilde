import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CliCommand } from '../args.js';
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

/**
 * Runs `tilde memory [print|edit|path]`.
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
      const { content } = await client.call('memory.get', undefined);
      if (content.trim().length === 0) {
        ctx.stdout.write(`${ctx.style.muted(EMPTY_MEMORY_HINT)}\n`);
        return ExitCode.Ok;
      }
      const suffix = content.endsWith('\n') ? '' : '\n';
      ctx.stdout.write(`${content}${suffix}`);
      return ExitCode.Ok;
    }

    const { content: original } = await client.call('memory.get', undefined);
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
        const { content: latest } = await client.call('memory.get', undefined);
        if (latest !== original) {
          ctx.stderr.write(
            `${ctx.errStyle.accent('!')} memory.md changed while you were editing. Your draft was kept at:\n${tempFile}\n`,
          );
          return ExitCode.Error;
        }
        await client.call('memory.set', { content: edited });
      } catch (err) {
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
