import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderMarkdown, renderUnifiedDiff } from '../client/markdown.js';
import { createFakeDocument, FakeElement } from './fake-dom.js';

function collectElements(root: { childNodes: unknown[] }, tagName: string): FakeElement[] {
  const results: FakeElement[] = [];
  const target = tagName.toUpperCase();
  const visit = (node: unknown): void => {
    if (node instanceof FakeElement && node.tagName === target) {
      results.push(node);
    }
    if (node && typeof node === 'object' && 'childNodes' in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        visit(child);
      }
    }
  };
  visit(root);
  return results;
}

describe('markdown renderer', () => {
  it('renders headings, lists, blockquotes, inline formatting, fenced code blocks, and https links using safe DOM nodes', () => {
    const doc = createFakeDocument();
    const source = [
      '# Title',
      '',
      'A paragraph with **bold**, *italic*, `inline()`, and [Docs](https://example.com/docs).',
      '',
      '- item one',
      '- item two',
      '',
      '1. first',
      '2. second',
      '',
      '> quoted line',
      '',
      '```bash',
      'systemctl --user status tilde-agentd',
      '```',
    ].join('\n');

    const fragment = renderMarkdown(doc.asDocument(), source);
    const root = doc.createElement('div');
    root.appendChild(fragment as unknown as FakeElement);

    assert.equal(collectElements(root, 'h1').length, 1);
    assert.equal(collectElements(root, 'h1')[0]!.textContent, 'Title');
    assert.equal(collectElements(root, 'strong')[0]!.textContent, 'bold');
    assert.equal(collectElements(root, 'em')[0]!.textContent, 'italic');
    assert.equal(collectElements(root, 'ul').length, 1);
    assert.equal(collectElements(root, 'ol').length, 1);
    assert.equal(collectElements(root, 'li').length, 4);
    assert.equal(collectElements(root, 'blockquote').length, 1);
    assert.match(collectElements(root, 'blockquote')[0]!.textContent, /quoted line/);

    const links = collectElements(root, 'a');
    assert.equal(links.length, 1);
    assert.equal(links[0]!.getAttribute('href'), 'https://example.com/docs');
    assert.equal(links[0]!.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(links[0]!.textContent, 'Docs');

    const codes = collectElements(root, 'code');
    assert.ok(codes.some((el) => el.textContent === 'inline()'));
    const pre = collectElements(root, 'pre');
    assert.equal(pre.length, 1);
    assert.equal(pre[0]!.textContent, 'systemctl --user status tilde-agentd');
    assert.match(root.textContent, /bash/);
  });

  it('neutralizes <script>, <img onerror=...>, javascript: links, and data: links as plain text without touching innerHTML', () => {
    const doc = createFakeDocument();
    const source = [
      '<script>alert(1)</script>',
      '',
      '<img onerror=alert(1) src=x>',
      '',
      'Bad [js](javascript:alert(1)), [data](data:text/html,<script>alert(1)</script>), and [file](file:///etc/passwd).',
      '',
      'Good [http](http://127.0.0.1:4173/).',
    ].join('\n');

    const fragment = renderMarkdown(doc.asDocument(), source);
    const root = doc.createElement('div');
    root.appendChild(fragment as unknown as FakeElement);

    assert.equal(collectElements(root, 'script').length, 0);
    assert.equal(collectElements(root, 'img').length, 0);
    assert.match(root.textContent, /<script>alert\(1\)<\/script>/);
    assert.match(root.textContent, /<img onerror=alert\(1\) src=x>/);

    const links = collectElements(root, 'a');
    assert.equal(links.length, 1);
    assert.equal(links[0]!.getAttribute('href'), 'http://127.0.0.1:4173/');
    assert.match(root.textContent, /javascript:alert\(1\)/);
    assert.match(root.textContent, /data:text\/html/);
    assert.match(root.textContent, /file:\/\/\/etc\/passwd/);
  });

  it('renderUnifiedDiff marks removed and added lines safely with textContent', () => {
    const doc = createFakeDocument();
    const diff = renderUnifiedDiff(
      doc.asDocument(),
      'line1\n<script>bad()</script>\nline3',
      'line1\nline2-updated\nline3',
    ) as unknown as FakeElement;

    assert.equal(collectElements(diff, 'script').length, 0);
    const text = diff.textContent;
    assert.match(text, /-.*<script>bad\(\)<\/script>/);
    assert.match(text, /\+.*line2-updated/);
    assert.match(text, /line1/);
    assert.match(text, /line3/);

    const removed = diff.querySelectorAll('.diff-remove');
    const added = diff.querySelectorAll('.diff-add');
    assert.equal(removed.length, 1);
    assert.equal(added.length, 1);
  });

  it('fake-dom throws if any code attempts to set innerHTML', () => {
    const doc = createFakeDocument();
    const el = doc.createElement('div');
    assert.throws(() => {
      el.innerHTML = '<b>unsafe</b>';
    }, /innerHTML/);
  });
});
