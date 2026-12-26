import type { SchedulesListResult, TaskRow } from '@tilde/protocol';
import { el } from '../dom.js';
import { renderSchedulesView, type SchedulesViewCallbacks } from './schedules.js';

export type TaskCenterFilter = 'all' | 'attention';

export interface TasksViewCallbacks {
  filter: TaskCenterFilter;
  onMore?(): void;
  onFilterChange(filter: TaskCenterFilter): void;
  onOpenTask(task: TaskRow): void;
  onAcknowledgeTask(task: TaskRow): void;
  onSaveAsSkill?(task: TaskRow): void;
  onStopConversation(conversationId: string): void;
  schedules?: SchedulesListResult;
  scheduleCallbacks?: SchedulesViewCallbacks;
}

function taskStateLabel(state: TaskRow['state']): string {
  switch (state) {
    case 'approval_needed':
      return 'Approval needed';
    case 'auth_needed':
      return 'Authentication needed';
    case 'outcome_unknown':
      return 'Outcome unknown';
    case 'interrupted':
      return 'Interrupted';
    case 'cancelling':
      return 'Cancelling';
    case 'queued':
      return 'Queued';
    case 'running':
      return 'Running';
    case 'completed_with_warnings':
      return 'Completed with warnings';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'completed':
      return 'Completed';
  }
}

function taskMarkerForState(state: TaskRow['state']): { symbol: string; className: string } {
  switch (state) {
    case 'approval_needed':
    case 'auth_needed':
      return { symbol: '◆', className: 'task-marker task-marker--accent' };
    case 'outcome_unknown':
    case 'interrupted':
    case 'failed':
      return { symbol: '!', className: 'task-marker task-marker--accent' };
    case 'running':
    case 'queued':
    case 'cancelling':
      return { symbol: '●', className: 'task-marker task-marker--sage' };
    case 'completed':
    case 'completed_with_warnings':
      return { symbol: '✓', className: 'task-marker task-marker--sage' };
    case 'cancelled':
      return { symbol: '–', className: 'task-marker task-marker--muted' };
  }
}

function renderTaskRowItem(
  doc: Document,
  task: TaskRow,
  callbacks: TasksViewCallbacks,
): HTMLLIElement {
  const marker = taskMarkerForState(task.state);
  const label = taskStateLabel(task.state);
  const metaParts: string[] = [label];
  if (task.commandExit !== undefined && task.commandExit !== null) {
    metaParts.push(`exit ${task.commandExit}`);
  }
  if (task.queuedCount && task.queuedCount > 0) {
    metaParts.push(`${task.queuedCount} queued`);
  }
  if (task.startedAt) {
    metaParts.push(`started ${task.startedAt}`);
  }
  if (task.acknowledgedAt) {
    metaParts.push('acknowledged');
  }

  const actionButtons: HTMLElement[] = [];
  const actions = task.actions ?? [];
  if (actions.length > 0) {
    for (const act of actions) {
      const btn = el(doc, 'button', {
        className:
          act.action === 'inspect_plan' || act.action === 'review_evidence'
            ? 'btn btn-accent task-row-btn'
            : 'btn btn-secondary task-row-btn',
        attrs: {
          type: 'button',
          disabled: !act.enabled ? true : undefined,
          title: act.disabledReason,
        },
        dataset: { action: act.action, taskKey: task.taskKey },
        text: act.label,
        on: {
          click: () => {
            if (!act.enabled) return;
            if (act.action === 'acknowledge') {
              callbacks.onAcknowledgeTask(task);
            } else if (act.action === 'stop_conversation') {
              callbacks.onStopConversation(task.conversationId);
            } else {
              callbacks.onOpenTask(task);
            }
          },
        },
      });
      actionButtons.push(btn);
    }
  } else {
    actionButtons.push(
      el(doc, 'button', {
        className: 'btn btn-secondary task-row-btn',
        attrs: { type: 'button' },
        dataset: { action: 'open', taskKey: task.taskKey },
        text: 'Open',
        on: { click: () => callbacks.onOpenTask(task) },
      }),
    );
  }

  if (callbacks.onSaveAsSkill && task.state === 'completed' && task.outcomeState === 'known' &&
      task.submissionId && !task.submissionId.startsWith('plan:') && !task.conversationId.startsWith('schedule:')) {
    actionButtons.push(el(doc, 'button', {
      className: 'btn btn-secondary task-row-btn',
      attrs: { type: 'button' },
      dataset: { action: 'save-as-skill', taskKey: task.taskKey },
      text: 'Save as skill',
      on: { click: () => callbacks.onSaveAsSkill?.(task) },
    }));
  }

  return el(
    doc,
    'li',
    {
      className: 'task-center-item',
      dataset: {
        taskKey: task.taskKey,
        conversationId: task.conversationId,
        state: task.state,
        ...(task.activePlanId ? { planId: task.activePlanId } : {}),
      },
    },
    el(
      doc,
      'div',
      { className: 'task-center-row-head' },
      el(doc, 'span', {
        className: marker.className,
        attrs: { 'aria-hidden': 'true' },
        text: marker.symbol,
      }),
      el(doc, 'span', { className: 'task-center-title', text: task.title || `Conversation #${task.conversationId}` }),
      el(doc, 'span', { className: 'task-center-status', text: metaParts.join(' · ') }),
    ),
    task.latestEvent
      ? el(doc, 'p', { className: 'task-center-detail', text: task.latestEvent })
      : null,
    task.reason && task.reason !== task.latestEvent
      ? el(doc, 'p', { className: 'task-center-reason', text: task.reason })
      : null,
    el(doc, 'div', { className: 'task-center-actions' }, ...actionButtons),
  );
}

function renderGroup(
  doc: Document,
  heading: string,
  sectionKey: string,
  items: readonly TaskRow[],
  callbacks: TasksViewCallbacks,
): HTMLElement | null {
  if (items.length === 0) {
    return null;
  }
  return el(
    doc,
    'section',
    {
      className: 'task-center-group',
      dataset: { group: sectionKey },
      attrs: { 'aria-label': heading },
    },
    el(doc, 'h3', { className: 'rail-section-title', text: heading }),
    el(
      doc,
      'ul',
      { className: 'task-center-list' },
      ...items.map((item) => renderTaskRowItem(doc, item, callbacks)),
    ),
  );
}

/**
 * Renders the Task Center grouped by Needs attention, Running, and Recent
 * using authoritative daemon-produced TaskRows without fabricated percentages or times.
 */
export function renderTasksView(
  doc: Document,
  tasks: readonly TaskRow[],
  callbacks: TasksViewCallbacks,
): HTMLElement {
  const needsAttention = tasks.filter((t) => t.needsAttention);
  const running = tasks.filter(
    (t) =>
      !t.needsAttention &&
      (t.state === 'running' || t.state === 'queued' || t.state === 'cancelling'),
  );
  const recent = tasks.filter(
    (t) =>
      !t.needsAttention &&
      t.state !== 'running' &&
      t.state !== 'queued' &&
      t.state !== 'cancelling',
  );

  const visibleGroups =
    callbacks.filter === 'attention'
      ? [renderGroup(doc, 'Needs attention', 'attention', needsAttention, callbacks)]
      : [
          renderGroup(doc, 'Needs attention', 'attention', needsAttention, callbacks),
          renderGroup(doc, 'Running', 'running', running, callbacks),
          renderGroup(doc, 'Recent', 'recent', recent, callbacks),
        ];

  const hasAny = visibleGroups.some((g) => g !== null);

  return el(
    doc,
    'section',
    {
      className: 'task-center',
      attrs: { 'aria-label': 'Tasks' },
    },
    el(
      doc,
      'div',
      { className: 'task-center-header' },
      el(doc, 'h2', { className: 'rail-section-title', text: 'Tasks' }),
      el(
        doc,
        'div',
        { className: 'task-center-filters', attrs: { role: 'group', 'aria-label': 'Task filter' } },
        el(doc, 'button', {
          className: callbacks.filter === 'all' ? 'rail-filter-btn is-active' : 'rail-filter-btn',
          attrs: {
            type: 'button',
            'aria-pressed': callbacks.filter === 'all' ? 'true' : 'false',
          },
          dataset: { taskFilter: 'all' },
          text: 'All',
          on: { click: () => callbacks.onFilterChange('all') },
        }),
        el(doc, 'button', {
          className:
            callbacks.filter === 'attention' ? 'rail-filter-btn is-active' : 'rail-filter-btn',
          attrs: {
            type: 'button',
            'aria-pressed': callbacks.filter === 'attention' ? 'true' : 'false',
          },
          dataset: { taskFilter: 'attention' },
          text: 'Needs attention',
          on: { click: () => callbacks.onFilterChange('attention') },
        }),
      ),
    ),
    ...(hasAny
      ? visibleGroups
      : [
          el(doc, 'p', {
            className: 'rail-empty',
            text:
              callbacks.filter === 'attention'
                ? 'No tasks need attention.'
                : 'No tasks recorded yet.',
          }),
        ]),
    callbacks.onMore ? el(doc, 'button', {
      className: 'rail-filter-btn',
      attrs: { type: 'button' },
      dataset: { action: 'load-more-tasks' },
      text: 'Load more tasks',
      on: { click: callbacks.onMore },
    }) : null,
    callbacks.schedules && callbacks.scheduleCallbacks
      ? renderSchedulesView(doc, callbacks.schedules, callbacks.scheduleCallbacks)
      : null,
  );
}
