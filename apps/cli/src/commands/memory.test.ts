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
    emptyFake.respond('memory.get', () => ({ content: '', revision: 'mem:1:empty' }));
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
    contentFake.respond('memory.get', () => ({ content: '- uses systemd\n', revision: 'mem:2:sysd' }));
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
    let savedExpected: string | undefined;
    fake.respond('memory.get', () => ({ content: '- Arch Linux\n', revision: 'mem:1:arch' }));
    fake.respond('memory.set', (params) => {
      savedContent = params.content;
      savedExpected = params.expectedRevision;
      return { ok: true as const, revision: 'mem:2:paru' };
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
      assert.equal(savedExpected, 'mem:1:arch');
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
      return {
        content: getCount === 1 ? '- original\n' : '- changed remotely\n',
        revision: getCount === 1 ? 'mem:1:orig' : 'mem:2:remote',
      };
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
        return { content: '- original\n', revision: 'mem:1:orig' };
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
    fake.respond('memory.get', () => ({ content: '- original\n', revision: 'mem:1:orig' }));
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

  it('supports memory history, show, clear, undo, and prints dated profile conflicts (M3.2)', async () => {
    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('memory.get', () => ({
        content: '- Runs Ubuntu\n',
        revision: 'mem:3:cur',
        observedAt: '2026-12-20T09:00:00.000Z',
        origin: 'user',
        profileConflicts: [
          {
            field: 'distro',
            noteExcerpt: '- Runs Ubuntu',
            noteObservedAt: '2026-12-20T09:00:00.000Z',
            profileValue: 'CachyOS Linux',
            profileCollectedAt: '2026-12-25T08:00:00.000Z',
          },
        ],
      }));
      fake.respond('memory.history', () => ({
        currentRevision: 'mem:3:cur',
        maxRevisions: 20,
        maxBytes: 2097152,
        revisions: [
          {
            revision: 'mem:3:cur',
            previousRevision: 'mem:2:old',
            observedAt: '2026-12-20T09:00:00.000Z',
            origin: 'assistant',
            sourceConversationId: '7',
            byteLength: 14,
            sha256: 'a'.repeat(64),
            isCurrent: true,
          },
        ],
      }));
      fake.respond('memory.revision', () => ({
        meta: {
          revision: 'mem:2:old',
          observedAt: '2026-12-19T08:00:00.000Z',
          origin: 'user',
          byteLength: 10,
          sha256: 'b'.repeat(64),
          isCurrent: false,
        },
        content: '- Old note\n',
      }));
      fake.respond('memory.set', (params) => {
        assert.equal(params.content, '');
        assert.equal(params.expectedRevision, 'mem:3:cur');
        return { ok: true as const, revision: 'mem:4:cleared' };
      });
      fake.respond('memory.undo', (params) => {
        assert.equal(params.targetRevision, 'mem:2:old');
        assert.equal(params.expectedRevision, 'mem:3:cur');
        return { ok: true as const, revision: 'mem:5:undone', content: '- Old note\n' };
      });
      return fake;
    };

    const { ctx, getStdout, getStderr, cleanup } = await makeCtx(makeFake());
    ctx.connect = async () => makeFake();
    try {
      assert.equal(await runCli(['memory', 'print'], ctx), ExitCode.Ok);
      assert.match(getStderr(), /Runs Ubuntu/);
      assert.match(getStderr(), /CachyOS Linux/);

      assert.equal(await runCli(['memory', 'history'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /mem:3:cur/);
      assert.match(getStdout(), /chat:7/);

      assert.equal(await runCli(['memory', 'show', 'mem:2:old'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /- Old note/);

      assert.equal(await runCli(['memory', 'clear'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /Retained history remains available/);

      assert.equal(await runCli(['memory', 'undo', 'mem:2:old'], ctx), ExitCode.Ok);
      assert.match(getStdout(), /mem:5:undone/);
    } finally {
      await cleanup();
    }
  });

  it('passes explicit --expected-revision on memory clear and undo without re-reading current revision (M3 minor #8)', async () => {
    const seenClear: string[] = [];
    const seenUndo: Array<{ targetRevision: string; expectedRevision: string }> = [];
    let getCalls = 0;

    const makeFake = () => {
      const fake = new FakeDaemonClient();
      fake.respond('memory.get', () => {
        getCalls += 1;
        return { content: 'newer text\n', revision: 'mem:99:newer' };
      });
      fake.respond('memory.set', (params) => {
        seenClear.push(params.expectedRevision);
        return { ok: true as const, revision: 'mem:10:cleared' };
      });
      fake.respond('memory.undo', (params) => {
        seenUndo.push({
          targetRevision: params.targetRevision,
          expectedRevision: params.expectedRevision,
        });
        return { ok: true as const, revision: 'mem:11:undone', content: 'old\n' };
      });
      return fake;
    };

    const { ctx, cleanup } = await makeCtx(makeFake());
    ctx.connect = async () => makeFake();
    try {
      assert.equal(
        await runCli(['memory', 'clear', '--expected-revision', 'mem:4:pinned'], ctx),
        ExitCode.Ok,
      );
      assert.equal(
        await runCli(['memory', 'undo', 'mem:2:old', '--expected-revision', 'mem:10:cleared'], ctx),
        ExitCode.Ok,
      );
      assert.equal(getCalls, 0);
      assert.deepEqual(seenClear, ['mem:4:pinned']);
      assert.deepEqual(seenUndo, [{ targetRevision: 'mem:2:old', expectedRevision: 'mem:10:cleared' }]);
    } finally {
      await cleanup();
    }
  });
});
