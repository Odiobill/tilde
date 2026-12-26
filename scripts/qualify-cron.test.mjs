import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';
import { runCronQualification } from './qualify-cron.mjs';

const execute = promisify(execFile);
const sentinel = '# retain this job\nMAILTO=""\n40 1 * * * /bin/true\n';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-cron-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, '.tilde-fixture'), '');
  return root;
}

it('a fixture marker and opt-in alone cannot grant access to the account crontab', async (t) => {
  const root = await fixture(t);
  const marker = path.join(root, 'invoked');
  await fs.writeFile(path.join(root, 'crontab'), '#!/bin/sh\n: > "$PATH/invoked"\nexit 1\n', { mode: 0o700 });
  await assert.rejects(execute(process.execPath, ['scripts/qualify-cron.mjs', '--fixture', root], {
    env: { HOME: path.join(root, 'home', 'user'), PATH: root, TILDE_ALLOW_ISOLATED_CRON: '1' },
  }), { code: 1 });
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});

for (const [scenario, initial] of [['empty', ''], ['existing sentinel', sentinel], ['edit failure', sentinel], ['concurrent edit', sentinel]]) {
  it(`exercises the generated editor and restores the original crontab bytes (${scenario})`, async (t) => {
    const fixtureRoot = await fixture(t);
    const target = path.join(fixtureRoot, 'table');
    await fs.writeFile(target, initial);
    const edits = [];
    const cronRunner = {
      list: async () => ({ exitCode: 0, stdout: await fs.readFile(target, 'utf8'), stderr: '' }),
      edit: async (editor) => {
        await execute(editor, [target]);
        edits.push(await fs.readFile(target, 'utf8'));
        if (scenario === 'concurrent edit' && edits.length === 1) {
          await fs.appendFile(target, '# other editor\n');
        }
        return { exitCode: scenario === 'edit failure' && edits.length === 1 ? 1 : 0 };
      },
    };
    const run = runCronQualification({ fixtureRoot, allowIsolatedCron: true, cronRunner });
    if (scenario === 'edit failure') {
      await assert.rejects(run, /crontab -e exited/);
    } else if (scenario === 'concurrent edit') {
      await assert.rejects(run, /concurrent edits/);
    } else {
      const report = await run;
      const delivery = report.results.find((row) => row.id === 'cron-launcher-socket');
      assert.equal(delivery.outcome, 'pass');
      assert.equal(delivery.evidence.completedReports, 1);
      assert.equal(delivery.evidence.duplicateCode, 'ALREADY_CLAIMED');
      assert.equal(report.results.find((row) => row.id === 'cron-daemon-delivery').outcome, 'unrun');
    }
    assert.equal(edits.length, 2);
    assert.ok(edits[0].startsWith(initial + '# tilde schedule '));
    assert.equal(await fs.readFile(target, 'utf8'), scenario === 'concurrent edit' ? initial + '# other editor\n' : initial);
  });
}
