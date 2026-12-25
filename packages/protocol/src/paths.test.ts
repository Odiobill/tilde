import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ensurePrivateDir, resolveRuntimePaths } from './paths.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-protocol-paths-'));
  tempDirs.push(dir);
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

describe('resolveRuntimePaths', () => {
  it('uses XDG_DATA_HOME, XDG_CONFIG_HOME, and XDG_RUNTIME_DIR when set to absolute paths', () => {
    const paths = resolveRuntimePaths(
      {
        HOME: '/home/tester',
        XDG_DATA_HOME: '/var/lib/custom-data',
        XDG_CONFIG_HOME: '/etc/custom-config',
        XDG_RUNTIME_DIR: '/run/user/1234',
      },
      1234,
    );

    assert.deepEqual(paths, {
      dataDir: '/var/lib/custom-data/tilde',
      stateDbPath: '/var/lib/custom-data/tilde/state.sqlite',
      workspaceDbPath: '/var/lib/custom-data/tilde/workspace.sqlite',
      memoryPath: '/var/lib/custom-data/tilde/memory.md',
      runsDir: '/var/lib/custom-data/tilde/runs',
      configDir: '/etc/custom-config/tilde',
      configPath: '/etc/custom-config/tilde/config.json',
      skillsDir: '/etc/custom-config/tilde/skills',
      workspaceManifestPath: '/etc/custom-config/tilde/workspace-manifest.json',
      defaultPiAuthPath: '/home/tester/.pi/agent/auth.json',
      socketDir: '/run/user/1234/tilde',
      socketPath: '/run/user/1234/tilde/agentd.sock',
      webStatePath: '/run/user/1234/tilde/web.json',
      webAccessPath: '/var/lib/custom-data/tilde/web-access.sqlite',
      webAccessMarkerPath: '/etc/custom-config/tilde/web-access.json',
      webLockPath: '/run/user/1234/tilde/web.lock',
      maintenancePath: '/var/lib/custom-data/tilde/maintenance.lock',
    });
  });

  it('falls back to /tmp/tilde-<uid> when XDG_RUNTIME_DIR is unset', () => {
    const paths = resolveRuntimePaths({ HOME: '/home/tester' }, 4321);

    assert.equal(paths.dataDir, '/home/tester/.local/share/tilde');
    assert.equal(paths.configDir, '/home/tester/.config/tilde');
    assert.equal(paths.defaultPiAuthPath, '/home/tester/.pi/agent/auth.json');
    assert.equal(paths.socketDir, '/tmp/tilde-4321');
    assert.equal(paths.socketPath, '/tmp/tilde-4321/agentd.sock');
    assert.equal(paths.webStatePath, '/tmp/tilde-4321/web.json');
    assert.equal(paths.webAccessPath, '/home/tester/.local/share/tilde/web-access.sqlite');
    assert.equal(paths.webAccessMarkerPath, '/home/tester/.config/tilde/web-access.json');
    assert.equal(paths.webLockPath, '/tmp/tilde-4321/web.lock');
  });

  it('resolves webStatePath under XDG_RUNTIME_DIR and falls back to /tmp/tilde-<uid>', () => {
    assert.equal(
      resolveRuntimePaths({ HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000' }, 1000).webStatePath,
      '/run/user/1000/tilde/web.json',
    );
    assert.equal(
      resolveRuntimePaths({ HOME: '/home/u' }, 1000).webStatePath,
      '/tmp/tilde-1000/web.json',
    );
  });

  it('falls back to /tmp/tilde-<uid> when XDG_RUNTIME_DIR is relative or empty', () => {
    const relPaths = resolveRuntimePaths(
      {
        HOME: '/home/tester',
        XDG_DATA_HOME: 'relative/data',
        XDG_CONFIG_HOME: './relative/config',
        XDG_RUNTIME_DIR: 'relative/runtime',
      },
      555,
    );

    assert.equal(relPaths.dataDir, '/home/tester/.local/share/tilde');
    assert.equal(relPaths.configDir, '/home/tester/.config/tilde');
    assert.equal(relPaths.socketDir, '/tmp/tilde-555');
    assert.equal(relPaths.socketPath, '/tmp/tilde-555/agentd.sock');

    const emptyPaths = resolveRuntimePaths(
      {
        HOME: '/home/tester',
        XDG_RUNTIME_DIR: '',
      },
      555,
    );

    assert.equal(emptyPaths.socketDir, '/tmp/tilde-555');
    assert.equal(emptyPaths.socketPath, '/tmp/tilde-555/agentd.sock');
  });
});

describe('ensurePrivateDir', () => {
  it('creates a new nested directory with mode 0700', async () => {
    const base = await makeTempDir();
    const target = path.join(base, 'nested', 'private-dir');

    await ensurePrivateDir(target);

    const stats = await fs.lstat(target);
    assert.equal(stats.isDirectory(), true);
    assert.equal(stats.isSymbolicLink(), false);
    assert.equal(stats.mode & 0o777, 0o700);
  });

  it('accepts an existing 0700 directory owned by the expected uid', async () => {
    const base = await makeTempDir();
    const target = path.join(base, 'existing-0700');
    await fs.mkdir(target, { mode: 0o700 });
    await fs.chmod(target, 0o700);

    await ensurePrivateDir(target);

    const stats = await fs.lstat(target);
    assert.equal(stats.mode & 0o077, 0);
  });

  it('throws UNSAFE_PRIVATE_DIR when target path is a symlink to a directory', async () => {
    const base = await makeTempDir();
    const realDir = path.join(base, 'real');
    const linkPath = path.join(base, 'symlink-dir');
    await fs.mkdir(realDir, { mode: 0o700 });
    await fs.chmod(realDir, 0o700);
    await fs.symlink(realDir, linkPath);

    await assert.rejects(
      () => ensurePrivateDir(linkPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /UNSAFE_PRIVATE_DIR/);
        assert.equal((err as { code?: string }).code, 'UNSAFE_PRIVATE_DIR');
        return true;
      },
    );

    await assert.rejects(
      () => ensurePrivateDir(`${linkPath}/`),
      /UNSAFE_PRIVATE_DIR/,
    );
  });

  it('throws UNSAFE_PRIVATE_DIR when target path is a dangling symlink', async () => {
    const base = await makeTempDir();
    const linkPath = path.join(base, 'dangling-link');
    await fs.symlink(path.join(base, 'nonexistent'), linkPath);

    await assert.rejects(() => ensurePrivateDir(linkPath), /UNSAFE_PRIVATE_DIR/);
  });

  it('throws UNSAFE_PRIVATE_DIR when target path is a regular file', async () => {
    const base = await makeTempDir();
    const filePath = path.join(base, 'regular-file');
    await fs.writeFile(filePath, 'not a dir', { mode: 0o600 });

    await assert.rejects(() => ensurePrivateDir(filePath), /UNSAFE_PRIVATE_DIR/);
  });

  it('throws UNSAFE_PRIVATE_DIR when existing directory has group/other permissions (0755)', async () => {
    const base = await makeTempDir();
    const target = path.join(base, 'world-readable');
    await fs.mkdir(target, { mode: 0o755 });
    await fs.chmod(target, 0o755);

    await assert.rejects(
      () => ensurePrivateDir(target),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /UNSAFE_PRIVATE_DIR/);
        assert.equal((err as { code?: string }).code, 'UNSAFE_PRIVATE_DIR');
        return true;
      },
    );

    const statsAfter = await fs.lstat(target);
    assert.equal(statsAfter.mode & 0o777, 0o755);
  });

  it('throws UNSAFE_PRIVATE_DIR when owner uid does not match expectedUid', async () => {
    const base = await makeTempDir();
    const target = path.join(base, 'wrong-owner');
    await fs.mkdir(target, { mode: 0o700 });
    await fs.chmod(target, 0o700);
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : 0;

    await assert.rejects(
      () => ensurePrivateDir(target, currentUid + 1),
      /UNSAFE_PRIVATE_DIR/,
    );
  });
});
