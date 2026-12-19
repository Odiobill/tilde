import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';

const base = new URL('../docs/site/', import.meta.url);

test('the site and guide resolve local files and anchors under the GitHub Pages project path', async () => {
  for (const name of ['index.html', 'guide.html']) {
    const page = new URL(name, base);
    const html = await fs.readFile(page, 'utf8');
    for (const [, ref] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      if (ref.startsWith('https://')) continue;
      const target = new URL(ref, page);
      if (target.pathname.endsWith('/')) target.pathname += 'index.html';
      assert.ok(target.href.startsWith(base.href), name + ' links outside docs/site to ' + ref);
      assert.ok((await fs.stat(target)).isFile(), ref);
      if (target.hash) {
        const document = await fs.readFile(target, 'utf8');
        assert.ok(document.includes('id="' + target.hash.slice(1) + '"'), 'Missing anchor ' + ref);
      }
    }
  }
});
