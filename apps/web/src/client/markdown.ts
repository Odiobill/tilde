import { el, isSafeHttpUrl } from './dom.js';

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const UL_ITEM_RE = /^ {0,3}[-*+][ \t]+(.*)$/;
const OL_ITEM_RE = /^ {0,3}\d+\.[ \t]+(.*)$/;

const MAX_LCS_CELLS = 20_000;

function isBlockStarter(line: string): boolean {
  return (
    line.trim().length === 0 ||
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UL_ITEM_RE.test(line) ||
    OL_ITEM_RE.test(line)
  );
}

function findMatchingLinkEnd(text: string, start: number): { label: string; url: string; end: number } | undefined {
  let depth = 0;
  let closeBracket = -1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') {
    return undefined;
  }

  let parenDepth = 0;
  let closeParen = -1;
  for (let i = closeBracket + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  if (closeParen === -1) {
    return undefined;
  }

  return {
    label: text.slice(start + 1, closeBracket),
    url: text.slice(closeBracket + 2, closeParen),
    end: closeParen + 1,
  };
}

function appendInline(doc: Document, parent: Node, text: string, allowLinks = true): void {
  let plain = '';
  const flushPlain = (): void => {
    if (plain.length > 0) {
      parent.appendChild(doc.createTextNode(plain));
      plain = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // Inline code span
    if (ch === '`') {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === '`') {
        tickEnd += 1;
      }
      const marker = text.slice(i, tickEnd);
      const closeIdx = text.indexOf(marker, tickEnd);
      if (closeIdx !== -1) {
        flushPlain();
        const codeText = text.slice(tickEnd, closeIdx);
        parent.appendChild(el(doc, 'code', { text: codeText }));
        i = closeIdx + marker.length;
        continue;
      }
      plain += marker;
      i = tickEnd;
      continue;
    }

    // Markdown link [label](url) strictly restricted to http: and https:
    if (allowLinks && ch === '[') {
      const link = findMatchingLinkEnd(text, i);
      if (link) {
        const safeHref = isSafeHttpUrl(link.url);
        if (safeHref !== undefined) {
          flushPlain();
          const anchor = el(doc, 'a', {
            attrs: {
              href: safeHref,
              target: '_blank',
              rel: 'noopener noreferrer',
            },
          });
          appendInline(doc, anchor, link.label, false);
          parent.appendChild(anchor);
          i = link.end;
          continue;
        }
        // Unsafe scheme (javascript:, data:, file:, etc.) renders verbatim as plain text.
        plain += text.slice(i, link.end);
        i = link.end;
        continue;
      }
    }

    // Strong (**text**)
    if (ch === '*' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('**', i + 2);
      if (closeIdx > i + 2) {
        flushPlain();
        const strong = el(doc, 'strong');
        appendInline(doc, strong, text.slice(i + 2, closeIdx), allowLinks);
        parent.appendChild(strong);
        i = closeIdx + 2;
        continue;
      }
    }

    // Emphasis (*text*)
    if (ch === '*' && text[i + 1] !== '*') {
      const closeIdx = text.indexOf('*', i + 1);
      if (closeIdx > i + 1) {
        flushPlain();
        const em = el(doc, 'em');
        appendInline(doc, em, text.slice(i + 1, closeIdx), allowLinks);
        parent.appendChild(em);
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
}

function headingTagForLevel(level: number): 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' {
  switch (level) {
    case 1:
      return 'h1';
    case 2:
      return 'h2';
    case 3:
      return 'h3';
    case 4:
      return 'h4';
    case 5:
      return 'h5';
    default:
      return 'h6';
  }
}

function appendBlocks(doc: Document, parent: Node, lines: readonly string[]): void {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1]!;
      const fenceChar = fenceChars[0]!;
      const fenceLen = fenceChars.length;
      const language = fenceMatch[2]!.trim().split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      i += 1;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      const wrapper = el(doc, 'div', { className: 'code-block' });
      if (language.length > 0) {
        wrapper.appendChild(el(doc, 'div', { className: 'code-lang', text: language }));
      }
      const pre = el(doc, 'pre');
      pre.appendChild(el(doc, 'code', { text: codeLines.join('\n') }));
      wrapper.appendChild(pre);
      parent.appendChild(wrapper);
      continue;
    }

    // Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const rawText = (headingMatch[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '');
      const heading = el(doc, headingTagForLevel(level));
      appendInline(doc, heading, rawText);
      parent.appendChild(heading);
      i += 1;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const match = BLOCKQUOTE_RE.exec(lines[i]!);
        if (!match) {
          break;
        }
        quoteLines.push(match[1]!);
        i += 1;
      }
      const blockquote = el(doc, 'blockquote');
      appendBlocks(doc, blockquote, quoteLines);
      parent.appendChild(blockquote);
      continue;
    }

    // Unordered list
    if (UL_ITEM_RE.test(line)) {
      const ul = el(doc, 'ul');
      while (i < lines.length) {
        const match = UL_ITEM_RE.exec(lines[i]!);
        if (!match) {
          break;
        }
        const li = el(doc, 'li');
        appendInline(doc, li, match[1]!);
        ul.appendChild(li);
        i += 1;
      }
      parent.appendChild(ul);
      continue;
    }

    // Ordered list
    if (OL_ITEM_RE.test(line)) {
      const ol = el(doc, 'ol');
      while (i < lines.length) {
        const match = OL_ITEM_RE.exec(lines[i]!);
        if (!match) {
          break;
        }
        const li = el(doc, 'li');
        appendInline(doc, li, match[1]!);
        ol.appendChild(li);
        i += 1;
      }
      parent.appendChild(ol);
      continue;
    }

    // Paragraph
    const paragraphLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines[i]!)) {
      paragraphLines.push(lines[i]!);
      i += 1;
    }
    const p = el(doc, 'p');
    appendInline(doc, p, paragraphLines.join(' '));
    parent.appendChild(p);
  }
}

/**
 * Renders untrusted Markdown into safe DOM nodes with strict `http:`/`https:` link allowlisting.
 */
export function renderMarkdown(doc: Document, source: string): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  const normalized = source.replace(/\r\n/g, '\n');
  appendBlocks(doc, fragment, normalized.split('\n'));
  return fragment;
}

type DiffEntry = { kind: 'context' | 'remove' | 'add'; line: string };

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return text.replace(/\r\n/g, '\n').split('\n');
}

function computeLineDiff(oldLines: readonly string[], newLines: readonly string[]): DiffEntry[] {
  const m = oldLines.length;
  const n = newLines.length;

  if (m * n > MAX_LCS_CELLS) {
    let prefix = 0;
    while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < m - prefix &&
      suffix < n - prefix &&
      oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
    ) {
      suffix += 1;
    }
    const entries: DiffEntry[] = [];
    for (let i = 0; i < prefix; i += 1) {
      entries.push({ kind: 'context', line: oldLines[i]! });
    }
    for (let i = prefix; i < m - suffix; i += 1) {
      entries.push({ kind: 'remove', line: oldLines[i]! });
    }
    for (let i = prefix; i < n - suffix; i += 1) {
      entries.push({ kind: 'add', line: newLines[i]! });
    }
    for (let i = m - suffix; i < m; i += 1) {
      entries.push({ kind: 'context', line: oldLines[i]! });
    }
    return entries;
  }

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      const idx = i * width + j;
      if (oldLines[i] === newLines[j]) {
        dp[idx] = dp[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * width + j]!;
        const right = dp[i * width + (j + 1)]!;
        dp[idx] = down >= right ? down : right;
      }
    }
  }

  const entries: DiffEntry[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      entries.push({ kind: 'context', line: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      entries.push({ kind: 'remove', line: oldLines[i]! });
      i += 1;
    } else {
      entries.push({ kind: 'add', line: newLines[j]! });
      j += 1;
    }
  }
  while (i < m) {
    entries.push({ kind: 'remove', line: oldLines[i]! });
    i += 1;
  }
  while (j < n) {
    entries.push({ kind: 'add', line: newLines[j]! });
    j += 1;
  }
  return entries;
}

/**
 * Renders a line-oriented unified diff block strictly via text nodes.
 */
export function renderUnifiedDiff(doc: Document, oldText: string, newText: string): HTMLElement {
  const container = el(doc, 'div', {
    className: 'diff-block',
    attrs: { role: 'region', 'aria-label': 'Diff' },
  });
  const pre = el(doc, 'pre', { className: 'diff-lines' });
  const entries = computeLineDiff(splitLines(oldText), splitLines(newText));

  for (const entry of entries) {
    const prefix = entry.kind === 'remove' ? '-' : entry.kind === 'add' ? '+' : ' ';
    const lineEl = el(doc, 'div', {
      className: `diff-line diff-${entry.kind}`,
      dataset: { kind: entry.kind },
      text: `${prefix}${entry.line}`,
    });
    pre.appendChild(lineEl);
  }

  container.appendChild(pre);
  return container;
}
