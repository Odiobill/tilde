import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const INSTALL_SCRIPT = path.join(SCRIPT_DIR, 'install.sh');
const ICON_SOURCE = path.join(REPO_ROOT, 'apps', 'web', 'public', 'tilde.svg');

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
    delete env.HYPRLAND_INSTANCE_SIGNATURE;
    delete env.SWAYSOCK;
    delete env.XDG_CURRENT_DESKTOP;
    delete env.DESKTOP_SESSION;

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

test('--help exits 0 and documents key flags', () => {
  const result = runInstall(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--desktop/);
  assert.match(result.stdout, /--headless/);
  assert.match(result.stdout, /--print-desktop/);
  assert.match(result.stdout, /--print-unit/);
  assert.match(result.stdout, /--prefix/);
  assert.match(result.stdout, /--no-systemd/);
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

test('--print-desktop renders tilde.desktop for the given prefix', () => {
  const result = runInstall(['--print-desktop', '--prefix', '/opt/t/']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[Desktop Entry\]/);
  assert.match(result.stdout, /^Name=Tilde$/m);
  assert.match(result.stdout, /^Comment=Local Linux personal assistant$/m);
  assert.match(result.stdout, /^Exec=\/opt\/t\/bin\/tilde web --app$/m);
  assert.match(result.stdout, /^Icon=tilde$/m);
  assert.match(result.stdout, /^Terminal=false$/m);
  assert.match(result.stdout, /^Type=Application$/m);
  assert.match(result.stdout, /^Categories=Utility;System;$/m);
  assert.match(result.stdout, /^StartupWMClass=tilde$/m);
});

test('--print-desktop quotes paths containing spaces and escapes field codes', () => {
  const result = runInstall(['--print-desktop', '--prefix', '/opt/my tilde']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Exec="\/opt\/my tilde\/bin\/tilde" web --app$/m);

  const percent = runInstall(['--print-desktop', '--prefix', '/opt/100%tilde']);
  assert.equal(percent.status, 0, percent.stderr);
  assert.match(percent.stdout, /^Exec=\/opt\/100%%tilde\/bin\/tilde web --app$/m);

  const backslash = runInstall(['--print-desktop', '--prefix', '/opt/a\\b']);
  assert.equal(backslash.status, 0, backslash.stderr);
  assert.match(backslash.stdout, /^Exec="\/opt\/a\\\\\\\\b\/bin\/tilde" web --app$/m);

  const dollar = runInstall(['--print-desktop', '--prefix', '/opt/$home']);
  assert.equal(dollar.status, 0, dollar.stderr);
  assert.match(dollar.stdout, /^Exec="\/opt\/\\\\\$home\/bin\/tilde" web --app$/m);

  const quote = runInstall(['--print-desktop', '--prefix', '/opt/a"b']);
  assert.equal(quote.status, 0, quote.stderr);
  assert.match(quote.stdout, /^Exec="\/opt\/a\\\\"b\/bin\/tilde" web --app$/m);

  const backtick = runInstall(['--print-desktop', '--prefix', '/opt/a`b']);
  assert.equal(backtick.status, 0, backtick.stderr);
  assert.match(backtick.stdout, /^Exec="\/opt\/a\\\\`b\/bin\/tilde" web --app$/m);
});

test('--desktop installs pure-TS web workspace, tilde.desktop, tilde.svg, and prints shortcut hint', async () => {
  await withTempInstallEnv(async ({ prefixDir, npmLog, env }) => {
    const result = runInstall(['--desktop', '--prefix', prefixDir, '--no-systemd'], {
      ...env,
      XDG_CURRENT_DESKTOP: 'Hyprland',
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const desktopPath = path.join(prefixDir, 'share', 'applications', 'tilde.desktop');
    const iconPath = path.join(prefixDir, 'share', 'icons', 'hicolor', 'scalable', 'apps', 'tilde.svg');
    const [desktopStat, iconStat, desktopContent, iconContent, expectedIcon, npmCalls] =
      await Promise.all([
        fs.stat(desktopPath),
        fs.stat(iconPath),
        fs.readFile(desktopPath, 'utf8'),
        fs.readFile(iconPath, 'utf8'),
        fs.readFile(ICON_SOURCE, 'utf8'),
        fs.readFile(npmLog, 'utf8'),
      ]);

    assert.equal(desktopStat.mode & 0o777, 0o644);
    assert.equal(iconStat.mode & 0o777, 0o644);
    assert.match(desktopContent, new RegExp(`^Exec=${prefixDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bin/tilde web --app$`, 'm'));
    assert.match(desktopContent, /^Icon=tilde$/m);
    assert.equal(iconContent, expectedIcon);

    for (const relPath of [
      'lib/tilde/apps/web/package.json',
      'lib/tilde/apps/web/dist/server/main.js',
      'lib/tilde/apps/web/public/index.html',
      'lib/tilde/apps/web/public/tilde.svg',
      'bin/tilde',
      'bin/tilde-agentd',
    ]) {
      await fs.access(path.join(prefixDir, relPath));
    }

    assert.match(npmCalls, /ci --ignore-scripts/);
    assert.match(npmCalls, /run build/);
    assert.match(npmCalls, /ci --omit=dev --ignore-scripts/);
    assert.match(result.stdout, /Hyprland/);
    assert.match(result.stdout, /web --app/);
  });
});

test('--headless installs apps/web but skips tilde.desktop and tilde.svg', async () => {
  await withTempInstallEnv(async ({ prefixDir, env }) => {
    const result = runInstall(['--headless', '--prefix', prefixDir, '--no-systemd'], env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    await fs.access(path.join(prefixDir, 'lib/tilde/apps/web/dist/server/main.js'));
    await fs.access(path.join(prefixDir, 'lib/tilde/apps/web/public/tilde.svg'));

    await assert.rejects(
      fs.access(path.join(prefixDir, 'share', 'applications', 'tilde.desktop')),
      { code: 'ENOENT' },
    );
    await assert.rejects(
      fs.access(path.join(prefixDir, 'share', 'icons', 'hicolor', 'scalable', 'apps', 'tilde.svg')),
      { code: 'ENOENT' },
    );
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
