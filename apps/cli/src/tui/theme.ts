import {
  foregroundAnsi,
  parseColor,
  replaceControlCharacters,
  stripTerminalSequences,
  styleText,
  styleTextWithAnsi,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
  type TerminalColorMode,
} from '@earendil-works/pi-tui';
import { PALETTES, type ThemeName } from '../format.js';

export interface TuiTheme {
  name: ThemeName;
  fg: {
    ink: (s: string) => string;
    muted: (s: string) => string;
    accent: (s: string) => string;
    sage: (s: string) => string;
  };
  bold(s: string): string;
  italic(s: string): string;
  markdown: MarkdownTheme;
  editor: EditorTheme;
  selectList: SelectListTheme;
}

const identity = (s: string): string => s;

export function createTuiTheme(
  name: ThemeName,
  colorMode: TerminalColorMode | 'none',
): TuiTheme {
  if (colorMode === 'none') {
    const selectList: SelectListTheme = {
      selectedPrefix: identity,
      selectedText: identity,
      description: identity,
      scrollInfo: identity,
      noMatch: identity,
    };
    const markdown: MarkdownTheme = {
      heading: identity,
      link: identity,
      linkUrl: identity,
      code: identity,
      codeBlock: identity,
      codeBlockBorder: identity,
      quote: identity,
      quoteBorder: identity,
      hr: identity,
      listBullet: identity,
      bold: identity,
      italic: identity,
      strikethrough: identity,
      underline: identity,
    };
    const editor: EditorTheme = {
      borderColor: identity,
      selectList,
    };
    return {
      name,
      fg: {
        ink: identity,
        muted: identity,
        accent: identity,
        sage: identity,
      },
      bold: identity,
      italic: identity,
      markdown,
      editor,
      selectList,
    };
  }

  const palette = PALETTES[name];
  const inkAnsi = foregroundAnsi(parseColor(palette.ink), colorMode);
  const mutedAnsi = foregroundAnsi(parseColor(palette.muted), colorMode);
  const accentAnsi = foregroundAnsi(parseColor(palette.accent), colorMode);
  const sageAnsi = foregroundAnsi(parseColor(palette.sage), colorMode);

  const wrapFg = (fgAnsi: string) => (s: string): string =>
    s.length === 0 ? s : styleTextWithAnsi(s, fgAnsi, undefined, {});
  const ink = wrapFg(inkAnsi);
  const muted = wrapFg(mutedAnsi);
  const accent = wrapFg(accentAnsi);
  const sage = wrapFg(sageAnsi);
  const boldInk = (s: string): string =>
    s.length === 0 ? s : styleTextWithAnsi(s, inkAnsi, undefined, { bold: true });
  const bold = (s: string): string =>
    s.length === 0 ? s : styleText(s, { bold: true }, colorMode);
  const italic = (s: string): string =>
    s.length === 0 ? s : styleText(s, { italic: true }, colorMode);
  const strikethrough = (s: string): string =>
    s.length === 0 ? s : styleText(s, { strikethrough: true }, colorMode);
  const underline = (s: string): string =>
    s.length === 0 ? s : styleText(s, { underline: true }, colorMode);

  const selectList: SelectListTheme = {
    selectedPrefix: accent,
    selectedText: boldInk,
    description: muted,
    scrollInfo: muted,
    noMatch: muted,
  };

  const markdown: MarkdownTheme = {
    heading: boldInk,
    link: accent,
    linkUrl: muted,
    code: accent,
    codeBlock: ink,
    codeBlockBorder: muted,
    quote: muted,
    quoteBorder: muted,
    hr: muted,
    listBullet: muted,
    bold: boldInk,
    italic,
    strikethrough,
    underline,
  };

  const editor: EditorTheme = {
    borderColor: muted,
    selectList,
  };

  return {
    name,
    fg: {
      ink,
      muted,
      accent,
      sage,
    },
    bold,
    italic,
    markdown,
    editor,
    selectList,
  };
}

export function sanitizeSingleLine(text: string): string {
  const expanded = stripTerminalSequences(text)
    .replace(/\t/g, '    ')
    .replace(/\r\n|\r|\n/g, ' ');
  return replaceControlCharacters(expanded);
}

export function sanitizeMultiline(text: string): string[] {
  const normalized = text.replace(/\r\n|\r/g, '\n').replace(/\n$/, '');
  if (normalized.length === 0) {
    return [];
  }
  return normalized.split('\n').map((line) => {
    const expanded = stripTerminalSequences(line).replace(/\t/g, '    ');
    return replaceControlCharacters(expanded);
  });
}

export function clampToWidth(line: string, width: number, ellipsis = '…'): string {
  if (width <= 0) {
    return '';
  }
  if (visibleWidth(line) <= width) {
    return line;
  }
  return truncateToWidth(line, width, ellipsis);
}

export function wrapAndClamp(text: string, width: number): string[] {
  if (width <= 0) {
    return [''];
  }
  const wrapped = wrapTextWithAnsi(text, width);
  if (wrapped.length === 0) {
    return [''];
  }
  return wrapped.map((line) => clampToWidth(line, width));
}
