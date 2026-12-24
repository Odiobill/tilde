import type {
  ElevationMode,
  MachineProfile,
  PlanCheckPayload,
  PlanStatus,
  PlanStep,
} from '@tilde/protocol';
import { el } from '../dom.js';
import { renderUnifiedDiff } from '../markdown.js';

export interface PlanCardOptions {
  serverHost?: string;
  profile?: MachineProfile;
  expanded: boolean;
  reviewComplete?: boolean;
  reviewError?: string;
  onToggleInspect(): void;
  onProceed(): void;
  onSkip(): void;
  onCopyAttach(cmd: string): void;
}

/**
 * Resolves the elevation mode the web UI requests when proceeding with a Plan Check.
 */
export function resolveWebElevationMode(
  plan: PlanCheckPayload,
  profile: MachineProfile | undefined,
): ElevationMode | undefined {
  if (!plan.requiresRoot) {
    return undefined;
  }
  return profile?.session.sessionType === 'headless' ? 'none' : 'pkexec';
}

function isGraphicalSession(profile: MachineProfile | undefined): boolean {
  return profile?.session.sessionType === 'wayland' || profile?.session.sessionType === 'x11';
}

function statusPillText(status: PlanStatus): string | undefined {
  switch (status) {
    case 'pending':
      return undefined;
    case 'awaiting_elevation':
      return 'Awaiting elevation';
    case 'running':
      return 'Running';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'skipped':
      return 'Skipped';
    case 'interrupted':
      return 'Interrupted';
  }
}

function renderPlanStep(doc: Document, step: PlanStep): HTMLLIElement {
  switch (step.kind) {
    case 'shell':
      return el(
        doc,
        'li',
        { className: 'plan-step plan-step--shell' },
        el(
          doc,
          'div',
          { className: 'plan-step-header' },
          el(doc, 'span', { className: 'plan-step-kind', text: 'Shell command' }),
          step.cwd
            ? el(doc, 'span', { className: 'plan-step-cwd', text: `in ${step.cwd}` })
            : null,
        ),
        el(doc, 'pre', { className: 'plan-step-code' }, el(doc, 'code', { text: step.command })),
      );

    case 'write_file':
      return el(
        doc,
        'li',
        { className: 'plan-step plan-step--write-file' },
        el(
          doc,
          'div',
          { className: 'plan-step-header' },
          el(doc, 'span', { className: 'plan-step-kind', text: 'Write file' }),
          el(doc, 'code', { className: 'plan-step-path', text: step.path }),
        ),
        el(doc, 'pre', { className: 'plan-step-code' }, el(doc, 'code', { text: step.content })),
      );

    case 'edit_file':
      return el(
        doc,
        'li',
        { className: 'plan-step plan-step--edit-file' },
        el(
          doc,
          'div',
          { className: 'plan-step-header' },
          el(doc, 'span', { className: 'plan-step-kind', text: 'Edit file' }),
          el(doc, 'code', { className: 'plan-step-path', text: step.path }),
        ),
        renderUnifiedDiff(doc, step.oldText, step.newText),
      );
  }
}

function renderInspectButton(
  doc: Document,
  expanded: boolean,
  onToggleInspect: () => void,
): HTMLButtonElement {
  return el(doc, 'button', {
    className: 'btn btn-ghost',
    attrs: {
      type: 'button',
      'aria-expanded': expanded ? 'true' : 'false',
    },
    dataset: { action: 'inspect' },
    text: expanded ? 'Hide details' : 'Inspect',
    on: { click: () => onToggleInspect() },
  });
}

function renderAttachRow(
  doc: Document,
  attachCmd: string,
  onCopyAttach: (cmd: string) => void,
): HTMLElement {
  return el(
    doc,
    'div',
    { className: 'plan-attach-row' },
    el(doc, 'code', { className: 'plan-attach-cmd', text: attachCmd }),
    el(doc, 'button', {
      className: 'btn btn-secondary plan-copy-btn',
      attrs: {
        type: 'button',
        'aria-label': `Copy ${attachCmd}`,
      },
      dataset: {
        action: 'copy-attach',
        command: attachCmd,
      },
      text: 'Copy command',
      on: { click: () => onCopyAttach(attachCmd) },
    }),
  );
}

function renderOutputDisclosure(doc: Document, outputTail: string): HTMLElement {
  return el(
    doc,
    'details',
    { className: 'plan-output-disclosure' },
    el(doc, 'summary', { text: 'Output' }),
    el(doc, 'pre', { className: 'plan-output-tail' }, el(doc, 'code', { text: outputTail })),
  );
}

function renderTerminalStatusText(plan: PlanCheckPayload): string {
  const withExit = (label: string): string =>
    plan.exitCode !== undefined && plan.exitCode !== null
      ? `${label} (exit ${plan.exitCode})`
      : label;

  switch (plan.status) {
    case 'running':
      return 'Running plan…';
    case 'completed':
      return withExit('Completed');
    case 'failed':
      return withExit('Failed');
    case 'skipped':
      return 'Skipped';
    case 'interrupted':
      return 'Interrupted';
    case 'pending':
    case 'awaiting_elevation':
      return '';
  }
}

/**
 * Renders a terracotta Plan Check card with status-appropriate elevation handoff and Inspect diff view.
 */
export function renderPlanCard(
  doc: Document,
  plan: PlanCheckPayload,
  options: PlanCardOptions,
): HTMLElement {
  const attachCmd = `tilde attach ${plan.conversationId}`;
  const effectiveElevation =
    plan.elevationMode ??
    (plan.status === 'awaiting_elevation' ? 'none' : resolveWebElevationMode(plan, options.profile));
  const pill = statusPillText(plan.status);

  const header = el(
    doc,
    'div',
    { className: 'plan-card-header' },
    el(doc, 'span', { className: 'plan-card-eyebrow', text: 'Plan Check' }),
    options.serverHost && el(doc, 'span', { className: 'plan-host', text: `Server: ${options.serverHost}` }),
    plan.requiresRoot
      ? el(doc, 'span', { className: 'plan-badge plan-badge--root', text: 'requires root' })
      : null,
    pill ? el(doc, 'span', { className: 'plan-card-status-pill', text: pill }) : null,
  );

  const summary = el(doc, 'p', { className: 'plan-card-summary', text: plan.summary });
  const warning = plan.warning
    ? el(doc, 'div', {
        className: 'plan-card-warning',
        attrs: { role: 'note' },
        text: plan.warning,
      })
    : null;
  const errorBox = plan.error
    ? el(doc, 'div', {
        className: 'plan-card-error',
        attrs: { role: 'alert' },
        text: plan.error,
      })
    : null;

  let statusLine: HTMLElement | null = null;
  let attachRow: HTMLElement | null = null;
  let actionsRow: HTMLElement | null = null;

  const reviewComplete = options.reviewComplete !== false;
  if (plan.status === 'pending') {
    const proceedDisabledReason = !reviewComplete
      ? (options.reviewError ?? 'Inspect every step completely before proceeding')
      : undefined;
    if (!reviewComplete) {
      statusLine = el(doc, 'p', {
        className: 'plan-card-status',
        text: proceedDisabledReason!,
      });
    }
    actionsRow = el(
      doc,
      'div',
      { className: 'plan-card-actions' },
      el(doc, 'button', {
        className: 'btn btn-accent',
        attrs: {
          type: 'button',
          disabled: !reviewComplete ? true : undefined,
          title: proceedDisabledReason,
        },
        dataset: { action: 'proceed' },
        text: 'Proceed',
        on: {
          click: () => {
            if (reviewComplete) {
              options.onProceed();
            }
          },
        },
      }),
      renderInspectButton(doc, options.expanded, options.onToggleInspect),
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'skip' },
        text: 'Skip',
        on: { click: () => options.onSkip() },
      }),
    );
  } else if (plan.status === 'awaiting_elevation') {
    if (effectiveElevation === 'tty_sudo') {
      statusLine = el(doc, 'p', {
        className: 'plan-card-status',
        text: 'Waiting for sudo in a terminal',
      });
      attachRow = renderAttachRow(doc, attachCmd, options.onCopyAttach);
      actionsRow = el(
        doc,
        'div',
        { className: 'plan-card-actions' },
        renderInspectButton(doc, options.expanded, options.onToggleInspect),
      );
    } else if (effectiveElevation === 'pkexec') {
      statusLine = el(doc, 'p', {
        className: 'plan-card-status',
        text: 'Waiting for desktop authentication (pkexec)…',
      });
      actionsRow = el(
        doc,
        'div',
        { className: 'plan-card-actions' },
        renderInspectButton(doc, options.expanded, options.onToggleInspect),
      );
    } else {
      statusLine = el(doc, 'p', {
        className: 'plan-card-status',
        text: 'Paused awaiting elevation',
      });
      attachRow = renderAttachRow(doc, attachCmd, options.onCopyAttach);
      actionsRow = el(
        doc,
        'div',
        { className: 'plan-card-actions' },
        isGraphicalSession(options.profile)
          ? el(doc, 'button', {
              className: 'btn btn-accent',
              attrs: { type: 'button' },
              dataset: { action: 'proceed' },
              text: 'Proceed',
              on: { click: () => options.onProceed() },
            })
          : null,
        renderInspectButton(doc, options.expanded, options.onToggleInspect),
        el(doc, 'button', {
          className: 'btn btn-ghost',
          attrs: { type: 'button' },
          dataset: { action: 'skip' },
          text: 'Skip',
          on: { click: () => options.onSkip() },
        }),
      );
    }
  } else {
    statusLine = el(doc, 'p', {
      className: 'plan-card-status',
      text: renderTerminalStatusText(plan),
    });
    actionsRow = el(
      doc,
      'div',
      { className: 'plan-card-actions' },
      renderInspectButton(doc, options.expanded, options.onToggleInspect),
    );
  }

  const inspectSection = options.expanded
    ? el(
        doc,
        'div',
        { className: 'plan-inspect', dataset: { section: 'inspect' } },
        plan.steps.length > 0
          ? el(
              doc,
              'ol',
              { className: 'plan-steps' },
              ...plan.steps.map((step) => renderPlanStep(doc, step)),
            )
          : el(doc, 'p', { className: 'plan-inspect-empty', text: 'No steps attached.' }),
      )
    : null;

  const outputDisclosure = plan.outputTail
    ? renderOutputDisclosure(doc, plan.outputTail)
    : null;

  return el(
    doc,
    'article',
    {
      className: `plan-card plan-card--${plan.status}`,
      attrs: { 'aria-label': 'Plan Check' },
      dataset: {
        planId: plan.planId,
        status: plan.status,
      },
    },
    header,
    summary,
    warning,
    statusLine,
    errorBox,
    attachRow,
    actionsRow,
    inspectSection,
    outputDisclosure,
  );
}
