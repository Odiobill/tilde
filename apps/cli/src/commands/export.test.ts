import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { parseCli, UsageError } from '../args.js';
import type { DaemonClient } from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import { createStyle } from '../format.js';
import { runExport } from './export.js';

function makeContext(calls: Array<{ method: string; params: unknown }>, pages: Array<{ text: string; next?: string; revision: string }>) {
  let stdoutText = '';
  let stderrText = '';
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (d) => {
    stdoutText += String(d);
  });
  stderr.on('data', (d) => {
    stderrText += String(d);
  });

  let idx = 0;
  const client = {
    async call(method: string, params: unknown) {
      calls.push({ method, params });
      if (method === 'exports.page') {
        const page = pages[idx++] ?? { text: '', revision: 'exp:1' };
        return page;
      }
      throw new Error(`Unexpected method: ${method}`);
    },
    close() {},
  } as unknown as DaemonClient;

  const ctx: CliContext = {
    stdin: new PassThrough(),
    stdout,
    stderr,
    env: {},
    paths: {} as CliContext['paths'],
    style: createStyle({ enabled: false, theme: 'dark' }),
    errStyle: createStyle({ enabled: false, theme: 'dark' }),
    connect: async () => client,
  };

  return {
    ctx,
    getStdout: () => stdoutText,
    getStderr: () => stderrText,
  };
}

describe('tilde export command', () => {
  it('parses export flags strictly and rejects destination path arguments', () => {
    assert.deepEqual(parseCli(['export', '42', '--format', 'json']), {
      kind: 'export',
      conversationId: '42',
      format: 'json',
      includeTools: false,
    });
    assert.deepEqual(parseCli(['export', '7', '--format', 'markdown', '--include-tools']), {
      kind: 'export',
      conversationId: '7',
      format: 'markdown',
      includeTools: true,
    });
    assert.throws(() => parseCli(['export', '42', '--format', 'xml']), UsageError);
    assert.throws(() => parseCli(['export', '42', '/tmp/out.json']), UsageError);
    assert.throws(() => parseCli(['export', '42', '--output', '/tmp/out.json']), UsageError);
  });

  it('streams paged export chunks directly to stdout', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const { ctx, getStdout, getStderr } = makeContext(calls, [
      { text: '{"schemaVersion":1,', next: 'cur-2', revision: 'exp:1' },
      { text: '"messages":[]}', revision: 'exp:1' },
    ]);

    const code = await runExport(ctx, {
      kind: 'export',
      conversationId: '12',
      format: 'json',
      includeTools: false,
    });

    assert.equal(code, ExitCode.Ok);
    assert.equal(getStderr(), '');
    const parsed = JSON.parse(getStdout()) as { schemaVersion: number; messages: unknown[] };
    assert.equal(parsed.schemaVersion, 1);
    assert.deepEqual(parsed.messages, []);
    assert.deepEqual(calls, [
      {
        method: 'exports.page',
        params: { conversationId: '12', format: 'json', includeTools: false },
      },
      {
        method: 'exports.page',
        params: { conversationId: '12', format: 'json', includeTools: false, cursor: 'cur-2' },
      },
    ]);
  });
});
