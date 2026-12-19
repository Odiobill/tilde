import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

export type CliCommand =
  | { kind: 'tui'; conversationId?: string; newConversation: boolean }
  | { kind: 'ask'; prompt: string; background: boolean; newConversation: boolean; json: boolean }
  | { kind: 'tasks'; all: boolean; json: boolean }
  | { kind: 'attach'; conversationId: string }
  | { kind: 'logs'; conversationId: string; follow: boolean; json: boolean }
  | { kind: 'cancel'; conversationId: string }
  | { kind: 'setup'; providerId?: string; modelId?: string; apiKeyFromStdin: boolean }
  | { kind: 'doctor'; json: boolean }
  | { kind: 'memory'; action: 'print' | 'edit' | 'path' }
  | { kind: 'daemon'; action: 'start' | 'stop' | 'status' | 'foreground' }
  | {
      kind: 'web';
      action: 'open' | 'start' | 'stop' | 'status';
      app: boolean;
      foreground: boolean;
      noOpen: boolean;
      port?: number;
      json: boolean;
    }
  | { kind: 'help'; topic?: string }
  | { kind: 'version' };

export class UsageError extends Error {
  readonly code = 'USAGE';

  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const CONVERSATION_ID_RE = /^[1-9][0-9]*$/;
const MEMORY_ACTIONS = new Set(['print', 'edit', 'path']);
const DAEMON_ACTIONS = new Set(['start', 'stop', 'status', 'foreground']);
const WEB_ACTIONS = new Set(['open', 'start', 'stop', 'status']);

function runParseArgs<T extends ParseArgsOptionsConfig>(
  args: string[],
  options: T,
  allowPositionals = false,
) {
  try {
    return parseArgs({
      args,
      options,
      strict: true,
      allowPositionals,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new UsageError(message);
  }
}

function assertNoPositionals(positionals: string[], command: string): void {
  if (positionals.length > 0) {
    throw new UsageError(`Unexpected argument "${positionals[0]}" for ${command}`);
  }
}

function assertValidConversationId(id: string): string {
  if (!CONVERSATION_ID_RE.test(id)) {
    throw new UsageError(
      `Invalid conversation id "${id}": expected a positive integer`,
    );
  }
  return id;
}

function requireSingleConversationId(positionals: string[], command: string): string {
  if (positionals.length === 0) {
    throw new UsageError(`${command} requires a conversation id`);
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for ${command}`);
  }
  return assertValidConversationId(positionals[0]);
}

function parseTui(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(args, {
    new: { type: 'boolean', short: 'n' },
    conversation: { type: 'string', short: 'c' },
    help: { type: 'boolean', short: 'h' },
  });
  if (values.help) {
    return { kind: 'help', topic: 'tui' };
  }
  assertNoPositionals(positionals, 'tui');
  if (values.new && values.conversation !== undefined) {
    throw new UsageError('Cannot combine --new and --conversation');
  }
  if (values.conversation !== undefined) {
    assertValidConversationId(values.conversation);
  }
  return {
    kind: 'tui',
    ...(values.conversation !== undefined ? { conversationId: values.conversation } : {}),
    newConversation: Boolean(values.new),
  };
}

function parseAsk(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      bg: { type: 'boolean' },
      background: { type: 'boolean' },
      new: { type: 'boolean', short: 'n' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'ask' };
  }
  return {
    kind: 'ask',
    prompt: positionals.join(' '),
    background: Boolean(values.bg || values.background),
    newConversation: Boolean(values.new),
    json: Boolean(values.json),
  };
}

function parseTasks(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(args, {
    all: { type: 'boolean', short: 'a' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  });
  if (values.help) {
    return { kind: 'help', topic: 'tasks' };
  }
  assertNoPositionals(positionals, 'tasks');
  return {
    kind: 'tasks',
    all: Boolean(values.all),
    json: Boolean(values.json),
  };
}

function parseAttach(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'attach' };
  }
  return {
    kind: 'attach',
    conversationId: requireSingleConversationId(positionals, 'attach'),
  };
}

function parseLogs(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      follow: { type: 'boolean', short: 'f' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'logs' };
  }
  return {
    kind: 'logs',
    conversationId: requireSingleConversationId(positionals, 'logs'),
    follow: Boolean(values.follow),
    json: Boolean(values.json),
  };
}

function parseCancel(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'cancel' };
  }
  return {
    kind: 'cancel',
    conversationId: requireSingleConversationId(positionals, 'cancel'),
  };
}

function parseSetup(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(args, {
    provider: { type: 'string', short: 'p' },
    model: { type: 'string', short: 'm' },
    'api-key-stdin': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  });
  if (values.help) {
    return { kind: 'help', topic: 'setup' };
  }
  assertNoPositionals(positionals, 'setup');
  if (values.provider !== undefined && values.provider.trim().length === 0) {
    throw new UsageError('setup --provider requires a non-empty provider id');
  }
  if (values.model !== undefined && values.model.trim().length === 0) {
    throw new UsageError('setup --model requires a non-empty model id');
  }
  return {
    kind: 'setup',
    ...(values.provider !== undefined ? { providerId: values.provider } : {}),
    ...(values.model !== undefined ? { modelId: values.model } : {}),
    apiKeyFromStdin: Boolean(values['api-key-stdin']),
  };
}

function parseDoctor(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(args, {
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  });
  if (values.help) {
    return { kind: 'help', topic: 'doctor' };
  }
  assertNoPositionals(positionals, 'doctor');
  return {
    kind: 'doctor',
    json: Boolean(values.json),
  };
}

function parseMemory(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'memory' };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for memory`);
  }
  const action = positionals[0] ?? 'print';
  if (!MEMORY_ACTIONS.has(action)) {
    throw new UsageError(`Unknown memory action "${action}": expected print, edit, or path`);
  }
  return {
    kind: 'memory',
    action: action as 'print' | 'edit' | 'path',
  };
}

function parseDaemon(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'daemon' };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for daemon`);
  }
  const action = positionals[0] ?? 'status';
  if (!DAEMON_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown daemon action "${action}": expected start, stop, status, or foreground`,
    );
  }
  return {
    kind: 'daemon',
    action: action as 'start' | 'stop' | 'status' | 'foreground',
  };
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`Invalid --port value "${raw}": expected an integer between 0 and 65535`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UsageError(`Invalid --port value "${raw}": expected an integer between 0 and 65535`);
  }
  return port;
}

function parseWeb(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      app: { type: 'boolean' },
      foreground: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'web' };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for web`);
  }
  const action = positionals[0] ?? 'open';
  if (!WEB_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown web action "${action}": expected open, start, stop, or status`,
    );
  }
  if (values.foreground && (action === 'stop' || action === 'status')) {
    throw new UsageError(`Cannot combine --foreground with web ${action}`);
  }
  if (values.json && action !== 'status' && action !== 'start' && action !== 'open') {
    throw new UsageError(`Cannot combine --json with web ${action}`);
  }
  const port = values.port !== undefined ? parsePort(values.port) : undefined;
  return {
    kind: 'web',
    action: action as 'open' | 'start' | 'stop' | 'status',
    app: Boolean(values.app),
    foreground: Boolean(values.foreground),
    noOpen: Boolean(values['no-open']),
    ...(port !== undefined ? { port } : {}),
    json: Boolean(values.json),
  };
}

function parseHelp(args: string[]): CliCommand {
  const { positionals } = runParseArgs(
    args,
    {
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for help`);
  }
  return {
    kind: 'help',
    ...(positionals[0] !== undefined ? { topic: positionals[0] } : {}),
  };
}

const SUBCOMMAND_PARSERS: Record<string, (args: string[]) => CliCommand> = {
  tui: parseTui,
  ask: parseAsk,
  tasks: parseTasks,
  attach: parseAttach,
  logs: parseLogs,
  cancel: parseCancel,
  setup: parseSetup,
  doctor: parseDoctor,
  memory: parseMemory,
  daemon: parseDaemon,
  web: parseWeb,
  help: parseHelp,
};

export function parseCli(argv: string[]): CliCommand {
  if (argv.length === 0) {
    return { kind: 'tui', newConversation: false };
  }

  const first = argv[0];
  if (first.startsWith('-')) {
    const { values, positionals } = runParseArgs(
      argv,
      {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
      true,
    );
    if (values.help && values.version) {
      throw new UsageError('Cannot combine --help and --version');
    }
    if (values.version) {
      assertNoPositionals(positionals, '--version');
      return { kind: 'version' };
    }
    if (values.help) {
      if (positionals.length > 1) {
        throw new UsageError(`Unexpected argument "${positionals[1]}" for --help`);
      }
      return {
        kind: 'help',
        ...(positionals[0] !== undefined ? { topic: positionals[0] } : {}),
      };
    }
    throw new UsageError(`Unknown command "${positionals[0] ?? first}"`);
  }

  const parser = Object.hasOwn(SUBCOMMAND_PARSERS, first) ? SUBCOMMAND_PARSERS[first] : undefined;
  if (!parser) {
    throw new UsageError(`Unknown command "${first}"`);
  }
  return parser(argv.slice(1));
}

const TOPIC_HELP: Record<string, string> = {
  tui: [
    'Usage: tilde tui [options]',
    '',
    'Launch the interactive Tilde terminal UI.',
    '',
    'Options:',
    '  -n, --new                Start a new conversation',
    '  -c, --conversation <id>  Resume conversation <id>',
    '  -h, --help               Show this help',
  ].join('\n'),
  ask: [
    'Usage: tilde ask [options] [prompt...]',
    '',
    'Send a prompt to Tilde (reads from stdin if piped and prompt is empty).',
    '',
    'Options:',
    '      --bg                 Run in the background and print the task id',
    '  -n, --new                Start a new conversation',
    '      --json               Emit newline-delimited JSON events',
    '  -h, --help               Show this help',
  ].join('\n'),
  tasks: [
    'Usage: tilde tasks [options]',
    '',
    'List active or recent Tilde tasks.',
    '',
    'Options:',
    '  -a, --all                Include idle and completed conversations',
    '      --json               Emit JSON output',
    '  -h, --help               Show this help',
  ].join('\n'),
  attach: [
    'Usage: tilde attach <conversation-id>',
    '',
    'Attach to a running or paused conversation to stream output and handle plans.',
  ].join('\n'),
  logs: [
    'Usage: tilde logs [options] <conversation-id>',
    '',
    'Print messages and activity logs for a conversation.',
    '',
    'Options:',
    '  -f, --follow             Follow live events until the run completes',
    '      --json               Emit JSON output',
    '  -h, --help               Show this help',
  ].join('\n'),
  cancel: [
    'Usage: tilde cancel <conversation-id>',
    '',
    'Cancel an active run in a conversation.',
  ].join('\n'),
  setup: [
    'Usage: tilde setup [options]',
    '',
    'Configure default model provider and credentials.',
    '',
    'Options:',
    '  -p, --provider <id>      Provider id',
    '  -m, --model <id>         Default model id',
    '      --api-key-stdin      Read API key from stdin',
    '  -h, --help               Show this help',
  ].join('\n'),
  doctor: [
    'Usage: tilde doctor [options]',
    '',
    'Inspect daemon, environment, auth, and machine health.',
    '',
    'Options:',
    '      --json               Emit JSON output',
    '  -h, --help               Show this help',
  ].join('\n'),
  memory: [
    'Usage: tilde memory [print|edit|path]',
    '',
    'View or edit persistent Tilde machine memory (defaults to print).',
  ].join('\n'),
  daemon: [
    'Usage: tilde daemon [start|stop|status|foreground]',
    '',
    'Manage the background tilde-agentd daemon (defaults to status).',
  ].join('\n'),
  web: [
    'Usage: tilde web [start|stop|status] [options]',
    '',
    'Manage and open the local Tilde web UI bridge (defaults to open).',
    '',
    'Options:',
    '      --app                Open in a Chromium-family --app window when available',
    '      --foreground         Run the web bridge server in the foreground',
    '      --no-open            Do not open a browser window',
    '      --port <0-65535>     Bind 127.0.0.1:<port> (defaults to ephemeral port)',
    '      --json               Emit JSON output (open, start, status)',
    '  -h, --help               Show this help',
  ].join('\n'),
};

export function helpText(topic?: string): string {
  if (topic && Object.hasOwn(TOPIC_HELP, topic)) {
    return TOPIC_HELP[topic];
  }

  return [
    'Usage: tilde [command] [options]',
    '',
    'Commands:',
    '  tui                      Open the interactive terminal UI (default)',
    '  ask [prompt...]          Send a prompt in the foreground or background',
    '  tasks                    List active tasks and approvals',
    '  attach <id>              Attach to a conversation',
    '  logs <id>                Show conversation transcript and activity',
    '  cancel <id>              Cancel a running conversation',
    '  setup                    Configure model provider and auth',
    '  doctor                   Check daemon, auth, and system health',
    '  memory [print|edit|path] Inspect or edit persistent machine memory',
    '  daemon [action]          Manage the background daemon (start|stop|status|foreground)',
    '  web [action]             Manage and open the local web UI (start|stop|status)',
    '  help [command]           Show help for a command',
    '',
    'Options:',
    '  -h, --help               Show help',
    '  -v, --version            Show version',
  ].join('\n');
}
