import type {
  ConversationMessage,
  ConversationSummary,
  DaemonEvent,
  MessageRow,
  PlanCheckPayload,
  Stamp,
  TildeEvent,
} from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { DaemonRpcError, type DaemonClient } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import { formatActivityLine, formatPlanText, type Style } from '../format.js';
import {
  detectCliCapabilities,
  fetchConversationPlansPaged,
  isMethodNotFoundError,
  streamContentRef,
  streamConversationPages,
} from '../pages.js';

interface ConversationHistory {
  summary: ConversationSummary;
  messages: ConversationMessage[];
  pendingPlans: PlanCheckPayload[];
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

function formatIndentedOutput(text: string, style: Style): string {
  const trimmed = text.replace(/\n$/, '');
  const prefix = style.muted('  │ ');
  return trimmed
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

function formatPlanWithTail(plan: PlanCheckPayload, style: Style): string {
  const base = formatPlanText(plan, style, { inspect: true });
  if (plan.outputTail && plan.outputTail.length > 0) {
    return `${base}\n${formatIndentedOutput(plan.outputTail, style)}`;
  }
  return base;
}

function compareCreatedAtAsc(a: PlanCheckPayload, b: PlanCheckPayload): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta - tb;
  }
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}

function renderHistory(
  ctx: CliContext,
  history: ConversationHistory,
  allPlans: PlanCheckPayload[],
): void {
  const planMap = new Map<string, PlanCheckPayload>();
  for (const plan of allPlans) {
    planMap.set(plan.planId, plan);
  }
  for (const plan of history.pendingPlans) {
    planMap.set(plan.planId, plan);
  }

  const renderedPlanIds = new Set<string>();

  for (const msg of history.messages) {
    if (msg.role === 'user') {
      const lines = msg.content.split('\n');
      ctx.stdout.write(`${ctx.style.bold('›')} ${ctx.style.ink(lines[0] ?? '')}\n`);
      for (let i = 1; i < lines.length; i++) {
        ctx.stdout.write(`  ${ctx.style.ink(lines[i]!)}\n`);
      }
    } else if (msg.role === 'assistant') {
      if (msg.content.length > 0) {
        const suffix = msg.content.endsWith('\n') ? '' : '\n';
        ctx.stdout.write(`${ctx.style.ink(msg.content)}${suffix}`);
      }
    } else if (msg.role === 'system') {
      if (msg.content.length > 0) {
        const suffix = msg.content.endsWith('\n') ? '' : '\n';
        ctx.stdout.write(`${ctx.style.muted(msg.content)}${suffix}`);
      }
    } else if (msg.role === 'tool') {
      if (msg.content.length > 0) {
        ctx.stdout.write(`${formatIndentedOutput(msg.content, ctx.style)}\n`);
      }
    }

    if (msg.activities) {
      for (const activity of msg.activities) {
        ctx.stdout.write(`${formatActivityLine(activity, ctx.style)}\n`);
        if (activity.output && activity.output.length > 0) {
          ctx.stdout.write(`${formatIndentedOutput(activity.output, ctx.style)}\n`);
        }
      }
    }

    if (msg.planId) {
      const plan = planMap.get(msg.planId);
      if (plan && !renderedPlanIds.has(plan.planId)) {
        ctx.stdout.write(`${formatPlanWithTail(plan, ctx.style)}\n`);
        renderedPlanIds.add(plan.planId);
      }
    }
  }

  const remainingPlans = [...planMap.values()]
    .filter((plan) => !renderedPlanIds.has(plan.planId))
    .sort(compareCreatedAtAsc);
  for (const plan of remainingPlans) {
    ctx.stdout.write(`${formatPlanWithTail(plan, ctx.style)}\n`);
  }
}

async function renderStreamedMessage(
  ctx: CliContext,
  client: DaemonClient,
  msg: MessageRow,
  planMap: Map<string, PlanCheckPayload>,
  renderedPlanIds: Set<string>,
  shouldStop: () => boolean,
): Promise<void> {
  if (msg.role === 'user') {
    if (msg.contentRef) {
      let firstChunk = true;
      await streamContentRef(
        client,
        msg.conversationId,
        msg.contentRef.ref,
        (chunk) => {
          if (firstChunk) {
            firstChunk = false;
            ctx.stdout.write(`${ctx.style.bold('›')} ${ctx.style.ink(chunk)}`);
          } else {
            ctx.stdout.write(ctx.style.ink(chunk));
          }
        },
        shouldStop,
      );
      ctx.stdout.write('\n');
    } else {
      const lines = msg.content.split('\n');
      ctx.stdout.write(`${ctx.style.bold('›')} ${ctx.style.ink(lines[0] ?? '')}\n`);
      for (let i = 1; i < lines.length; i++) {
        ctx.stdout.write(`  ${ctx.style.ink(lines[i]!)}\n`);
      }
    }
  } else if (msg.role === 'assistant') {
    if (msg.contentRef) {
      let endsWithNl = false;
      await streamContentRef(
        client,
        msg.conversationId,
        msg.contentRef.ref,
        (chunk) => {
          endsWithNl = chunk.endsWith('\n');
          ctx.stdout.write(ctx.style.ink(chunk));
        },
        shouldStop,
      );
      if (!endsWithNl) {
        ctx.stdout.write('\n');
      }
    } else if (msg.content.length > 0) {
      const suffix = msg.content.endsWith('\n') ? '' : '\n';
      ctx.stdout.write(`${ctx.style.ink(msg.content)}${suffix}`);
    }
  } else if (msg.role === 'system') {
    if (msg.content.length > 0) {
      const suffix = msg.content.endsWith('\n') ? '' : '\n';
      ctx.stdout.write(`${ctx.style.muted(msg.content)}${suffix}`);
    }
  } else if (msg.role === 'tool') {
    if (msg.contentRef) {
      await streamContentRef(
        client,
        msg.conversationId,
        msg.contentRef.ref,
        (chunk) => {
          ctx.stdout.write(formatIndentedOutput(chunk, ctx.style));
        },
        shouldStop,
      );
      ctx.stdout.write('\n');
    } else if (msg.content.length > 0) {
      ctx.stdout.write(`${formatIndentedOutput(msg.content, ctx.style)}\n`);
    }
  }

  if (msg.activities) {
    for (const activity of msg.activities) {
      ctx.stdout.write(`${formatActivityLine(activity, ctx.style)}\n`);
      if (activity.outputRef) {
        await streamContentRef(
          client,
          msg.conversationId,
          activity.outputRef.ref,
          (chunk) => {
            ctx.stdout.write(`${formatIndentedOutput(chunk, ctx.style)}\n`);
          },
          shouldStop,
        );
      } else if (activity.output && activity.output.length > 0) {
        ctx.stdout.write(`${formatIndentedOutput(activity.output, ctx.style)}\n`);
      }
    }
  }

  if (msg.planId) {
    const plan = planMap.get(msg.planId);
    if (plan && !renderedPlanIds.has(plan.planId)) {
      ctx.stdout.write(`${formatPlanWithTail(plan, ctx.style)}\n`);
      renderedPlanIds.add(plan.planId);
    }
  }
}

/**
 * Runs `tilde logs [--follow] [--json] <conversation-id>`.
 */
export async function runLogs(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'logs' }>,
): Promise<number> {
  const client = await ctx.connect();

  let unsubEvent: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;
  let onSigInt: (() => void) | undefined;

  try {
    let streaming = false;
    let interrupted = false;
    let inTextLine = false;
    const bufferedEvents: DaemonEvent[] = [];
    const outputSeenForActivity = new Set<string>();

    let resolveFollow!: (code: number) => void;
    const followDone = cmd.follow
      ? new Promise<number>((resolve) => {
          resolveFollow = resolve;
        })
      : undefined;

    const ensureFreshLine = (): void => {
      if (inTextLine) {
        ctx.stdout.write('\n');
        inTextLine = false;
      }
    };

    const writeLiveEvent = (event: DaemonEvent): void => {
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(event)}\n`);
        return;
      }

      switch (event.type) {
        case 'text_delta':
          if (event.delta.length > 0) {
            ctx.stdout.write(event.delta);
            inTextLine = !event.delta.endsWith('\n');
          }
          break;
        case 'activity_started':
          ensureFreshLine();
          ctx.stdout.write(`${formatActivityLine(event.activity, ctx.style)}\n`);
          break;
        case 'activity_output':
          if (event.chunk.length > 0) {
            ensureFreshLine();
            outputSeenForActivity.add(event.activityId);
            ctx.stdout.write(`${formatIndentedOutput(event.chunk, ctx.style)}\n`);
          }
          break;
        case 'activity_completed':
          ensureFreshLine();
          ctx.stdout.write(`${formatActivityLine(event.activity, ctx.style)}\n`);
          if (
            event.activity.output &&
            event.activity.output.length > 0 &&
            !outputSeenForActivity.has(event.activity.id)
          ) {
            ctx.stdout.write(`${formatIndentedOutput(event.activity.output, ctx.style)}\n`);
          }
          break;
        case 'plan_pending':
        case 'plan_updated':
          ensureFreshLine();
          ctx.stdout.write(`${formatPlanWithTail(event.plan, ctx.style)}\n`);
          break;
        case 'elevation_handoff':
          ensureFreshLine();
          ctx.stdout.write(
            `${ctx.style.accent('!')} ${ctx.style.ink(`Awaiting sudo for plan: ${event.handoff.summary}`)}\n`,
          );
          break;
        case 'run_failed':
          ensureFreshLine();
          ctx.stdout.write(`${ctx.style.accent('Error:')} ${event.error}\n`);
          break;
        case 'run_cancelled':
          ensureFreshLine();
          ctx.stdout.write(`${ctx.style.muted('Run cancelled.')}\n`);
          break;
        case 'run_started':
        case 'run_completed':
        case 'conversation_updated':
        case 'draft_updated':
          break;
      }
    };

    let subscribedStamp: Stamp | undefined;
    if (cmd.follow) {
      onSigInt = (): void => {
        interrupted = true;
        ensureFreshLine();
        resolveFollow(ExitCode.Interrupted);
      };
      process.once('SIGINT', onSigInt);

      unsubEvent = client.onEvent((event) => {
        if (!isDaemonEventForConversation(event, cmd.conversationId)) {
          return;
        }
        if (streaming) {
          writeLiveEvent(event);
        } else {
          bufferedEvents.push(event);
        }
      });

      unsubClose = client.onClose(() => {
        if (!interrupted) {
          ensureFreshLine();
          resolveFollow(ExitCode.DaemonUnavailable);
        }
      });

      // Subscribe before reading history so no live event is lost between snapshot and stream.
      const subRes = await client.call('events.subscribe', { conversationId: cmd.conversationId });
      subscribedStamp = subRes?.stamp;
      if (interrupted) {
        return ExitCode.Interrupted;
      }
    }

    const capabilities =
      cmd.follow && !subscribedStamp
        ? { historyPages: false, workspacePages: false, preferences: false, raw: [] }
        : await detectCliCapabilities(client);
    let watermark: Stamp | undefined = subscribedStamp;

    if (capabilities.historyPages) {
      const plans = await fetchConversationPlansPaged(client, cmd.conversationId).catch((err) => {
        if (isMethodNotFoundError(err)) return [] as PlanCheckPayload[];
        throw err;
      });
      if (interrupted) {
        return ExitCode.Interrupted;
      }

      const planMap = new Map<string, PlanCheckPayload>(plans.map((p) => [p.planId, p]));
      const renderedPlanIds = new Set<string>();
      const seenMessageIds = new Set<string>();

      const { stamp } = await streamConversationPages(
        client,
        cmd.conversationId,
        async (page) => {
          for (const msg of page.items) {
            if (seenMessageIds.has(msg.id)) continue;
            seenMessageIds.add(msg.id);
            if (cmd.json) {
              ctx.stdout.write(`${JSON.stringify(msg)}\n`);
            } else {
              await renderStreamedMessage(
                ctx,
                client,
                msg,
                planMap,
                renderedPlanIds,
                () => interrupted,
              );
            }
          }
        },
        () => interrupted,
      );
      watermark = stamp ?? watermark;
      if (interrupted) {
        return ExitCode.Interrupted;
      }

      if (!cmd.json) {
        const remainingPlans = [...planMap.values()]
          .filter((plan) => !renderedPlanIds.has(plan.planId))
          .sort(compareCreatedAtAsc);
        for (const plan of remainingPlans) {
          ctx.stdout.write(`${formatPlanWithTail(plan, ctx.style)}\n`);
        }
      }
    } else {
      const history = await client.call('conversations.get', { conversationId: cmd.conversationId });
      if (interrupted) {
        return ExitCode.Interrupted;
      }

      if (cmd.json) {
        const serialized = cmd.follow ? JSON.stringify(history) : JSON.stringify(history, null, 2);
        ctx.stdout.write(`${serialized}\n`);
      } else {
        let allPlans: PlanCheckPayload[] = [];
        try {
          allPlans = await client.call('plans.list', { conversationId: cmd.conversationId });
        } catch (err) {
          if (!isMethodNotFoundError(err)) {
            throw err;
          }
        }
        if (interrupted) {
          return ExitCode.Interrupted;
        }
        renderHistory(ctx, history, allPlans);
      }
    }

    if (!cmd.follow || !followDone) {
      return ExitCode.Ok;
    }

    streaming = true;
    for (const event of bufferedEvents.splice(0)) {
      if (
        watermark &&
        event.stamp &&
        event.stamp.epoch === watermark.epoch &&
        event.stamp.sequence <= watermark.sequence
      ) {
        continue;
      }
      writeLiveEvent(event);
    }

    return await followDone;
  } finally {
    if (onSigInt) {
      process.off('SIGINT', onSigInt);
    }
    unsubEvent?.();
    unsubClose?.();
    client.close();
  }
}
