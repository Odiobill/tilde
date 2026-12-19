import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = path.join(SCRIPT_DIR, 'install.sh');

function runInstall(args = [], env = process.env) {
  return spawnSync(INSTALL_SCRIPT, args, {
    encoding: 'utf8',
    env,
  });
}

async function withTempInstallEnv(fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-install-test-'));
  const fakeBin = path.join(tmpDir, 'fake-bin');
  const homeDir = path.join(tmpDir, 'home');
  const prefixDir = path.join(tmpDir, 'prefix');
  const npmLog = path.join(tmpDir, 'npm.log');

  try {
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });

    const fakeNpm = path.join(fakeBin, 'npm');
    await fs.writeFile(
      fakeNpm,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${npmLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      PATH: `${fakeBin}:${path.dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    };

    await fn({ tmpDir, homeDir, prefixDir, npmLog, env });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test('install.sh is executable and passes sh -n syntax check', async () => {
  const stats = await fs.stat(INSTALL_SCRIPT);
  assert.equal((stats.mode & 0o111) !== 0, true, 'install.sh must be executable');

  const check = spawnSync('sh', ['-n', INSTALL_SCRIPT], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});

test('--help exits 0 and documents unified installer flags only', () => {
  const result = runInstall(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--prefix/);
  assert.match(result.stdout, /--no-systemd/);
  assert.match(result.stdout, /--print-unit/);
  assert.doesNotMatch(result.stdout, /--desktop/);
  assert.doesNotMatch(result.stdout, /--headless/);
  assert.doesNotMatch(result.stdout, /--print-desktop/);
});

test('unknown flags exit 2', () => {
  for (const flag of ['--bogus', '--headless', '--desktop', '--print-desktop']) {
    const result = runInstall([flag]);
    assert.equal(result.status, 2, `expected exit 2 for ${flag}`);
  }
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

test('unified install copies pure-TS workspaces including apps/web/public and skips desktop files', async () => {
  await withTempInstallEnv(async ({ prefixDir, npmLog, env }) => {
    const result = runInstall(['--prefix', prefixDir, '--no-systemd'], env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    for (const relPath of [
      'lib/tilde/packages/protocol/package.json',
      'lib/tilde/packages/linux/package.json',
      'lib/tilde/packages/core/package.json',
      'lib/tilde/apps/daemon/package.json',
      'lib/tilde/apps/cli/package.json',
      'lib/tilde/apps/web/package.json',
      'lib/tilde/apps/web/dist/server/main.js',
      'lib/tilde/apps/web/public/index.html',
      'lib/tilde/apps/web/public/tilde.svg',
      'bin/tilde',
      'bin/tilde-agentd',
    ]) {
      await fs.access(path.join(prefixDir, relPath));
    }

    await assert.rejects(
      fs.access(path.join(prefixDir, 'share', 'applications', 'tilde.desktop')),
      { code: 'ENOENT' },
    );
    await assert.rejects(
      fs.access(path.join(prefixDir, 'share', 'icons', 'hicolor', 'scalable', 'apps', 'tilde.svg')),
      { code: 'ENOENT' },
    );

    const npmCalls = await fs.readFile(npmLog, 'utf8');
    assert.match(npmCalls, /ci --ignore-scripts/);
    assert.match(npmCalls, /run build/);
    assert.match(npmCalls, /ci --omit=dev --ignore-scripts/);
    assert.doesNotMatch(result.stdout, /web --app/);
    assert.doesNotMatch(result.stdout, /tilde\.desktop/);
  });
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
