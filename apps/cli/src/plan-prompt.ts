import type { PlanCheckPayload, PlanRow } from '@tilde/protocol';
import type { DaemonClient } from './client.js';
import { formatPlanText } from './format.js';
import { handoffFromPlan, type HandoffRequest, type HandoffResult } from './handoff.js';
import {
  inspectPlan,
  isErrorCode,
  planRowHasExternalizedSteps,
  type CliDaemonCapabilities,
} from './pages.js';
import { PromptCancelledError, select, type PromptIO } from './prompts.js';

export type LinePlanOutcome = 'proceeded' | 'skipped' | 'deferred';

const SUDO_NOTICE =
  'Tilde needs administrator rights for this plan. sudo will ask for your password directly — Tilde never sees it.';

function safeWrite(output: NodeJS.WritableStream, text: string): void {
  const writable = output as NodeJS.WritableStream & {
    destroyed?: boolean;
    writableEnded?: boolean;
    writable?: boolean;
  };
  if (writable.destroyed || writable.writableEnded || writable.writable === false) {
    return;
  }
  output.write(text);
}

async function lookupPlanRow(
  client: DaemonClient,
  conversationId: string,
  planId: string,
): Promise<PlanRow | undefined> {
  let cursor: string | undefined;
  while (true) {
    const page = await client.call('plans.page', {
      conversationId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const match = page.items.find((p) => p.planId === planId);
    if (match) return match;
    if (!page.later) return undefined;
    cursor = page.later;
  }
}

/**
 * Interactively resolves a pending plan check in line mode (used by `tilde ask` and `tilde attach`).
 */
export async function runLinePlanCheck(
  client: DaemonClient,
  plan: PlanCheckPayload,
  io: PromptIO,
  handoff: (request: HandoffRequest) => Promise<HandoffResult>,
  options?: {
    signal?: AbortSignal;
    expectedRevision?: string;
    capabilities?: CliDaemonCapabilities;
  },
): Promise<LinePlanOutcome> {
  if (options?.signal?.aborted) {
    return 'deferred';
  }

  let activePlan = plan;
  let expectedRevision = options?.expectedRevision;
  let reviewComplete = true;

  if (options?.capabilities?.historyPages) {
    try {
      const row = await lookupPlanRow(client, plan.conversationId, plan.planId);
      if (row) {
        expectedRevision = row.revision;
        if (planRowHasExternalizedSteps(row)) {
          reviewComplete = false;
        }
      }
    } catch {
      // Keep default legacy flow if plans.page is unavailable.
    }
  }

  safeWrite(io.output, `${formatPlanText(activePlan, io.style, { inspect: false })}\n`);
  if (!reviewComplete) {
    safeWrite(
      io.output,
      `${io.style.accent('This plan has large steps. Choose Inspect to review every step before proceeding.')}\n`,
    );
  }

  while (true) {
    if (options?.signal?.aborted) {
      return 'deferred';
    }

    let action: 'proceed' | 'inspect' | 'skip' | 'defer';
    try {
      const choices = reviewComplete
        ? [
            { value: 'proceed' as const, label: 'Proceed' },
            { value: 'inspect' as const, label: 'Inspect' },
            { value: 'skip' as const, label: 'Skip' },
            { value: 'defer' as const, label: 'Decide later' },
          ]
        : [
            { value: 'inspect' as const, label: 'Inspect (required before proceeding)' },
            { value: 'skip' as const, label: 'Skip' },
            { value: 'defer' as const, label: 'Decide later' },
          ];
      action = await select(io, 'How would you like to proceed?', choices, {
        defaultValue: 'defer',
        signal: options?.signal,
      });
    } catch (err) {
      if (err instanceof PromptCancelledError) {
        if (!options?.signal?.aborted) {
          safeWrite(io.output, `${io.style.muted('Leaving plan paused.')}\n`);
        }
        return 'deferred';
      }
      throw err;
    }

    if (action === 'inspect') {
      if (options?.capabilities?.historyPages && expectedRevision) {
        try {
          activePlan = await inspectPlan(
            client,
            activePlan.conversationId,
            activePlan.planId,
            expectedRevision,
          );
          reviewComplete = true;
        } catch (err) {
          reviewComplete = false;
          const msg = err instanceof Error ? err.message : String(err);
          safeWrite(
            io.output,
            `${io.style.accent(`Could not load full plan steps: ${msg}`)}\n`,
          );
          continue;
        }
      }
      safeWrite(io.output, `${formatPlanText(activePlan, io.style, { inspect: true })}\n`);
      continue;
    }

    if (action === 'defer') {
      return 'deferred';
    }

    if (action === 'skip') {
      try {
        await client.call('plans.decide', {
          planId: activePlan.planId,
          decision: 'skip',
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        });
        return 'skipped';
      } catch (err) {
        if (isErrorCode(err, 'PLAN_ALREADY_SETTLED') || isErrorCode(err, 'REVISION_CONFLICT')) {
          safeWrite(
            io.output,
            `${io.style.muted('Plan was already decided or updated elsewhere.')}\n`,
          );
          return 'deferred';
        }
        throw err;
      }
    }

    let updated: PlanCheckPayload;
    try {
      updated = await client.call(
        'plans.decide',
        activePlan.requiresRoot
          ? {
              planId: activePlan.planId,
              decision: 'proceed',
              elevationMode: 'tty_sudo',
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            }
          : {
              planId: activePlan.planId,
              decision: 'proceed',
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            },
      );
    } catch (err) {
      if (isErrorCode(err, 'PLAN_REVIEW_REQUIRED')) {
        reviewComplete = false;
        safeWrite(
          io.output,
          `${io.style.accent('Full plan inspection is required before proceeding. Choose Inspect first.')}\n`,
        );
        continue;
      }
      if (isErrorCode(err, 'PLAN_ALREADY_SETTLED') || isErrorCode(err, 'REVISION_CONFLICT')) {
        safeWrite(
          io.output,
          `${io.style.muted('Plan was already decided or superseded elsewhere.')}\n`,
        );
        return 'deferred';
      }
      throw err;
    }

    const request = handoffFromPlan(updated);
    if (!request) {
      return 'proceeded';
    }

    if (options?.signal?.aborted) {
      return 'deferred';
    }

    safeWrite(io.output, `${SUDO_NOTICE}\n`);

    while (true) {
      if (options?.signal?.aborted) {
        return 'deferred';
      }

      const result = await handoff(request);
      if (options?.signal?.aborted) {
        return 'deferred';
      }

      if (result.status === 'started') {
        await client.call(
          'plans.notifyElevationStarted',
          result.pid !== undefined ? { planId: activePlan.planId, pid: result.pid } : { planId: activePlan.planId },
        );
        return 'proceeded';
      }

      if (result.status === 'auth_failed') {
        safeWrite(
          io.output,
          `${io.style.accent(`sudo did not succeed (exit ${result.exitCode ?? 'unknown'}).`)} ${io.style.muted('The plan is still paused.')}\n`,
        );

        let retryChoice: 'retry' | 'defer' | 'skip';
        try {
          retryChoice = await select(
            io,
            'What would you like to do?',
            [
              { value: 'retry', label: 'Retry' },
              { value: 'defer', label: 'Leave paused' },
              { value: 'skip', label: 'Skip' },
            ],
            { defaultValue: 'defer', signal: options?.signal },
          );
        } catch (err) {
          if (err instanceof PromptCancelledError) {
            if (!options?.signal?.aborted) {
              safeWrite(io.output, `${io.style.muted('Leaving plan paused.')}\n`);
            }
            return 'deferred';
          }
          throw err;
        }

        if (retryChoice === 'retry') {
          continue;
        }
        if (retryChoice === 'defer') {
          return 'deferred';
        }
        await client.call('plans.decide', { planId: activePlan.planId, decision: 'skip' });
        return 'skipped';
      }

      safeWrite(io.output, `${io.style.accent('Cannot run sudo handoff:')} ${result.reason}\n`);
      return 'deferred';
    }
  }
}
