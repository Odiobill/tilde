import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createCliContext, ExitCode, type CliContext } from '../context.js';
import { runCli } from '../main.js';
import { FakeDaemonClient, makeTempPaths } from '../test-helpers.js';
import { runMemory } from './memory.js';

function captureStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

async function makeCtx(
  fake: FakeDaemonClient,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{
  root: string;
  ctx: CliContext;
  getStdout: () => string;
  getStderr: () => string;
  cleanup: () => Promise<void>;
}> {
  const { root, paths, env } = await makeTempPaths();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const getStdout = captureStream(stdout);
  const getStderr = captureStream(stderr);
  const ctx = createCliContext({
    env: { ...env, NO_COLOR: '1', ...extraEnv },
    paths,
    stdout,
    stderr,
    connect: async () => fake,
  });
  assert.equal(ctx.style.enabled, false);
  return {
    root,
    ctx,
    getStdout,
    getStderr,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

describe('tilde memory', () => {
  it('prints memoryPath without connecting to daemon', async () => {
    const fake = new FakeDaemonClient();
    const { ctx, getStdout, cleanup } = await makeCtx(fake);
    try {
      const code = await runMemory(ctx, { kind: 'memory', action: 'path' });
      assert.equal(code, ExitCode.Ok);
      assert.equal(getStdout().trim(), ctx.paths.memoryPath);
      assert.equal(fake.calls.length, 0);
    } finally {
      await cleanup();
    }
  });

  it('prints muted empty hint when memory.md is empty and prints content otherwise', async () => {
    const emptyFake = new FakeDaemonClient();
    emptyFake.respond('memory.get', () => ({ content: '' }));
    const emptyCtx = await makeCtx(emptyFake);
    try {
      const code = await runMemory(emptyCtx.ctx, { kind: 'memory', action: 'print' });
      assert.equal(code, ExitCode.Ok);
      assert.equal(
        emptyCtx.getStdout().trim(),
        'memory.md is empty — Tilde adds notes as she learns your machine.',
      );
    } finally {
      await emptyCtx.cleanup();
    }

    const contentFake = new FakeDaemonClient();
    contentFake.respond('memory.get', () => ({ content: '- uses systemd\n' }));
    const contentCtx = await makeCtx(contentFake);
    try {
      const code = await runCli(['memory', 'print'], contentCtx.ctx);
      assert.equal(code, ExitCode.Ok);
      assert.equal(contentCtx.getStdout(), '- uses systemd\n');
    } finally {
      await contentCtx.cleanup();
    }
  });

  it('edit writes appended content via memory.set when memory.md did not change concurrently', async () => {
    const fake = new FakeDaemonClient();
    let savedContent: string | undefined;
    fake.respond('memory.get', () => ({ content: '- Arch Linux\n' }));
    fake.respond('memory.set', (params) => {
      savedContent = params.content;
      return { ok: true as const };
    });

    const { root, ctx, cleanup } = await makeCtx(fake);
    const editorScript = path.join(root, 'append-editor.sh');
    await fs.writeFile(
      editorScript,
      '#!/bin/sh\nprintf -- "- prefers paru\\n" >> "$1"\n',
      { mode: 0o755 },
    );
    ctx.env.EDITOR = editorScript;
    delete ctx.env.VISUAL;

    try {
      const code = await runMemory(ctx, { kind: 'memory', action: 'edit' });
      assert.equal(code, ExitCode.Ok);
      assert.equal(savedContent, '- Arch Linux\n- prefers paru\n');
      assert.deepEqual(
        fake.calls.map((c) => c.method),
        ['memory.get', 'memory.get', 'memory.set'],
      );
    } finally {
      await cleanup();
    }
  });

  it('edit keeps temp file, prints its path, skips memory.set, and exits 1 on concurrent change', async () => {
    const fake = new FakeDaemonClient();
    let getCount = 0;
    fake.respond('memory.get', () => {
      getCount += 1;
      return { content: getCount === 1 ? '- original\n' : '- changed remotely\n' };
    });
    fake.respond('memory.set', () => {
      throw new Error('memory.set must not be called on conflict');
    });

    const { root, ctx, getStdout, getStderr, cleanup } = await makeCtx(fake);
    const editorScript = path.join(root, 'append-editor.sh');
    await fs.writeFile(
      editorScript,
      '#!/bin/sh\nprintf -- "- prefers paru\\n" >> "$1"\n',
      { mode: 0o755 },
    );
    ctx.env.EDITOR = editorScript;
    delete ctx.env.VISUAL;

    let keptPath: string | undefined;
    try {
      const code = await runMemory(ctx, { kind: 'memory', action: 'edit' });
      assert.equal(code, ExitCode.Error);
      assert.equal(
        fake.calls.some((c) => c.method === 'memory.set'),
        false,
      );
      const combined = `${getStdout()}\n${getStderr()}`;
      const match = combined.match(/\/[^\s]+memory\.md/);
      assert.ok(match, `Expected preserved temp file path in output, got:\n${combined}`);
      keptPath = match[0];
      const keptContent = await fs.readFile(keptPath, 'utf8');
      assert.equal(keptContent, '- original\n- prefers paru\n');
      const dirStat = await fs.stat(path.dirname(keptPath));
      assert.equal(dirStat.mode & 0o077, 0);
      const fileStat = await fs.stat(keptPath);
      assert.equal(fileStat.mode & 0o077, 0);
    } finally {
      if (keptPath) {
        await fs.rm(path.dirname(keptPath), { recursive: true, force: true });
      }
      await cleanup();
    }
  });

  it('edit preserves temp file and prints its path to stderr if post-edit memory.get fails', async () => {
    const fake = new FakeDaemonClient();
    let getCount = 0;
    fake.respond('memory.get', () => {
      getCount += 1;
      if (getCount === 1) {
        return { content: '- original\n' };
      }
      throw new Error('daemon connection lost');
    });
    fake.respond('memory.set', () => {
      throw new Error('memory.set must not be called when post-edit memory.get fails');
    });

    const { root, ctx, getStderr, cleanup } = await makeCtx(fake);
    const editorScript = path.join(root, 'append-editor.sh');
    await fs.writeFile(
      editorScript,
      '#!/bin/sh\nprintf -- "- keep this draft\\n" >> "$1"\n',
      { mode: 0o755 },
    );
    ctx.env.EDITOR = editorScript;
    delete ctx.env.VISUAL;

    let keptPath: string | undefined;
    try {
      await assert.rejects(
        () => runMemory(ctx, { kind: 'memory', action: 'edit' }),
        /daemon connection lost/,
      );
      const stderr = getStderr();
      const match = stderr.match(/\/[^\s]+memory\.md/);
      assert.ok(match, `Expected preserved temp file path on stderr, got:\n${stderr}`);
      keptPath = match[0];
      const keptContent = await fs.readFile(keptPath, 'utf8');
      assert.equal(keptContent, '- original\n- keep this draft\n');
      const dirStat = await fs.stat(path.dirname(keptPath));
      assert.equal(dirStat.mode & 0o077, 0);
      const fileStat = await fs.stat(keptPath);
      assert.equal(fileStat.mode & 0o077, 0);
      assert.equal(
        fake.calls.some((c) => c.method === 'memory.set'),
        false,
      );
    } finally {
      if (keptPath) {
        await fs.rm(path.dirname(keptPath), { recursive: true, force: true });
      }
      await cleanup();
    }
  });

  it('edit preserves temp file and prints its path to stderr if memory.set fails', async () => {
    const fake = new FakeDaemonClient();
    fake.respond('memory.get', () => ({ content: '- original\n' }));
    fake.respond('memory.set', () => {
      throw new Error('MEMORY_TOO_LARGE');
    });

    const { root, ctx, getStderr, cleanup } = await makeCtx(fake);
    const editorScript = path.join(root, 'append-editor.sh');
    await fs.writeFile(
      editorScript,
      '#!/bin/sh\nprintf -- "- large note\\n" >> "$1"\n',
      { mode: 0o755 },
    );
    ctx.env.EDITOR = editorScript;
    delete ctx.env.VISUAL;

    let keptPath: string | undefined;
    try {
      await assert.rejects(
        () => runMemory(ctx, { kind: 'memory', action: 'edit' }),
        /MEMORY_TOO_LARGE/,
      );
      const stderr = getStderr();
      const match = stderr.match(/\/[^\s]+memory\.md/);
      assert.ok(match, `Expected preserved temp file path on stderr, got:\n${stderr}`);
      keptPath = match[0];
      const keptContent = await fs.readFile(keptPath, 'utf8');
      assert.equal(keptContent, '- original\n- large note\n');
      const dirStat = await fs.stat(path.dirname(keptPath));
      assert.equal(dirStat.mode & 0o077, 0);
      const fileStat = await fs.stat(keptPath);
      assert.equal(fileStat.mode & 0o077, 0);
    } finally {
      if (keptPath) {
        await fs.rm(path.dirname(keptPath), { recursive: true, force: true });
      }
      await cleanup();
    }
  });
});
