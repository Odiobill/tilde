import { spawn } from 'node:child_process';
import os from 'node:os';
import { ensureDaemon, getDaemonStatus, resolveDaemonEntry, stopDaemon } from '../autostart.js';
import { CLI_VERSION, ExitCode, type CliContext } from '../context.js';

function formatManagerLabel(manager: 'systemd' | 'spawned' | undefined): string {
  return manager === 'systemd' ? 'systemd' : 'on demand';
}

function exitCodeFromSignal(signal: NodeJS.Signals | null): number {
  if (signal === 'SIGINT') {
    return ExitCode.Interrupted;
  }
  if (signal && Object.hasOwn(os.constants.signals, signal)) {
    return 128 + os.constants.signals[signal];
  }
  return ExitCode.Error;
}

async function runForeground(ctx: CliContext): Promise<number> {
  const status = await getDaemonStatus(ctx.paths, ctx.env);
  if (status.running) {
    ctx.stderr.write(
      `${ctx.errStyle.accent('tilde:')} tilde-agentd is already running (pid ${status.pid})\n`,
    );
    return ExitCode.Error;
  }

  const entry = resolveDaemonEntry(ctx.env);
  const child = spawn(process.execPath, [entry, '--foreground'], {
    env: ctx.env,
    stdio: 'inherit',
  });

  const forwardSignal = (signal: NodeJS.Signals): void => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Ignore ESRCH if child exited concurrently.
      }
    }
  };

  const onSigInt = (): void => forwardSignal('SIGINT');
  const onSigTerm = (): void => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', (err) => reject(err));
      child.once('exit', (code, signal) => {
        if (code !== null) {
          resolve(code);
          return;
        }
        resolve(exitCodeFromSignal(signal));
      });
    });
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  }
}

/**
 * Runs `tilde daemon [start|stop|status|foreground]`.
 */
export async function runDaemonCommand(
  ctx: CliContext,
  action: 'start' | 'stop' | 'status' | 'foreground',
): Promise<number> {
  switch (action) {
    case 'status': {
      const status = await getDaemonStatus(ctx.paths, ctx.env);
      if (!status.running) {
        ctx.stdout.write(`${ctx.style.muted('tilde-agentd is not running')}\n`);
        return ExitCode.DaemonUnavailable;
      }
      const version = status.version ?? CLI_VERSION;
      const managerLabel = formatManagerLabel(status.manager);
      ctx.stdout.write(
        `${ctx.style.bold(`tilde-agentd ${version}`)} · ${ctx.style.sage('running')} · pid ${status.pid} · ${ctx.style.muted(managerLabel)}\n`,
      );
      ctx.stdout.write(`${ctx.style.muted('socket:')} ${status.socketPath}\n`);
      return ExitCode.Ok;
    }

    case 'start': {
      const result = await ensureDaemon({ paths: ctx.paths, env: ctx.env });
      const managerLabel = formatManagerLabel(result.manager);
      const verb = result.started ? 'started' : 'is already running';
      ctx.stdout.write(
        `tilde-agentd ${verb} (pid ${result.pid}, ${managerLabel})\n${ctx.style.muted('socket:')} ${result.socketPath}\n`,
      );
      return ExitCode.Ok;
    }

    case 'stop': {
      const result = await stopDaemon({ paths: ctx.paths, env: ctx.env });
      if (result.wasRunning) {
        ctx.stdout.write('tilde-agentd stopped\n');
      } else {
        ctx.stdout.write('tilde-agentd is not running\n');
      }
      return ExitCode.Ok;
    }

    case 'foreground':
      return await runForeground(ctx);
  }
}
