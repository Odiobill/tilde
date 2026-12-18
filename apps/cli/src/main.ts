#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { helpText, parseCli, UsageError, type CliCommand } from './args.js';
import { DaemonUnavailableError } from './client.js';
import { createCliContext, ExitCode, type CliContext } from './context.js';

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall back to static package version if package.json cannot be resolved.
  }
  return '2.0.0-alpha.1';
}

export const CLI_VERSION = readPackageVersion();

async function dispatchCommand(cmd: CliCommand, ctx: CliContext): Promise<number> {
  switch (cmd.kind) {
    case 'help':
      ctx.stdout.write(`${helpText(cmd.topic)}\n`);
      return ExitCode.Ok;
    case 'version':
      ctx.stdout.write(`${CLI_VERSION}\n`);
      return ExitCode.Ok;
    case 'tui':
    case 'ask':
    case 'tasks':
    case 'attach':
    case 'logs':
    case 'cancel':
    case 'setup':
    case 'doctor':
    case 'memory':
    case 'daemon':
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${cmd.kind} is not implemented yet\n`);
      return ExitCode.Error;
  }
}

export async function runCli(
  argv: string[],
  ctx: CliContext = createCliContext(),
): Promise<number> {
  try {
    const cmd = parseCli(argv);
    return await dispatchCommand(cmd, ctx);
  } catch (err) {
    if (err instanceof UsageError) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} ${err.message}\n${ctx.errStyle.muted("Run 'tilde help' for usage.")}\n`,
      );
      return ExitCode.Usage;
    }
    if (err instanceof DaemonUnavailableError) {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${err.message}\n`);
      return ExitCode.DaemonUnavailable;
    }
    const message = err instanceof Error ? err.message : String(err);
    ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${message}\n`);
    return ExitCode.Error;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
