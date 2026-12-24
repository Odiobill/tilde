import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { watch as watchFs, type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import type { ElevationHandoff, ElevationMode, PlanCheckPayload } from '@tilde/protocol';
import { ensurePrivateDir } from '@tilde/protocol';
import { readHostBootId, readPidStarttime } from './execution-evidence.js';
import { editFilePatch, writeFileFull } from './files.js';
import {
  DEFAULT_MAX_OUTPUT_TAIL_BYTES,
  PlanAlreadySettledError,
  PlanNotFoundError,
  PlanStore,
  appendTail,
  isPidAlive,
  renderPlanShellScript,
  writeFileAtomically,
} from './plans.js';
import { runUserShell } from './shell.js';

const DEFAULT_TTY_POLL_INTERVAL_MS = 100;
const PKEXEC_SUPERVISOR = [
  '"$1" /bin/sh "$2" >>"$3" 2>&1',
  'rc=$?',
  'umask 077',
  'printf "%s\\n" "$rc" >"$4.tmp" && mv -f -- "$4.tmp" "$4"',
].join('; ');

export interface ExecutePlanOptions {
  mode: ElevationMode;
  pkexecBin?: string;
  onOutput?: (chunk: string) => void;
  onElevationHandoff?: (handoff: ElevationHandoff) => void;
  signal?: AbortSignal;
  detachSignal?: AbortSignal;
}

export interface WatchRunningPlanOptions {
  onOutput?: (chunk: string) => void;
  signal?: AbortSignal;
  detachSignal?: AbortSignal;
}

export interface ElevationBrokerOptions {
  maxOutputTailBytes?: number;
  pollIntervalMs?: number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTerminalPlanStatus(status: PlanCheckPayload['status']): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'skipped' ||
    status === 'interrupted'
  );
}

/**
 * Deterministic plan executor supporting direct user-env steps, single-shot `pkexec`,
 * and detached client-hosted `tty_sudo` handoff.
 */
export class ElevationBroker {
  private readonly planStore: PlanStore;
  private readonly maxOutputTailBytes: number;
  private readonly pollIntervalMs: number;
  private readonly activePlanIds = new Set<string>();

  constructor(planStore: PlanStore, options?: ElevationBrokerOptions) {
    this.planStore = planStore;
    const maxBytes = options?.maxOutputTailBytes ?? DEFAULT_MAX_OUTPUT_TAIL_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new RangeError(`maxOutputTailBytes must be non-negative, got ${maxBytes}`);
    }
    this.maxOutputTailBytes = Math.trunc(maxBytes);

    const pollMs = options?.pollIntervalMs ?? DEFAULT_TTY_POLL_INTERVAL_MS;
    if (!Number.isFinite(pollMs) || pollMs < 10) {
      throw new RangeError(`pollIntervalMs must be >= 10, got ${pollMs}`);
    }
    this.pollIntervalMs = Math.trunc(pollMs);
  }

  async notifyClientElevationStarted(planId: string, pid?: number): Promise<void> {
    const current = await this.planStore.get(planId);
    if (!current) {
      throw new PlanNotFoundError(planId);
    }
    if (current.status === 'completed' || current.status === 'failed') {
      return;
    }

    const pidStarttime = pid !== undefined ? await readPidStarttime(pid) : undefined;
    try {
      await this.planStore.transition(planId, ['awaiting_elevation', 'running'], {
        status: 'running',
        ...(pid !== undefined ? { pid } : {}),
        ...(pidStarttime !== undefined && current.launch
          ? { launch: { ...current.launch, pidStarttime } }
          : {}),
      });
    } catch (err) {
      if (err instanceof PlanAlreadySettledError) {
        const latest = await this.planStore.get(planId);
        if (latest && (latest.status === 'completed' || latest.status === 'failed')) {
          return;
        }
      }
      throw err;
    }
  }

  async executePlan(planId: string, options: ExecutePlanOptions): Promise<PlanCheckPayload> {
    if (this.activePlanIds.has(planId)) {
      throw new PlanAlreadySettledError(planId, 'running', ['pending', 'awaiting_elevation']);
    }
    this.activePlanIds.add(planId);

    try {
      const existing = await this.planStore.get(planId);
      if (!existing) {
        throw new PlanNotFoundError(planId);
      }
      if (options.detachSignal?.aborted) {
        return existing;
      }

      if (!existing.requiresRoot) {
        return await this.executeUserPlan(existing, options);
      }

      if (options.mode === 'none') {
        return await this.pauseAwaitingElevation(existing);
      }

      if (options.mode === 'pkexec') {
        return await this.executePkexecPlan(existing, options);
      }

      return await this.executeTtySudoPlan(existing, options);
    } finally {
      this.activePlanIds.delete(planId);
    }
  }

  /**
   * Attaches to an in-flight `running` or `tty_sudo` `awaiting_elevation` plan
   * after daemon restart, watching `.log` and `.exit` until completion,
   * PID exit without receipt, explicit cancellation, or detach.
   */
  async watchRunningPlan(
    planId: string,
    options: WatchRunningPlanOptions = {},
  ): Promise<PlanCheckPayload> {
    if (this.activePlanIds.has(planId)) {
      throw new PlanAlreadySettledError(planId, 'running', ['running', 'awaiting_elevation']);
    }
    this.activePlanIds.add(planId);

    try {
      const existing = await this.planStore.get(planId);
      if (!existing) {
        throw new PlanNotFoundError(planId);
      }
      if (existing.status !== 'running' && existing.status !== 'awaiting_elevation') {
        throw new PlanAlreadySettledError(planId, existing.status, [
          'running',
          'awaiting_elevation',
        ]);
      }
      if (options.detachSignal?.aborted) {
        return existing;
      }

      const logPath = existing.logPath ?? this.planStore.getLogPath(planId);
      const exitPath = existing.exitPath ?? this.planStore.getExitPath(planId);

      return await this.watchPlanLogAndExit(existing, logPath, exitPath, {
        ...options,
        checkPidDeath: true,
      });
    } finally {
      this.activePlanIds.delete(planId);
    }
  }

  private getPlanArtifactPaths(planId: string): {
    scriptPath: string;
    logPath: string;
    exitPath: string;
  } {
    return {
      scriptPath: this.planStore.getScriptPath(planId),
      logPath: this.planStore.getLogPath(planId),
      exitPath: this.planStore.getExitPath(planId),
    };
  }

  private async prepareScriptAndLog(plan: PlanCheckPayload): Promise<{
    scriptPath: string;
    logPath: string;
    exitPath: string;
  }> {
    await ensurePrivateDir(this.planStore.runsDir);
    const { scriptPath, logPath, exitPath } = this.getPlanArtifactPaths(plan.planId);

    const scriptContent = renderPlanShellScript(plan.steps);
    await writeFileAtomically(scriptPath, scriptContent, 0o700);
    await writeFileAtomically(logPath, '', 0o600);
    await fs.rm(exitPath, { force: true });

    return { scriptPath, logPath, exitPath };
  }

  private async pauseAwaitingElevation(plan: PlanCheckPayload): Promise<PlanCheckPayload> {
    const { scriptPath, logPath, exitPath } = this.getPlanArtifactPaths(plan.planId);
    const paused = await this.planStore.transition(plan.planId, ['pending', 'awaiting_elevation'], {
      status: 'awaiting_elevation',
      decision: 'proceed',
      elevationMode: 'none',
      scriptPath,
      logPath,
      exitPath,
    });

    try {
      await this.prepareScriptAndLog(plan);
      return paused;
    } catch (err) {
      return await this.planStore.transition(plan.planId, 'awaiting_elevation', {
        status: 'failed',
        exitCode: null,
        error: errorMessage(err),
      });
    }
  }

  private async executeUserPlan(
    plan: PlanCheckPayload,
    options: ExecutePlanOptions,
  ): Promise<PlanCheckPayload> {
    const { logPath, exitPath } = this.getPlanArtifactPaths(plan.planId);
    const [bootId, pidStarttime] = await Promise.all([
      readHostBootId(),
      readPidStarttime(process.pid),
    ]);

    await this.planStore.transition(plan.planId, ['pending', 'awaiting_elevation'], {
      status: 'running',
      decision: 'proceed',
      elevationMode: options.mode,
      pid: process.pid,
      logPath,
      exitPath,
      launch: {
        launchId: crypto.randomUUID(),
        ...(bootId ? { bootId } : {}),
        ...(pidStarttime ? { pidStarttime } : {}),
        launchedAt: new Date().toISOString(),
        wholeLaunchTracked: true,
      },
    });

    let outputTail = '';
    let logWriteQueue: Promise<unknown> = Promise.resolve();
    const recordOutput = (text: string) => {
      if (text.length === 0) return;
      outputTail = appendTail(outputTail, text, this.maxOutputTailBytes);
      options.onOutput?.(text);
      logWriteQueue = logWriteQueue
        .then(() => fs.appendFile(logPath, text, 'utf8'))
        .catch(() => undefined);
    };

    try {
      await ensurePrivateDir(this.planStore.runsDir);
      await writeFileAtomically(logPath, '', 0o600);
      await fs.rm(exitPath, { force: true });

      if (options.signal?.aborted) {
        return await this.planStore.transition(plan.planId, 'running', {
          status: 'interrupted',
          exitCode: null,
          outputTail,
          error: 'Plan execution aborted',
        });
      }

      for (const step of plan.steps) {
        if (options.signal?.aborted) {
          await logWriteQueue;
          return await this.planStore.transition(plan.planId, 'running', {
            status: 'interrupted',
            exitCode: null,
            outputTail,
            error: 'Plan execution aborted',
          });
        }

        if (step.kind === 'write_file') {
          await writeFileFull(step.path, step.content);
          continue;
        }

        if (step.kind === 'edit_file') {
          await editFilePatch(step.path, step.oldText, step.newText);
          continue;
        }

        const shellResult = await runUserShell({
          command: step.command,
          cwd: step.cwd,
          signal: options.signal,
          onOutput: (chunk) => recordOutput(chunk.text),
        });

        if (options.signal?.aborted) {
          await logWriteQueue;
          return await this.planStore.transition(plan.planId, 'running', {
            status: 'interrupted',
            exitCode: shellResult.exitCode,
            outputTail,
            error: 'Plan execution aborted',
          });
        }

        if (shellResult.timedOut) {
          await logWriteQueue;
          await writeFileAtomically(exitPath, '124\n', 0o600);
          return await this.planStore.transition(plan.planId, 'running', {
            status: 'failed',
            exitCode: 124,
            outputTail,
            error: 'Shell step timed out',
          });
        }

        if (shellResult.exitCode !== 0) {
          const code = shellResult.exitCode ?? 1;
          await logWriteQueue;
          await writeFileAtomically(exitPath, `${code}\n`, 0o600);
          return await this.planStore.transition(plan.planId, 'running', {
            status: 'failed',
            exitCode: shellResult.exitCode,
            outputTail,
            error:
              shellResult.signal !== null
                ? `Command terminated by signal ${shellResult.signal}`
                : `Command exited with code ${code}`,
          });
        }
      }

      await logWriteQueue;
      await writeFileAtomically(exitPath, '0\n', 0o600);
      return await this.planStore.transition(plan.planId, 'running', {
        status: 'completed',
        exitCode: 0,
        outputTail,
      });
    } catch (err) {
      await logWriteQueue.catch(() => undefined);
      await writeFileAtomically(exitPath, '1\n', 0o600).catch(() => undefined);
      return await this.planStore.transition(plan.planId, 'running', {
        status: 'failed',
        exitCode: 1,
        outputTail,
        error: errorMessage(err),
      });
    }
  }

  private async executePkexecPlan(
    plan: PlanCheckPayload,
    options: ExecutePlanOptions,
  ): Promise<PlanCheckPayload> {
    const { scriptPath, logPath, exitPath } = this.getPlanArtifactPaths(plan.planId);
    const bootId = await readHostBootId();
    const initialLaunch = {
      launchId: crypto.randomUUID(),
      ...(bootId ? { bootId } : {}),
      launchedAt: new Date().toISOString(),
      wholeLaunchTracked: false,
    };

    await this.planStore.transition(plan.planId, ['pending', 'awaiting_elevation'], {
      status: 'running',
      decision: 'proceed',
      elevationMode: 'pkexec',
      scriptPath,
      logPath,
      exitPath,
      launch: initialLaunch,
    });

    if (options.signal?.aborted) {
      return await this.planStore.transition(plan.planId, 'running', {
        status: 'interrupted',
        exitCode: null,
        outputTail: '',
        error: 'Plan execution aborted before pkexec launch',
      });
    }

    // The unprivileged wrapper owns the log and atomic receipt. Neither depends
    // on daemon pipes or a Node 'close' callback surviving a restart.
    const pkexecBin = options.pkexecBin ?? 'pkexec';
    let child: ReturnType<typeof spawn>;
    try {
      if (pkexecBin.includes('/')) await fs.access(pkexecBin, fs.constants.X_OK);
      await this.prepareScriptAndLog(plan);
      if (options.signal?.aborted || options.detachSignal?.aborted) {
        return await this.planStore.transition(plan.planId, 'running', {
          status: 'interrupted', exitCode: null, error: 'Plan interrupted before pkexec launch',
        });
      }
      child = spawn('/bin/sh', [
        '-c', PKEXEC_SUPERVISOR, 'tilde-pkexec', pkexecBin, scriptPath, logPath, exitPath,
      ], {
        detached: true,
        stdio: 'ignore',
      });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
    } catch (err) {
      return await this.planStore.transition(plan.planId, 'running', {
        status: 'failed', exitCode: null, outputTail: '', error: errorMessage(err),
      });
    }

    child.unref();
    const pid = child.pid!;
    const pidStarttime = await readPidStarttime(pid);
    const running = await this.planStore.transition(plan.planId, 'running', {
      pid,
      launch: {
        ...initialLaunch,
        ...(pidStarttime ? { pidStarttime } : {}),
        processGroupId: pid,
      },
    });
    const abort = () => {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        // Already exited, or polkit no longer permits signalling the process.
      }
    };
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      return await this.watchPlanLogAndExit(running, logPath, exitPath, {
        signal: options.signal,
        detachSignal: options.detachSignal,
        onOutput: options.onOutput,
        checkPidDeath: true,
      });
    } finally {
      options.signal?.removeEventListener('abort', abort);
    }
  }

  private async executeTtySudoPlan(
    plan: PlanCheckPayload,
    options: ExecutePlanOptions,
  ): Promise<PlanCheckPayload> {
    const { scriptPath, logPath, exitPath } = this.getPlanArtifactPaths(plan.planId);
    const bootId = await readHostBootId();

    const awaitingPlan = await this.planStore.transition(
      plan.planId,
      ['pending', 'awaiting_elevation'],
      {
        status: 'awaiting_elevation',
        decision: 'proceed',
        elevationMode: 'tty_sudo',
        scriptPath,
        logPath,
        exitPath,
        launch: {
          launchId: crypto.randomUUID(),
          claimId: crypto.randomUUID(),
          ...(bootId ? { bootId } : {}),
          launchedAt: new Date().toISOString(),
          wholeLaunchTracked: false,
        },
      },
    );

    try {
      await this.prepareScriptAndLog(plan);
    } catch (err) {
      return await this.planStore.transition(plan.planId, ['awaiting_elevation', 'running'], {
        status: 'failed',
        exitCode: null,
        error: errorMessage(err),
      });
    }

    const handoff: ElevationHandoff = {
      planId: plan.planId,
      conversationId: plan.conversationId,
      summary: plan.summary,
      scriptPath,
      logPath,
      exitPath,
    };

    return await this.watchPlanLogAndExit(awaitingPlan, logPath, exitPath, {
      onOutput: options.onOutput,
      signal: options.signal,
      detachSignal: options.detachSignal,
      checkPidDeath: false,
      beforePoll: () => {
        options.onElevationHandoff?.(handoff);
      },
    });
  }

  private async watchPlanLogAndExit(
    plan: PlanCheckPayload,
    logPath: string,
    exitPath: string,
    options: WatchRunningPlanOptions & {
      checkPidDeath: boolean;
      beforePoll?: () => void;
    },
  ): Promise<PlanCheckPayload> {
    let bytesRead = 0;
    let outputTail = '';
    const logDecoder = new StringDecoder('utf8');
    let drainQueue: Promise<void> = Promise.resolve();

    const drainLogImpl = async (): Promise<void> => {
      let stats: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stats = await fs.stat(logPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
        throw err;
      }

      if (stats.size < bytesRead) {
        bytesRead = 0;
      }
      if (stats.size === bytesRead) {
        return;
      }

      const handle = await fs.open(logPath, 'r');
      try {
        const chunkSize = 64 * 1024;
        while (bytesRead < stats.size) {
          const toRead = Math.min(chunkSize, stats.size - bytesRead);
          const buf = Buffer.allocUnsafe(toRead);
          const { bytesRead: readCount } = await handle.read(buf, 0, toRead, bytesRead);
          if (readCount <= 0) {
            break;
          }
          bytesRead += readCount;
          const text = logDecoder.write(buf.subarray(0, readCount));
          if (text.length > 0) {
            outputTail = appendTail(outputTail, text, this.maxOutputTailBytes);
            options.onOutput?.(text);
          }
        }
      } finally {
        await handle.close();
      }
    };

    const drainLog = (): Promise<void> => {
      const next = drainQueue.then(drainLogImpl, drainLogImpl);
      drainQueue = next.catch(() => undefined);
      return next;
    };

    const readExitCode = async (): Promise<number | undefined> => {
      try {
        const raw = await fs.readFile(exitPath, 'utf8');
        const trimmed = raw.trim();
        if (!/^-?\d+$/.test(trimmed)) {
          return undefined;
        }
        const parsed = Number.parseInt(trimmed, 10);
        return Number.isSafeInteger(parsed) ? parsed : undefined;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return undefined;
        }
        throw err;
      }
    };

    return await new Promise<PlanCheckPayload>((resolve, reject) => {
      let watcher: FSWatcher | undefined;
      let pollTimer: NodeJS.Timeout | undefined;
      let polling = false;
      let pollRequested = false;
      let finished = false;
      let decoderEnded = false;

      const handleAbort = () => {
        void onAbort();
      };

      const handleDetach = () => {
        void onDetach();
      };

      const flushDecoder = () => {
        if (decoderEnded) return;
        decoderEnded = true;
        const tail = logDecoder.end();
        if (tail.length > 0) {
          outputTail = appendTail(outputTail, tail, this.maxOutputTailBytes);
          options.onOutput?.(tail);
        }
      };

      const cleanup = () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (watcher) {
          watcher.close();
          watcher = undefined;
        }
        options.signal?.removeEventListener('abort', handleAbort);
        options.detachSignal?.removeEventListener('abort', handleDetach);
      };

      const transitionInterruptedOrResolveTerminal = async (
        errorText: string,
        cancelled: boolean = false,
      ): Promise<void> => {
        try {
          const currentPlan = await this.planStore.get(plan.planId).catch(() => undefined);
          const baseLaunch = currentPlan?.launch ?? plan.launch;
          const interrupted = await this.planStore.transition(
            plan.planId,
            ['awaiting_elevation', 'running'],
            {
              status: 'interrupted',
              exitCode: null,
              outcomeState: 'unknown',
              writerState: baseLaunch?.wholeLaunchTracked ? 'gone' : 'unproven',
              ...(cancelled && baseLaunch
                ? {
                    launch: {
                      ...baseLaunch,
                      cancelledAt: baseLaunch.cancelledAt ?? new Date().toISOString(),
                    },
                  }
                : {}),
              outputTail,
              error: errorText,
            },
          );
          resolve(interrupted);
        } catch (err) {
          if (err instanceof PlanAlreadySettledError) {
            const latest = await this.planStore.get(plan.planId).catch(() => undefined);
            if (latest && isTerminalPlanStatus(latest.status)) {
              resolve(latest);
              return;
            }
          }
          reject(err);
        }
      };

      const finishWithExit = async (exitCode: number) => {
        if (finished) return;
        finished = true;
        cleanup();
        await drainLog().catch(() => undefined);
        flushDecoder();
        try {
          const ok = exitCode === 0;
          const settled = await this.planStore.transition(
            plan.planId,
            ['awaiting_elevation', 'running'],
            {
              status: ok ? 'completed' : 'failed',
              exitCode,
              outcomeState: 'known',
              writerState: 'gone',
              outputTail,
              ...(ok ? {} : { error: `Elevated plan exited with code ${exitCode}` }),
            },
          );
          resolve(settled);
        } catch (err) {
          if (err instanceof PlanAlreadySettledError) {
            const latest = await this.planStore.get(plan.planId).catch(() => undefined);
            if (latest && isTerminalPlanStatus(latest.status)) {
              resolve(latest);
              return;
            }
          }
          reject(err);
        }
      };

      const onAbort = async () => {
        if (finished) return;
        const exitCode = await readExitCode().catch(() => undefined);
        if (finished) return;
        if (exitCode !== undefined) {
          await finishWithExit(exitCode);
          return;
        }
        finished = true;
        cleanup();
        await drainLog().catch(() => undefined);
        flushDecoder();
        await transitionInterruptedOrResolveTerminal(
          'Elevation handoff aborted before exit receipt was recorded',
          true,
        );
      };

      const onDetach = async () => {
        if (finished) return;
        finished = true;
        cleanup();
        await drainQueue.catch(() => undefined);
        const latest = await this.planStore.get(plan.planId).catch(() => undefined);
        resolve(latest ?? plan);
      };

      const runPoll = async () => {
        if (finished) return;
        if (polling) {
          pollRequested = true;
          return;
        }
        polling = true;
        try {
          do {
            pollRequested = false;
            await drainLog();
            if (finished) return;
            const exitCode = await readExitCode();
            if (finished) return;
            if (exitCode !== undefined) {
              await finishWithExit(exitCode);
              return;
            }

            if (options.checkPidDeath) {
              const latest = await this.planStore.get(plan.planId);
              if (finished) return;
              if (!latest) {
                finished = true;
                cleanup();
                reject(new PlanNotFoundError(plan.planId));
                return;
              }
              if (isTerminalPlanStatus(latest.status)) {
                finished = true;
                cleanup();
                resolve(latest);
                return;
              }
              if (latest.status === 'running' && latest.pid !== undefined) {
                const alive = await isPidAlive(latest.pid);
                if (finished) return;
                if (!alive) {
                  await drainLog();
                  if (finished) return;
                  const racedExitCode = await readExitCode();
                  if (finished) return;
                  if (racedExitCode !== undefined) {
                    await finishWithExit(racedExitCode);
                    return;
                  }
                  finished = true;
                  cleanup();
                  flushDecoder();
                  await transitionInterruptedOrResolveTerminal(
                    'Elevated plan process exited before an exit receipt was recorded',
                  );
                  return;
                }
              }
            }
          } while (pollRequested && !finished);
        } catch (err) {
          if (!finished) {
            finished = true;
            cleanup();
            reject(err);
          }
        } finally {
          polling = false;
        }
      };

      if (options.detachSignal?.aborted) {
        void onDetach();
        return;
      }

      if (options.signal?.aborted) {
        void onAbort();
        return;
      }

      options.signal?.addEventListener('abort', handleAbort, { once: true });
      options.detachSignal?.addEventListener('abort', handleDetach, { once: true });

      try {
        watcher = watchFs(this.planStore.runsDir, (_eventType, filename) => {
          if (
            !filename ||
            filename === `${plan.planId}.log` ||
            filename === `${plan.planId}.exit`
          ) {
            void runPoll();
          }
        });
        watcher.on('error', () => {
          // Polling interval continues reliably if fs.watch encounters an error.
        });
      } catch {
        // Polling fallback handles environments without fs.watch support.
      }

      pollTimer = setInterval(() => {
        void runPoll();
      }, this.pollIntervalMs);

      try {
        options.beforePoll?.();
      } catch (err) {
        finished = true;
        cleanup();
        reject(err);
        return;
      }

      if (!finished) {
        void runPoll();
      }
    });
  }
}
