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

  it('supports terminal draft, previewSave, and explicit save disabled/enabled (M4A.5)', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    let generation = 0;
    let changed = false;
    const answers = ['generate', 'edit 6 Edited instructions.', 'save', 'validate', 'save'];
    stdout.on('data', (data) => {
      if (String(data).includes('Review > ')) {
        const answer = answers.shift() ?? 'discard';
        setImmediate(() => stdin.write(answer + '\n'));
      }
    });
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);
    const calls: Array<{ method: string; params: unknown }> = [];

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('skills.confirmSuccess', (params) => {
        calls.push({ method: 'skills.confirmSuccess', params });
        return { ...params, sourceTitle: 'Disk check', reason: 'Confirmed', evidenceIds: ['act-1'],
          status: 'dismissed', createdAt: '2026-12-25T09:00:00.000Z' };
      });
      fake.respond('skills.offers', () => ({
        suggestionsEnabled: true,
        offers: [
          {
            submissionId: 'sub-12',
            conversationId: '4',
            sourceTitle: 'Disk check',
            reason: 'Verified diagnostic check.',
            evidenceIds: ['act-1'],
            status: 'offered' as const,
            createdAt: '2026-12-25T09:00:00.000Z',
          },
        ],
      }));
      fake.respond('context.get', () => ({
        conversationId: '4',
        revision: 'ctx:4:1',
        destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
        memory: true,
        skills: true,
      }));
      fake.respond('skills.draft', (params) => {
        calls.push({ method: 'skills.draft', params });
        return {
          reviewId: params.consent ? 'rev-generated' : 'rev-1',
          submissionId: 'sub-12',
          conversationId: '4',
          destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
          contextRevision: 'ctx:4:1', evidenceTitle: 'Disk check',
          usageNotice: 'No model request made yet.',
          sanitizedEvidence: [{ id: 'act-1', summary: 'Checked mount space.' }],
          name: 'disk-headroom',
          description: 'Check disk room.',
          assumptions: 'Linux host with df.',
          instructions: 'Compare available space.',
          checks: 'Verify exit code 0.',
          text: `---\nname: disk-headroom\ndescription: Check disk room.\n---\n\n${params.consent ? 'Generated answer ' + ++generation : 'Local procedure.'}\n`,
          expectedDigest: 'sha256:draft1',
          provenance: {
            sourceConversationId: '4',
            sourceSubmissionId: 'sub-12',
            evidenceIds: ['act-1'],
            draftedAt: '2026-12-25T09:00:00.000Z',
          },
          valid: true,
          errors: [],
          warnings: [],
          requiresConsent: !params.consent,
          modelInvoked: Boolean(params.consent),
          expiresAt: '2026-12-25T09:30:00.000Z',
        };
      });
      fake.respond('skills.previewSave', (params) => {
        calls.push({ method: 'skills.previewSave', params });
        return {
          reviewId: params.reviewId,
          expectedDigest: params.text.includes('Edited') ? 'sha256:edited' : 'sha256:draft1',
          name: 'disk-headroom',
          valid: true,
          errors: [],
          warnings: [],
          isReplacement: changed,
          ...(changed ? { existingDigest: 'sha256:concurrent', diff: '- Concurrent replacement\n+ Edited instructions.' } : {}),
        };
      });
      fake.respond('skills.save', (params) => {
        if (!changed) {
          changed = true;
          throw Object.assign(new Error('Skill changed'), { code: 'REVISION_CONFLICT' });
        }
        calls.push({ method: 'skills.save', params });
        return makeSkillView({ enabled: false, state: 'disabled' });
      });
      return fake;
    };

    const ctx = createCliContext({
      env: { ...env, NO_COLOR: '1' },
      paths,
      stdin, stdout,
      stderr,
      connect: async () => makeFake(),
    });

    try {
      assert.equal(await runCli(['skills', 'draft', 'sub-12', '--conversation', '4', '--consent', '--save'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /Checked mount space/);
      assert.match(getStdout(), /ep1/);
      assert.match(getStdout(), /Generated answer 1/);
      assert.match(getStdout(), /Edited instructions/);
      assert.match(getStdout(), /- Concurrent replacement/);
      assert.deepEqual(calls[0], { method: 'skills.confirmSuccess', params: { conversationId: '4', submissionId: 'sub-12' } });
      assert.deepEqual(calls.filter((c) => c.method === 'skills.draft').at(-1)?.params, {
        submissionId: 'sub-12', evidenceIds: ['act-1'], contextRevision: 'ctx:4:1',
        consent: true, reviewId: 'rev-1',
      });
      assert.equal(generation, 1);
      assert.deepEqual(calls.filter((c) => c.method === 'skills.save').map((c) => c.params), [{
        reviewId: 'rev-generated', expectedDigest: 'sha256:edited',
        text: '---\nname: disk-headroom\ndescription: Check disk room.\n---\n\nEdited instructions.\n', enable: false,
      }]);
      answers.push('discard');
      assert.equal(await runCli(['skills', 'draft', 'sub-12', '--consent'], ctx), ExitCode.Ok);
      assert.equal(generation, 1);
      assert.equal(calls.filter((c) => c.method === 'skills.save').length, 1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses unattended replacement even with a digest for the new text alone', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStderr = captureStream(stderr);
    let saveCalls = 0;

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('skills.offers', () => ({
        suggestionsEnabled: true,
        offers: [
          {
            submissionId: 'sub-rep-1',
            conversationId: '4',
            sourceTitle: 'Disk check',
            reason: 'Verified check.',
            evidenceIds: ['act-1'],
            status: 'offered' as const,
            createdAt: '2026-12-25T09:00:00.000Z',
          },
        ],
      }));
      fake.respond('context.get', () => ({
        conversationId: '4',
        revision: 'ctx:4:1',
        destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
        memory: true,
        skills: true,
      }));
      fake.respond('skills.draft', () => ({
        reviewId: 'rev-rep-1',
        submissionId: 'sub-rep-1',
        conversationId: '4',
        destination: { providerId: 'local', modelId: 'qwen3:8b', endpointId: 'ep1' },
        contextRevision: 'ctx:4:1', evidenceTitle: 'Disk check',
        usageNotice: 'Local draft.',
        sanitizedEvidence: [],
        name: 'disk-headroom',
        description: 'Updated.',
        assumptions: '',
        instructions: 'Updated body.',
        checks: '',
        text: '---\nname: disk-headroom\ndescription: Updated.\n---\n\nUpdated body.\n',
        expectedDigest: 'sha256:rep-digest',
        isReplacement: true,
        existingDigest: 'sha256:old-digest',
        diff: '- Old\n+ Updated',
        provenance: {
          sourceConversationId: '4',
          sourceSubmissionId: 'sub-rep-1',
          evidenceIds: ['act-1'],
          draftedAt: '2026-12-25T09:00:00.000Z',
        },
        valid: true,
        errors: [],
        warnings: [],
        requiresConsent: false,
        modelInvoked: false,
        expiresAt: '2026-12-25T09:30:00.000Z',
      }));
      fake.respond('skills.previewSave', () => ({
        reviewId: 'rev-rep-1',
        expectedDigest: 'sha256:rep-digest',
        name: 'disk-headroom',
        valid: true,
        errors: [],
        warnings: [],
        isReplacement: true,
        existingDigest: 'sha256:old-digest',
        diff: '- Old\n+ Updated',
      }));
      fake.respond('skills.save', () => {
        saveCalls += 1;
        return makeSkillView();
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
      // Without --expected-digest, replacing an existing skill must fail without calling skills.save!
      const codeFail = await runCli(['skills', 'draft', 'sub-rep-1', '--save'], ctx);
      assert.equal(codeFail, ExitCode.Error);
      assert.equal(saveCalls, 0);
      assert.match(getStderr(), /interactive/i);

      // The digest alone cannot bind a prior replacement diff.
      const codeOk = await runCli(
        ['skills', 'draft', 'sub-rep-1', '--save', '--expected-digest', 'sha256:rep-digest'],
        ctx,
      );
      assert.equal(codeOk, ExitCode.Error);
      assert.equal(saveCalls, 0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
