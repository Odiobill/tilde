import type { Component } from '@earendil-works/pi-tui';
import type { ActivityState } from './state.js';
import {
  clampToWidth,
  sanitizeMultiline,
  sanitizeSingleLine,
  wrapAndClamp,
  type TuiTheme,
} from './theme.js';

const MAX_EXPANDED_LINES = 40;
const OUTPUT_PREFIX = '  │ ';
const OUTPUT_PREFIX_WIDTH = 4;

export class ActivityDisclosure implements Component {
  private activity: ActivityState;
  private readonly theme: TuiTheme;
  private expanded = false;

  constructor(activity: ActivityState, theme: TuiTheme) {
    this.activity = activity;
    this.theme = theme;
  }

  update(activity: ActivityState): void {
    this.activity = activity;
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  invalidate(): void {
    // No cached render state.
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const title = sanitizeSingleLine(this.activity.title);
    const isError =
      this.activity.status === 'failed' ||
      this.activity.status === 'interrupted' ||
      (this.activity.status === 'completed' &&
        this.activity.exitCode !== undefined &&
        this.activity.exitCode !== null &&
        this.activity.exitCode !== 0);
    const styleHeader = isError ? this.theme.fg.accent : this.theme.fg.muted;

    if (!this.expanded) {
      const statusText = this.formatStatus();
      const line = clampToWidth(`▸ ${title} · ${statusText}`, width);
      return [styleHeader(line)];
    }

    const lines: string[] = [styleHeader(clampToWidth(`▾ ${title}`, width))];
    const rawOutput = this.activity.liveOutput || this.activity.output || '';
    if (rawOutput.length === 0) {
      return lines;
    }

    const tail = sanitizeMultiline(rawOutput).slice(-MAX_EXPANDED_LINES);
    const prefix = this.theme.fg.muted(OUTPUT_PREFIX);
    const contentWidth = width - OUTPUT_PREFIX_WIDTH;

    for (const rawLine of tail) {
      if (contentWidth <= 0) {
        lines.push(this.theme.fg.muted(clampToWidth(`${OUTPUT_PREFIX}${rawLine}`, width)));
        continue;
      }
      for (const wrapped of wrapAndClamp(rawLine, contentWidth)) {
        lines.push(`${prefix}${this.theme.fg.muted(wrapped)}`);
      }
    }

    return lines;
  }

  private formatStatus(): string {
    switch (this.activity.status) {
      case 'running':
        return 'running…';
      case 'completed':
        if (this.activity.exitCode !== undefined && this.activity.exitCode !== null) {
          return `exit ${this.activity.exitCode}`;
        }
        return 'done';
      case 'failed':
        if (this.activity.exitCode !== undefined && this.activity.exitCode !== null) {
          return `exit ${this.activity.exitCode}`;
        }
        return 'failed';
      case 'interrupted':
        return 'interrupted';
    }
  }
}
