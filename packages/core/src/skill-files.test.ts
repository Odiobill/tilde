import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveRuntimePaths } from '@tilde/protocol';
import {
  readBoundedRegularFile,
  readSkill,
  scanSkills,
  SkillFileError,
  validateExternalRootPath,
  writeSkillFileAtomically,
  type SkillFileAccessHook,
} from './skill-files.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tilde-skills-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await fs.chmod(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

async function writeSkillFile(
  root: string,
  skillName: string,
  content: string | Buffer,
  references?: Record<string, string | Buffer>,
): Promise<string> {
  const skillDir = path.join(root, skillName);
  await fs.mkdir(skillDir, { recursive: true, mode: 0o700 });
  await fs.chmod(skillDir, 0o700);
  const mainPath = path.join(skillDir, 'SKILL.md');
  await fs.writeFile(mainPath, content, { mode: 0o600 });
  await fs.chmod(mainPath, 0o600);
  if (references) {
    for (const [relPath, refContent] of Object.entries(references)) {
      const target = path.join(skillDir, relPath);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, refContent, { mode: 0o600 });
      await fs.chmod(target, 0o600);
    }
  }
  return skillDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('skill-files discovery and validation', () => {
  it('one invalid or colliding skill cannot shadow a valid one', async () => {
    const base = await makeTempDir();
    const paths = resolveRuntimePaths({
      HOME: base,
      XDG_CONFIG_HOME: path.join(base, 'config'),
      XDG_DATA_HOME: path.join(base, 'data'),
      XDG_RUNTIME_DIR: path.join(base, 'run'),
    });
    const externalRoot = path.join(base, 'external-skills');
    await fs.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(externalRoot, { recursive: true, mode: 0o700 });

    // Valid skill in tilde root
    await writeSkillFile(
      paths.skillsDir,
      'disk-headroom',
      [
        '---',
        'name: disk-headroom',
        'description: Check whether the selected filesystem has room for a backup.',
        '---',
        '',
        'Ask for the mount point and expected backup size.',
      ].join('\n'),
      {
        'references/thresholds.md': '# Thresholds\nKeep at least 15% free.\n',
      },
    );

    // Colliding skill in both roots
    const dupContent = [
      '---',
      'name: shared-check',
      'description: Duplicate procedure.',
      '---',
      '',
      'Inspect logs.',
    ].join('\n');
    await writeSkillFile(paths.skillsDir, 'shared-check', dupContent);
    await writeSkillFile(externalRoot, 'shared-check', dupContent);

    // Oversize SKILL.md (> 65536 bytes)
    const bigBody = 'x'.repeat(66000);
    await writeSkillFile(
      paths.skillsDir,
      'too-big',
      `---\nname: too-big\ndescription: Oversize skill.\n---\n${bigBody}\n`,
    );

    // Symlinked skill file and world-writable skill file that must NEVER be read
    const secretTarget = path.join(base, 'outside-secret.md');
    await fs.writeFile(secretTarget, '---\nname: linked\ndescription: secret\n---\nTOP_SECRET\n', {
      mode: 0o600,
    });
    const symlinkSkillDir = path.join(paths.skillsDir, 'linked');
    await fs.mkdir(symlinkSkillDir, { mode: 0o700 });
    await fs.symlink(secretTarget, path.join(symlinkSkillDir, 'SKILL.md'));

    const writableSkillDir = await writeSkillFile(
      paths.skillsDir,
      'world-writable',
      '---\nname: world-writable\ndescription: Unsafe permissions.\n---\nDo not read me.\n',
    );
    await fs.chmod(path.join(writableSkillDir, 'SKILL.md'), 0o666);

    let unsafeReads = 0;
    const onFileRead: SkillFileAccessHook = (filePath) => {
      if (
        filePath.includes('linked') ||
        filePath.includes('world-writable') ||
        filePath.includes('too-big') ||
        filePath.includes('outside-secret')
      ) {
        unsafeReads += 1;
      }
    };

    const skills = await scanSkills(paths, [externalRoot], { onFileRead });
    const duplicates = skills.filter((s) => s.name === 'shared-check');
    const oversize = skills.find((s) => s.name === 'too-big');
    const validNames = skills.filter((s) => s.state === 'disabled').map((s) => s.name);

    assert.equal(duplicates.length, 2);
    assert.deepEqual(
      duplicates.map((x) => x.state),
      ['conflict', 'conflict'],
    );
    assert.equal(unsafeReads, 0);
    assert.ok(oversize);
    assert.equal(oversize.state, 'invalid');
    assert.ok(validNames.includes('disk-headroom'));

    const linked = skills.find((s) => s.name === 'linked');
    const writable = skills.find((s) => s.name === 'world-writable');
    assert.equal(linked?.state, 'invalid');
    assert.equal(writable?.state, 'invalid');
  });

  it('rejects unsafe YAML tags, aliases, duplicate keys, object coercion, and invalid metadata', async () => {
    const base = await makeTempDir();
    const paths = resolveRuntimePaths({
      HOME: base,
      XDG_CONFIG_HOME: path.join(base, 'config'),
      XDG_DATA_HOME: path.join(base, 'data'),
      XDG_RUNTIME_DIR: path.join(base, 'run'),
    });
    await fs.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });

    await writeSkillFile(
      paths.skillsDir,
      'yaml-alias',
      '---\nname: &n yaml-alias\ndescription: *n\n---\nBody\n',
    );
    await writeSkillFile(
      paths.skillsDir,
      'yaml-tag',
      '---\nname: !!str yaml-tag\ndescription: Tagged scalar\n---\nBody\n',
    );
    await writeSkillFile(
      paths.skillsDir,
      'yaml-dup',
      '---\nname: yaml-dup\ndescription: First\ndescription: Second\n---\nBody\n',
    );
    await writeSkillFile(
      paths.skillsDir,
      'yaml-obj',
      '---\nname: yaml-obj\ndescription:\n  nested: object\n---\nBody\n',
    );
    await writeSkillFile(
      paths.skillsDir,
      'name-mismatch',
      '---\nname: other-name\ndescription: Does not match dir\n---\nBody\n',
    );
    await writeSkillFile(
      paths.skillsDir,
      'desc-too-long',
      `---\nname: desc-too-long\ndescription: ${'a'.repeat(1025)}\n---\nBody\n`,
    );
    await writeSkillFile(
      paths.skillsDir,
      'bad-utf8',
      Buffer.concat([
        Buffer.from('---\nname: bad-utf8\ndescription: Invalid bytes\n---\n'),
        Buffer.from([0xff, 0xfe, 0xfd]),
      ]),
    );

    const skills = await scanSkills(paths, []);
    for (const dirName of [
      'yaml-alias',
      'yaml-tag',
      'yaml-dup',
      'yaml-obj',
      'name-mismatch',
      'desc-too-long',
      'bad-utf8',
    ]) {
      const skill = skills.find((s) => s.name === dirName);
      assert.ok(skill, `expected entry for ${dirName}`);
      assert.equal(skill.state, 'invalid', `expected ${dirName} to be invalid`);
    }
  });

  it('enforces reference byte/file/depth caps and reports unsupported scripts/hooks/grants without executing them', async () => {
    const base = await makeTempDir();
    const paths = resolveRuntimePaths({
      HOME: base,
      XDG_CONFIG_HOME: path.join(base, 'config'),
      XDG_DATA_HOME: path.join(base, 'data'),
      XDG_RUNTIME_DIR: path.join(base, 'run'),
    });
    await fs.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });

    // Unsupported scripts/hooks/tool grants reported as warnings while skill stays valid
    const warnDir = await writeSkillFile(
      paths.skillsDir,
      'with-warnings',
      [
        '---',
        'name: with-warnings',
        'description: Procedure with unsupported metadata.',
        'allowed-tools: bash,sudo',
        'hooks: on-start',
        '---',
        '',
        'Check free memory.',
      ].join('\n'),
      {
        'references/guide.txt': 'Use free -h.\n',
      },
    );
    await fs.mkdir(path.join(warnDir, 'scripts'), { mode: 0o700 });
    await fs.writeFile(path.join(warnDir, 'scripts', 'run.sh'), '#!/bin/sh\nexit 1\n', {
      mode: 0o700,
    });

    // Combined references > 262144 bytes -> invalid
    await writeSkillFile(
      paths.skillsDir,
      'refs-too-big',
      '---\nname: refs-too-big\ndescription: Huge refs.\n---\nBody.\n',
      {
        'references/a.md': 'a'.repeat(150000),
        'references/b.md': 'b'.repeat(150000),
      },
    );

    // Depth > 4 -> invalid
    await writeSkillFile(
      paths.skillsDir,
      'too-deep',
      '---\nname: too-deep\ndescription: Nested too deeply.\n---\nBody.\n',
      {
        'references/a/b/c/d/deep.md': 'deep',
      },
    );

    // > 64 files -> invalid
    const manyRefs: Record<string, string> = {};
    for (let i = 0; i < 65; i += 1) {
      manyRefs[`references/f-${String(i).padStart(2, '0')}.md`] = `ref ${i}`;
    }
    await writeSkillFile(
      paths.skillsDir,
      'too-many-files',
      '---\nname: too-many-files\ndescription: Too many files.\n---\nBody.\n',
      manyRefs,
    );

    const skills = await scanSkills(paths, []);
    const withWarnings = skills.find((s) => s.name === 'with-warnings');
    assert.ok(withWarnings);
    assert.equal(withWarnings.state, 'disabled');
    assert.ok(withWarnings.warnings.some((w) => w.code === 'UNSUPPORTED_TOOL_GRANT'));
    assert.ok(withWarnings.warnings.some((w) => w.code === 'UNSUPPORTED_HOOK'));
    assert.ok(withWarnings.warnings.some((w) => w.code === 'UNSUPPORTED_SCRIPTS'));
    assert.equal(withWarnings.references.length, 1);
    assert.equal(withWarnings.references[0]?.path, 'references/guide.txt');

    assert.equal(skills.find((s) => s.name === 'refs-too-big')?.state, 'invalid');
    assert.equal(skills.find((s) => s.name === 'too-deep')?.state, 'invalid');
    assert.equal(skills.find((s) => s.name === 'too-many-files')?.state, 'invalid');
  });

  it('computes source- and content-sensitive digests and validates reads against tampering', async () => {
    const base = await makeTempDir();
    const paths = resolveRuntimePaths({
      HOME: base,
      XDG_CONFIG_HOME: path.join(base, 'config'),
      XDG_DATA_HOME: path.join(base, 'data'),
      XDG_RUNTIME_DIR: path.join(base, 'run'),
    });
    const extA = path.join(base, 'ext-a');
    const extB = path.join(base, 'ext-b');
    await fs.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(extA, { recursive: true, mode: 0o700 });
    await fs.mkdir(extB, { recursive: true, mode: 0o700 });

    const content = '---\nname: check-net\ndescription: Inspect interfaces.\n---\nRun ip addr.\n';
    await writeSkillFile(extA, 'check-net', content, { 'references/notes.md': 'v1' });
    await writeSkillFile(extB, 'check-net', content, { 'references/notes.md': 'v1' });

    const [fromA] = await scanSkills(paths, [extA]);
    const [fromB] = await scanSkills(paths, [extB]);
    assert.ok(fromA && fromB);
    assert.notEqual(fromA.id, fromB.id);
    assert.notEqual(fromA.digest, fromB.digest);
    // Source label must not leak private absolute path
    assert.equal(fromA.source.includes(base), false);

    // Valid readSkill succeeds
    const bundle = await readSkill({ id: fromA.id, digest: fromA.digest }, paths, [extA]);
    assert.equal(bundle.name, 'check-net');
    assert.equal(bundle.body.trim(), 'Run ip addr.');
    assert.equal(bundle.references.length, 1);
    assert.equal(bundle.references[0]?.content, 'v1');

    // Editing a reference invalidates the digest on readSkill
    await fs.writeFile(path.join(extA, 'check-net', 'references', 'notes.md'), 'v2', {
      mode: 0o600,
    });
    await assert.rejects(
      () => readSkill({ id: fromA.id, digest: fromA.digest }, paths, [extA]),
      /digest/i,
    );
  });

  it('does not create an orphan directory on missing replacement target, detects ctimeMs metadata changes during read, and omits raw paths from validateExternalRootPath errors (M4a minors #1, #2, #3)', async () => {
    const base = await makeTempDir('tilde-skills-minors-');
    const paths = resolveRuntimePaths({
      HOME: base,
      XDG_CONFIG_HOME: path.join(base, 'config'),
      XDG_DATA_HOME: path.join(base, 'data'),
      XDG_RUNTIME_DIR: path.join(base, 'run'),
    });
    await fs.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });

    // Minor #1: replacement targeting a missing skill must fail without creating an orphan directory
    await assert.rejects(
      () =>
        writeSkillFileAtomically(
          paths,
          'missing-skill',
          '---\nname: missing-skill\ndescription: Does not exist.\n---\n\nBody.\n',
          {
            isReplacement: true,
            expectedExistingDigest: 'sha256:0000',
          },
        ),
      (err: unknown) => err instanceof SkillFileError && err.code === 'SKILL_CHANGED_DURING_READ',
    );
    await assert.rejects(
      () => fs.lstat(path.join(paths.skillsDir, 'missing-skill')),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT',
    );

    // Minor #2: readBoundedRegularFile must reject ctimeMs metadata change (e.g. chmod during read)
    const metaDir = await writeSkillFile(
      paths.skillsDir,
      'meta-check',
      '---\nname: meta-check\ndescription: Metadata check.\n---\n\nBody.\n',
    );
    const metaFile = path.join(metaDir, 'SKILL.md');
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    await assert.rejects(
      () =>
        readBoundedRegularFile(metaFile, expectedUid, 65_536, 'tilde/meta-check/SKILL.md', (fp) => {
          Atomics.wait(waitBuf, 0, 0, 15);
          chmodSync(fp, 0o400);
        }),
      (err: unknown) => err instanceof SkillFileError && err.code === 'SKILL_CHANGED_DURING_READ',
    );
    await fs.chmod(metaFile, 0o600);

    // Minor #3: validateExternalRootPath error text must not echo the raw filesystem path
    const missingRoot = path.join(base, 'secret-missing-external-root-99999');
    await assert.rejects(
      () => validateExternalRootPath(missingRoot),
      (err: unknown) => {
        assert.ok(err instanceof SkillFileError);
        assert.equal(err.code, 'SKILL_UNSAFE_PATH');
        assert.equal(err.message.includes('secret-missing-external-root-99999'), false);
        assert.equal(err.message.includes(base), false);
        return true;
      },
    );
  });
});
