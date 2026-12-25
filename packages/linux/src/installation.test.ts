import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveInstallationPaths, resolveRuntimePaths } from '@tilde/protocol';
import {
  computeFileSha256,
  inspectInstallation,
  planRemoval,
  readInstallation,
  validateInstallationManifest,
  writeInstallationManifest,
  type InstallationManifest,
} from './installation.js';

async function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-installation-test-'));
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('installation inventory and ownership (M5.1)', () => {
  it('custom prefix and different XDG roots produce one correct inventory', async () => {
    await withTempDir(async (root) => {
      const customPrefix = path.join(root, 'custom prefix with spaces');
      const dataHome = path.join(root, 'xdg-data');
      const configHome = path.join(root, 'xdg-config');
      const runtimeHome = path.join(root, 'xdg-run');
      const secret = 'sk-ant-super-secret-value-99999';

      await fs.mkdir(path.join(customPrefix, 'bin'), { recursive: true });
      await fs.mkdir(path.join(customPrefix, 'lib', 'tilde'), { recursive: true });
      await fs.mkdir(dataHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(configHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(runtimeHome, { recursive: true, mode: 0o700 });

      const tildeBin = path.join(customPrefix, 'bin', 'tilde');
      const agentdBin = path.join(customPrefix, 'bin', 'tilde-agentd');
      await fs.writeFile(tildeBin, '#!/bin/sh\nexec /usr/bin/node /app/cli.js "$@"\n', {
        mode: 0o755,
      });
      await fs.writeFile(agentdBin, '#!/bin/sh\nexec /usr/bin/node /app/daemon.js "$@"\n', {
        mode: 0o755,
      });
      await fs.writeFile(
        path.join(customPrefix, 'lib', 'tilde', 'package.json'),
        JSON.stringify({ name: 'tilde', version: '0.3.0' }),
      );

      const env: NodeJS.ProcessEnv = {
        HOME: path.join(root, 'home'),
        XDG_DATA_HOME: dataHome,
        XDG_CONFIG_HOME: configHome,
        XDG_RUNTIME_DIR: runtimeHome,
        ANTHROPIC_API_KEY: secret,
      };
      const paths = resolveRuntimePaths(env);
      await fs.mkdir(path.dirname(paths.defaultPiAuthPath), { recursive: true, mode: 0o700 });
      await fs.writeFile(
        paths.defaultPiAuthPath,
        JSON.stringify({ anthropic: { type: 'api_key', key: secret } }),
        { mode: 0o600 },
      );

      const tildeHash = await computeFileSha256(tildeBin);
      const agentdHash = await computeFileSha256(agentdBin);
      const uid = process.getuid!();

      const manifest: InstallationManifest = {
        manifestVersion: 1,
        installationId: 'inst-custom-01',
        prefix: customPrefix,
        uid,
        version: '0.3.0',
        installedAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        ownerKind: 'managed',
        runtimeOwned: false,
        nodePath: process.execPath,
        nodeVersion: process.versions.node,
        managedFiles: [
          {
            path: tildeBin,
            kind: 'launcher',
            sha256: tildeHash.sha256,
            size: tildeHash.size,
            mode: tildeHash.mode,
          },
          {
            path: agentdBin,
            kind: 'launcher',
            sha256: agentdHash.sha256,
            size: agentdHash.size,
            mode: agentdHash.mode,
          },
        ],
        ownedDirectories: [path.join(customPrefix, 'lib', 'tilde')],
        ownedUnits: [],
      };

      await writeInstallationManifest(manifest, uid);

      const loaded = await readInstallation(customPrefix, { expectedUid: uid });
      assert.equal(loaded.installationId, 'inst-custom-01');
      assert.equal(loaded.prefix, customPrefix);
      assert.equal(loaded.runtimeOwned, false);

      const report = await inspectInstallation(customPrefix, { expectedUid: uid, paths, env });
      const json = JSON.stringify(report);

      // Legacy 0.2.x installation in a separate prefix without a v1 manifest
      const legacyPrefix = path.join(root, 'legacy-prefix');
      await fs.mkdir(path.join(legacyPrefix, 'bin'), { recursive: true });
      await fs.mkdir(path.join(legacyPrefix, 'lib', 'tilde'), { recursive: true });
      await fs.writeFile(
        path.join(legacyPrefix, 'lib', 'tilde', 'package.json'),
        JSON.stringify({ name: 'tilde', version: '0.2.1' }),
      );
      await fs.writeFile(path.join(legacyPrefix, 'bin', 'tilde'), '#!/bin/sh\n', { mode: 0o755 });
      const legacy = await inspectInstallation(legacyPrefix, { expectedUid: uid, paths, env });

      assert.equal(report.prefix, customPrefix);
      assert.equal(report.runtimeOwned, false);
      assert.equal(json.includes(secret), false);
      assert.equal(legacy.managedRemoval, false);
      assert.equal(legacy.status, 'legacy');
      assert.equal(legacy.adoptionRequired, true);
      assert.equal(report.status, 'managed');
      assert.equal(report.managedRemoval, true);
      assert.deepEqual(report.modifiedFiles, []);
      assert.deepEqual(report.missingFiles, []);
    });
  });

  it('distinguishes modified files, shared runtimes, portable runtimes, package-managed installs, and unsafe permissions', async () => {
    await withTempDir(async (root) => {
      const uid = process.getuid!();

      // 1. Portable runtime owned + modified launcher
      const managedPrefix = path.join(root, 'managed-portable');
      await fs.mkdir(path.join(managedPrefix, 'bin'), { recursive: true });
      await fs.mkdir(path.join(managedPrefix, 'lib', 'tilde'), { recursive: true });
      await fs.mkdir(path.join(managedPrefix, 'lib', 'tilde-node', 'bin'), { recursive: true });
      const tildeBin = path.join(managedPrefix, 'bin', 'tilde');
      const portableNode = path.join(managedPrefix, 'lib', 'tilde-node', 'bin', 'node');
      await fs.writeFile(tildeBin, '#!/bin/sh\necho orig\n', { mode: 0o755 });
      await fs.writeFile(portableNode, '#!/bin/sh\necho node\n', { mode: 0o755 });
      const origHash = await computeFileSha256(tildeBin);

      await writeInstallationManifest(
        {
          manifestVersion: 1,
          installationId: 'inst-portable-1',
          prefix: managedPrefix,
          uid,
          version: '0.3.0',
          installedAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
          ownerKind: 'managed',
          runtimeOwned: true,
          nodePath: portableNode,
          managedFiles: [
            {
              path: tildeBin,
              kind: 'launcher',
              sha256: origHash.sha256,
              size: origHash.size,
              mode: origHash.mode,
            },
          ],
          ownedDirectories: [
            path.join(managedPrefix, 'lib', 'tilde'),
            path.join(managedPrefix, 'lib', 'tilde-node'),
          ],
          ownedUnits: [],
        },
        uid,
      );

      // Edit the launcher after install
      await fs.writeFile(tildeBin, '#!/bin/sh\necho user-edited\n', { mode: 0o755 });
      const editedReport = await inspectInstallation(managedPrefix, { expectedUid: uid });
      assert.equal(editedReport.runtimeOwned, true);
      assert.deepEqual(editedReport.modifiedFiles, [tildeBin]);

      // 2. Package-managed installation
      const pkgPrefix = path.join(root, 'distro-prefix');
      await fs.mkdir(path.join(pkgPrefix, 'lib', 'tilde'), { recursive: true });
      await fs.writeFile(
        path.join(pkgPrefix, 'lib', 'tilde', 'package.json'),
        JSON.stringify({ name: 'tilde', version: '0.3.0' }),
      );
      await fs.writeFile(
        path.join(pkgPrefix, 'lib', 'tilde', '.package-managed'),
        JSON.stringify({ manager: 'pacman', package: 'tilde' }),
      );
      const pkgReport = await inspectInstallation(pkgPrefix, { expectedUid: uid });
      assert.equal(pkgReport.status, 'package-managed');
      assert.equal(pkgReport.managedRemoval, false);
      assert.ok(pkgReport.packageManagerHint && pkgReport.packageManagerHint.includes('pacman'));

      // 3. Unsafe manifest permissions rejected on readInstallation and reported by inspectInstallation
      const installPaths = resolveInstallationPaths(managedPrefix);
      await fs.chmod(installPaths.manifestPath, 0o644);
      await assert.rejects(readInstallation(managedPrefix, { expectedUid: uid }), /MANIFEST_UNSAFE|permissions/i);
      const permReport = await inspectInstallation(managedPrefix, { expectedUid: uid });
      assert.equal(permReport.manifestValid, false);
      assert.equal(permReport.managedRemoval, false);
      assert.ok(permReport.permissionIssues.length > 0);
    });
  });

  it('planRemoval rejects unit paths escaping systemd user dir and non-allowlisted unit names (M5 review C1)', async () => {
    await withTempDir(async (root) => {
      const uid = process.getuid!();
      const prefix = path.join(root, 'prefix');
      const outsideFile = path.join(root, 'outside', 'tilde-agentd.service');
      await fs.mkdir(path.dirname(outsideFile), { recursive: true });
      await fs.writeFile(outsideFile, 'do not delete me\n', { mode: 0o644 });
      const hash = await computeFileSha256(outsideFile);

      // 1. Escaping unit path outside XDG_CONFIG_HOME/systemd/user must be flagged unsafe & blocked!
      const escapingManifest: InstallationManifest = {
        manifestVersion: 1,
        installationId: 'inst-escape-1',
        prefix,
        uid,
        version: '0.3.0',
        installedAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        ownerKind: 'managed',
        runtimeOwned: false,
        nodePath: process.execPath,
        managedFiles: [],
        ownedDirectories: [],
        ownedUnits: [
          {
            name: 'tilde-agentd.service',
            path: outsideFile,
            sha256: hash.sha256,
          },
        ],
      };

      const plan = await planRemoval(escapingManifest, {
        expectedUid: uid,
        env: { HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'cfg') },
      });
      assert.equal(plan.canProceed, false);
      assert.equal(plan.ownedUnitsToRemove.length, 0);
      assert.ok(plan.unsafePaths.some((u) => u.path === outsideFile));

      // 2. Also blocked when HOME and XDG_CONFIG_HOME are unset
      const planNoEnv = await planRemoval(escapingManifest, {
        expectedUid: uid,
        env: {},
      });
      assert.equal(planNoEnv.canProceed, false);
      assert.equal(planNoEnv.ownedUnitsToRemove.length, 0);

      // 3. Non-allowlisted / traversal unit name rejected by validateInstallationManifest
      assert.throws(
        () =>
          validateInstallationManifest({
            ...escapingManifest,
            ownedUnits: [
              {
                name: '../evil.service',
                path: outsideFile,
                sha256: hash.sha256,
              },
            ],
          }),
        /MANIFEST_INVALID/,
      );
    });
  });
});
