import { Key, matchesKey, type Component } from '@earendil-works/pi-tui';
import type { PlanCheckPayload, PlanStep } from '@tilde/protocol';
import {
  clampToWidth,
  sanitizeMultiline,
  sanitizeSingleLine,
  wrapAndClamp,
  type TuiTheme,
} from './theme.js';

const GUTTER = '┃ ';
const GUTTER_WIDTH = 2;

export class PlanCheckView implements Component {
  private plan: PlanCheckPayload;
  private readonly theme: TuiTheme;
  private inspecting = false;
  private notice: string | undefined;
  private elevationOwner = false;
  private reviewComplete = true;
  private reviewBlockedReason: string | undefined;

  onDecision?: (decision: 'proceed' | 'skip') => void;
  onDefer?: () => void;
  onRetry?: () => void;
  onToggleInspect?: (inspecting: boolean) => void;

  constructor(plan: PlanCheckPayload, theme: TuiTheme) {
    this.plan = plan;
    this.theme = theme;
  }

  setPlan(plan: PlanCheckPayload): void {
    this.plan = plan;
  }

  getPlan(): PlanCheckPayload {
    return this.plan;
  }

  setInspecting(on: boolean): void {
    this.inspecting = on;
  }

  setNotice(text: string | undefined): void {
    this.notice = text;
  }

  hasNotice(): boolean {
    return this.notice !== undefined && this.notice.length > 0;
  }

  setElevationOwner(owned: boolean): void {
    this.elevationOwner = owned;
  }

  setReviewComplete(complete: boolean, reason?: string): void {
    this.reviewComplete = complete;
    this.reviewBlockedReason = complete
      ? undefined
      : (reason ?? 'Complete review of all plan steps required before proceeding');
  }

  isReviewComplete(): boolean {
    return this.reviewComplete;
  }

  invalidate(): void {
    // No cached render state.
  }

  handleInput(data: string): void {
    if (this.isPendingChoices()) {
      if (matchesKey(data, 'p')) {
        if (!this.reviewComplete) {
          this.notice =
            this.reviewBlockedReason ?? 'Complete review of all plan steps before proceeding';
          return;
        }
        this.onDecision?.('proceed');
      } else if (matchesKey(data, 's')) {
        this.onDecision?.('skip');
      } else if (matchesKey(data, 'i')) {
        this.inspecting = !this.inspecting;
        this.onToggleInspect?.(this.inspecting);
      } else if (matchesKey(data, Key.escape)) {
        this.onDefer?.();
      }
      return;
    }

    if (this.isOwnerAuthNotice()) {
      if (matchesKey(data, 'r')) {
        this.onRetry?.();
      } else if (matchesKey(data, 'l') || matchesKey(data, Key.escape)) {
        this.onDefer?.();
      } else if (matchesKey(data, 's')) {
        this.onDecision?.('skip');
      } else if (matchesKey(data, 'i')) {
        this.inspecting = !this.inspecting;
      }
      return;
    }

    if (this.isOtherTerminalSudo()) {
      if (matchesKey(data, 'r')) {
        this.onRetry?.();
      } else if (matchesKey(data, 'i')) {
        this.inspecting = !this.inspecting;
        this.onToggleInspect?.(this.inspecting);
      } else if (matchesKey(data, Key.escape)) {
        this.onDefer?.();
      }
      return;
    }

    if (this.isPkexecElevation()) {
      if (matchesKey(data, 'i')) {
        this.inspecting = !this.inspecting;
      } else if (matchesKey(data, Key.escape)) {
        this.onDefer?.();
      }
    }
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const lines: string[] = [];
    const contentWidth = width - GUTTER_WIDTH;
    const prefix = this.theme.fg.accent(GUTTER);

    const pushWrapped = (text: string, style: (s: string) => string): void => {
      if (contentWidth <= 0) {
        lines.push(this.theme.fg.accent(clampToWidth(`${GUTTER}${text}`, width)));
        return;
      }
      for (const wrapped of wrapAndClamp(text, contentWidth)) {
        lines.push(`${prefix}${style(wrapped)}`);
      }
    };

    const pushStyledLine = (plain: string, styled: string): void => {
      if (contentWidth <= 0) {
        lines.push(this.theme.fg.accent(clampToWidth(`${GUTTER}${plain}`, width)));
        return;
      }
      const wrapped = wrapAndClamp(styled, contentWidth);
      for (const segment of wrapped) {
        lines.push(`${prefix}${segment}`);
      }
    };

    const headerPlain = this.plan.requiresRoot
      ? 'Plan check · requires root'
      : 'Plan check';
    const headerStyled = this.plan.requiresRoot
      ? `${this.theme.bold(this.theme.fg.ink('Plan check'))} ${this.theme.fg.accent('· requires root')}`
      : this.theme.bold(this.theme.fg.ink('Plan check'));
    pushStyledLine(headerPlain, headerStyled);

    for (const summaryLine of sanitizeMultiline(this.plan.summary)) {
      pushWrapped(summaryLine, this.theme.fg.ink);
    }

    if (this.plan.warning) {
      for (const warningLine of sanitizeMultiline(this.plan.warning)) {
        pushWrapped(`⚠ ${warningLine}`, this.theme.fg.accent);
      }
    }

    if (this.inspecting) {
      pushWrapped(`Steps (${this.plan.steps.length}):`, this.theme.fg.muted);
      for (let i = 0; i < this.plan.steps.length; i++) {
        this.renderStep(this.plan.steps[i]!, i, pushWrapped, pushStyledLine);
      }
    }

    if (this.notice && this.notice.length > 0) {
      for (const noticeLine of sanitizeMultiline(this.notice)) {
        pushWrapped(noticeLine, this.theme.fg.accent);
      }
    }

    for (const footer of this.buildFooterLines()) {
      pushWrapped(footer.text, footer.style);
    }

    return lines;
  }

  private isPendingChoices(): boolean {
    return (
      this.plan.status === 'pending' ||
      (this.plan.status === 'awaiting_elevation' && this.plan.elevationMode === 'none')
    );
  }

  private isOwnerAuthNotice(): boolean {
    return (
      this.plan.status === 'awaiting_elevation' &&
      this.plan.elevationMode === 'tty_sudo' &&
      this.elevationOwner &&
      this.hasNotice()
    );
  }

  private isOtherTerminalSudo(): boolean {
    return (
      this.plan.status === 'awaiting_elevation' &&
      this.plan.elevationMode === 'tty_sudo' &&
      !this.elevationOwner
    );
  }

  private isPkexecElevation(): boolean {
    return this.plan.status === 'awaiting_elevation' && this.plan.elevationMode === 'pkexec';
  }

  private buildFooterLines(): Array<{ text: string; style: (s: string) => string }> {
    if (this.isPendingChoices()) {
      if (!this.reviewComplete) {
        return [
          {
            text: this.reviewBlockedReason ?? 'Complete review required before proceeding',
            style: this.theme.fg.accent,
          },
          {
            text: '[i] Inspect   [s] Skip   [esc] Later',
            style: this.theme.fg.muted,
          },
        ];
      }
      return [
        {
          text: '[p] Proceed   [i] Inspect   [s] Skip   [esc] Later',
          style: this.theme.fg.muted,
        },
      ];
    }

    switch (this.plan.status) {
      case 'running':
        return [{ text: 'Running…', style: this.theme.fg.muted }];
      case 'awaiting_elevation':
        if (this.plan.elevationMode === 'pkexec') {
          return [
            { text: 'Waiting for desktop authentication (pkexec)…', style: this.theme.fg.muted },
            { text: '[i] Inspect   [esc] Later', style: this.theme.fg.muted },
          ];
        }
        if (this.elevationOwner) {
          if (this.hasNotice()) {
            return [
              {
                text: '[r] Retry   [i] Inspect   [s] Skip   [l] Leave paused',
                style: this.theme.fg.muted,
              },
            ];
          }
          return [{ text: 'Waiting for sudo in this terminal', style: this.theme.fg.muted }];
        }
        return [
          { text: 'Waiting for sudo in another terminal', style: this.theme.fg.muted },
          { text: '[r] Run sudo here   [i] Inspect   [esc] Later', style: this.theme.fg.muted },
        ];
      case 'completed': {
        const exitCode = this.plan.exitCode ?? 0;
        return [
          {
            text: `Completed · exit ${exitCode}`,
            style: exitCode === 0 ? this.theme.fg.sage : this.theme.fg.accent,
          },
        ];
      }
      case 'skipped':
        return [{ text: 'Skipped', style: this.theme.fg.muted }];
      case 'failed': {
        const detail = this.plan.error
          ? `Failed · ${sanitizeSingleLine(this.plan.error)}`
          : this.plan.exitCode !== undefined && this.plan.exitCode !== null
            ? `Failed · exit ${this.plan.exitCode}`
            : 'Failed';
        return [{ text: detail, style: this.theme.fg.accent }];
      }
      case 'interrupted': {
        const detail = this.plan.error
          ? `Interrupted · ${sanitizeSingleLine(this.plan.error)}`
          : 'Interrupted';
        return [{ text: detail, style: this.theme.fg.accent }];
      }
      case 'pending':
        return [
          {
            text: '[p] Proceed   [i] Inspect   [s] Skip   [esc] Later',
            style: this.theme.fg.muted,
          },
        ];
    }
  }

  private renderStep(
    step: PlanStep,
    index: number,
    pushWrapped: (text: string, style: (s: string) => string) => void,
    pushStyledLine: (plain: string, styled: string) => void,
  ): void {
    const num = `${index + 1}.`;
    switch (step.kind) {
      case 'shell': {
        const command = sanitizeSingleLine(step.command);
        const cwd = step.cwd ? ` (in ${sanitizeSingleLine(step.cwd)})` : '';
        const plain = `  ${num} $ ${command}${cwd}`;
        const styled = `  ${this.theme.fg.muted(num)} ${this.theme.fg.ink(`$ ${command}`)}${cwd ? this.theme.fg.muted(cwd) : ''}`;
        pushStyledLine(plain, styled);
        break;
      }
      case 'write_file': {
        const filePath = sanitizeSingleLine(step.path);
        pushStyledLine(
          `  ${num} write ${filePath}`,
          `  ${this.theme.fg.muted(num)} ${this.theme.fg.ink(`write ${filePath}`)}`,
        );
        for (const contentLine of sanitizeMultiline(step.content)) {
          pushWrapped(`     ${contentLine}`, this.theme.fg.muted);
        }
        break;
      }
      case 'edit_file': {
        const filePath = sanitizeSingleLine(step.path);
        pushStyledLine(
          `  ${num} edit ${filePath}`,
          `  ${this.theme.fg.muted(num)} ${this.theme.fg.ink(`edit ${filePath}`)}`,
        );
        for (const oldLine of sanitizeMultiline(step.oldText)) {
          pushWrapped(`     - ${oldLine}`, this.theme.fg.accent);
        }
        for (const newLine of sanitizeMultiline(step.newText)) {
          pushWrapped(`     + ${newLine}`, this.theme.fg.sage);
        }
        break;
      }
    }
  }
}
