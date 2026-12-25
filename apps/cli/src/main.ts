#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { helpText, parseCli, UsageError, type CliCommand } from './args.js';
import { DaemonUnavailableError } from './client.js';
import { runAsk } from './commands/ask.js';
import { runBackupCommand } from './commands/backup.js';
import { runCancel } from './commands/cancel.js';
import { runDaemonCommand } from './commands/daemon.js';
import { runDoctor } from './commands/doctor.js';
import { runExport } from './commands/export.js';
import { runLogs } from './commands/logs.js';
import { runMemory } from './commands/memory.js';
import { runModels } from './commands/models.js';
import { runOpen } from './commands/open.js';
import { runRestoreCommand } from './commands/restore.js';
import { runScheduleCommand } from './commands/schedule.js';
import { runSetup } from './commands/setup.js';
import { runSkills } from './commands/skills.js';
import { runTasks } from './commands/tasks.js';
import { runUninstallCommand } from './commands/uninstall.js';
import { runUpgradeCommand } from './commands/upgrade.js';
import { runWebCommand } from './commands/web.js';
import { CLI_VERSION, createCliContext, ExitCode, type CliContext } from './context.js';
import { runTui } from './tui/app.js';

export { CLI_VERSION };

async function dispatchCommand(cmd: CliCommand, ctx: CliContext): Promise<number> {
  switch (cmd.kind) {
    case 'help':
      ctx.stdout.write(`${helpText(cmd.topic)}\n`);
      return ExitCode.Ok;
    case 'version':
      ctx.stdout.write(`${CLI_VERSION}\n`);
      return ExitCode.Ok;
    case 'daemon':
      return await runDaemonCommand(ctx, cmd.action);
    case 'web':
      return await runWebCommand(ctx, cmd);
    case 'backup':
      return await runBackupCommand(ctx, cmd);
    case 'restore':
      return await runRestoreCommand(ctx, cmd);
    case 'upgrade':
      return await runUpgradeCommand(ctx, cmd);
    case 'uninstall':
      return await runUninstallCommand(ctx, cmd);
    case 'open':
      return await runOpen(ctx, cmd);
    case 'tasks':
      return await runTasks(ctx, cmd);
    case 'logs':
      return await runLogs(ctx, cmd);
    case 'export':
      return await runExport(ctx, cmd);
    case 'cancel':
      return await runCancel(ctx, cmd);
    case 'memory':
      return await runMemory(ctx, cmd);
    case 'models':
      return await runModels(ctx, cmd);
    case 'skills':
      return await runSkills(ctx, cmd);
    case 'schedule':
      return await runScheduleCommand(ctx, cmd);
    case 'doctor':
      return await runDoctor(ctx, cmd);
    case 'ask':
      return await runAsk(ctx, cmd);
    case 'tui':
    case 'attach':
      return await runTui(ctx, cmd);
    case 'setup':
      return await runSetup(ctx, cmd);
  }
}

export async function runCli(
  argv: string[],
  ctx: CliContext = createCliContext(),
): Promise<number> {
  const isSilentCronRun = argv[0] === 'schedule' && argv[1] === 'run';
  try {
    const cmd = parseCli(argv);
    return await dispatchCommand(cmd, ctx);
  } catch (err) {
    if (isSilentCronRun) {
      return ExitCode.Error;
    }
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
