import type { PlanCheckPayload } from '@tilde/protocol';
import type { DaemonClient } from './client.js';
import { formatPlanText } from './format.js';
import { handoffFromPlan, type HandoffRequest, type HandoffResult } from './handoff.js';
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

/**
 * Interactively resolves a pending plan check in line mode (used by `tilde ask` and `tilde attach`).
 */
export async function runLinePlanCheck(
  client: DaemonClient,
  plan: PlanCheckPayload,
  io: PromptIO,
  handoff: (request: HandoffRequest) => Promise<HandoffResult>,
  options?: { signal?: AbortSignal },
): Promise<LinePlanOutcome> {
  if (options?.signal?.aborted) {
    return 'deferred';
  }

  safeWrite(io.output, `${formatPlanText(plan, io.style, { inspect: false })}\n`);

  while (true) {
    if (options?.signal?.aborted) {
      return 'deferred';
    }

    let action: 'proceed' | 'inspect' | 'skip' | 'defer';
    try {
      action = await select(
        io,
        'How would you like to proceed?',
        [
          { value: 'proceed', label: 'Proceed' },
          { value: 'inspect', label: 'Inspect' },
          { value: 'skip', label: 'Skip' },
          { value: 'defer', label: 'Decide later' },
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

    if (action === 'inspect') {
      safeWrite(io.output, `${formatPlanText(plan, io.style, { inspect: true })}\n`);
      continue;
    }

    if (action === 'defer') {
      return 'deferred';
    }

    if (action === 'skip') {
      await client.call('plans.decide', { planId: plan.planId, decision: 'skip' });
      return 'skipped';
    }

    const updated = await client.call(
      'plans.decide',
      plan.requiresRoot
        ? { planId: plan.planId, decision: 'proceed', elevationMode: 'tty_sudo' }
        : { planId: plan.planId, decision: 'proceed' },
    );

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
          result.pid !== undefined ? { planId: plan.planId, pid: result.pid } : { planId: plan.planId },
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
        await client.call('plans.decide', { planId: plan.planId, decision: 'skip' });
        return 'skipped';
      }

      safeWrite(io.output, `${io.style.accent('Cannot run sudo handoff:')} ${result.reason}\n`);
      return 'deferred';
    }
  }
}
