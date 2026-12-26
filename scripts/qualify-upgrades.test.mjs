import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rehearseUpgrade } from './qualify-upgrades.mjs';

test('legacy rehearsal refuses an unmarked fixture, unrelated tag or wrong archive before installation', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-rehearsal-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const archivePath = path.join(fixtureRoot, 'candidate.tar.gz');
  const options = { fixtureRoot, tag: 'v0.2.1', archivePath, sha256: '0'.repeat(64), offline: true };
  await assert.rejects(rehearseUpgrade(options), /fixture/);
  await fs.writeFile(path.join(fixtureRoot, '.tilde-fixture'), '');
  await assert.rejects(rehearseUpgrade({ ...options, tag: 'HEAD' }), /tag/);
  await fs.writeFile(archivePath, 'wrong archive');
  await assert.rejects(rehearseUpgrade(options), /SHA-256/);
  assert.deepEqual((await fs.readdir(fixtureRoot)).sort(), ['.tilde-fixture', 'candidate.tar.gz']);
});
