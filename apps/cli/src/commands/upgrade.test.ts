import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { packUstarTarGz, type TarEntryInput } from '@tilde/linux';
import { createCliContext, ExitCode } from '../context.js';
import { runCli } from '../main.js';
import { makeTempPaths } from '../test-helpers.js';
import { runUpgradeCommand } from './upgrade.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

function makeFixtureBundle(version: string): Buffer {
  const root = `tilde-${version}`;
  const wsPkg = (name: string) => JSON.stringify({ name, version }, null, 2);
  const cliEntry = `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\n`;
  const entries: TarEntryInput[] = [
    { path: `${root}/`, type: 'directory' },
    { path: `${root}/package.json`, content: JSON.stringify({ name: 'tilde', version, private: true }) },
    { path: `${root}/package-lock.json`, content: JSON.stringify({ name: 'tilde', version, lockfileVersion: 3, packages: {} }) },
    { path: `${root}/packages/protocol/package.json`, content: wsPkg('@tilde/protocol') },
    { path: `${root}/packages/linux/package.json`, content: wsPkg('@tilde/linux') },
    { path: `${root}/packages/core/package.json`, content: wsPkg('@tilde/core') },
    { path: `${root}/apps/daemon/package.json`, content: wsPkg('@tilde/daemon') },
    { path: `${root}/apps/cli/package.json`, content: wsPkg('@tilde/cli') },
    { path: `${root}/apps/web/package.json`, content: wsPkg('@tilde/web') },
    { path: `${root}/apps/cli/dist/main.js`, content: cliEntry, mode: 0o755 },
    { path: `${root}/apps/daemon/dist/main.js`, content: '// daemon\n', mode: 0o755 },
    { path: `${root}/apps/web/dist/server/main.js`, content: '// web\n', mode: 0o755 },
    { path: `${root}/apps/web/public/index.html`, content: '<!doctype html>\n' },
  ];
  return packUstarTarGz(entries);
}

describe('tilde upgrade (M5.2)', () => {
  it('stages a verified local archive via --from and --sha256 without network fetches or stopping services', async () => {
    const { root, paths, env } = await makeTempPaths();
    const prefix = path.join(root, 'prefix');
    await fs.mkdir(prefix, { recursive: true });

    const bundleBytes = makeFixtureBundle('0.3.0');
    const archivePath = path.join(root, 'tilde-0.3.0.tar.gz');
    await fs.writeFile(archivePath, bundleBytes);
    const sha = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStdout = captureStream(stdout);
    const getStderr = captureStream(stderr);

    let connectCalls = 0;
    const ctx = createCliContext({
      env: { ...env, TILDE_INSTALL_PREFIX: prefix, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
      connect: async () => {
        connectCalls += 1;
        throw new Error('must not connect during stage-only');
      },
    });

    try {
      const code = await runUpgradeCommand(
        ctx,
        {
          kind: 'upgrade',
          from: archivePath,
          sha256: sha,
          stageOnly: true,
          systemNode: true,
          offline: true,
          json: true,
        },
        {
          stageOptions: {
            runNpmCi: async () => {},
            runBuildStep: async () => {},
          },
        },
      );
      assert.equal(code, ExitCode.Ok, getStderr());
      assert.equal(connectCalls, 0);
      const parsed = JSON.parse(getStdout()) as { staged: { version: string; sha256: string } };
      assert.equal(parsed.staged.version, '0.3.0');
      assert.equal(parsed.staged.sha256, sha);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects remote --check or missing --sha256 without performing any network release check', async () => {
    const { root, paths, env } = await makeTempPaths();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const getStderr = captureStream(stderr);
    const ctx = createCliContext({
      env: { ...env, NO_COLOR: '1' },
      paths,
      stdout,
      stderr,
    });

    try {
      const codeCheck = await runCli(['upgrade', '--check'], ctx);
      assert.equal(codeCheck, ExitCode.Usage);
      assert.match(getStderr(), /--from.*--sha256|local/i);

      const codeNoSha = await runCli(['upgrade', '--from', '/tmp/foo.tar.gz'], ctx);
      assert.equal(codeNoSha, ExitCode.Usage);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
