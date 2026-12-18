import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createStyle } from './format.js';
import {
  confirm,
  input,
  PromptCancelledError,
  secret,
  select,
  type PromptIO,
} from './prompts.js';

function makeIO(): {
  io: PromptIO;
  inputStream: PassThrough;
  outputStream: PassThrough;
  getOutput: () => string;
} {
  const inputStream = new PassThrough();
  const outputStream = new PassThrough();
  const chunks: Buffer[] = [];
  outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return {
    io: {
      input: inputStream,
      output: outputStream,
      style: createStyle({ enabled: false, theme: 'dark' }),
    },
    inputStream,
    outputStream,
    getOutput: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('prompts', () => {
  it('select returns defaultValue on empty line', async () => {
    const { io, inputStream, getOutput } = makeIO();
    inputStream.end('\n');

    const picked = await select(
      io,
      'Choose an option',
      [
        { value: 'alpha', label: 'Alpha', hint: 'first' },
        { value: 'beta', label: 'Beta' },
      ],
      { defaultValue: 'beta' },
    );

    assert.equal(picked, 'beta');
    assert.match(getOutput(), /1\.\s+Alpha/);
    assert.match(getOutput(), /2\.\s+Beta/);
  });

  it('select re-asks on invalid input 9 then accepts 2', async () => {
    const { io, inputStream, getOutput } = makeIO();
    inputStream.end('9\n2\n');

    const picked = await select(io, 'Pick one', [
      { value: 'one', label: 'One' },
      { value: 'two', label: 'Two' },
      { value: 'three', label: 'Three' },
    ]);

    assert.equal(picked, 'two');
    assert.match(getOutput(), /Invalid|between 1 and 3/i);
  });

  it('secret output stream never contains typed text (non-TTY)', async () => {
    const { io, inputStream, getOutput } = makeIO();
    const token = 'sk-super-secret-value-98765';
    inputStream.end(`${token}\n`);

    const result = await secret(io, 'API key');
    assert.equal(result, token);
    assert.ok(!getOutput().includes(token));
    assert.ok(!getOutput().includes('super-secret'));
  });

  it('secret output stream never contains typed text (TTY raw mode) and restores raw mode', async () => {
    const inputStream = new PassThrough() as PassThrough & {
      isTTY?: boolean;
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    const rawTransitions: boolean[] = [];
    inputStream.isTTY = true;
    inputStream.isRaw = false;
    inputStream.setRawMode = (mode: boolean) => {
      rawTransitions.push(mode);
      inputStream.isRaw = mode;
    };
    const outputStream = new PassThrough();
    const chunks: Buffer[] = [];
    outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));

    const io: PromptIO = {
      input: inputStream,
      output: outputStream,
      style: createStyle({ enabled: false, theme: 'dark' }),
    };

    const promise = secret(io, 'Password');
    inputStream.write('abc\x7fd123\r');
    const value = await promise;

    assert.equal(value, 'abd123');
    assert.deepEqual(rawTransitions, [true, false]);
    const out = Buffer.concat(chunks).toString('utf8');
    assert.ok(!out.includes('abc'));
    assert.ok(!out.includes('abd123'));
  });

  it('secret rejects with PromptCancelledError on Ctrl+C in TTY raw mode and restores raw mode', async () => {
    const inputStream = new PassThrough() as PassThrough & {
      isTTY?: boolean;
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    const rawTransitions: boolean[] = [];
    inputStream.isTTY = true;
    inputStream.isRaw = false;
    inputStream.setRawMode = (mode: boolean) => {
      rawTransitions.push(mode);
      inputStream.isRaw = mode;
    };
    const outputStream = new PassThrough();

    const promise = secret(
      { input: inputStream, output: outputStream, style: createStyle({ enabled: false, theme: 'dark' }) },
      'Password',
    );
    inputStream.write('partial\x03');

    await assert.rejects(promise, PromptCancelledError);
    assert.deepEqual(rawTransitions, [true, false]);
  });

  it('rejects with PromptCancelledError on EOF', async () => {
    const selectIO = makeIO();
    selectIO.inputStream.end();
    await assert.rejects(
      select(selectIO.io, 'Pick', [{ value: 'a', label: 'A' }]),
      PromptCancelledError,
    );

    const secretIO = makeIO();
    secretIO.inputStream.end();
    await assert.rejects(secret(secretIO.io, 'Token'), PromptCancelledError);

    const inputIO = makeIO();
    inputIO.inputStream.end();
    await assert.rejects(input(inputIO.io, 'Name'), PromptCancelledError);

    const confirmIO = makeIO();
    confirmIO.inputStream.end();
    await assert.rejects(confirm(confirmIO.io, 'Continue?', true), PromptCancelledError);
  });

  it('preserves buffered lines across sequential prompts on the same PassThrough', async () => {
    const { io, inputStream } = makeIO();
    inputStream.end('1\n3\nhello\n\n');

    const first = await select(io, 'First', [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ]);
    const second = await select(io, 'Second', [
      { value: 'x', label: 'X' },
      { value: 'y', label: 'Y' },
      { value: 'z', label: 'Z' },
    ]);
    const text = await input(io, 'Text');
    const yes = await confirm(io, 'Proceed?', true);

    assert.equal(first, 'a');
    assert.equal(second, 'z');
    assert.equal(text, 'hello');
    assert.equal(yes, true);
  });

  it('input cleans up listeners and rejects with PromptCancelledError when aborted', async () => {
    const { io, inputStream } = makeIO();
    const beforeDataCount = inputStream.listenerCount('data');
    const controller = new AbortController();

    const promise = input(io, 'Paste code', { signal: controller.signal });
    controller.abort();

    await assert.rejects(promise, PromptCancelledError);
    assert.equal(inputStream.listenerCount('data'), beforeDataCount);
    assert.equal(inputStream.destroyed, false);
  });

  it('confirm re-asks on invalid answer and returns boolean', async () => {
    const { io, inputStream, getOutput } = makeIO();
    inputStream.end('maybe\nn\n');

    const answer = await confirm(io, 'Delete file?', true);
    assert.equal(answer, false);
    assert.match(getOutput(), /y or n/i);
  });
});
