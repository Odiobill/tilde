import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = path.join(SCRIPT_DIR, 'install.sh');

function runInstall(args = []) {
  return spawnSync(INSTALL_SCRIPT, args, {
    encoding: 'utf8',
  });
}

test('install.sh is executable and passes sh -n syntax check', async () => {
  const stats = await fs.stat(INSTALL_SCRIPT);
  assert.equal((stats.mode & 0o111) !== 0, true, 'install.sh must be executable');

  const check = spawnSync('sh', ['-n', INSTALL_SCRIPT], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});

test('--help exits 0 and documents key flags', () => {
  const result = runInstall(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--headless/);
  assert.match(result.stdout, /--prefix/);
  assert.match(result.stdout, /--no-systemd/);
});

test('--desktop exits 2 with Milestone 3 notice', () => {
  const result = runInstall(['--desktop']);
  assert.equal(result.status, 2);
  assert.match(`${result.stdout}${result.stderr}`, /Desktop install arrives with Milestone 3\./);
});

test('unknown flags exit 2', () => {
  const result = runInstall(['--bogus']);
  assert.equal(result.status, 2);
});

test('--print-unit renders the systemd user unit for the given prefix', () => {
  const result = runInstall(['--print-unit', '--prefix', '/opt/t']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /ExecStart=\/bin\/sh -lc 'exec "\$0" --foreground' \/opt\/t\/bin\/tilde-agentd/,
  );
  assert.match(result.stdout, /WantedBy=default\.target/);
});

test('install.sh contains no native toolchain or GUI library references', async () => {
  const content = await fs.readFile(INSTALL_SCRIPT, 'utf8');
  for (const term of ['gcc', 'g++', 'cmake', 'cargo', 'rustc', 'webkit', 'gtk']) {
    assert.equal(
      content.toLowerCase().includes(term),
      false,
      `scripts/install.sh must not mention "${term}"`,
    );
  }
});
