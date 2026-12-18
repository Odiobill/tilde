import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { helpText, parseCli, UsageError, type CliCommand } from './args.js';

describe('parseCli', () => {
  const validCases: Array<{ name: string; argv: string[]; expected: CliCommand }> = [
    {
      name: 'bare invocation opens tui',
      argv: [],
      expected: { kind: 'tui', newConversation: false },
    },
    {
      name: 'explicit tui',
      argv: ['tui'],
      expected: { kind: 'tui', newConversation: false },
    },
    {
      name: 'tui with --new',
      argv: ['tui', '--new'],
      expected: { kind: 'tui', newConversation: true },
    },
    {
      name: 'tui with --conversation',
      argv: ['tui', '--conversation', '42'],
      expected: { kind: 'tui', conversationId: '42', newConversation: false },
    },
    {
      name: 'ask joins positional words and flags',
      argv: ['ask', 'why', 'is', 'nginx', 'down', '--bg', '--json'],
      expected: {
        kind: 'ask',
        prompt: 'why is nginx down',
        background: true,
        newConversation: false,
        json: true,
      },
    },
    {
      name: 'ask with --new and empty prompt (for piped stdin)',
      argv: ['ask', '--new'],
      expected: {
        kind: 'ask',
        prompt: '',
        background: false,
        newConversation: true,
        json: false,
      },
    },
    {
      name: 'ask passes flags after -- as prompt text',
      argv: ['ask', '--', '--help'],
      expected: {
        kind: 'ask',
        prompt: '--help',
        background: false,
        newConversation: false,
        json: false,
      },
    },
    {
      name: 'tasks defaults',
      argv: ['tasks'],
      expected: { kind: 'tasks', all: false, json: false },
    },
    {
      name: 'tasks with --all and --json',
      argv: ['tasks', '--all', '--json'],
      expected: { kind: 'tasks', all: true, json: true },
    },
    {
      name: 'attach with valid id',
      argv: ['attach', '7'],
      expected: { kind: 'attach', conversationId: '7' },
    },
    {
      name: 'logs with -f',
      argv: ['logs', '12', '-f'],
      expected: { kind: 'logs', conversationId: '12', follow: true, json: false },
    },
    {
      name: 'logs with --follow and --json',
      argv: ['logs', '12', '--follow', '--json'],
      expected: { kind: 'logs', conversationId: '12', follow: true, json: true },
    },
    {
      name: 'cancel with valid id',
      argv: ['cancel', '9'],
      expected: { kind: 'cancel', conversationId: '9' },
    },
    {
      name: 'setup with provider and api-key-stdin',
      argv: ['setup', '--provider', 'openai', '--api-key-stdin'],
      expected: { kind: 'setup', providerId: 'openai', apiKeyFromStdin: true },
    },
    {
      name: 'setup with provider and model',
      argv: ['setup', '--provider', 'anthropic', '--model', 'claude-sonnet-4'],
      expected: {
        kind: 'setup',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4',
        apiKeyFromStdin: false,
      },
    },
    {
      name: 'setup bare',
      argv: ['setup'],
      expected: { kind: 'setup', apiKeyFromStdin: false },
    },
    {
      name: 'doctor defaults',
      argv: ['doctor'],
      expected: { kind: 'doctor', json: false },
    },
    {
      name: 'doctor --json',
      argv: ['doctor', '--json'],
      expected: { kind: 'doctor', json: true },
    },
    {
      name: 'memory defaults to print',
      argv: ['memory'],
      expected: { kind: 'memory', action: 'print' },
    },
    {
      name: 'memory edit',
      argv: ['memory', 'edit'],
      expected: { kind: 'memory', action: 'edit' },
    },
    {
      name: 'memory path',
      argv: ['memory', 'path'],
      expected: { kind: 'memory', action: 'path' },
    },
    {
      name: 'daemon defaults to status',
      argv: ['daemon'],
      expected: { kind: 'daemon', action: 'status' },
    },
    {
      name: 'daemon start',
      argv: ['daemon', 'start'],
      expected: { kind: 'daemon', action: 'start' },
    },
    {
      name: 'daemon stop',
      argv: ['daemon', 'stop'],
      expected: { kind: 'daemon', action: 'stop' },
    },
    {
      name: 'daemon foreground',
      argv: ['daemon', 'foreground'],
      expected: { kind: 'daemon', action: 'foreground' },
    },
    {
      name: '--version flag',
      argv: ['--version'],
      expected: { kind: 'version' },
    },
    {
      name: '-v flag',
      argv: ['-v'],
      expected: { kind: 'version' },
    },
    {
      name: '--help flag',
      argv: ['--help'],
      expected: { kind: 'help' },
    },
    {
      name: 'help subcommand with topic',
      argv: ['help', 'ask'],
      expected: { kind: 'help', topic: 'ask' },
    },
    {
      name: 'subcommand --help routes to help topic',
      argv: ['ask', '--help'],
      expected: { kind: 'help', topic: 'ask' },
    },
  ];

  for (const tc of validCases) {
    it(tc.name, () => {
      assert.deepEqual(parseCli(tc.argv), tc.expected);
    });
  }

  const invalidCases: Array<{ name: string; argv: string[]; match: RegExp }> = [
    {
      name: 'attach non-numeric id',
      argv: ['attach', 'abc'],
      match: /abc/,
    },
    {
      name: 'attach zero id',
      argv: ['attach', '0'],
      match: /0/,
    },
    {
      name: 'attach leading-zero id',
      argv: ['attach', '01'],
      match: /01/,
    },
    {
      name: 'attach missing id',
      argv: ['attach'],
      match: /conversation/i,
    },
    {
      name: 'logs invalid id',
      argv: ['logs', 'nope'],
      match: /nope/,
    },
    {
      name: 'cancel missing id',
      argv: ['cancel'],
      match: /conversation/i,
    },
    {
      name: 'tui invalid conversation id',
      argv: ['tui', '--conversation', 'abc'],
      match: /abc/,
    },
    {
      name: 'tui conflicting --new and --conversation',
      argv: ['tui', '--new', '--conversation', '1'],
      match: /--new.*--conversation|--conversation.*--new/,
    },
    {
      name: 'daemon unsupported action restart',
      argv: ['daemon', 'restart'],
      match: /restart/,
    },
    {
      name: 'memory unsupported action',
      argv: ['memory', 'wipe'],
      match: /wipe/,
    },
    {
      name: 'unknown command',
      argv: ['bogus'],
      match: /bogus/,
    },
    {
      name: 'unknown top-level flag',
      argv: ['--bogus'],
      match: /--bogus/,
    },
    {
      name: 'unknown subcommand flag',
      argv: ['ask', '--bogus'],
      match: /--bogus/,
    },
    {
      name: 'unexpected positional on tasks',
      argv: ['tasks', 'extra'],
      match: /extra/,
    },
    {
      name: 'empty provider in setup',
      argv: ['setup', '--provider', ''],
      match: /provider/i,
    },
  ];

  for (const tc of invalidCases) {
    it(`rejects ${tc.name} with UsageError`, () => {
      assert.throws(
        () => parseCli(tc.argv),
        (err: unknown) => {
          assert.ok(err instanceof UsageError);
          assert.equal(err.code, 'USAGE');
          assert.match(err.message, tc.match);
          return true;
        },
      );
    });
  }
});

describe('helpText', () => {
  it('lists top-level commands', () => {
    const text = helpText();
    for (const cmd of ['tui', 'ask', 'tasks', 'attach', 'logs', 'cancel', 'setup', 'doctor', 'memory', 'daemon']) {
      assert.ok(text.includes(cmd), `Expected helpText() to include ${cmd}`);
    }
  });

  it('returns topic-specific help', () => {
    const askHelp = helpText('ask');
    assert.ok(askHelp.includes('ask'));
    assert.ok(askHelp.includes('--bg'));
    assert.ok(askHelp.includes('--json'));
  });
});
