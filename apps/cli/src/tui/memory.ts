import { Key, matchesKey, type Component } from '@earendil-works/pi-tui';
import type {
  ContextView,
  MachineProfile,
  MemoryGetResult,
  MemoryRevisionMeta,
} from '@tilde/protocol';
import { clampToWidth, sanitizeSingleLine, type TuiTheme } from './theme.js';

export interface MemoryOverlayCallbacks {
  onToggleMemory?(enabled: boolean): void;
  onUndo(targetRevision: string, expectedRevision: string): void;
  onClearCurrent(expectedRevision: string): void;
  onRefreshProfile(): void;
  onClose(): void;
}

export interface MemoryOverlayData {
  memory: MemoryGetResult;
  revisions: MemoryRevisionMeta[];
  context?: ContextView;
  profile?: MachineProfile;
}

export const MEMORY_OFF_EXPLANATION =
  'Shared memory off omits memory.md and memory tools for future turns. It does not retract earlier messages or sandbox ordinary user-level tools; start a new chat for separate context.';

export const MEMORY_HISTORY_EXPLANATION =
  'Up to 20 revisions or 2 MiB of history are kept. Clearing current notes keeps history for undo; existing backups may still contain older notes.';

/**
 * Interactive TUI overlay for reviewing living memory (`memory.md`), dated profile conflicts,
 * per-conversation shared-memory policy, revision history, clear, and undo.
 */
export class MemoryOverlay implements Component {
  private readonly data: MemoryOverlayData;
  private readonly theme: TuiTheme;
  private readonly callbacks: MemoryOverlayCallbacks;
  private selectedIndex = 0;

  constructor(
    data: MemoryOverlayData,
    theme: TuiTheme,
    callbacks: MemoryOverlayCallbacks,
  ) {
    this.data = data;
    this.theme = theme;
    this.callbacks = callbacks;
  }

  invalidate(): void {
    // Stateless render from current data.
  }

  handleInput(input: string): void {
    if (matchesKey(input, Key.escape) || input === 'q') {
      this.callbacks.onClose();
      return;
    }
    const revisions = this.data.revisions;
    if (matchesKey(input, Key.up) || input === 'k') {
      if (revisions.length > 0) {
        this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      }
      return;
    }
    if (matchesKey(input, Key.down) || input === 'j') {
      if (revisions.length > 0) {
        this.selectedIndex = Math.min(revisions.length - 1, this.selectedIndex + 1);
      }
      return;
    }
    if (input === 'm' && this.data.context && this.callbacks.onToggleMemory) {
      this.callbacks.onToggleMemory(!this.data.context.memory);
      return;
    }
    if (input === 'u' && revisions.length > 0) {
      const selected = revisions[this.selectedIndex];
      if (selected && !selected.isCurrent && this.data.memory.revision) {
        this.callbacks.onUndo(selected.revision, this.data.memory.revision);
      }
      return;
    }
    if (input === 'c' && this.data.memory.revision) {
      this.callbacks.onClearCurrent(this.data.memory.revision);
      return;
    }
    if (input === 'r') {
      this.callbacks.onRefreshProfile();
    }
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const t = this.theme;
    const lines: string[] = [];
    const revLabel = this.data.memory.revision ?? 'unversioned';
    const bytes = this.data.memory.byteLength ?? Buffer.byteLength(this.data.memory.content, 'utf8');

    lines.push(
      clampToWidth(
        `${t.bold(t.fg.ink('Living memory & context'))}  ${t.fg.muted(`rev ${revLabel} · ${bytes} B`)}`,
        width,
      ),
    );
    lines.push(
      clampToWidth(
        t.fg.muted(
          'Keys: j/k select revision · u undo to selected · c clear current · m toggle chat memory · r refresh profile · esc close',
        ),
        width,
      ),
    );

    if (this.data.context) {
      const stateText = this.data.context.memory
        ? t.fg.sage('On for this chat')
        : t.fg.accent('Off for this chat');
      lines.push(clampToWidth(`Shared memory: ${stateText}`, width));
      lines.push(clampToWidth(t.fg.muted(MEMORY_OFF_EXPLANATION), width));
    }

    if (this.data.profile) {
      const p = this.data.profile;
      lines.push(
        clampToWidth(
          `Profile: ${sanitizeSingleLine(p.distro.prettyName)} · ${p.session.sessionType} · collected ${p.collectedAt}`,
          width,
        ),
      );
    }

    const conflicts = this.data.memory.profileConflicts ?? [];
    if (conflicts.length > 0) {
      lines.push(clampToWidth(t.fg.accent('Profile conflicts (review manually):'), width));
      for (const c of conflicts.slice(0, 3)) {
        lines.push(
          clampToWidth(
            `  ! ${c.field}: note "${sanitizeSingleLine(c.noteExcerpt)}" (${c.noteObservedAt ?? 'undated'}) vs profile "${sanitizeSingleLine(c.profileValue)}" (${c.profileCollectedAt})`,
            width,
          ),
        );
      }
    }

    lines.push('');
    lines.push(clampToWidth(t.bold(t.fg.ink('Current notes (memory.md)')), width));
    const noteLines = this.data.memory.content.trim().length > 0
      ? this.data.memory.content.split(/\r?\n/).slice(0, 6)
      : ['(empty)'];
    for (const line of noteLines) {
      lines.push(clampToWidth(`  ${sanitizeSingleLine(line)}`, width));
    }

    lines.push('');
    lines.push(clampToWidth(t.bold(t.fg.ink('Revision history')), width));
    lines.push(clampToWidth(t.fg.muted(MEMORY_HISTORY_EXPLANATION), width));
    if (this.data.revisions.length === 0) {
      lines.push(clampToWidth(t.fg.muted('  (no retained revisions)'), width));
    } else {
      const windowSize = 8;
      const total = this.data.revisions.length;
      const start = Math.max(
        0,
        Math.min(this.selectedIndex - windowSize + 1, total - windowSize),
      );
      const end = Math.min(total, start + windowSize);
      for (let i = start; i < end; i++) {
        const rev = this.data.revisions[i]!;
        const cursor = i === this.selectedIndex ? t.fg.accent('▸') : ' ';
        const currentTag = rev.isCurrent ? ' [current]' : '';
        lines.push(
          clampToWidth(
            `${cursor} ${rev.revision} · ${rev.origin} · ${rev.observedAt} (${rev.byteLength} B)${currentTag}`,
            width,
          ),
        );
      }
      if (total > windowSize) {
        lines.push(
          clampToWidth(t.fg.muted(`  Showing ${start + 1}–${end} of ${total} revisions`), width),
        );
      }
    }

    return lines;
  }
}
