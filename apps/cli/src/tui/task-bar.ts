import type { Component } from '@earendil-works/pi-tui';
import type { TaskSummary } from '@tilde/protocol';
import { clampToWidth, sanitizeSingleLine, type TuiTheme } from './theme.js';

export class TaskBar implements Component {
  private readonly theme: TuiTheme;
  private tasks: TaskSummary[] = [];
  private currentConversationId: string | undefined;

  constructor(theme: TuiTheme) {
    this.theme = theme;
  }

  setTasks(tasks: TaskSummary[], currentConversationId?: string): void {
    this.tasks = tasks;
    this.currentConversationId = currentConversationId;
  }

  invalidate(): void {
    // No cached render state.
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const others = this.tasks.filter(
      (task) => task.conversationId !== this.currentConversationId,
    );
    if (others.length === 0) {
      return [];
    }

    const runningCount = others.filter((task) => task.status === 'running').length;
    const needYouCount = others.filter(
      (task) =>
        task.status === 'awaiting_plan' ||
        task.status === 'awaiting_elevation' ||
        task.status === 'error',
    ).length;

    const segments: string[] = [];
    if (runningCount > 0) {
      segments.push(
        `${this.theme.fg.sage('●')} ${this.theme.fg.ink(`${runningCount} running`)}`,
      );
    }
    if (needYouCount > 0) {
      segments.push(
        `${this.theme.fg.accent('◆')} ${this.theme.fg.accent(`${needYouCount} need you`)}`,
      );
    }
    for (const task of others) {
      const id = sanitizeSingleLine(task.conversationId);
      const title = sanitizeSingleLine(task.title || '(untitled)');
      segments.push(this.theme.fg.muted(`#${id} ${title}`));
    }
    segments.push(this.theme.fg.muted('ctrl+t'));

    const sep = this.theme.fg.muted(' · ');
    return [clampToWidth(segments.join(sep), width)];
  }
}
