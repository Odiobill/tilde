import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { openAccessStore, resolveWebPolicy } from '@tilde/web';
import { createCliContext, ExitCode } from '../context.js';
import { makeTempPaths } from '../test-helpers.js';
import { runOpen } from './open.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

describe('tilde open (M5.5)', () => {
  it('no opener or stopped proxy creates no listener', async () => {
    const { root, paths, env } = await makeTempPaths();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });

    const opened: string[] = [];
    let automaticDecisions = 0;

    try {
      // 1. Headless / no opener -> starts === 0
      const headless = { starts: 0 };
      const headlessErr = new PassThrough();
      const headlessCtx = createCliContext({
        env: { ...env, PATH: '/nonexistent', NO_COLOR: '1' },
        paths,
        stdout: new PassThrough(),
        stderr: headlessErr,
      });
      const headlessCode = await runOpen(headlessCtx, { kind: 'open', json: false }, {
        startLocalWeb: async () => {
          headless.starts += 1;
          return 'http://127.0.0.1:41234';
        },
        spawnOpener: async (_bin, args) => {
          opened.push(args[0] ?? '');
        },
      });
      assert.equal(headlessCode, ExitCode.Error);
      assert.equal(headless.starts, 0);

      // 2. Configured proxy mode when gateway is STOPPED -> starts === 0, never substitutes loopback!
      const store = await openAccessStore(paths);
      const verifiedUrl = 'https://tilde.example.test';
      try {
        store.setPolicy(resolveWebPolicy({ bind: '127.0.0.1', port: 8787, publicUrl: verifiedUrl }));
      } finally {
        store.close();
      }

      const fakeBin = path.join(root, 'fake-bin');
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.writeFile(path.join(fakeBin, 'xdg-open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const stoppedProxy = { starts: 0 };
      const stoppedProxyCtx = createCliContext({
        env: { ...env, DISPLAY: ':0', PATH: fakeBin, NO_COLOR: '1' },
        paths,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const stoppedCode = await runOpen(stoppedProxyCtx, { kind: 'open', json: false }, {
        inspectRunningBridge: async () => undefined,
        startLocalWeb: async () => {
          stoppedProxy.starts += 1;
          return 'http://127.0.0.1:41234';
        },
        spawnOpener: async (_bin, args) => {
          opened.push(args[0] ?? '');
        },
      });
      assert.equal(stoppedCode, ExitCode.Error);
      assert.equal(stoppedProxy.starts, 0);
      assert.equal(opened.length, 0);

      // 3. Configured proxy mode when gateway IS running -> opens ONLY exact verified public URL via argv (no creds, no loopback)
      const runningProxyCtx = createCliContext({
        env: { ...env, DISPLAY: ':0', PATH: fakeBin, NO_COLOR: '1' },
        paths,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const runningCode = await runOpen(runningProxyCtx, { kind: 'open', json: false }, {
        inspectRunningBridge: async () => ({
          pid: process.pid,
          port: 8787,
          url: verifiedUrl,
          adminSecret: 'must-never-appear-in-url',
          startedAt: '2026-12-25T00:00:00.000Z',
          version: '0.3.0',
        }),
        startLocalWeb: async () => {
          stoppedProxy.starts += 1;
          return 'http://127.0.0.1:8787';
        },
        spawnOpener: async (bin, args) => {
          assert.equal(bin, path.join(fakeBin, 'xdg-open'));
          assert.equal(args.length, 1);
          assert.equal(args[0]!.includes('must-never-appear-in-url'), false);
          opened.push(args[0]!);
        },
      });
      assert.equal(runningCode, ExitCode.Ok);
      assert.equal(headless.starts, 0);
      assert.equal(stoppedProxy.starts, 0);
      assert.deepEqual(opened, [verifiedUrl]);
      assert.equal(automaticDecisions, 0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('starts local mode once on graphical host, reuses on second launch, and warns on running direct HTTP mode', async () => {
    const { root, paths, env } = await makeTempPaths();
    await fs.mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.socketDir, { recursive: true, mode: 0o700 });

    const fakeBin = path.join(root, 'fake-bin');
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(path.join(fakeBin, 'xdg-open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let starts = 0;
    let runningBridge:
      | { pid: number; port: number; url: string; adminSecret: string; startedAt: string; version: string }
      | undefined;
    const openedUrls: string[] = [];

    const ctx = createCliContext({
      env: { ...env, WAYLAND_DISPLAY: 'wayland-0', PATH: fakeBin, NO_COLOR: '1' },
      paths,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });

    try {
      const opts = {
        inspectRunningBridge: async () => runningBridge,
        startLocalWeb: async () => {
          starts += 1;
          runningBridge = {
            pid: process.pid,
            port: 43210,
            url: 'http://127.0.0.1:43210',
            adminSecret: 'secret',
            startedAt: '2026-12-25T00:00:00.000Z',
            version: '0.3.0',
          };
          return runningBridge.url;
        },
        spawnOpener: async (_bin: string, args: string[]) => {
          openedUrls.push(args[0]!);
        },
      };

      // First launch starts local mode
      assert.equal(await runOpen(ctx, { kind: 'open', json: false }, opts), ExitCode.Ok);
      // Second launch reuses running bridge without starting another listener
      assert.equal(await runOpen(ctx, { kind: 'open', json: false }, opts), ExitCode.Ok);
      assert.equal(starts, 1);
      assert.deepEqual(openedUrls, ['http://127.0.0.1:43210', 'http://127.0.0.1:43210']);

      // Direct HTTP mode warns explicitly when opening running URL
      const store = await openAccessStore(paths);
      try {
        store.setPolicy(
          resolveWebPolicy({ bind: '192.168.1.50', port: 8787, allowInsecureHttp: true }),
        );
      } finally {
        store.close();
      }
      const directStderr = new PassThrough();
      const getDirectErr = captureStream(directStderr);
      const directCtx = createCliContext({
        env: { ...env, WAYLAND_DISPLAY: 'wayland-0', PATH: fakeBin, NO_COLOR: '1' },
        paths,
        stdout: new PassThrough(),
        stderr: directStderr,
      });
      const directCode = await runOpen(directCtx, { kind: 'open', json: false }, {
        inspectRunningBridge: async () => ({
          pid: process.pid,
          port: 8787,
          url: 'http://192.168.1.50:8787',
          adminSecret: 'secret',
          startedAt: '2026-12-25T00:00:00.000Z',
          version: '0.3.0',
        }),
        spawnOpener: async (_bin, args) => {
          openedUrls.push(args[0]!);
        },
      });
      assert.equal(directCode, ExitCode.Ok);
      assert.match(getDirectErr(), /unencrypted|direct http|warning/i);

      // M5 review I3: mismatched running bridge mode (local bridge running while direct policy saved) must refuse!
      const mismatchCode = await runOpen(directCtx, { kind: 'open', json: false }, {
        inspectRunningBridge: async () => ({
          pid: process.pid,
          port: 43210,
          url: 'http://127.0.0.1:43210',
          mode: 'local',
          adminSecret: 'secret',
          startedAt: '2026-12-25T00:00:00.000Z',
          version: '0.3.0',
        }),
        spawnOpener: async () => {
          assert.fail('must not open mismatched mode bridge');
        },
      });
      assert.equal(mismatchCode, ExitCode.Error);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
