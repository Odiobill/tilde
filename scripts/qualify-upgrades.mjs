import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readInstallation, validateSourceArchive } from '../packages/linux/dist/index.js';
import { connectDaemon, resolveInstallationPaths, resolveRuntimePaths } from '../packages/protocol/dist/index.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
const releases = new Map([
  ['v0.2.0', '7957faece1048456f6882e39854fed791bd2df22'],
  ['v0.2.1', 'b250a35456ade36474284ae0821aa2a26c9705d8'],
]);

// Retain the actual child handle. Never send a signal using a PID read from a
// socket or probe the account's service manager during a rehearsal.
export async function withDaemon(install, paths, env, version, inspect) {
  const child = spawn(install.agentdBin, ['--foreground'], {
    cwd: env.HOME, env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = new Promise((resolve) => child.once('close', resolve));
  let error = '';
  let failed;
  child.once('error', (err) => { failed = err; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { error = (error + text).slice(-2000); });
  let client;
  try {
    for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt++) {
      if (failed) throw failed;
      client = await connectDaemon(paths.socketPath, { timeoutMs: 200 }).catch(() => undefined);
      if (client) break;
      await sleep(50);
    }
    if (!client) throw new Error(`Fixture daemon failed to start: ${error}`);
    const health = await client.call('health', undefined);
    assert.equal(health.pid, child.pid);
    assert.equal(health.version, version);
    return await inspect(client, health);
  } finally {
    client?.close();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      const code = await exited;
      if (client && code !== 0) throw new Error(`Fixture daemon failed to shut down cleanly: ${error}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

// Fixtures have no provider credentials, so doctor returns 1 even on a healthy
// installation. Check the report itself, including its view of the live daemon.
export function readFixtureDoctor(install, env) {
  const result = spawnSync(install.tildeBin, ['doctor', '--json'], {
    env, cwd: env.HOME, encoding: 'utf8', timeout: 30_000,
  });
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(report.auth.configuredProviders.length, 0);
  assert.ok(report.daemon.running && report.schemas.compatible && report.web.accessCompatible);
  return report;
}

async function readState(client) {
  const conversations = await client.call('conversations.list', undefined);
  const memory = await client.call('memory.get', undefined);
  return {
    chats: conversations.map(({ id, title }) => ({ id, title })).sort((a, b) => a.id.localeCompare(b.id)),
    note: memory.content,
  };
}

/** Run the published tag's installer and the extracted candidate's actual upgrade command. */
export async function rehearseUpgrade({ tag, fixtureRoot, archivePath, sha256, offline = true, onBaseline, onCandidate }) {
  if (!releases.has(tag)) throw new Error('Unsupported legacy release tag');
  const base = await fs.realpath(fixtureRoot);
  const marker = await fs.lstat(path.join(base, '.tilde-fixture')).catch(() => null);
  if (!marker?.isFile() || base === '/' || base === os.homedir() || base === path.resolve(repository)) {
    throw new Error('A marked disposable .tilde-fixture root is required');
  }
  const bytes = await fs.readFile(archivePath);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== sha256?.toLowerCase()) throw new Error('Candidate SHA-256 mismatch');
  const candidate = validateSourceArchive(bytes);
  const root = await fs.mkdtemp(path.join(base, `${tag}-`));
  try {
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const env = {
      HOME: home, XDG_DATA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_RUNTIME_DIR: path.join(root, 'run'), TMPDIR: root, NO_COLOR: '1',
      PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      npm_config_cache: process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || path.join(os.homedir(), '.npm'),
      npm_config_logs_dir: path.join(root, 'logs'), npm_config_update_notifier: 'false',
      npm_config_offline: String(offline), npm_config_audit: 'false', npm_config_fund: 'false',
    };
    const paths = resolveRuntimePaths(env);
    if (Buffer.byteLength(paths.socketPath) > 107) throw new Error('Use a shorter fixture root for Unix sockets');
    const install = resolveInstallationPaths(path.join(home, '.local'));
    const legacy = path.join(root, 'legacy');
    const source = path.join(root, 'candidate');
    for (const dir of [home, bin, env.XDG_RUNTIME_DIR, legacy, source]) await fs.mkdir(dir, { mode: 0o700 });
    for (const name of ['systemctl', 'crontab']) {
      await fs.writeFile(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    }

    function run(command, args, cwd = root) {
      const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 600_000 });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`${path.basename(command)} ${args[0]} failed: ${(result.stderr || result.stdout).slice(-2000)}`);
      }
      return result.stdout.trim();
    }
    const commit = run('git', ['rev-parse', `refs/tags/${tag}^{commit}`], repository);
    assert.equal(commit, releases.get(tag), 'Unexpected legacy tag commit');
    run('git', ['archive', '--output', path.join(root, 'legacy.tar'), commit], repository);
    run('tar', ['-xf', path.join(root, 'legacy.tar')], legacy);
    run('sh', ['scripts/install.sh', '--no-systemd', '--system-node', '--prefix', install.prefixDir], legacy);
    assert.equal(run(install.tildeBin, ['--version']), tag.slice(1));

    const before = await withDaemon(install, paths, env, tag.slice(1), async (client) => {
      const titles = ['Oldest fixture conversation', 'Newest fixture conversation'];
      for (const title of titles) await client.call('conversations.create', { title });
      const note = `# Notes\n- Preserve this ${tag} fixture note.\n`;
      await client.call('memory.set', { content: note });
      const state = await readState(client);
      assert.deepEqual(state.chats.map((chat) => chat.title).sort(), titles.sort());
      assert.equal(new Set(state.chats.map((chat) => chat.id)).size, 2);
      assert.equal(state.note, note);
      return state;
    });
    await onBaseline?.(install.libDir);

    const archive = path.join(root, 'candidate.tar.gz');
    await fs.writeFile(archive, bytes, { mode: 0o600 });
    for (const entry of candidate.entries) {
      const target = path.join(source, entry.relativePath);
      if (entry.type === 'directory') {
        await fs.mkdir(target, { recursive: true, mode: 0o700 });
      } else {
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.writeFile(target, entry.content, { flag: 'wx', mode: entry.mode & 0o755 });
      }
    }
    run('npm', ['ci', '--ignore-scripts'], source);
    run('npm', ['run', 'build'], source);
    function cli(...args) {
      const output = JSON.parse(run(process.execPath, ['apps/cli/dist/main.js', ...args, '--json'], source));
      assert.equal(output.ok, true);
      return output;
    }
    const backup = path.join(root, 'backup');
    const snapshot = cli('backup', backup);
    const check = cli('restore', backup, '--check');
    assert.equal(check.checked, true);
    assert.equal(check.fileCount, snapshot.fileCount);
    const { result } = cli('upgrade', '--from', archive, '--sha256', digest, '--prefix', install.prefixDir,
      '--system-node', '--yes', ...(offline ? ['--offline'] : []));
    assert.equal(result.outcome, 'upgraded');
    assert.equal(result.admitted, true);
    assert.equal(result.previousVersion, tag.slice(1));
    assert.equal(result.activeVersion, candidate.version);
    assert.equal(run(install.tildeBin, ['--version']), candidate.version);
    const manifest = await readInstallation(install.prefixDir);
    for (const startup of ['first start', 'restart']) {
      await withDaemon(install, paths, env, candidate.version, async (client, health) => {
        assert.equal(health.installationId, manifest.installationId, `${tag}: identity on ${startup}`);
        const doctor = readFixtureDoctor(install, env);
        assert.equal(doctor.installation.installationId, manifest.installationId);
        assert.equal(doctor.daemon.installationId, manifest.installationId);
        assert.ok(!doctor.installation.identityMismatch);
        assert.deepEqual(await readState(client), before);
      });
    }
    await onCandidate?.(install.libDir);
    return {
      sourceTag: tag, sourceCommit: commit, archiveSha256: digest, activeVersion: result.activeVersion,
      upgradeOutcome: result.outcome, snapshotFiles: check.fileCount, backupChecked: check.checked,
      installationIdentityAfterRestart: true,
      conversationsPreserved: before.chats.length, idsAndTitlesPreserved: true, memoryPreserved: true,
      daemonVersion: candidate.version, offline,
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
