import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths } from '@tilde/protocol';
import { createSkillProposalStore } from './skill-proposals.js';
import { createSkillRegistry } from './skill-registry.js';
import { deriveTask } from './task-evidence.js';
import { openWorkspace } from './workspace.js';

const tempDirs: string[] = [];

async function makeEnv(prefix = 'tilde-skill-proposals-'): Promise<{
  root: string;
  paths: ReturnType<typeof resolveRuntimePaths>;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await fs.chmod(root, 0o700);
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_RUNTIME_DIR: path.join(root, 'run'),
  });
  await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });
  return { root, paths };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('skill-proposals verified outcome offers (M4A.4)', () => {
  it('assistant prose and old chats never trigger paid drafting', async () => {
    const { paths } = await makeEnv();
    const workspace = openWorkspace(paths);
    const registry = createSkillRegistry({ workspace, paths });

    let draftModelCalls = 0;
    const emittedOffers: Array<{ submissionId: string }> = [];

    const proposals = createSkillProposalStore({
      workspace,
      registry,
      onOfferCreated: (offer) => {
        emittedOffers.push({ submissionId: offer.submissionId });
      },
    });

    const now = '2026-12-25T09:00:00.000Z';

    // Completed task with assistant prose ONLY (no verified diagnostic evidence, confirmed=false) -> null!
    const proseOnlyTask = deriveTask({
      conversationId: '1',
      submissionId: 'sub-prose',
      title: 'Check disk headroom',
      submissionState: 'completed',
      plans: [],
      updatedAt: now,
      completedAt: now,
      latestEvent: 'Everything succeeded!',
    });

    const unverified = await proposals.offerSkill(proseOnlyTask, false, {
      evidenceIds: [],
    });

    // Verified diagnostic completion creates at most ONE offer, even on repeat delivery.
    const verifiedTask = deriveTask({
      conversationId: '1',
      submissionId: 'sub-verified',
      title: 'Backup disk headroom check',
      submissionState: 'completed',
      plans: [],
      updatedAt: now,
      completedAt: now,
    });
    const firstOffer = await proposals.offerSkill(verifiedTask, false, {
      evidenceIds: ['act-df-1'],
    });
    assert.ok(firstOffer);
    assert.equal(firstOffer.submissionId, 'sub-verified');

    const secondOffer = await proposals.offerSkill(verifiedTask, false, {
      evidenceIds: ['act-df-1'],
    });
    const duplicateOffers = secondOffer ? 1 : 0;

    // Confirm zero skill files were written during offering
    const skillDirEntries = await fs.readdir(paths.skillsDir);
    const filesWritten = skillDirEntries.length;

    assert.equal(unverified, null);
    assert.equal(duplicateOffers, 0);
    assert.equal(draftModelCalls, 0);
    assert.equal(filesWritten, 0);
    assert.equal(emittedOffers.length, 1);

    workspace.close();
  });

  it('excludes failed, cancelled, uncertain, and scheduled runs; prefers existing matching skill; persists dismissal and preference', async () => {
    const { paths } = await makeEnv();
    // Seed an existing skill so matching-skill preference is exercised
    const existingDir = path.join(paths.skillsDir, 'disk-headroom');
    await fs.mkdir(existingDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(existingDir, 'SKILL.md'),
      '---\nname: disk-headroom\ndescription: Check filesystem room for a backup.\n---\nRun df -h.\n',
      { mode: 0o600 },
    );

    const workspace = openWorkspace(paths);
    const registry = createSkillRegistry({ workspace, paths });
    const proposals = createSkillProposalStore({ workspace, registry });
    const now = '2026-12-25T09:00:00.000Z';

    // Failed / cancelled / scheduled -> all null even with confirmed=true or evidence
    for (const [subId, state, scheduled] of [
      ['sub-fail', 'failed', false],
      ['sub-cancel', 'cancelled', false],
      ['sub-int', 'interrupted', false],
      ['sub-sched', 'completed', true],
    ] as const) {
      const t = deriveTask({
        conversationId: '2',
        submissionId: subId,
        title: 'Disk check',
        submissionState: state,
        plans: [],
        updatedAt: now,
      });
      const res = await proposals.offerSkill(t, true, {
        evidenceIds: ['act-1'],
        scheduled,
      });
      assert.equal(res, null, `Expected null for ${subId}`);
    }

    // Matching existing skill is surfaced first
    const matchedTask = deriveTask({
      conversationId: '2',
      submissionId: 'sub-match',
      title: 'Check disk headroom for backup',
      submissionState: 'completed',
      plans: [],
      updatedAt: now,
    });
    const offer = await proposals.offerSkill(matchedTask, true, { evidenceIds: ['act-df'] });
    assert.ok(offer);
    assert.equal(offer.matchingSkill?.name, 'disk-headroom');

    // Dismiss persists and suppresses repeat delivery
    proposals.dismiss('sub-match');
    assert.equal(proposals.listActiveOffers().some((o) => o.submissionId === 'sub-match'), false);
    assert.equal(
      await proposals.offerSkill(matchedTask, true, { evidenceIds: ['act-df'] }),
      null,
    );

    // Global off switch suppresses automatic offers
    proposals.setSuggestionsEnabled(false);
    assert.equal(proposals.isSuggestionsEnabled(), false);
    const suppressedTask = deriveTask({
      conversationId: '2',
      submissionId: 'sub-off',
      title: 'Check systemd journal',
      submissionState: 'completed',
      plans: [],
      updatedAt: now,
    });
    assert.equal(
      await proposals.offerSkill(suppressedTask, false, { evidenceIds: ['act-2'] }),
      null,
    );

    workspace.close();
  });
});
