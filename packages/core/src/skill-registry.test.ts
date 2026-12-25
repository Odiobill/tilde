import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { captureSnapshot, restoreSnapshot } from '@tilde/linux';
import { isBrowserAllowedRpcMethod, resolveRuntimePaths } from '@tilde/protocol';
import { createContextStore } from './context.js';
import {
  createSkillRegistry,
  SkillApprovalError,
  SkillRevisionConflictError,
} from './skill-registry.js';
import { openWorkspace } from './workspace.js';

const tempDirs: string[] = [];

async function makeEnv(prefix = 'tilde-skill-registry-'): Promise<{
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

async function writeDiskHeadroom(
  rootDir: string,
  refText = '# Threshold\nKeep 15% free.\n',
): Promise<string> {
  const dir = path.join(rootDir, 'disk-headroom');
  await fs.mkdir(path.join(dir, 'references'), { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  await fs.chmod(path.join(dir, 'references'), 0o700);
  await fs.writeFile(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      'name: disk-headroom',
      'description: Check whether the selected filesystem has room for a backup.',
      '---',
      '',
      'Ask for mount point and planned backup size.',
    ].join('\n'),
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(dir, 'references', 'thresholds.md'), refText, { mode: 0o600 });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('skill-registry approvals, invalidation, and restore', () => {
  it('reference edit invalidates approval before any load', async () => {
    const { root, paths } = await makeEnv();
    await writeDiskHeadroom(paths.skillsDir);
    const workspace = openWorkspace(paths);
    const contextStore = createContextStore(workspace);
    const ctxBefore = contextStore.ensure('1', {
      providerId: 'local',
      modelId: 'qwen3:8b',
      endpointId: 'ep1',
    });

    const invalidated: Array<{ id: string; reason: string }> = [];
    const registry = createSkillRegistry({
      workspace,
      paths,
      onCatalogChanged: () => {
        contextStore.bumpAllSkillsEnabledRevisions();
      },
      onSkillInvalidated: (id, reason) => {
        invalidated.push({ id, reason });
      },
    });

    // Starts disabled
    const initial = await registry.list();
    assert.equal(initial.items.length, 1);
    const skill = initial.items[0]!;
    assert.equal(skill.enabled, false);
    assert.equal(skill.state, 'disabled');

    // Enable exact reviewed digest
    const enabled = await registry.setEnabled({
      ref: { id: skill.id, digest: skill.digest },
      enabled: true,
      expectedRevision: skill.revision,
    });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.state, 'enabled');

    // Context revision bumped when catalog changed
    const ctxAfterEnable = contextStore.get('1');
    assert.notEqual(ctxAfterEnable.revision, ctxBefore.revision);

    // Stale expectedRevision rejected
    await assert.rejects(
      () =>
        registry.setEnabled({
          ref: { id: skill.id, digest: skill.digest },
          enabled: false,
          expectedRevision: skill.revision,
        }),
      SkillRevisionConflictError,
    );

    // Approved load works
    const loaded = await registry.requireApproved({ id: skill.id, digest: skill.digest });
    assert.equal(loaded.name, 'disk-headroom');

    // Backup while enabled, then restore to a fresh root -> restored skill must be disabled
    workspace.close();
    const snapDir = path.join(root, 'backup-snap');
    await captureSnapshot(paths, snapDir, 'backup');

    const { paths: restoredPaths } = await makeEnv('tilde-skill-restored-');
    await restoreSnapshot(snapDir, restoredPaths);
    const restoredWs = openWorkspace(restoredPaths);
    const restoredRegistry = createSkillRegistry({
      workspace: restoredWs,
      paths: restoredPaths,
    });
    const restoredList = await restoredRegistry.list();
    const restored = restoredList.items.find((s) => s.name === 'disk-headroom');
    assert.ok(restored);
    restoredWs.close();

    // Re-open original workspace, edit reference file -> invalidates approval before any load
    const ws2 = openWorkspace(paths);
    const ctxStore2 = createContextStore(ws2);
    const revBeforeEdit = ctxStore2.get('1').revision;
    const reg2 = createSkillRegistry({
      workspace: ws2,
      paths,
      onCatalogChanged: () => {
        ctxStore2.bumpAllSkillsEnabledRevisions();
      },
      onSkillInvalidated: (id, reason) => {
        invalidated.push({ id, reason });
      },
    });

    await fs.writeFile(
      path.join(paths.skillsDir, 'disk-headroom', 'references', 'thresholds.md'),
      '# Threshold\nKeep 5% free.\n',
      { mode: 0o600 },
    );

    let disclosedBytes = 0;
    await assert.rejects(
      async () => {
        const bundle = await reg2.requireApproved({ id: skill.id, digest: skill.digest });
        disclosedBytes += Buffer.byteLength(bundle.rawMarkdown, 'utf8');
      },
      SkillApprovalError,
    );

    const afterEditList = await reg2.list();
    const afterEdit = afterEditList.items.find((s) => s.id === skill.id)!;
    assert.notEqual(ctxStore2.get('1').revision, revBeforeEdit);
    assert.ok(invalidated.some((e) => e.id === skill.id));

    const webRootRegistrations = isBrowserAllowedRpcMethod('skills.addRoot') ? 1 : 0;

    assert.equal(afterEdit.state, 'review-required');
    assert.equal(disclosedBytes, 0);
    assert.equal(restored.enabled, false);
    assert.equal(webRootRegistrations, 0);

    ws2.close();
  });

  it('pages long catalogs and registers host-only external roots without leaking absolute paths', async () => {
    const { root, paths } = await makeEnv();
    const extRoot = path.join(root, 'external-pi-skills');
    await fs.mkdir(extRoot, { recursive: true, mode: 0o700 });

    for (let i = 1; i <= 5; i += 1) {
      const name = `skill-${String(i).padStart(2, '0')}`;
      const dir = path.join(i <= 3 ? paths.skillsDir : extRoot, name);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Procedure ${i}.\n---\nBody ${i}.\n`,
        { mode: 0o600 },
      );
    }

    const ws = openWorkspace(paths);
    const registry = createSkillRegistry({ workspace: ws, paths });
    const added = await registry.addRoot(extRoot);
    assert.equal(added.kind, 'external');
    assert.equal(added.label.includes(root), false);

    const page1 = await registry.list({ limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.equal(page1.total, 5);
    assert.ok(page1.nextCursor);

    const page2 = await registry.list({ limit: 2, cursor: page1.nextCursor });
    assert.equal(page2.items.length, 2);
    assert.ok(page2.nextCursor);

    const page3 = await registry.list({ limit: 2, cursor: page2.nextCursor });
    assert.equal(page3.items.length, 1);
    assert.equal(page3.nextCursor, undefined);

    const names = [...page1.items, ...page2.items, ...page3.items].map((s) => s.name);
    assert.deepEqual(names, ['skill-01', 'skill-02', 'skill-03', 'skill-04', 'skill-05']);

    ws.close();
  });

  it('surfaces root-level permission warning instead of silently hiding unsafe-permission skills root (Review #12)', async () => {
    const { root, paths } = await makeEnv('tilde-skill-root-warn-');
    // Make skillsDir group-writable (0775) as happens under umask 0002
    await fs.chmod(paths.skillsDir, 0o775);

    const ws = openWorkspace(paths);
    const registry = createSkillRegistry({ workspace: ws, paths });
    const listed = await registry.list();
    assert.ok(Array.isArray(listed.warnings) && listed.warnings.length > 0);
    assert.ok(listed.warnings.some((w) => w.code === 'UNSAFE_SKILL_ROOT'));
    // Must never leak private absolute root path in warning message
    assert.equal(listed.warnings.some((w) => w.message.includes(root)), false);

    ws.close();
  });
});
