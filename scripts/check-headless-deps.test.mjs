import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const GATE_SCRIPT = path.join(SCRIPT_DIR, 'check-headless-deps.mjs');

async function createFixtureRoot(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-headless-deps-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  await Promise.all([
    fs.mkdir(path.join(root, 'node_modules'), { recursive: true }),
    fs.mkdir(path.join(root, 'packages', 'core'), { recursive: true }),
    fs.mkdir(path.join(root, 'apps', 'daemon'), { recursive: true }),
    fs.mkdir(path.join(root, 'apps', 'cli'), { recursive: true }),
    fs.mkdir(path.join(root, 'apps', 'web'), { recursive: true }),
  ]);

  const lock = {
    name: 'fixture',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'fixture' },
      ...(options.lockPackages ?? {}),
    },
  };
  await fs.writeFile(path.join(root, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);

  for (const relPath of options.files ?? []) {
    const absPath = path.join(root, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, '');
  }

  return root;
}

function runGate(args = []) {
  return spawnSync(process.execPath, [GATE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function violationLines(result) {
  return result.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

test('clean fixture passes with no output', async (t) => {
  const root = await createFixtureRoot(t);
  const result = runGate(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('flags binding.gyp under node_modules', async (t) => {
  const root = await createFixtureRoot(t, {
    files: ['node_modules/foo/binding.gyp'],
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /node_modules\/foo\/binding\.gyp/);
});

test('flags unexpected .node binary under node_modules', async (t) => {
  const root = await createFixtureRoot(t, {
    files: ['node_modules/bar/build/Release/x.node'],
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /node_modules\/bar\/build\/Release\/x\.node/);
});

test('allows pi-tui optional X11 clipboard .node prebuild alone', async (t) => {
  const root = await createFixtureRoot(t, {
    files: [
      'node_modules/@earendil-works/pi-tui/native/linux/prebuilds/linux-x64/linux-platform-x11.node',
    ],
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('flags non-allowlisted hasInstallScript lockfile entry', async (t) => {
  const root = await createFixtureRoot(t, {
    lockPackages: {
      'node_modules/sharp': { version: '0.33.0', hasInstallScript: true },
    },
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /node_modules\/sharp/);
});

test('allows protobufjs hasInstallScript lockfile entry', async (t) => {
  const root = await createFixtureRoot(t, {
    lockPackages: {
      'node_modules/protobufjs': { version: '7.4.0', hasInstallScript: true },
    },
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('flags forbidden lockfile package names', async (t) => {
  const root = await createFixtureRoot(t, {
    lockPackages: {
      'node_modules/electron': { version: '33.0.0' },
    },
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /electron/);
});

test('flags @tauri-apps/* lockfile packages', async (t) => {
  const root = await createFixtureRoot(t, {
    lockPackages: {
      'node_modules/@tauri-apps/cli': { version: '2.0.0' },
    },
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /@tauri-apps\/cli/);
});

test('flags Cargo.toml and CMakeLists.txt in headless packages and apps', async (t) => {
  const root = await createFixtureRoot(t, {
    files: ['apps/cli/Cargo.toml'],
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /apps\/cli\/Cargo\.toml/);
});

test('flags Cargo.toml and .node binaries in apps/web', async (t) => {
  const root = await createFixtureRoot(t, {
    files: ['apps/web/Cargo.toml', 'apps/web/foo.node'],
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  const lines = violationLines(result);
  assert.equal(lines.length, 2, result.stderr);
  assert.ok(lines.some((line) => /apps\/web\/foo\.node/.test(line)), result.stderr);
  assert.ok(lines.some((line) => /apps\/web\/Cargo\.toml/.test(line)), result.stderr);
});

test('reports one violation line per issue across all rules', async (t) => {
  const root = await createFixtureRoot(t, {
    files: [
      'node_modules/foo/binding.gyp',
      'node_modules/bar/build/Release/x.node',
      'apps/cli/Cargo.toml',
    ],
    lockPackages: {
      'node_modules/sharp': { version: '0.33.0', hasInstallScript: true },
      'node_modules/electron': { version: '33.0.0' },
    },
  });
  const result = runGate(['--root', root]);
  assert.equal(result.status, 1);
  assert.equal(violationLines(result).length, 5, result.stderr);
});

test('real repository root passes the headless dependency gate', () => {
  const result = runGate();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});
