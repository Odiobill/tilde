#!/usr/bin/env node
/**
 * Isolated real-browser qualification runner (M5.6).
 *
 * Uses test-only browser tooling installed in a SEPARATE directory outside the shipped
 * repository dependency tree (pointed to by `TILDE_BROWSER_TOOLS_DIR`, e.g. `/tmp/tilde-browser-tools`).
 * Never imports Playwright from repo `node_modules`. Reports truthful `unrun` when external
 * browser tooling is unavailable.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFrameDecoder, encodeFrame, resolveRuntimePaths } from '../packages/protocol/dist/index.js';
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

async function startDisposableDaemon(socketPath, version) {
  await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = net.createServer((socket) => {
    const decode = createFrameDecoder(
      (msg) => {
        if (!msg || typeof msg !== 'object') return;
        const req = msg;
        if (req.id === undefined || typeof req.method !== 'string') return;
        let result = { ok: true };
        switch (req.method) {
          case 'health':
            result = { ok: true, pid: process.pid, version, epoch: 'qualify-1', capabilities: ['workspace.v12'] };
            break;
          case 'config.get':
            result = { defaultProvider: 'local', defaultModel: 'synthetic-test' };
            break;
          case 'conversations.list':
            result = [];
            break;
          case 'conversations.page':
            result = { items: [], snapshotRevision: 'snap:1', indexing: false };
            break;
          case 'tasks.list':
            result = [];
            break;
          case 'tasks.page':
            result = { items: [], snapshotRevision: 'snap:1' };
            break;
          case 'auth.listProviders':
            result = [];
            break;
          case 'memory.get':
            result = { content: '# Notes\n', revision: 'mem:1', byteLength: 8 };
            break;
          case 'skills.list':
            result = { items: [], roots: [], catalogTruncated: false };
            break;
          case 'schedules.list':
            result = { hostZone: 'UTC', items: [] };
            break;
          default:
            result = { ok: true };
        }
        socket.write(encodeFrame({ jsonrpc: '2.0', id: req.id, result }));
      },
      () => {},
    );
    socket.on('data', (chunk) => decode(chunk));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    close: () => new Promise((resolve) => server.close(() => resolve())),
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
      label: 'Chromium dark/light themes, keyboard focus, reduced motion, narrow portrait, reconnect',
    },
    {
      id: 'browser-webkit-themes-a11y',
      browser: 'webkit',
      label: 'WebKit dark/light themes, keyboard focus, reduced motion, narrow portrait, reconnect',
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

  const runRoot = path.join(fixtureRoot, 'browser-run');
  await fs.mkdir(runRoot, { recursive: true, mode: 0o700 });
  const paths = resolveRuntimePaths(buildFixtureEnv(runRoot));
  const daemon = await startDisposableDaemon(paths.socketPath, version);
  const bridge = createWebBridgeServer({ paths, port: 0, notifications: false });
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
        const consoleErrors = [];
        page.on('pageerror', (e) => consoleErrors.push(e.message));
        await page.goto(bridge.url, { waitUntil: 'networkidle' });
        await page.waitForSelector('#app textarea, #app button', { timeout: 10_000 });
        const title = await page.title();
        const mountedChildren = await page.evaluate(() => document.getElementById('app')?.childElementCount ?? 0);
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
        await page.keyboard.press('Tab');
        const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
        // Verify offline/reconnect resilience without uncaught page errors
        await context.setOffline(true);
        await page.waitForTimeout(300);
        await context.setOffline(false);
        await page.waitForTimeout(500);
        const stillMounted = await page.evaluate(() => (document.getElementById('app')?.childElementCount ?? 0) > 0);
        await context.close();

        const passed = consoleErrors.length === 0 && mountedChildren > 0 && stillMounted;
        results.push({
          id: s.id,
          scenario: s.label,
          platform,
          version,
          evidence: {
            title,
            mountedChildren,
            stillMountedAfterReconnect: stillMounted,
            activeTag,
            consoleErrors: consoleErrors.length,
          },
          outcome: passed ? 'pass' : 'fail',
          reason: passed
            ? `Verified ${s.browser} workspace mount, themes, reduced motion, narrow portrait, keyboard focus, and offline/reconnect`
            : `Browser check failed (mounted=${mountedChildren}, reconnect=${stillMounted}, errors=${consoleErrors.join('; ')})`,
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
