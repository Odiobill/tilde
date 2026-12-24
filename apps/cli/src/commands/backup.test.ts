import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { PlanStore } from '@tilde/linux';
import { runCli } from '../main.js';
import { createCliContext, ExitCode } from '../context.js';
import { ensureDaemon, getDaemonStatus, stopDaemon } from '../autostart.js';
import { makeTempPaths } from '../test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

function makeMemoryStreams(): {
  stdout: PassThrough;
  stderr: PassThrough;
  readOut: () => string;
  readErr: () => string;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  stdout.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));
  stderr.on('data', (c: Buffer) => errChunks.push(c.toString('utf8')));
  return {
    stdout,
    stderr,
    readOut: () => outChunks.join(''),
    readErr: () => errChunks.join(''),
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

describe('tilde backup command', () => {
  it('creates a private backup and resumes a previously running daemon cleanly', async () => {
    const { root, paths, env: baseEnv } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };

    cleanups.push(async () => {
      await stopDaemon({ paths, env, timeoutMs: 3000 }).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    });

    const started = await ensureDaemon({ paths, env });
    assert.equal(started.running, true);

    const streams = makeMemoryStreams();
    const backupDir = path.join(root, 'cli-backup');
    const ctx = createCliContext({
      env,
      paths,
      stdout: streams.stdout,
      stderr: streams.stderr,
    });

    const code = await runCli(['backup', backupDir], ctx);
    assert.equal(code, ExitCode.Ok, streams.readErr());
    assert.match(streams.readErr(), /unencrypted/i);

    const manifestRaw = await fs.readFile(path.join(backupDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as { mode: string; formatVersion: number };
    assert.equal(manifest.mode, 'backup');
    assert.equal(manifest.formatVersion, 1);

    const statusAfter = await getDaemonStatus(paths, env);
    assert.equal(statusAfter.running, true);
  });

  it('refuses backup when a pending plan blocks maintenance without stopping the daemon', async () => {
    const { root, paths, env: baseEnv } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };

    cleanups.push(async () => {
      await stopDaemon({ paths, env, timeoutMs: 3000 }).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    });

    const started = await ensureDaemon({ paths, env });
    const originalPid = started.pid;

    const planStore = new PlanStore(paths.runsDir);
    const pending = await planStore.create({
      conversationId: '1',
      summary: 'Active pending plan',
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'echo wait' }],
    });

    const streams = makeMemoryStreams();
    const ctx = createCliContext({
      env,
      paths,
      stdout: streams.stdout,
      stderr: streams.stderr,
    });

    const targetDir = path.join(root, 'blocked-backup');
    const code = await runCli(['backup', targetDir], ctx);
    assert.notEqual(code, ExitCode.Ok);
    assert.ok(streams.readErr().includes(pending.planId));

    // Daemon was NOT stopped on pre-check refusal.
    const statusAfter = await getDaemonStatus(paths, env);
    assert.equal(statusAfter.running, true);
    assert.equal(statusAfter.pid, originalPid);
    await assert.rejects(() => fs.lstat(targetDir), { code: 'ENOENT' });
  });

  it('refuses existing backup destination without stopping a running daemon', async () => {
    const { root, paths, env: baseEnv } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };

    cleanups.push(async () => {
      await stopDaemon({ paths, env, timeoutMs: 3000 }).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    });

    const started = await ensureDaemon({ paths, env });
    const originalPid = started.pid;

    const existingDir = path.join(root, 'already-exists');
    await fs.mkdir(existingDir, { recursive: true, mode: 0o700 });

    const streams = makeMemoryStreams();
    const code = await runCli(
      ['backup', existingDir],
      createCliContext({ env, paths, stdout: streams.stdout, stderr: streams.stderr }),
    );
    assert.notEqual(code, ExitCode.Ok);
    assert.match(streams.readErr(), /existing destination/i);

    const statusAfter = await getDaemonStatus(paths, env);
    assert.equal(statusAfter.running, true);
    assert.equal(statusAfter.pid, originalPid);
  });
});
