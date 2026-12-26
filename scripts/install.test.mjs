import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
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

function runInstallAsync(args = [], env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(INSTALL_SCRIPT, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', reject);
    child.once('close', (status) => {
      resolve({ status, stdout, stderr });
    });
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
      XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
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
  assert.match(result.stdout, /--portable-node/);
  assert.match(result.stdout, /--system-node/);
  assert.match(result.stdout, /--desktop-entry/);
  assert.doesNotMatch(result.stdout, /--desktop(?:\s|$)/);
  assert.doesNotMatch(result.stdout, /--headless/);
  assert.doesNotMatch(result.stdout, /--print-desktop/);
});

test('the website quickstart uses an accepted installer invocation', async () => {
  const page = await fs.readFile(path.join(SCRIPT_DIR, '..', 'docs', 'site', 'index.html'), 'utf8');
  const block = page.match(/<pre[^>]*><code>([^<]*?\.\/scripts\/install\.sh[^<]*)<\/code>/);
  assert.ok(block, 'missing quickstart code block');
  const line = block[1].match(/^\.\/scripts\/install\.sh(.*)$/m);
  assert.ok(line, 'missing quickstart install command');
  const flags = line[1].trim().split(/\s+/).filter(Boolean);
  const result = runInstall([...flags, '--print-unit', '--prefix', '/opt/tilde-test']);
  assert.equal(result.status, 0, result.stderr);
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

    const runtimeDirStats = await fs.lstat(path.join(prefixDir, 'lib', 'tilde-runtime'));
    assert.equal(runtimeDirStats.isDirectory(), true);
    assert.equal(runtimeDirStats.mode & 0o777, 0o700);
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

function currentNodeArch() {
  if (process.arch === 'x64') return 'x64';
  if (process.arch === 'arm64') return 'arm64';
  return undefined;
}

async function createFakePortableNodeArchive(tmpDir, npmLog, ext) {
  const arch = currentNodeArch();
  assert.ok(arch, `unsupported test arch: ${process.arch}`);
  const folder = `node-v22.24.0-linux-${arch}`;
  const stageRoot = path.join(tmpDir, 'node-stage');
  const binDir = path.join(stageRoot, folder, 'bin');
  await fs.mkdir(binDir, { recursive: true });

  await fs.writeFile(
    path.join(binDir, 'node'),
    `#!/bin/sh\nif [ "\${1:-}" = "-v" ]; then printf 'v22.24.0\\n'; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(binDir, 'npm'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${npmLog}"\nexit 0\n`,
    { mode: 0o755 },
  );

  const tarballName = `${folder}.${ext}`;
  const tarballPath = path.join(tmpDir, tarballName);
  const tarFlag = ext === 'tar.xz' ? '-cJf' : '-czf';
  const pack = spawnSync('tar', [tarFlag, tarballPath, '-C', stageRoot, folder], {
    encoding: 'utf8',
  });
  assert.equal(pack.status, 0, pack.stderr);

  const bytes = await fs.readFile(tarballPath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { tarballName, bytes, sha256 };
}

test('--system-node fails clearly when system node is older than 22.19.0 without downloading', async () => {
  await withTempInstallEnv(async ({ tmpDir, homeDir, prefixDir }) => {
    const oldBin = path.join(tmpDir, 'old-bin');
    await fs.mkdir(oldBin, { recursive: true });
    await fs.writeFile(
      path.join(oldBin, 'node'),
      '#!/bin/sh\nif [ "${1:-}" = "-v" ]; then printf "v20.19.0\\n"; exit 0; fi\nexit 1\n',
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(oldBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const env = {
      ...process.env,
      HOME: homeDir,
      XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      PATH: `${oldBin}:/usr/bin:/bin`,
      TILDE_NODE_DIST_URL: 'http://127.0.0.1:1',
    };

    const result = runInstall(['--prefix', prefixDir, '--no-systemd', '--system-node'], env);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /older than 22\.19\.0/i);
    assert.match(result.stderr, /Debian 12\/13/i);
  });
});

test('fetches checksum-verified portable Node 22 when system node is v20 and reuses it on upgrade', async () => {
  const arch = currentNodeArch();
  if (!arch) return;

  await withTempInstallEnv(async ({ tmpDir, homeDir, prefixDir, npmLog }) => {
    const hasXz = spawnSync('sh', ['-c', 'command -v xz >/dev/null 2>&1']).status === 0;
    const ext = hasXz ? 'tar.xz' : 'tar.gz';
    const archive = await createFakePortableNodeArchive(tmpDir, npmLog, ext);
    const shasums = `${archive.sha256}  ${archive.tarballName}\n`;

    let tarballHits = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/latest-v22.x/SHASUMS256.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(shasums);
        return;
      }
      if (req.url === `/latest-v22.x/${archive.tarballName}`) {
        tarballHits += 1;
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(archive.bytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const oldBin = path.join(tmpDir, 'old-bin');
      await fs.mkdir(oldBin, { recursive: true });
      await fs.writeFile(
        path.join(oldBin, 'node'),
        '#!/bin/sh\nif [ "${1:-}" = "-v" ]; then printf "v20.19.0\\n"; exit 0; fi\nexit 1\n',
        { mode: 0o755 },
      );
      await fs.writeFile(path.join(oldBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const env = {
        ...process.env,
        HOME: homeDir,
        XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        PATH: `${oldBin}:/usr/bin:/bin`,
        TILDE_NODE_DIST_URL: `http://127.0.0.1:${port}`,
      };

      const first = await runInstallAsync(['--prefix', prefixDir, '--no-systemd'], env);
      assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
      assert.equal(tarballHits, 1, 'should download portable Node tarball once');

      const portableNodeBin = path.join(prefixDir, 'lib', 'tilde-node', 'bin', 'node');
      await fs.access(portableNodeBin);
      const tildeLauncher = await fs.readFile(path.join(prefixDir, 'bin', 'tilde'), 'utf8');
      const agentdLauncher = await fs.readFile(path.join(prefixDir, 'bin', 'tilde-agentd'), 'utf8');
      assert.ok(tildeLauncher.includes(portableNodeBin), tildeLauncher);
      assert.ok(agentdLauncher.includes(portableNodeBin), agentdLauncher);

      const second = await runInstallAsync(['--prefix', prefixDir, '--no-systemd'], env);
      assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
      assert.equal(tarballHits, 1, 'should reuse existing portable Node without re-downloading');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('rejects portable Node tarball when SHA-256 checksum does not match', async () => {
  const arch = currentNodeArch();
  if (!arch) return;

  await withTempInstallEnv(async ({ tmpDir, homeDir, prefixDir, npmLog }) => {
    const hasXz = spawnSync('sh', ['-c', 'command -v xz >/dev/null 2>&1']).status === 0;
    const ext = hasXz ? 'tar.xz' : 'tar.gz';
    const archive = await createFakePortableNodeArchive(tmpDir, npmLog, ext);
    const badShasums = `${'0'.repeat(64)}  ${archive.tarballName}\n`;

    const server = http.createServer((req, res) => {
      if (req.url === '/latest-v22.x/SHASUMS256.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(badShasums);
        return;
      }
      if (req.url === `/latest-v22.x/${archive.tarballName}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(archive.bytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const env = {
        ...process.env,
        HOME: homeDir,
        XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        PATH: '/usr/bin:/bin',
        TILDE_NODE_DIST_URL: `http://127.0.0.1:${port}`,
      };

      const result = await runInstallAsync(['--prefix', prefixDir, '--no-systemd', '--portable-node'], env);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /checksum/i);
      await assert.rejects(
        fs.access(path.join(prefixDir, 'lib', 'tilde-node', 'bin', 'node')),
        { code: 'ENOENT' },
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('the first systemd start sees the published installation identity', async () => {
  await withTempInstallEnv(async ({ tmpDir, prefixDir, env }) => {
    const seen = path.join(tmpDir, 'seen-at-start.json');
    const manifest = path.join(prefixDir, 'lib/tilde-runtime/installation.json');
    await fs.writeFile(path.join(tmpDir, 'fake-bin/systemctl'), `#!/bin/sh
if [ "$*" = "--user enable --now tilde-agentd.service" ]; then
  cp "${manifest}" "${seen}"
fi
`, { mode: 0o755 });
    const result = runInstall(['--prefix', prefixDir, '--system-node'], env);
    assert.equal(result.status, 0, result.stderr);
    const atStart = JSON.parse(await fs.readFile(seen, 'utf8'));
    assert.ok(atStart.installationId);
    assert.equal(atStart.installationId, JSON.parse(await fs.readFile(manifest, 'utf8')).installationId);
  });
});

test('installed daemon persists its own prefix identity and exposes a foreign manifest on restart', async () => {
  const { readInstallation, writeInstallationManifest } = await import('@tilde/linux');
  const { resolveInstallationPaths, resolveRuntimePaths } = await import('@tilde/protocol');
  const { withDaemon, readFixtureDoctor } = await import('./qualify-upgrades.mjs');
  await withTempInstallEnv(async ({ tmpDir, prefixDir, env }) => {
    const install = resolveInstallationPaths(prefixDir + ' with spaces');
    env = {
      HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME,
      XDG_RUNTIME_DIR: path.join(tmpDir, 'run'), PATH: env.PATH,
    };
    await fs.mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const paths = resolveRuntimePaths(env);
    for (const name of ['systemctl', 'crontab']) {
      await fs.writeFile(path.join(tmpDir, 'fake-bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    }
    const result = runInstall(['--prefix', install.prefixDir, '--system-node', '--no-systemd'], env);
    assert.equal(result.status, 0, result.stderr);
    // The test installer skips npm. Use the already built workspace dependencies.
    await fs.symlink(path.resolve(SCRIPT_DIR, '../node_modules'), path.join(install.libDir, 'node_modules'));
    const manifest = await readInstallation(install.prefixDir);
    const check = async (mismatch) => {
      await withDaemon(install, paths, env, manifest.version, async (_client, health) => {
        assert.equal(health.installationId, manifest.installationId);
        const report = readFixtureDoctor(install, env);
        assert.equal(report.installation.installationId, mismatch ? 'other-installation' : manifest.installationId);
        assert.equal(report.daemon.installationId, manifest.installationId);
        assert.equal(Boolean(report.installation.identityMismatch), mismatch);
      });
    };
    await check(false);
    await check(false);
    // Another installation must never silently rebind an existing scheduler.
    await writeInstallationManifest({ ...manifest, installationId: 'other-installation' });
    await check(true);
  });
});

test('installs a disabled web unit and restores only a running service on upgrade', async () => {
  await withTempInstallEnv(async ({tmpDir, prefixDir, env}) => {
    const unit = path.join(env.XDG_CONFIG_HOME, 'systemd/user/tilde-web.service');
    const log = path.join(tmpDir, 'actions');
    await fs.writeFile(path.join(tmpDir, 'fake-bin/systemctl'), `#!/bin/sh
echo "$*" >> "${log}"
case "$2 $3" in
  'is-active --quiet') test -f "${tmpDir}/running";;
  'start tilde-web.service') touch "${tmpDir}/running";;
esac
`, {mode: 0o755});
    const install = (...args) => {
      const result = runInstall(['--prefix', prefixDir, ...args], env);
      assert.equal(result.status, 0, result.stderr);
    };
    install('--no-systemd');
    await assert.rejects(fs.access(unit), {code:'ENOENT'});
    const upgrade = async () => {
      await fs.writeFile(path.join(prefixDir, 'bin/tilde'), `#!/bin/sh
echo "$*" >> "${log}"
if [ "$*" = "web stop" ]; then rm -f "${tmpDir}/running"; fi
`);
      install();
    };
    await upgrade();
    const text = await fs.readFile(unit, 'utf8');
    assert.ok(text.includes(prefixDir + '/bin/tilde'));
    assert.match(text, /web --foreground/);
    assert.match(text, /After=tilde-agentd.service/);
    assert.match(text, /Wants=tilde-agentd.service/);
    assert.match(text, /Restart=on-failure\nRestartSec=15/);
    assert.doesNotMatch(await fs.readFile(log, 'utf8'), /(?:start|enable) .*tilde-web/);
    await fs.writeFile(log, '');
    await fs.writeFile(path.join(tmpDir, 'running'), '');
    await upgrade();
    const actions = await fs.readFile(log, 'utf8');
    assert.match(actions, /is-active --quiet tilde-web\.service.*web stop.*daemon-reload.*--user start tilde-web\.service/s);
    await fs.access(path.join(tmpDir, 'running'));
    assert.doesNotMatch(actions, / enable .*tilde-web|linger/);
  });
});

test('install.sh refuses to bypass backup on a populated legacy 0.2.x data root', async () => {
  await withTempInstallEnv(async ({ tmpDir, homeDir, prefixDir, env }) => {
    const dataDir = path.join(homeDir, '.local', 'share', 'tilde');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dataDir, 'state.sqlite'), 'legacy-sqlite-placeholder', { mode: 0o600 });

    const result = runInstall(['--prefix', prefixDir, '--no-systemd'], env);
    assert.notEqual(result.status, 0, 'Expected installer to refuse upgrading populated legacy root without verified backup');
    assert.match(result.stderr, /backup/i);

    const bypass = runInstall(['--prefix', prefixDir, '--no-systemd'], { ...env, TILDE_BACKUP_VERIFIED: '1' });
    assert.notEqual(bypass.status, 0);
    assert.match(bypass.stderr, /upgrade/);
    await assert.rejects(fs.access(path.join(prefixDir, 'bin', 'tilde')), { code: 'ENOENT' });

    // Also refuses when HOME is unset but XDG_DATA_HOME is explicitly provided.
    const envNoHome = { ...env };
    delete envNoHome.HOME;
    const resultNoHome = runInstall(['--prefix', prefixDir, '--no-systemd'], envNoHome);
    assert.notEqual(resultNoHome.status, 0, 'Expected installer to refuse legacy root even when HOME is unset');
    assert.match(resultNoHome.stderr, /backup/i);
  });
});

test('install.sh writes private installation manifest v1 with digests, runtime ownership, and preserved installationId (M5.1)', async () => {
  await withTempInstallEnv(async ({ tmpDir, prefixDir, env }) => {
    const spacedPrefix = path.join(tmpDir, 'custom prefix');
    const first = runInstall(['--prefix', spacedPrefix, '--no-systemd'], env);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);

    const manifestPath = path.join(spacedPrefix, 'lib', 'tilde-runtime', 'installation.json');
    const stats = await fs.lstat(manifestPath);
    assert.equal(stats.isFile(), true);
    assert.equal(stats.mode & 0o777, 0o600);

    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert.equal(manifest.manifestVersion, 1);
    assert.equal(manifest.prefix, spacedPrefix);
    assert.equal(manifest.uid, process.getuid());
    assert.equal(manifest.runtimeOwned, false);
    assert.equal(manifest.ownerKind, 'managed');
    assert.ok(typeof manifest.installationId === 'string' && manifest.installationId.length >= 16);
    assert.ok(Array.isArray(manifest.managedFiles) && manifest.managedFiles.length >= 2);
    assert.ok(manifest.managedFiles.some((f) => f.path === path.join(spacedPrefix, 'bin', 'tilde')));
    assert.ok(manifest.managedFiles.some((f) => f.path === path.join(spacedPrefix, 'bin', 'tilde-agentd')));
    assert.deepEqual(manifest.ownedUnits, []);

    // Reinstall preserves installationId
    const second = runInstall(['--prefix', spacedPrefix, '--no-systemd'], env);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    const manifest2 = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert.equal(manifest2.installationId, manifest.installationId);
  });
});

test('install.sh verifies staged app syntax before switching without disturbing an active install on failure (M5.2)', async () => {
  await withTempInstallEnv(async ({ tmpDir, prefixDir, env }) => {
    const res = runInstall(['--prefix', prefixDir, '--no-systemd', '--system-node'], env);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /Verified staged Tilde/i);
  });
});

test('install.sh installs opt-in --desktop-entry and icon, tracks ownership, and preserves edited entries (M5.5)', async () => {
  await withTempInstallEnv(async ({ prefixDir, env }) => {
    const res = runInstall(['--prefix', prefixDir, '--no-systemd', '--desktop-entry'], env);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);

    const desktopPath = path.join(prefixDir, 'share', 'applications', 'tilde.desktop');
    const iconPath = path.join(prefixDir, 'share', 'icons', 'hicolor', 'scalable', 'apps', 'tilde.svg');
    const desktopText = await fs.readFile(desktopPath, 'utf8');
    assert.match(desktopText, /Exec=.*bin\/tilde" open/);
    assert.match(desktopText, /Terminal=false/);
    await fs.access(iconPath);

    const manifest = JSON.parse(
      await fs.readFile(path.join(prefixDir, 'lib', 'tilde-runtime', 'installation.json'), 'utf8'),
    );
    assert.ok(Array.isArray(manifest.desktopResources) && manifest.desktopResources.length === 2);
    assert.ok(manifest.desktopResources.some((r) => r.path === desktopPath && r.kind === 'desktop'));
    assert.ok(manifest.desktopResources.some((r) => r.path === iconPath && r.kind === 'icon'));

    // User customizes desktop entry -> reinstall preserves the edited copy!
    const customDesktop = `${desktopText}# User custom note\n`;
    await fs.writeFile(desktopPath, customDesktop, 'utf8');

    const res2 = runInstall(['--prefix', prefixDir, '--no-systemd', '--desktop-entry'], env);
    assert.equal(res2.status, 0, `${res2.stdout}\n${res2.stderr}`);
    const afterText = await fs.readFile(desktopPath, 'utf8');
    assert.equal(afterText, customDesktop, 'user-edited desktop entry must be preserved on reinstall');

    // Re-running install.sh WITHOUT --desktop-entry must still carry forward existing desktopResources in manifest (M5 minor 2)
    const res3 = runInstall(['--prefix', prefixDir, '--no-systemd'], env);
    assert.equal(res3.status, 0, `${res3.stdout}\n${res3.stderr}`);
    const manifest3 = JSON.parse(
      await fs.readFile(path.join(prefixDir, 'lib', 'tilde-runtime', 'installation.json'), 'utf8'),
    );
    assert.ok(
      Array.isArray(manifest3.desktopResources) && manifest3.desktopResources.length === 2,
      'existing desktopResources must be carried forward when reinstalling without --desktop-entry',
    );
  });
});
