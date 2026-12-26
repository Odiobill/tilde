#!/usr/bin/env node
/**
 * Isolated real-browser qualification runner (M5.6).
 *
 * Uses test-only browser tooling installed in a SEPARATE directory outside the shipped
 * repository dependency tree (pointed to by `TILDE_BROWSER_TOOLS_DIR`, e.g. `/tmp/tilde-browser-tools`).
 * Never imports Playwright from repo `node_modules`. Reports truthful `unrun` when external
 * browser tooling is unavailable.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connectDaemon, resolveRuntimePaths } from '../packages/protocol/dist/index.js';
import { createAuthManager, createConfigStore, createTildeEngine } from '../packages/core/dist/index.js';
import { createMemoryStore } from '../packages/linux/dist/index.js';
import { createDaemonServer } from '../apps/daemon/dist/index.js';
import { createWebBridgeServer } from '../apps/web/dist/server/index.js';
import { assertDisposableFixtureRoot, redactEvidence } from './qualify.mjs';
import { buildFixtureEnv } from './upgrade-fixture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readVersion() {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return String(pkg.version ?? '0.0.0');
}

async function loadExternalPlaywright(toolsDir) {
  if (!toolsDir) return undefined;
  const candidate = path.join(toolsDir, 'node_modules', 'playwright', 'index.mjs');
  const candidateCjs = path.join(toolsDir, 'node_modules', 'playwright', 'index.js');
  for (const file of [candidate, candidateCjs]) {
    try {
      await fs.access(file);
      return await import(pathToFileURL(file).href);
    } catch {
      // Try next entry point.
    }
  }
  return undefined;
}

async function startDisposableDaemon(paths, env) {
  const config = createConfigStore(paths);
  const provider = 'browser-fixture';
  const model = 'local';
  await config.update({
    defaultProvider: provider, defaultModel: model,
    customProviders: [{
      id: provider, name: 'Browser fixture', baseUrl: 'http://127.0.0.1:1/v1',
      keyless: true, models: [model],
    }],
  });
  const auth = createAuthManager({ paths, config, env });
  const memory = createMemoryStore(paths.memoryPath);
  const models = createModels();
  models.setProvider(fauxProvider({ provider, models: [{ id: model, name: 'Local' }] }).provider);
  const engine = await createTildeEngine({
    paths, config, auth, memory, modelsFactory: async () => models,
    profile: {
      hostname: 'fixture', distro: { id: 'linux', name: 'Linux', version: '1', prettyName: 'Linux' },
      kernel: 'linux', arch: process.arch, initSystem: 'container', packageManagers: [],
      session: { sessionType: 'headless', desktop: '' }, shell: '/bin/sh',
      cpuModel: 'test', memoryGb: 1, collectedAt: new Date().toISOString(),
    },
  });
  const server = createDaemonServer({ paths, engine, config, auth, memory });
  const close = async () => {
    await server.stop();
    await engine.close();
  };
  try {
    await engine.start();
    await server.start();
    return { close };
  } catch (err) {
    await close();
    throw err;
  }
}

async function checkHistoryLayout(page) {
  const toggle = page.locator('.topbar-rail-toggle');
  const rail = page.locator('.rail');
  const backdrop = page.locator('.rail-backdrop');
  const bounds = () => page.evaluate(() => {
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
    return {
      workspace: rect('.workspace'), bar: rect('.topbar'),
      rail: rect('.rail'), main: rect('.workspace-main'),
    };
  });

  for (const width of [1898, 900]) {
    await page.setViewportSize({ width, height: 936 });
    await toggle.click();
    await rail.waitFor({ state: 'visible' });
    const { workspace, bar, rail: panel, main } = await bounds();
    assert.equal(bar.width, workspace.width, 'Toolbar must span the workspace');
    assert.equal(panel.left, workspace.left);
    assert.equal(panel.top, bar.bottom);
    assert.equal(panel.top, main.top);
    assert.equal(panel.bottom, main.bottom);
    assert.equal(panel.right, main.left, 'History and chat must occupy adjacent columns');
    assert.equal(main.right, workspace.right);
    assert.equal(await backdrop.isVisible(), false);

    await page.locator('.rail-close').click();
    await rail.waitFor({ state: 'hidden' });
    const closed = await bounds();
    assert.equal(closed.main.width, closed.workspace.width);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await toggle.click();
  await backdrop.waitFor({ state: 'visible' });
  const mobile = await bounds();
  assert.equal(mobile.rail.top, mobile.bar.bottom);
  assert.equal(mobile.main.width, mobile.workspace.width);
  assert.ok(mobile.rail.width > 0 && mobile.rail.width < mobile.workspace.width);
  await page.mouse.click(mobile.rail.right + 10, mobile.rail.top + 10);
  await rail.waitFor({ state: 'hidden' });
}

async function checkWorkspace(page, bridge, peer, connection) {
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const { id } = await peer.call('conversations.create', { title: 'Qualification chat' });
  assert.ok(id, 'The daemon must create a durable chat');
  const { revision: contextRevision } = await peer.call('context.get', { conversationId: id });
  const initial = await peer.call('drafts.get', { conversationId: id });
  const save = (expectedRevision, text) => peer.call('drafts.save', {
    conversationId: id, contextRevision, expectedRevision, text,
  });
  const draft = await save(initial.revision, 'Shared starting draft');
  const url = new URL(bridge.url);
  url.searchParams.set('conversation', id);
  await page.goto(url.href, { waitUntil: 'networkidle' });
  const composer = page.locator('.composer-input');
  await composer.waitFor({ state: 'visible' });
  const waitDraft = (text) => page.waitForFunction(
    (expected) => document.querySelector('.composer-input')?.value === expected, text,
  );
  await waitDraft(draft.text);
  const viewport = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight, contentWidth: document.documentElement.scrollWidth,
  }));
  assert.deepEqual(viewport, { width: 390, height: 844, contentWidth: 390 });

  await checkHistoryLayout(page);
  assert.equal(await composer.inputValue(), draft.text);

  const palettes = [];
  for (const [scheme, background, ink] of [
    ['dark', 'rgb(25, 23, 21)', 'rgb(239, 233, 225)'],
    ['light', 'rgb(248, 245, 239)', 'rgb(34, 31, 28)'],
  ]) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.waitForFunction(({ background, ink }) => {
      const style = getComputedStyle(document.body);
      return style.backgroundColor === background && style.color === ink;
    }, { background, ink });
    palettes.push(scheme);
  }
  const transition = () => page.locator('.composer').evaluate((node) =>
    Number.parseFloat(getComputedStyle(node).transitionDuration));
  const reducedSeconds = await transition();
  assert.ok(reducedSeconds < 0.001, 'Reduced motion must suppress composer transitions');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  const normalSeconds = await transition();
  assert.ok(normalSeconds > reducedSeconds, 'Normal motion must restore transitions');

  const open = page.getByRole('button', { name: 'Open settings' });
  await open.focus();
  await page.keyboard.press('Enter');
  await page.locator('.settings-header button:focus').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.topbar-settings-toggle:focus').waitFor();

  // Drop the real daemon socket while the second client is still able to edit.
  const priorConnections = connection.count;
  connection.drop();
  try {
    await page.locator('.connection-banner').waitFor();
    await composer.fill('My offline draft');
    await save(draft.revision, 'Remote edit');
  } finally {
    connection.resume();
  }
  await page.locator('.connection-banner').waitFor({ state: 'hidden' });
  const conflict = page.getByRole('alert', { name: 'Draft conflict' });
  await conflict.waitFor();
  assert.ok(connection.count > priorConnections, 'No new daemon connection');
  assert.deepEqual(await conflict.locator('.draft-conflict-text').allTextContents(), [
    'My offline draft', 'Remote edit',
  ]);
  assert.equal((await peer.call('drafts.get', { conversationId: id })).draft.text, 'Remote edit');
  await conflict.getByRole('button', { name: 'Use saved' }).click();
  await waitDraft('Remote edit');
  await conflict.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  return {
    viewport, historyLayoutVerified: true, palettes, reducedSeconds, normalSeconds,
    focusRestored: true, reconnects: connection.count - priorConnections, draftConflictResolved: true,
  };
}

export async function runBrowserQualification(options) {
  const fixtureRoot = await assertDisposableFixtureRoot(options?.fixtureRoot);
  const version = await readVersion();
  const platform = `${process.platform}-${process.arch}-node-${process.versions.node}`;
  const toolsDir = options?.toolsDir ?? process.env.TILDE_BROWSER_TOOLS_DIR ?? '';
  const pw = await loadExternalPlaywright(toolsDir);

  const scenarios = [
    {
      id: 'browser-chromium-themes-a11y',
      browser: 'chromium',
      label: 'Chromium dark/light themes, keyboard focus, reduced motion, narrow portrait, reconnect and draft conflict',
    },
    {
      id: 'browser-webkit-themes-a11y',
      browser: 'webkit',
      label: 'WebKit dark/light themes, keyboard focus, reduced motion, narrow portrait, reconnect and draft conflict',
    },
  ];

  if (!pw) {
    const results = scenarios.map((s) => ({
      id: s.id,
      scenario: s.label,
      platform,
      version,
      evidence: { externalToolsDirConfigured: Boolean(toolsDir) },
      outcome: 'unrun',
      reason: 'External test-only Playwright tooling is not installed outside shipped dependencies',
    }));
    return redactEvidence({
      generatedAt: new Date().toISOString(),
      platform,
      version,
      summary: { pass: 0, fail: 0, unrun: results.length, total: results.length },
      results,
    });
  }

  const runRoot = await fs.mkdtemp(path.join(fixtureRoot, 'browser-'));
  const env = buildFixtureEnv(runRoot);
  const paths = resolveRuntimePaths(env);
  const daemon = await startDisposableDaemon(paths, env);
  const peer = await connectDaemon(paths.socketPath);
  const clients = new Set();
  let disconnected = false;
  const connection = {
    count: 0,
    drop() {
      disconnected = true;
      for (const client of clients) client.close();
    },
    resume() { disconnected = false; },
  };
  const bridge = createWebBridgeServer({
    paths, port: 0, notifications: false,
    connectDaemonFn: async (socketPath) => {
      if (disconnected) throw new Error('Simulated daemon outage');
      const client = await connectDaemon(socketPath);
      connection.count++;
      clients.add(client);
      client.onClose(() => clients.delete(client));
      return client;
    },
  });
  const results = [];

  try {
    await bridge.start();
    for (const s of scenarios) {
      const browserType = pw[s.browser];
      if (!browserType) {
        results.push({
          id: s.id,
          scenario: s.label,
          platform,
          version,
          evidence: {},
          outcome: 'unrun',
          reason: `Browser engine ${s.browser} unavailable in external tooling`,
        });
        continue;
      }
      let browser;
      try {
        browser = await browserType.launch({ headless: true });
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          colorScheme: 'dark',
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();
        const evidence = await checkWorkspace(page, bridge, peer, connection);
        await context.close();
        results.push({
          id: s.id,
          scenario: s.label,
          platform,
          version,
          evidence,
          outcome: 'pass',
          reason: 'Verified colors, motion, portrait width, mobile and desktop history layouts, keyboard focus restoration and conflicting drafts after reconnect',
        });
      } catch (err) {
        results.push({
          id: s.id,
          scenario: s.label,
          platform,
          version,
          evidence: { error: err instanceof Error ? err.message : String(err) },
          outcome: 'fail',
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        await browser?.close().catch(() => undefined);
      }
    }
  } finally {
    peer.close();
    await bridge.stop().catch(() => undefined);
    await daemon.close().catch(() => undefined);
  }

  const summary = {
    pass: results.filter((r) => r.outcome === 'pass').length,
    fail: results.filter((r) => r.outcome === 'fail').length,
    unrun: results.filter((r) => r.outcome === 'unrun').length,
    total: results.length,
  };
  return redactEvidence({
    generatedAt: new Date().toISOString(),
    platform,
    version,
    summary,
    results,
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    let fixtureRoot = '';
    for (let i = 2; i < process.argv.length; i += 1) {
      if (process.argv[i] === '--fixture') {
        fixtureRoot = process.argv[++i] ?? '';
      }
    }
    const report = await runBrowserQualification({ fixtureRoot });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.summary.fail > 0) {
      process.exitCode = 1;
    }
  })().catch((err) => {
    process.stderr.write(`qualify-browser.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
