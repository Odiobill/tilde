import { Editor, Key, matchesKey, type Component, type TuiMainScreen } from '@earendil-works/pi-tui';
import { literalReviewText, type SkillReview } from '../skill-review.js';
import { clampToWidth, sanitizeSingleLine, wrapAndClamp, type TuiTheme } from './theme.js';

export class SkillReviewOverlay implements Component {
  private editor?: Editor;
  private offset = 0;
  private pageSize = 1;
  private lastOffset = 0;
  private atEnd = false;
  private busy = false;
  private notice = '';

  constructor(
    private readonly review: SkillReview,
    private readonly tui: TuiMainScreen,
    private readonly theme: TuiTheme,
    private readonly height: () => number,
    private readonly close: (message: string, saved?: boolean) => void,
  ) {}

  invalidate(): void {
    this.editor?.invalidate();
  }

  private async perform(action: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.atEnd = false;
    this.notice = '';
    this.tui.requestRender();
    try {
      await action();
      this.offset = 0;
    } catch (error) {
      this.notice = sanitizeSingleLine(error instanceof Error ? error.message : String(error));
    } finally {
      this.busy = false;
      this.tui.requestRender();
    }
  }

  handleInput(data: string): void {
    if (this.busy) return;
    if (this.editor) {
      if (matchesKey(data, Key.escape)) {
        this.editor = undefined;
      } else if (matchesKey(data, Key.enter)) {
        const text = this.editor.getExpandedText();
        this.editor = undefined;
        void this.perform(() => this.review.edit(text));
      } else {
        this.editor.handleInput(data);
      }
      return;
    }
    if (matchesKey(data, Key.escape) || data === 'q') {
      this.close('Discarded skill draft.');
    } else if (data === 'e') {
      // A private editor avoids sharing the proposed procedure as a chat draft.
      this.editor = new Editor(this.tui, this.theme.editor);
      this.editor.focused = true;
      this.editor.setText(literalReviewText(this.review.text));
    } else if (data === 'v') {
      void this.perform(() => this.review.edit(this.review.text));
    } else if (matchesKey(data, Key.down) || data === 'j' || data === ' ') {
      this.offset = Math.min(this.lastOffset, this.offset + (data === ' ' ? this.pageSize : 1));
    } else if (matchesKey(data, Key.up) || data === 'k') {
      this.offset = Math.max(0, this.offset - 1);
    } else if (this.atEnd && data === 'g' && this.review.canGenerate) {
      void this.perform(() => this.review.generate());
    } else if (this.atEnd && (data === 's' || data === 'y') && this.review.preview.valid) {
      void this.perform(async () => {
        const saved = await this.review.save(data === 'y');
        this.close(`Saved skill "${saved.name}" (${saved.state}).`, true);
      });
    }
  }

  render(width: number): string[] {
    const hint = (text: string) => this.theme.fg.muted(clampToWidth(text, width));
    if (this.editor) return [
      hint('Edit SKILL.md · Enter validate · Shift+Enter newline · Esc cancel edit'),
      ...this.editor.render(width),
    ];
    const lines = this.review.render().split('\n').flatMap((line) => wrapAndClamp(line, width));
    const actions = [
      ...(this.review.canGenerate ? ['g generate (1 request)'] : []),
      ...(this.review.preview.valid ? ['s save disabled', 'y save & enable'] : []),
    ].join(' · ');
    const footer = [
      ...(this.notice ? [this.theme.fg.accent(clampToWidth(this.notice, width))] : []),
      hint('j/k scroll · Space page · e edit · v validate · Esc discard'),
      hint(this.busy ? 'Working…' : actions),
    ];
    this.pageSize = Math.max(1, this.height() - footer.length - 1);
    this.lastOffset = Math.max(0, lines.length - this.pageSize);
    this.offset = Math.min(this.offset, this.lastOffset);
    this.atEnd = !this.busy && this.offset === this.lastOffset;
    if (!this.busy && !this.atEnd) footer[footer.length - 1] = hint('Read to the end to generate or save.');
    return [
      this.theme.bold(clampToWidth(`Review skill · ${this.offset + 1}–${Math.min(this.offset + this.pageSize, lines.length)} of ${lines.length}`, width)),
      ...lines.slice(this.offset, this.offset + this.pageSize),
      ...footer,
    ];
  }
}
