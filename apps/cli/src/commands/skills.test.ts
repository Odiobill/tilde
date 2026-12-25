import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { SkillView } from '@tilde/protocol';
import { parseCli, UsageError } from '../args.js';
import { createCliContext, ExitCode } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

function makeSkillView(overrides: Partial<SkillView> = {}): SkillView {
  return {
    id: 'skill_diskheadroom00000001',
    digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    name: 'disk-headroom',
    description: 'Check whether the selected filesystem has room for a backup.',
    source: 'tilde/disk-headroom',
    sourceKind: 'tilde',
    state: 'disabled',
    enabled: false,
    revision: 'skill:skill_diskheadroom00000001:0',
    references: [{ path: 'references/thresholds.md', bytes: 24, digest: 'sha256:bbbb' }],
    warnings: [],
    errors: [],
    ...overrides,
  };
}

describe('tilde skills CLI', () => {
  it('supports list, show, validate, enable, disable, and host-only add-root', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);

    let currentView = makeSkillView();
    const calls: Array<{ method: string; params: unknown }> = [];

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('skills.list', (params) => {
        calls.push({ method: 'skills.list', params });
        return {
          items: [currentView],
          total: 1,
          roots: [{ id: 'tilde', label: 'tilde', kind: 'tilde' as const }],
        };
      });
      fake.respond('skills.show', (params) => {
        calls.push({ method: 'skills.show', params });
        return {
          view: currentView,
          instructions: '---\nname: disk-headroom\ndescription: Check room.\n---\nBody.\n',
          references: [
            {
              path: 'references/thresholds.md',
              bytes: 24,
              digest: 'sha256:bbbb',
              content: 'Keep 15% free.',
            },
          ],
        };
      });
      fake.respond('skills.validate', (params) => {
        calls.push({ method: 'skills.validate', params });
        return {
          items: [currentView],
          validCount: 1,
          invalidCount: 0,
          conflictCount: 0,
          reviewRequiredCount: 0,
        };
      });
      fake.respond('skills.setEnabled', (params) => {
        calls.push({ method: 'skills.setEnabled', params });
        const p = params as { enabled: boolean };
        currentView = {
          ...currentView,
          enabled: p.enabled,
          state: p.enabled ? 'enabled' : 'disabled',
          revision: p.enabled
            ? 'skill:skill_diskheadroom00000001:1'
            : 'skill:skill_diskheadroom00000001:2',
        };
        return currentView;
      });
      fake.respond('skills.addRoot', (params) => {
        calls.push({ method: 'skills.addRoot', params });
        return {
          id: 'root_1',
          label: 'external:pi-skills-12345678',
          kind: 'external' as const,
          addedAt: '2026-12-25T09:00:00.000Z',
        };
      });
      return fake;
    };

    const ctx = createCliContext({
      env: { ...env, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
      connect: async () => makeFake(),
    });

    try {
      assert.equal(await runCli(['skills', 'list'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /disk-headroom/);

      assert.equal(await runCli(['skills', 'show', 'disk-headroom'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /references\/thresholds\.md/);

      assert.equal(await runCli(['skills', 'validate'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /1 valid/);

      assert.equal(await runCli(['skills', 'enable', 'disk-headroom'], ctx), ExitCode.Ok);
      assert.equal(currentView.enabled, true);

      assert.equal(await runCli(['skills', 'disable', 'disk-headroom'], ctx), ExitCode.Ok);
      assert.equal(currentView.enabled, false);

      assert.equal(await runCli(['skills', 'add-root', '/tmp/pi-skills'], ctx), ExitCode.Ok);
      assert.ok(calls.some((c) => c.method === 'skills.addRoot'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects invalid skills CLI arguments', () => {
    for (const argv of [
      ['skills', 'bogus'],
      ['skills', 'show'],
      ['skills', 'enable'],
      ['skills', 'disable'],
      ['skills', 'add-root'],
      ['skills', 'dismiss'],
      ['skills', 'suggestions'],
      ['skills', 'suggestions', 'maybe'],
    ]) {
      assert.throws(() => parseCli(argv), UsageError);
    }
  });

  it('supports offers, dismiss, and suggestions on/off (M4A.4)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);
    const calls: Array<{ method: string; params: unknown }> = [];

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('skills.offers', () => ({
        suggestionsEnabled: true,
        offers: [
          {
            submissionId: 'sub-9',
            conversationId: '4',
            sourceTitle: 'Backup check',
            reason: 'Verified diagnostic check completed.',
            evidenceIds: ['act-1'],
            status: 'offered' as const,
            createdAt: '2026-12-25T09:00:00.000Z',
          },
        ],
      }));
      fake.respond('skills.dismiss', (params) => {
        calls.push({ method: 'skills.dismiss', params });
        return { ok: true as const, dismissed: true };
      });
      fake.respond('skills.setSuggestions', (params) => {
        calls.push({ method: 'skills.setSuggestions', params });
        return { suggestionsEnabled: (params as { enabled: boolean }).enabled };
      });
      return fake;
    };

    const ctx = createCliContext({
      env: { ...env, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
      connect: async () => makeFake(),
    });

    try {
      assert.equal(await runCli(['skills', 'offers'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /sub-9/);
      assert.match(getStdout(), /Backup check/);

      assert.equal(await runCli(['skills', 'dismiss', 'sub-9'], ctx), ExitCode.Ok);
      assert.equal(await runCli(['skills', 'suggestions', 'off'], ctx), ExitCode.Ok);
      assert.deepEqual(calls, [
        { method: 'skills.dismiss', params: { submissionId: 'sub-9' } },
        { method: 'skills.setSuggestions', params: { enabled: false } },
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
