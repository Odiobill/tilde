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

test('guide shows accepted web commands and proxy safeguards', async () => {
  const { parseCli } = await import('../apps/cli/dist/args.js');
  const html = await fs.readFile(new URL('guide.html', base), 'utf8');
  for (const command of [
    'web --port 8787 --public-url https://tilde.example.com',
    'web --bind 192.168.1.50 --port 8787 --allow-insecure-http',
    'web setup-code', 'web reset-password', 'web status', 'web stop', 'web --local',
    'web enable', 'web disable', 'web --foreground',
  ]) {
    assert.ok(html.includes('tilde ' + command), command);
    assert.equal(parseCli(command.split(' ')).kind, 'web');
  }
  for (const directive of ['Host $http_host', 'Origin $http_origin', 'Upgrade $http_upgrade',
    '/api/internal/', 'proxy_cache off', 'access_log off']) assert.ok(html.includes(directive), directive);
});

test('both direct HTTP guides warn about services sharing the cookie address', async () => {
  for (const file of ['guide.html', '../../SECURITY.md']) {
    const text = await fs.readFile(new URL(file, base), 'utf8');
    assert.match(text, /direct HTTP.*dedicated (?:IP |IPv4 )?address/i, file);
    assert.match(text, /other ports.*may receive Tilde .*cookies/i, file);
  }
});

test('mobile tour links the two high-resolution phone views to setup instructions', async () => {
  const page = await fs.readFile(new URL('index.html', base), 'utf8');
  assert.match(page, /href="guide\.html#self-hosting"/);
  for (const name of ['mobile-chat', 'mobile-plan']) {
    const file = 'assets/' + name + '.png';
    assert.ok(page.includes('href="' + file + '"'));
    assert.ok(page.includes('src="' + file + '"'));
    const bytes = await fs.readFile(new URL(file, base));
    assert.equal(bytes.readUInt32BE(16), 780);
    assert.equal(bytes.readUInt32BE(20), 1688);
  }
});

test('stable installation instructions and release links match the published stable label', async () => {
  const indexHtml = await fs.readFile(new URL('index.html', base), 'utf8');
  const stableMatch = indexHtml.match(/Tilde (\d+\.\d+\.\d+) <span>Stable release<\/span>/);
  assert.ok(stableMatch, 'index.html must declare the published stable release version');
  const stableVersion = stableMatch[1];

  for (const name of ['index.html', 'guide.html', '../../README.md', '../releases/' + stableVersion + '.md']) {
    const text = await fs.readFile(new URL(name, base), 'utf8');
    assert.ok(text.includes('git clone -b v' + stableVersion + ' https://github.com/Odiobill/tilde.git'), name);
    if (name === 'index.html') {
      assert.ok(text.includes('Tilde ' + stableVersion + ' <span>Stable release</span>'));
      assert.ok(text.includes('releases/tag/v' + stableVersion + '"'));
      assert.doesNotMatch(text, /\b(candidate|unpublished)\b|· Preview/i);
    }
  }
});

test('the 0.3 workspace guide uses supported commands and links to the upgrade drill', async () => {
  const { parseCli } = await import('../apps/cli/dist/args.js');
  const html = await fs.readFile(new URL('guide.html', base), 'utf8');
  for (const command of [
    'skills list', 'skills validate backup-check', 'skills enable backup-check',
    'schedule create --mount / --backup-bytes 12000000000 --time 18:00 --daily',
    'schedule list', 'export 1 --format markdown', 'memory history',
  ]) {
    assert.ok(html.includes('tilde ' + command), command);
    assert.equal(parseCli(command.split(' ')).kind, command.split(' ')[0]);
  }
  assert.ok(html.includes('releases/0.3.0.md#upgrade-from-02x'));
});

test('candidate package metadata aligns across root, workspaces, lockfile, and candidate notes', async () => {
  const rootPkg = JSON.parse(await fs.readFile(new URL('../../package.json', base), 'utf8'));
  const candidateVersion = rootPkg.version;
  assert.match(candidateVersion, /^\d+\.\d+\.\d+/);

  for (const rel of [
    '../../packages/protocol/package.json',
    '../../packages/linux/package.json',
    '../../packages/core/package.json',
    '../../apps/daemon/package.json',
    '../../apps/cli/package.json',
    '../../apps/web/package.json',
  ]) {
    const pkg = JSON.parse(await fs.readFile(new URL(rel, base), 'utf8'));
    assert.equal(pkg.version, candidateVersion, `${rel} version must match root package.json`);
  }

  const lock = JSON.parse(await fs.readFile(new URL('../../package-lock.json', base), 'utf8'));
  assert.equal(lock.version, candidateVersion);
  assert.equal(lock.packages[''].version, candidateVersion);
  for (const ws of ['packages/protocol', 'packages/linux', 'packages/core', 'apps/daemon', 'apps/cli', 'apps/web']) {
    assert.equal(lock.packages[ws].version, candidateVersion, `lockfile ${ws} version must match`);
  }

  const notes = await fs.readFile(new URL(`../releases/${candidateVersion}.md`, base), 'utf8');
  assert.ok(notes.includes(candidateVersion));
});
