import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { openAccessStore, resolveWebPolicy } from '@tilde/web';
import { runCli } from '../main.js';
import { createCliContext, ExitCode } from '../context.js';
import { ensureDaemon, stopDaemon } from '../autostart.js';
import { makeTempPaths } from '../test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

function makeMemoryStreams() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on('data', (c: Buffer) => out.push(c.toString('utf8')));
  stderr.on('data', (c: Buffer) => err.push(c.toString('utf8')));
  return { stdout, stderr, readOut: () => out.join(''), readErr: () => err.join('') };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

describe('tilde restore command', () => {
  it('validates with --check without mutating and restores cleanly while requiring fresh web claim', async () => {
    const { root, paths, env: baseEnv } = await makeTempPaths();
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };

    cleanups.push(async () => {
      await stopDaemon({ paths, env, timeoutMs: 3000 }).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    });

    await ensureDaemon({ paths, env });
    await fs.writeFile(paths.memoryPath, '# Original note v1\n', { mode: 0o600 });

    // Configure non-local proxy web policy so restore must require fresh host claim.
    const store = await openAccessStore(paths);
    store.setPolicy(resolveWebPolicy({ bind: '127.0.0.1', port: 8787, publicUrl: 'https://tilde.example.test' }));
    store.close();

    const backupDir = path.join(root, 'backup-v1');
    const s1 = makeMemoryStreams();
    const backupCode = await runCli(
      ['backup', backupDir],
      createCliContext({ env, paths, stdout: s1.stdout, stderr: s1.stderr }),
    );
    assert.equal(backupCode, ExitCode.Ok, s1.readErr());

    // Mutate memory after backup.
    await fs.writeFile(paths.memoryPath, '# Mutated note v2\n', { mode: 0o600 });

    // 1. --check validates without mutating memory.
    const s2 = makeMemoryStreams();
    const checkCode = await runCli(
      ['restore', backupDir, '--check'],
      createCliContext({ env, paths, stdout: s2.stdout, stderr: s2.stderr }),
    );
    assert.equal(checkCode, ExitCode.Ok, s2.readErr());
    assert.equal(await fs.readFile(paths.memoryPath, 'utf8'), '# Mutated note v2\n');

    // 2. Full restore brings back original note v1 and refuses anonymous web startup until host reclaims.
    const s3 = makeMemoryStreams();
    const restoreCode = await runCli(
      ['restore', backupDir],
      createCliContext({ env, paths, stdout: s3.stdout, stderr: s3.stderr }),
    );
    assert.equal(restoreCode, ExitCode.Ok, s3.readErr());
    assert.equal(await fs.readFile(paths.memoryPath, 'utf8'), '# Original note v1\n');

    // Plain `tilde web` without explicit host flags must refuse rather than inferring anonymous local mode.
    const s4 = makeMemoryStreams();
    const webCode = await runCli(
      ['web'],
      createCliContext({ env, paths, stdout: s4.stdout, stderr: s4.stderr }),
    );
    assert.notEqual(webCode, ExitCode.Ok);
    assert.match(s4.readErr(), /restore|claim|reconfigure/i);
  });
});
