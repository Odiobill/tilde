import type { ScheduleView, SchedulesListResult } from '@tilde/protocol';
import { el } from '../dom.js';

export interface SchedulesViewCallbacks {
  onPause(scheduleId: string, expectedRevision: string): void;
  onViewReport(scheduleId: string): void;
  onCancelRun(scheduleId: string): void;
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function formatCadence(view: ScheduleView): string {
  const { hour, minute, weekdays } = view.schedule;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const sorted = [...new Set(weekdays)].sort((a, b) => a - b);
  if (sorted.length === 7) {
    return `Daily at ${hh}:${mm}`;
  }
  const names = sorted.map((d) => WEEKDAY_LABELS[d] ?? String(d)).join(', ');
  return `Every ${names} at ${hh}:${mm}`;
}

function formatLimits(view: ScheduleView): string {
  const interp = view.schedule.interpretation;
  if (!interp) {
    return 'Deterministic local report (0 model calls, zero network disclosure)';
  }
  const secs = Math.round(interp.budgets.timeoutMs / 1000);
  return `Opt-in interpretation: ${interp.destination.providerId}/${interp.destination.modelId} (1 call max, ${interp.budgets.maxInputBytes} B in, ${interp.budgets.maxOutputTokens} tok out, ${secs}s timeout, 0 retries)`;
}

function renderScheduleCard(
  doc: Document,
  view: ScheduleView,
  callbacks: SchedulesViewCallbacks,
): HTMLLIElement {
  const sched = view.schedule;
  const isRunning = view.status.state === 'running';
  const isArmed = sched.status === 'armed';

  const metaParts: string[] = [
    view.status.label,
    formatCadence(view),
    `Host zone: ${sched.zone}`,
  ];
  if (view.nextExpected) {
    metaParts.push(`Next: ${view.nextExpected}`);
  }

  const actions: HTMLElement[] = [];
  if (view.hasReport || view.latestOccurrence) {
    actions.push(
      el(doc, 'button', {
        className: 'btn btn-secondary task-row-btn',
        attrs: { type: 'button' },
        dataset: { action: 'view_report', scheduleId: sched.id },
        text: view.hasReport ? 'View report' : 'Inspect evidence',
        on: { click: () => callbacks.onViewReport(sched.id) },
      }),
    );
  }
  if (isRunning) {
    actions.push(
      el(doc, 'button', {
        className: 'btn btn-accent task-row-btn',
        attrs: { type: 'button' },
        dataset: { action: 'cancel', scheduleId: sched.id },
        text: 'Cancel run',
        on: { click: () => callbacks.onCancelRun(sched.id) },
      }),
    );
  }
  if (isArmed) {
    actions.push(
      el(doc, 'button', {
        className: 'btn btn-secondary task-row-btn',
        attrs: { type: 'button' },
        dataset: { action: 'pause', scheduleId: sched.id },
        text: 'Pause',
        on: { click: () => callbacks.onPause(sched.id, sched.revision) },
      }),
    );
  }

  const attemptText = view.latestAttempt
    ? `Last observed attempt: ${view.latestAttempt.observedAt} · ${view.latestAttempt.outcome}${view.latestAttempt.code ? ` (${view.latestAttempt.code})` : ''} — ${view.latestAttempt.summary}`
    : view.status.detail
      ? view.status.detail
      : 'No triggers observed yet.';

  return el(
    doc,
    'li',
    {
      className: 'schedule-card',
      dataset: {
        scheduleId: sched.id,
        status: sched.status ?? 'disabled',
        observedState: view.status.state,
      },
    },
    el(
      doc,
      'div',
      { className: 'schedule-card-head' },
      el(doc, 'span', {
        className: 'schedule-card-title',
        text: `Disk headroom · ${sched.mountId}`,
      }),
      el(doc, 'span', {
        className: 'schedule-card-status',
        text: metaParts.join(' · '),
      }),
    ),
    el(doc, 'p', {
      className: 'schedule-card-limits',
      text: `Expected backup: ${sched.backupBytes} bytes · ${formatLimits(view)}`,
    }),
    el(doc, 'p', {
      className: 'schedule-card-attempt',
      text: attemptText,
    }),
    el(doc, 'p', {
      className: 'schedule-card-host-note',
      text: isArmed
        ? 'Pause takes effect immediately. Re-arming or removing user cron requires a host terminal (tilde schedule install / remove).'
        : `Confirm and arm in a host terminal: tilde schedule install ${sched.id}`,
    }),
    actions.length > 0 ? el(doc, 'div', { className: 'schedule-card-actions' }, ...actions) : null,
  );
}

/**
 * Renders the Tasks -> Schedules section using safe DOM construction only.
 * Browser clients may inspect, pause, cancel active runs, and read reports,
 * while arming/installing/removing cron bindings remain strictly host-terminal operations.
 */
export function renderSchedulesView(
  doc: Document,
  data: SchedulesListResult,
  callbacks: SchedulesViewCallbacks,
): HTMLElement {
  return el(
    doc,
    'section',
    {
      className: 'schedules-section',
      attrs: { 'aria-label': 'Schedules' },
    },
    el(
      doc,
      'div',
      { className: 'schedules-header' },
      el(doc, 'h3', { className: 'rail-section-title', text: 'Schedules' }),
      el(doc, 'span', {
        className: 'schedules-zone',
        text: `Host time zone: ${data.hostZone}`,
      }),
    ),
    data.items.length > 0
      ? el(
          doc,
          'ul',
          { className: 'schedules-list' },
          ...data.items.map((item) => renderScheduleCard(doc, item, callbacks)),
        )
      : el(doc, 'p', {
          className: 'rail-empty',
          text: 'No scheduled reports yet. Create one via chat or tilde schedule create.',
        }),
  );
}
