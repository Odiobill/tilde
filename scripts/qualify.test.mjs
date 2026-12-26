import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { redactEvidence, runQualification } from './qualify.mjs';
import { runBrowserQualification } from './qualify-browser.mjs';
import { runCronQualification } from './qualify-cron.mjs';

async function withDisposableFixture(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-qualify-test-'));
  await fs.writeFile(path.join(root, '.tilde-fixture'), 'disposable-test-fixture\n', 'utf8');
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('qualification harness (M5.6)', () => {
  it('failed or unrun checks cannot be counted as passes', async () => {
    await withDisposableFixture(async (fixtureRoot) => {
      const secret = 'sk-qualify-secret-token-xyz987';
      const report = await runQualification({
        fixtureRoot,
        secretsToRedact: [secret],
        extraEvidenceSecret: secret,
      });

      const results = report.results;
      const redacted = JSON.stringify(redactEvidence(report, [secret]));
      const passCount = results.filter((r) => r.outcome === 'pass').length;
      const failCount = results.filter((r) => r.outcome === 'fail').length;
      const unrunCount = results.filter((r) => r.outcome === 'unrun').length;

      assert.equal(report.summary.pass, passCount);
      assert.equal(report.summary.fail, failCount);
      assert.equal(report.summary.unrun, unrunCount);
      assert.equal(passCount + failCount + unrunCount, results.length);
      assert.ok(unrunCount > 0, 'physical/duration scenarios must remain explicitly unrun');

      const duplicateEffects = report.metrics.duplicateEffects;
      const unintendedRequests = report.metrics.unintendedRequests;

      assert.equal(results.find((r) => r.id === 'no-phone').outcome, 'unrun');
      assert.equal(results.find(r => r.id === 'upgrade-v0.2.1')?.outcome, 'unrun');
      assert.equal(results.find(r => r.id === 'upgrade-v0.2.0')?.outcome, 'unrun');
      assert.equal(results.find(r => r.id === 'scale-latency-baseline')?.outcome, 'unrun');
      assert.equal(report.metrics.expectedProviderCalls, 1);
      assert.equal(report.metrics.observedProviderCalls, 1);
      assert.equal(duplicateEffects, 0);
      assert.equal(unintendedRequests, 0);
      assert.equal(redacted.includes(secret), false);
      assert.equal(failCount, 0);

      // M5 minor 5: `token`-named keys must be redacted by key name even without value pattern or extraSecrets
      const keyRedacted = redactEvidence({ oauthToken: 'opaque-plain-value', nested: { access_token: 'abc123' } });
      assert.equal(keyRedacted.oauthToken, '[REDACTED]');
      assert.equal(keyRedacted.nested.access_token, '[REDACTED]');
    });
  });

  it('refuses non-fixture homes for qualify, qualify-browser, and qualify-cron', async () => {
    const realHome = os.homedir();
    await assert.rejects(
      () => runQualification({ fixtureRoot: realHome }),
      /disposable|fixture|refusing/i,
    );
    await assert.rejects(
      () => runBrowserQualification({ fixtureRoot: realHome }),
      /disposable|fixture|refusing/i,
    );
    await assert.rejects(
      () => runCronQualification({ fixtureRoot: realHome }),
      /disposable|fixture|isolated|refusing/i,
    );
  });

  it('runs isolated cron qualification with disposable runner and reports truthful unrun when browser tooling is absent', async () => {
    await withDisposableFixture(async (fixtureRoot) => {
      // Browser check without Playwright installed outside shipped deps reports truthful unrun (never fake pass)
      const browserReport = await runBrowserQualification({
        fixtureRoot,
        toolsDir: path.join(fixtureRoot, 'no-playwright-here'),
      });
      assert.equal(browserReport.summary.fail, 0);
      assert.ok(browserReport.results.every((r) => r.outcome === 'unrun'));

      // Cron check refuses without explicit isolated-host opt-in
      await assert.rejects(
        () => runCronQualification({ fixtureRoot, allowIsolatedCron: false }),
        /isolated/i,
      );

      // Cron check with disposable runner preserves unrelated lines and causes 0 unintended model calls
      const cronReport = await runCronQualification({
        fixtureRoot,
        allowIsolatedCron: true,
        useDisposableMemoryRunner: true,
      });
      assert.equal(cronReport.summary.fail, 0);
      assert.equal(cronReport.metrics.duplicateEffects, 0);
      assert.equal(cronReport.metrics.unintendedRequests, 0);
      assert.ok(cronReport.results.some((r) => r.id === 'cron-unrelated-preserved' && r.outcome === 'pass'));
      assert.equal(cronReport.mode, 'disposable-memory-runner');
    });
  });
});
