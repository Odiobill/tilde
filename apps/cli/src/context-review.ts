import { Key, matchesKey, type Component } from '@earendil-works/pi-tui';
import type {
  Destination,
  ModelSwitchDisclosureCategory,
} from '@tilde/protocol';
import { clampToWidth, sanitizeSingleLine, type TuiTheme } from './tui/theme.js';

export interface CliContextReviewData {
  conversationId: string;
  conversationTitle?: string;
  from: Destination;
  to: Destination;
  categories: ModelSwitchDisclosureCategory[];
  messageCount: number;
  memoryEnabled: boolean;
  skillsEnabled: boolean;
  staleDraftNotice?: string;
}

export interface ContextReviewOverlayCallbacks {
  onStartNewChat(): void;
  onConfirmSwitch(): void;
  onCancel(): void;
}

function formatDest(d: Destination): string {
  const prov = d.providerId || '(unset)';
  const model = d.modelId || '(unset)';
  return d.endpointId ? `${prov} / ${model} [${d.endpointId}]` : `${prov} / ${model}`;
}

export function formatContextReviewSummary(data: CliContextReviewData): string {
  const lines = [
    data.conversationTitle
      ? `Change destination for "${data.conversationTitle}"?`
      : 'Review destination change',
    `  From: ${formatDest(data.from)}`,
    `  To:   ${formatDest(data.to)}`,
    `  Shared memory: ${data.memoryEnabled ? 'on' : 'off'} · Skills: ${data.skillsEnabled ? 'on' : 'off'} · Messages: ${data.messageCount}`,
    `  Categories: ${data.categories.join(', ') || 'none'}`,
    '  Starting a new chat copies no previous history, tool output, or draft.',
  ];
  if (data.staleDraftNotice) {
    lines.push(`  Note: ${data.staleDraftNotice}`);
  }
  return lines.join('\n');
}

export function formatNonInteractiveContextError(
  code: string | undefined,
  message: string,
): string {
  if (code === 'CLIENT_UPGRADE_REQUIRED') {
    return `${message}\nUpgrade your Tilde CLI or daemon so both sides enforce reviewed context revisions.`;
  }
  if (code === 'CONFIRMATION_REQUIRED') {
    return [
      `${message}`,
      'Another client or configuration change updated the destination or context for this conversation.',
      'Open interactive TUI (`tilde`) to review the switch, or start a fresh conversation with zero shared history (`tilde ask --new "..."`).',
    ].join('\n');
  }
  return message;
}

/**
 * Interactive TUI overlay for reviewing a destination/context change before sharing history.
 */
export class ContextReviewOverlay implements Component {
  private readonly data: CliContextReviewData;
  private readonly theme: TuiTheme;
  private readonly callbacks: ContextReviewOverlayCallbacks;

  constructor(
    data: CliContextReviewData,
    theme: TuiTheme,
    callbacks: ContextReviewOverlayCallbacks,
  ) {
    this.data = data;
    this.theme = theme;
    this.callbacks = callbacks;
  }

  invalidate(): void {
    // Stateless render.
  }

  handleInput(input: string): void {
    if (matchesKey(input, Key.escape) || input === 'c' || input === '3') {
      this.callbacks.onCancel();
      return;
    }
    if (input === 'n' || input === '1') {
      this.callbacks.onStartNewChat();
      return;
    }
    if (input === 's' || input === '2' || matchesKey(input, Key.enter)) {
      this.callbacks.onConfirmSwitch();
    }
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const t = this.theme;
    const lines: string[] = [
      clampToWidth(
        t.bold(
          t.fg.accent(
            this.data.conversationTitle
              ? `Review destination change — ${sanitizeSingleLine(this.data.conversationTitle)}`
              : 'Review destination change',
          ),
        ),
        width,
      ),
    ];

    if (this.data.staleDraftNotice) {
      lines.push(clampToWidth(t.fg.accent(`! ${sanitizeSingleLine(this.data.staleDraftNotice)}`), width));
    }

    lines.push(clampToWidth(`  From: ${sanitizeSingleLine(formatDest(this.data.from))}`, width));
    lines.push(clampToWidth(`  To:   ${sanitizeSingleLine(formatDest(this.data.to))}`, width));
    lines.push(
      clampToWidth(
        `  Shared memory: ${this.data.memoryEnabled ? 'on' : 'off'} · Skills: ${this.data.skillsEnabled ? 'on' : 'off'} · Messages: ${this.data.messageCount}`,
        width,
      ),
    );
    lines.push(
      clampToWidth(
        t.fg.muted('  Starting a new chat copies no previous history or draft.'),
        width,
      ),
    );
    lines.push('');
    lines.push(
      clampToWidth(
        t.fg.ink('  [1 / n] Start a new chat   [2 / s] Share this history and switch   [3 / esc] Cancel'),
        width,
      ),
    );

    return lines;
  }
}
