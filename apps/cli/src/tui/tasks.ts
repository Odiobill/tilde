import { Key, matchesKey, type Component } from '@earendil-works/pi-tui';
import type { TaskRow } from '@tilde/protocol';
import { clampToWidth, sanitizeSingleLine, type TuiTheme } from './theme.js';

export interface TasksOverlayCallbacks {
  onNext?(): void;
  onPrevious?(): void;
  onFilter?(attention: boolean): void;
  attentionOnly?: boolean;
  onOpen(task: TaskRow): void;
  onAcknowledge(task: TaskRow): void;
  onSaveAsSkill?(task: TaskRow): void;
  onStopConversation(conversationId: string): void;
  onClose(): void;
}

function stateLabel(state: TaskRow['state']): string {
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

function markerFor(state: TaskRow['state'], theme: TuiTheme): string {
  switch (state) {
    case 'approval_needed':
    case 'auth_needed':
      return theme.fg.accent('◆');
    case 'outcome_unknown':
    case 'interrupted':
    case 'failed':
      return theme.fg.accent('!');
    case 'running':
    case 'queued':
    case 'cancelling':
      return theme.fg.sage('●');
    case 'completed':
    case 'completed_with_warnings':
      return theme.fg.sage('✓');
    case 'cancelled':
      return theme.fg.muted('–');
  }
}

export class TasksOverlay implements Component {
  private readonly tasks: TaskRow[];
  private readonly theme: TuiTheme;
  private readonly callbacks: TasksOverlayCallbacks;
  private attentionOnly = false;
  private selectedIndex = 0;
  private notice: string | undefined;

  constructor(
    tasks: readonly TaskRow[],
    theme: TuiTheme,
    callbacks: TasksOverlayCallbacks,
  ) {
    this.attentionOnly = callbacks.attentionOnly ?? false;
    this.tasks = [...tasks];
    this.theme = theme;
    this.callbacks = callbacks;
  }

  private groupedVisibleTasks(): Array<{ title: string; items: TaskRow[] }> {
    const visible = this.attentionOnly
      ? this.tasks.filter((t) => t.needsAttention)
      : this.tasks;
    return [
      { title: 'Needs attention', items: visible.filter((t) => t.needsAttention) },
      {
        title: 'Running',
        items: visible.filter(
          (t) =>
            !t.needsAttention &&
            (t.state === 'running' || t.state === 'queued' || t.state === 'cancelling'),
        ),
      },
      {
        title: 'Recent',
        items: visible.filter(
          (t) =>
            !t.needsAttention &&
            t.state !== 'running' &&
            t.state !== 'queued' &&
            t.state !== 'cancelling',
        ),
      },
    ];
  }

  private orderedVisibleTasks(): TaskRow[] {
    const out: TaskRow[] = [];
    for (const group of this.groupedVisibleTasks()) {
      out.push(...group.items);
    }
    return out;
  }

  invalidate(): void {
    // Stateless render.
  }

  handleInput(data: string): void {
    const visible = this.orderedVisibleTasks();
    if (matchesKey(data, Key.escape) || matchesKey(data, 'q')) {
      this.callbacks.onClose();
      return;
    }
    if (matchesKey(data, 'n')) { this.callbacks.onNext?.(); return; }
    if (matchesKey(data, 'p')) { this.callbacks.onPrevious?.(); return; }
    if (matchesKey(data, 'a') || data === '\t') {
      if (this.callbacks.onFilter) {
        this.callbacks.onFilter(!this.attentionOnly);
        return;
      }
      this.attentionOnly = !this.attentionOnly;
      this.selectedIndex = 0;
      this.notice = undefined;
      return;
    }
    if (visible.length === 0) {
      return;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
      this.selectedIndex = (this.selectedIndex - 1 + visible.length) % visible.length;
      this.notice = undefined;
      return;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
      this.selectedIndex = (this.selectedIndex + 1) % visible.length;
      this.notice = undefined;
      return;
    }
    const selected = visible[this.selectedIndex];
    if (!selected) return;
    if (matchesKey(data, Key.enter) || data === '\r') {
      this.callbacks.onOpen(selected);
      return;
    }
    if (matchesKey(data, 's') && this.callbacks.onSaveAsSkill) {
      if (selected.state === 'completed' && selected.outcomeState === 'known' && selected.submissionId &&
          !selected.submissionId.startsWith('plan:') && !selected.conversationId.startsWith('schedule:')) {
        this.callbacks.onSaveAsSkill(selected);
      } else {
        this.notice = 'Select a completed conversation result to draft a skill.';
      }
      return;
    }
    if (matchesKey(data, 'c')) {
      const ackAction = selected.actions?.find((a) => a.action === 'acknowledge');
      if (ackAction && !ackAction.enabled) {
        this.notice = ackAction.disabledReason ?? 'Cannot close alert for this task.';
        return;
      }
      if (!ackAction && !selected.needsAttention) {
        this.notice = 'This task has no active alert to close.';
        return;
      }
      this.notice = undefined;
      this.callbacks.onAcknowledge(selected);
      return;
    }
    if (matchesKey(data, 'x')) {
      const stopAction = selected.actions?.find((a) => a.action === 'stop_conversation');
      if (stopAction && !stopAction.enabled) {
        this.notice = stopAction.disabledReason ?? 'No active work to stop.';
        return;
      }
      if (
        !stopAction &&
        selected.state !== 'running' &&
        selected.state !== 'queued' &&
        selected.state !== 'cancelling'
      ) {
        this.notice = 'No active work to stop.';
        return;
      }
      this.notice = undefined;
      this.callbacks.onStopConversation(selected.conversationId);
    }
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const groups = this.groupedVisibleTasks();
    const totalVisible = groups.reduce((acc, g) => acc + g.items.length, 0);
    const filterTag = this.attentionOnly ? '[Needs attention]' : '[All]';
    const lines: string[] = [
      this.theme.bold(this.theme.fg.ink(clampToWidth(`Tasks  ${filterTag}`, width))),
    ];

    if (this.callbacks.onSaveAsSkill) {
      lines.push(this.theme.fg.muted(clampToWidth('s save completed result as skill', width)));
    }
    if (this.callbacks.onPrevious || this.callbacks.onNext) {
      lines.push(this.theme.fg.muted(clampToWidth([
        this.callbacks.onPrevious && 'p previous',
        this.callbacks.onNext && 'n next',
      ].filter(Boolean).join(' · '), width)));
    }
    if (totalVisible === 0) {
      lines.push(
        this.theme.fg.muted(
          clampToWidth(
            this.attentionOnly ? 'No tasks need attention.' : 'No tasks recorded yet.',
            width,
          ),
        ),
      );
      lines.push(this.theme.fg.muted(clampToWidth('a filter · esc close', width)));
      return lines;
    }

    let idx = 0;
    for (const group of groups) {
      if (group.items.length === 0) continue;
      lines.push(this.theme.fg.muted(clampToWidth(group.title, width)));
      for (const task of group.items) {
        const pointer = idx === this.selectedIndex ? '› ' : '  ';
        idx += 1;
        const marker = markerFor(task.state, this.theme);
        const title = sanitizeSingleLine(task.title || `#${task.conversationId}`);
        const status = stateLabel(task.state);
        const extras: string[] = [];
        if (task.queuedCount && task.queuedCount > 0) {
          extras.push(`${task.queuedCount} queued`);
        }
        if (task.commandExit !== undefined && task.commandExit !== null) {
          extras.push(`exit ${task.commandExit}`);
        }
        const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
        const rowLine = `${pointer}${marker} #${task.conversationId} ${title} · ${status}${suffix}`;
        lines.push(clampToWidth(rowLine, width));
      }
    }

    if (this.notice) {
      lines.push(this.theme.fg.accent(clampToWidth(this.notice, width)));
    }

    lines.push(
      this.theme.fg.muted(
        clampToWidth('enter open · c close alert · x stop · a filter · esc close', width),
      ),
    );
    return lines;
  }
}
