import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ensurePrivateDir,
  type DaemonEvent,
  type SkillRef,
  type TildeEvent,
} from '@tilde/protocol';
import { UsageError, type CliCommand } from '../args.js';
import { DaemonRpcError, type DaemonClient } from '../client.js';
import { ExitCode, openTty, type CliContext } from '../context.js';
import { formatNonInteractiveContextError } from '../context-review.js';
import {
  createStyle,
  detectThemeName,
  formatActivityLine,
  formatPlanText,
  shouldUseColor,
  type Style,
} from '../format.js';
import {
  runSudoHandoff,
  type HandoffRequest,
  type HandoffResult,
} from '../handoff.js';
import { detectCliCapabilities } from '../pages.js';
import { runLinePlanCheck } from '../plan-prompt.js';
import type { PromptIO } from '../prompts.js';

const DEFAULT_MAX_STDIN_BYTES = 1_048_576;
const CLI_STATE_FILE = 'cli-state.json';

interface CliState {
  lastAskConversationId?: string;
  [key: string]: unknown;
}

export interface AskDeps {
  openTty?: typeof openTty;
  handoff?: (request: HandoffRequest) => Promise<HandoffResult>;
}

function isTtyStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream): boolean {
  return Boolean((stream as { isTTY?: boolean }).isTTY);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDaemonEventForConversation(
  event: TildeEvent,
  conversationId: string,
): event is DaemonEvent {
  if (
    event.type === 'oauth_completed' ||
    event.type === 'oauth_failed' ||
    event.type === 'events_resync' ||
    event.type === 'memory_updated' ||
    event.type === 'context_updated' ||
    event.type === 'schedule_updated'
  ) {
    return false;
  }
  if (event.type === 'conversation_updated') {
    return event.conversation.id === conversationId;
  }
  return event.conversationId === conversationId;
}

function mutedStyle(base: Style): Style {
  return {
    enabled: base.enabled,
    ink: base.muted,
    muted: base.muted,
    accent: base.muted,
    sage: base.muted,
    bold: base.muted,
    italic: base.muted,
  };
}

/**
 * Reads up to `maxBytes` from piped stdin, decoding UTF-8 with replacement characters.
 */
export async function readPipedStdin(
  stdin: NodeJS.ReadableStream,
  maxBytes = DEFAULT_MAX_STDIN_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  const stream = stdin as NodeJS.ReadableStream & {
    readableEnded?: boolean;
    destroyed?: boolean;
  };
  if (stream.readableEnded || stream.destroyed) {
    return { text: '', truncated: false };
  }

  return new Promise<{ text: string; truncated: boolean }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let retained = 0;
    let truncated = false;
    let settled = false;

    const cleanup = (): void => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
    };

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const combined = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, retained);
      const decoder = new TextDecoder('utf-8', { fatal: false });
      resolve({ text: decoder.decode(combined), truncated });
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (buf.length === 0) {
        return;
      }
      const remaining = Math.max(0, maxBytes - retained);
      if (remaining === 0) {
        truncated = true;
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        retained += remaining;
        truncated = true;
        return;
      }
      chunks.push(buf);
      retained += buf.length;
    };

    const onEnd = (): void => {
      finish();
    };

    const onError = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('error', onError);
  });
}

async function readCliState(statePath: string): Promise<CliState> {
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? (parsed as CliState) : {};
  } catch {
    return {};
  }
}

async function saveLastAskConversationId(
  dataDir: string,
  conversationId: string,
): Promise<void> {
  await ensurePrivateDir(dataDir);
  const statePath = path.join(dataDir, CLI_STATE_FILE);
  const existing = await readCliState(statePath);
  const next: CliState = {
    ...existing,
    lastAskConversationId: conversationId,
  };
  const tmpPath = path.join(dataDir, `${CLI_STATE_FILE}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, statePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function selectConversationId(
  client: DaemonClient,
  dataDir: string,
  forceNew: boolean,
): Promise<string> {
  if (!forceNew) {
    const state = await readCliState(path.join(dataDir, CLI_STATE_FILE));
    const lastId = state.lastAskConversationId;
    if (typeof lastId === 'string' && lastId.length > 0) {
      try {
        const history = await client.call('conversations.get', { conversationId: lastId });
        if (history.summary.status === 'idle') {
          return lastId;
        }
      } catch (err) {
        if (!(err instanceof DaemonRpcError)) {
          throw err;
        }
      }
    }
  }

  const created = await client.call('conversations.create', undefined);
  return created.id;
}

function assemblePrompt(
  prompt: string,
  piped: { text: string; truncated: boolean },
): string {
  const trimmedPrompt = prompt.trim();
  const hasPrompt = trimmedPrompt.length > 0;
  const hasStdin = piped.text.length > 0 || piped.truncated;

  if (!hasPrompt && !hasStdin) {
    throw new UsageError('ask needs a prompt or piped input');
  }

  if (hasPrompt && hasStdin) {
    const suffix = piped.truncated ? '\n[stdin truncated at 1 MiB]' : '';
    return `${trimmedPrompt}\n\n<stdin>\n${piped.text}${suffix}\n</stdin>`;
  }

  if (hasStdin) {
    return piped.truncated ? `${piped.text}\n[stdin truncated at 1 MiB]` : piped.text;
  }

  return trimmedPrompt;
}

/**
 * Runs `tilde ask [--bg] [--new] [--json] [prompt...]`.
 */
export async function runAsk(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'ask' }>,
  deps?: AskDeps,
): Promise<number> {
  const piped = isTtyStream(ctx.stdin)
    ? { text: '', truncated: false }
    : await readPipedStdin(ctx.stdin);
  const content = assemblePrompt(cmd.prompt, piped);

  const client = await ctx.connect();
  let unsubEvent: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;
  let onSigInt: (() => void) | undefined;

  try {
    const config = await client.call('config.get', undefined);
    if (!config.defaultProvider) {
      ctx.stderr.write('No model is set up yet. Run: tilde setup\n');
      return ExitCode.Error;
    }

    const capabilities = await detectCliCapabilities(client);
    const supportsIdempotent = capabilities.raw.includes('submissions.idempotent');
    const supportsContextGate =
      capabilities.raw.includes('send.context_gate') || capabilities.raw.includes('context.policy');
    const requestId =
      supportsIdempotent || supportsContextGate ? `ask-${crypto.randomUUID()}` : undefined;

    const conversationId = await selectConversationId(
      client,
      ctx.paths.dataDir,
      cmd.newConversation,
    );
    await saveLastAskConversationId(ctx.paths.dataDir, conversationId);

    let contextRevision: string | undefined;
    if (supportsContextGate) {
      const ctxView = await client.call('context.get', { conversationId });
      contextRevision = ctxView.revision;
    }

    let selectedSkill: SkillRef | undefined;
    if (cmd.skill) {
      const skills: Array<{ id: string; name: string; digest: string; state: string; enabled: boolean }> = [];
      let cursor: string | undefined;
      do {
        const page = await client.call('skills.list', {
          ...(cursor ? { cursor } : {}),
          limit: 100,
        });
        skills.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      const exactId = skills.find((s) => s.id === cmd.skill);
      const byName = skills.filter((s) => s.name === cmd.skill);
      const match = exactId ?? (byName.length === 1 ? byName[0] : undefined);
      if (!match) {
        const msg =
          byName.length > 1
            ? `Multiple skills named "${cmd.skill}" exist; specify the opaque skill id from 'tilde skills list'.`
            : `Skill "${cmd.skill}" was not found. Run 'tilde skills list' to inspect available skills.`;
        ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${msg}\n`);
        return ExitCode.Error;
      }
      if (!match.enabled || match.state !== 'enabled') {
        ctx.stderr.write(
          `${ctx.errStyle.accent('tilde:')} Skill "${match.name}" is ${match.state}; review and enable it with 'tilde skills enable ${match.name}' before use.\n`,
        );
        return ExitCode.Error;
      }
      selectedSkill = { id: match.id, digest: match.digest };
    }

    if (cmd.background) {
      let submissionId: string;
      try {
        const res = await client.call('conversations.send', {
          conversationId,
          content,
          ...(requestId !== undefined ? { requestId } : {}),
          ...(contextRevision !== undefined ? { contextRevision } : {}),
          ...(selectedSkill !== undefined ? { skill: selectedSkill } : {}),
        });
        submissionId = res.submissionId;
      } catch (err) {
        if (
          err instanceof DaemonRpcError &&
          (err.code === 'CONFIRMATION_REQUIRED' || err.code === 'CLIENT_UPGRADE_REQUIRED')
        ) {
          ctx.stderr.write(`${formatNonInteractiveContextError(err.code, err.message)}\n`);
          return ExitCode.Error;
        }
        throw err;
      }
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify({ conversationId, submissionId })}\n`);
      } else {
        ctx.stdout.write(
          `#${conversationId} started in the background · tilde attach ${conversationId}\n`,
        );
      }
      return ExitCode.Ok;
    }

    const openTtyFn = deps?.openTty ?? openTty;
    const handoffFn =
      deps?.handoff ??
      ((request: HandoffRequest) =>
        runSudoHandoff(request, {
          runsDir: ctx.paths.runsDir,
          env: ctx.env,
          hasTty: true,
        }));

    let ourSubmissionId: string | undefined;
    let settled = false;
    let cancelling = false;
    let inPlanPrompt = false;
    let wroteText = false;
    let endsWithNewline = true;
    let answerText = '';
    let eventChain: Promise<void> = Promise.resolve();
    let activeOpenedTty: ReturnType<typeof openTty>;
    let activePlanAbort: AbortController | undefined;
    const bufferedEvents: DaemonEvent[] = [];

    let resolveDone!: (code: number) => void;
    const done = new Promise<number>((resolve) => {
      resolveDone = resolve;
    });

    const finish = (code: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      activePlanAbort?.abort();
      resolveDone(code);
    };

    const ensureTrailingNewline = (): void => {
      if (wroteText && !endsWithNewline) {
        ctx.stdout.write('\n');
        endsWithNewline = true;
      }
    };

    const writeJsonResult = (
      status: 'completed' | 'failed' | 'cancelled' | 'awaiting_user',
      text = answerText,
    ): void => {
      ctx.stdout.write(
        `${JSON.stringify({ type: 'result', conversationId, status, text })}\n`,
      );
    };

    const matchesSubmission = (submissionId?: string): boolean => {
      return submissionId === undefined || submissionId === ourSubmissionId;
    };

    const handleEvent = async (event: DaemonEvent): Promise<void> => {
      if (settled || cancelling) {
        return;
      }

      if (cmd.json) {
        if (
          (event.type === 'text_delta' ||
            event.type === 'run_completed' ||
            event.type === 'run_failed' ||
            event.type === 'run_cancelled') &&
          !matchesSubmission(event.submissionId)
        ) {
          return;
        }

        ctx.stdout.write(`${JSON.stringify(event)}\n`);

        switch (event.type) {
          case 'text_delta':
            answerText += event.delta;
            break;
          case 'plan_pending':
            writeJsonResult('awaiting_user');
            finish(ExitCode.AwaitingUser);
            break;
          case 'run_completed':
            writeJsonResult(
              'completed',
              answerText.length > 0 ? answerText : (event.message?.content ?? ''),
            );
            finish(ExitCode.Ok);
            break;
          case 'run_failed':
            writeJsonResult('failed');
            finish(ExitCode.Error);
            break;
          case 'run_cancelled':
            writeJsonResult('cancelled');
            finish(ExitCode.Interrupted);
            break;
          default:
            break;
        }
        return;
      }

      switch (event.type) {
        case 'text_delta':
          if (!matchesSubmission(event.submissionId)) {
            return;
          }
          if (event.delta.length > 0) {
            ctx.stdout.write(event.delta);
            wroteText = true;
            endsWithNewline = event.delta.endsWith('\n');
          }
          break;
        case 'activity_completed':
          if (isTtyStream(ctx.stderr)) {
            const line = formatActivityLine(event.activity, mutedStyle(ctx.errStyle));
            ctx.stderr.write(`${line}\n`);
          }
          break;
        case 'plan_pending': {
          ensureTrailingNewline();
          let planIo: PromptIO | undefined;

          if (isTtyStream(ctx.stdin)) {
            planIo = {
              input: ctx.stdin,
              output: ctx.stderr,
              style: ctx.errStyle,
            };
          } else {
            activeOpenedTty = openTtyFn();
            if (activeOpenedTty) {
              planIo = {
                input: activeOpenedTty.input,
                output: activeOpenedTty.output,
                style: createStyle({
                  enabled: shouldUseColor(activeOpenedTty.output as { isTTY?: boolean }, ctx.env),
                  theme: detectThemeName(ctx.env),
                }),
              };
            }
          }

          if (!planIo) {
            ctx.stderr.write(`${formatPlanText(event.plan, ctx.errStyle, { inspect: false })}\n`);
            ctx.stderr.write(`Waiting for your decision: tilde attach ${conversationId}\n`);
            finish(ExitCode.AwaitingUser);
            return;
          }

          const planAbort = new AbortController();
          activePlanAbort = planAbort;
          inPlanPrompt = true;
          try {
            const outcome = await runLinePlanCheck(client, event.plan, planIo, handoffFn, {
              signal: planAbort.signal,
              capabilities,
            });
            if (outcome === 'deferred' && !settled) {
              finish(ExitCode.AwaitingUser);
            }
          } finally {
            inPlanPrompt = false;
            if (activePlanAbort === planAbort) {
              activePlanAbort = undefined;
            }
            const handle = activeOpenedTty;
            activeOpenedTty = undefined;
            handle?.close();
          }
          break;
        }
        case 'run_completed':
          if (!matchesSubmission(event.submissionId)) {
            return;
          }
          ensureTrailingNewline();
          finish(ExitCode.Ok);
          break;
        case 'run_failed':
          if (!matchesSubmission(event.submissionId)) {
            return;
          }
          ensureTrailingNewline();
          ctx.stderr.write(`${event.error}\n`);
          finish(ExitCode.Error);
          break;
        case 'run_cancelled':
          if (!matchesSubmission(event.submissionId)) {
            return;
          }
          ensureTrailingNewline();
          finish(ExitCode.Interrupted);
          break;
        default:
          break;
      }
    };

    const enqueueEvent = (event: DaemonEvent): void => {
      eventChain = eventChain
        .then(() => handleEvent(event))
        .catch((err: unknown) => {
          if (!settled) {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${msg}\n`);
            finish(ExitCode.Error);
          }
        });
    };

    onSigInt = (): void => {
      // Never cancel the conversation when Ctrl+C hits sudo or a readline plan prompt.
      if (inPlanPrompt || settled || cancelling) {
        return;
      }
      cancelling = true;
      void client
        .call('conversations.cancel', { conversationId })
        .catch(() => undefined)
        .finally(() => {
          if (cmd.json) {
            writeJsonResult('cancelled');
          } else {
            ensureTrailingNewline();
          }
          ctx.stderr.write('Cancelled. (Use --bg to keep long tasks running.)\n');
          finish(ExitCode.Interrupted);
        });
    };
    process.on('SIGINT', onSigInt);

    unsubEvent = client.onEvent((event) => {
      if (!isDaemonEventForConversation(event, conversationId)) {
        return;
      }
      if (ourSubmissionId === undefined) {
        bufferedEvents.push(event);
        return;
      }
      enqueueEvent(event);
    });

    unsubClose = client.onClose(() => {
      if (!settled && !cancelling) {
        if (cmd.json) {
          writeJsonResult('failed');
        } else {
          ensureTrailingNewline();
        }
        ctx.stderr.write('Daemon connection closed before the run finished.\n');
        finish(ExitCode.DaemonUnavailable);
      }
    });

    // Subscribe before sending so no events can be missed.
    await client.call('events.subscribe', { conversationId });
    if (settled || cancelling) {
      return await done;
    }

    let sendResult: { submissionId: string };
    try {
      sendResult = await client.call('conversations.send', {
        conversationId,
        content,
        ...(requestId !== undefined ? { requestId } : {}),
        ...(contextRevision !== undefined ? { contextRevision } : {}),
        ...(selectedSkill !== undefined ? { skill: selectedSkill } : {}),
      });
    } catch (err) {
      if (
        err instanceof DaemonRpcError &&
        (err.code === 'CONFIRMATION_REQUIRED' || err.code === 'CLIENT_UPGRADE_REQUIRED')
      ) {
        ctx.stderr.write(`${formatNonInteractiveContextError(err.code, err.message)}\n`);
        return ExitCode.Error;
      }
      throw err;
    }
    ourSubmissionId = sendResult.submissionId;

    for (const event of bufferedEvents.splice(0)) {
      enqueueEvent(event);
    }

    try {
      return await done;
    } finally {
      activePlanAbort?.abort();
      activePlanAbort = undefined;
      activeOpenedTty?.close();
      activeOpenedTty = undefined;
    }
  } finally {
    if (onSigInt) {
      process.off('SIGINT', onSigInt);
    }
    unsubEvent?.();
    unsubClose?.();
    client.close();
  }
}
