import { resolveWebPolicy, type WebOptions } from '@tilde/web';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

export type CliCommand =
  | { kind: 'tui'; conversationId?: string; newConversation: boolean }
  | {
      kind: 'ask';
      prompt: string;
      skill?: string;
      background: boolean;
      newConversation: boolean;
      json: boolean;
    }
  | { kind: 'tasks'; all: boolean; attention?: boolean; json: boolean }
  | { kind: 'attach'; conversationId: string }
  | { kind: 'logs'; conversationId: string; follow: boolean; json: boolean }
  | { kind: 'export'; conversationId: string; format: 'markdown' | 'json'; includeTools: boolean }
  | { kind: 'cancel'; conversationId: string }
  | { kind: 'setup'; providerId?: string; modelId?: string; apiKeyFromStdin: boolean }
  | { kind: 'doctor'; json: boolean }
  | {
      kind: 'memory';
      action: 'print' | 'edit' | 'path' | 'history' | 'show' | 'clear' | 'undo';
      revision?: string;
      expectedRevision?: string;
      json?: boolean;
    }
  | {
      kind: 'models';
      action: 'list' | 'profiles' | 'save' | 'favorite' | 'unfavorite' | 'check';
      profileId?: string;
      name?: string;
      providerId?: string;
      modelId?: string;
      effort?: 'low' | 'medium' | 'high' | 'xhigh';
      clearEffort?: boolean;
      memoryDefault?: boolean;
      clearMemoryDefault?: boolean;
      json?: boolean;
    }
  | {
      kind: 'skills';
      action:
        | 'list'
        | 'show'
        | 'validate'
        | 'enable'
        | 'disable'
        | 'add-root'
        | 'offers'
        | 'dismiss'
        | 'suggestions'
        | 'draft';
      target?: string;
      enabled?: boolean;
      save?: boolean;
      enable?: boolean;
      consent?: boolean;
      expectedDigest?: string;
      conversationId?: string;
      json?: boolean;
    }
  | {
      kind: 'schedule';
      action: 'create' | 'install' | 'resume' | 'list' | 'show' | 'pause' | 'remove' | 'run';
      target?: string;
      mountId?: string;
      backupBytes?: string;
      hour?: number;
      minute?: number;
      weekdays?: number[];
      skillId?: string;
      referenceIds?: string[];
      providerId?: string;
      modelId?: string;
      consent?: boolean;
      json?: boolean;
    }
  | { kind: 'daemon'; action: 'start' | 'stop' | 'status' | 'foreground' }
  | (WebOptions & {
      kind: 'web';
      action: 'start' | 'enable' | 'disable' | 'stop' | 'status' | 'setup-code' | 'reset-password';
      foreground: boolean;
      json: boolean;
    })
  | { kind: 'backup'; directory?: string; checkpointPlanId?: string; json: boolean }
  | { kind: 'restore'; directory?: string; check: boolean; recover: boolean; allowDirty: boolean; json: boolean }
  | {
      kind: 'upgrade';
      from: string;
      sha256: string;
      prefix?: string;
      stageOnly: boolean;
      systemNode: boolean;
      offline: boolean;
      yes?: boolean;
      json: boolean;
    }
  | {
      kind: 'uninstall';
      dryRun: boolean;
      prefix?: string;
      yes: boolean;
      json: boolean;
    }
  | {
      kind: 'open';
      taskId?: string;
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
const MEMORY_ACTIONS = new Set(['print', 'edit', 'path', 'history', 'show', 'clear', 'undo']);
const MODELS_ACTIONS = new Set(['list', 'profiles', 'save', 'favorite', 'unfavorite', 'check']);
const SKILLS_ACTIONS = new Set([
  'list',
  'show',
  'validate',
  'enable',
  'disable',
  'add-root',
  'offers',
  'dismiss',
  'suggestions',
  'draft',
]);
const SCHEDULE_ACTIONS = new Set([
  'create',
  'install',
  'resume',
  'list',
  'show',
  'pause',
  'remove',
  'run',
]);
const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const DAEMON_ACTIONS = new Set(['start', 'stop', 'status', 'foreground']);
const WEB_ACTIONS = new Set(['start', 'enable', 'disable', 'stop', 'status', 'setup-code', 'reset-password']);

function runParseArgs<T extends ParseArgsOptionsConfig>(
  args: string[],
  options: T,
  allowPositionals = false,
  rejectDuplicates = false,
) {
  try {
    const parsed = parseArgs({
      tokens: true,
      args,
      options,
      strict: true,
      allowPositionals,
    });
    if (rejectDuplicates) {
      const seen = new Set<string>();
      for (const token of parsed.tokens) {
        if (token.kind !== 'option') continue;
        if (seen.has(token.name)) throw new UsageError(`Duplicate option --${token.name}`);
        seen.add(token.name);
      }
    }
    return parsed;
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
      skill: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'ask' };
  }
  const skill = typeof values.skill === 'string' ? values.skill.trim() : undefined;
  if (values.skill !== undefined && (!skill || skill.length === 0)) {
    throw new UsageError('--skill requires a non-empty skill name or id');
  }
  return {
    kind: 'ask',
    prompt: positionals.join(' '),
    ...(skill ? { skill } : {}),
    background: Boolean(values.bg || values.background),
    newConversation: Boolean(values.new),
    json: Boolean(values.json),
  };
}

function parseTasks(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(args, {
    all: { type: 'boolean', short: 'a' },
    attention: { type: 'boolean' },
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
    ...(values.attention ? { attention: true } : {}),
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

function parseExport(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      format: { type: 'string', short: 'f' },
      'include-tools': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'export' };
  }
  const conversationId = requireSingleConversationId(positionals, 'export');
  const format = values.format ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') {
    throw new UsageError(`Invalid --format "${format}": expected markdown or json`);
  }
  return {
    kind: 'export',
    conversationId,
    format,
    includeTools: Boolean(values['include-tools']),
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
      'expected-revision': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'memory' };
  }
  const action = positionals[0] ?? 'print';
  if (!MEMORY_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown memory action "${action}": expected print, edit, path, history, show, clear, or undo`,
    );
  }
  let expectedRevision: string | undefined;
  if (values['expected-revision'] !== undefined) {
    if (action !== 'clear' && action !== 'undo') {
      throw new UsageError(`--expected-revision is only valid with memory clear or memory undo`);
    }
    if (values['expected-revision'].trim().length === 0) {
      throw new UsageError(`memory ${action} --expected-revision requires a non-empty revision id`);
    }
    expectedRevision = values['expected-revision'].trim();
  }
  if (action === 'show' || action === 'undo') {
    if (positionals.length < 2 || positionals[1].trim().length === 0) {
      throw new UsageError(`memory ${action} requires a revision id`);
    }
    if (positionals.length > 2) {
      throw new UsageError(`Unexpected argument "${positionals[2]}" for memory ${action}`);
    }
    return {
      kind: 'memory',
      action,
      revision: positionals[1].trim(),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(values.json ? { json: true } : {}),
    };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for memory`);
  }
  return {
    kind: 'memory',
    action: action as 'print' | 'edit' | 'path' | 'history' | 'clear',
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(values.json ? { json: true } : {}),
  };
}

function parseModels(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      name: { type: 'string' },
      provider: { type: 'string', short: 'p' },
      model: { type: 'string', short: 'm' },
      effort: { type: 'string' },
      'clear-effort': { type: 'boolean' },
      'memory-default': { type: 'string' },
      'clear-memory-default': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'models' };
  }
  const action = positionals[0] ?? 'list';
  if (!MODELS_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown models action "${action}": expected list, profiles, save, favorite, unfavorite, or check`,
    );
  }
  if (action === 'check') {
    if (positionals.length < 2 || positionals[1].trim().length === 0) {
      throw new UsageError('models check requires a provider id');
    }
    if (positionals.length > 2) {
      throw new UsageError(`Unexpected argument "${positionals[2]}" for models check`);
    }
    return {
      kind: 'models',
      action: 'check',
      providerId: positionals[1].trim(),
      ...(values.json ? { json: true } : {}),
    };
  }
  if (action === 'favorite' || action === 'unfavorite') {
    if (positionals.length < 3) {
      throw new UsageError(`models ${action} requires <provider> <model>`);
    }
    if (positionals.length > 3) {
      throw new UsageError(`Unexpected argument "${positionals[3]}" for models ${action}`);
    }
    const providerId = positionals[1].trim();
    const modelId = positionals[2].trim();
    if (providerId.length === 0 || modelId.length === 0) {
      throw new UsageError(`models ${action} requires non-empty <provider> and <model>`);
    }
    return {
      kind: 'models',
      action,
      providerId,
      modelId,
    };
  }
  if (action === 'save') {
    if (positionals.length < 2 || positionals[1].trim().length === 0) {
      throw new UsageError('models save requires a profile id');
    }
    if (positionals.length > 2) {
      throw new UsageError(`Unexpected argument "${positionals[2]}" for models save`);
    }
    if (!values.provider || values.provider.trim().length === 0) {
      throw new UsageError('models save requires --provider <id>');
    }
    if (!values.model || values.model.trim().length === 0) {
      throw new UsageError('models save requires --model <id>');
    }
    if (values.effort !== undefined && values['clear-effort']) {
      throw new UsageError('Cannot combine --effort with --clear-effort');
    }
    if (values['memory-default'] !== undefined && values['clear-memory-default']) {
      throw new UsageError('Cannot combine --memory-default with --clear-memory-default');
    }
    let effort: 'low' | 'medium' | 'high' | 'xhigh' | undefined;
    if (values.effort !== undefined) {
      if (!ALLOWED_EFFORTS.has(values.effort)) {
        throw new UsageError('models save --effort must be low, medium, high, or xhigh');
      }
      effort = values.effort as 'low' | 'medium' | 'high' | 'xhigh';
    }
    let memoryDefault: boolean | undefined;
    if (values['memory-default'] !== undefined) {
      if (values['memory-default'] === 'on' || values['memory-default'] === 'true') {
        memoryDefault = true;
      } else if (values['memory-default'] === 'off' || values['memory-default'] === 'false') {
        memoryDefault = false;
      } else {
        throw new UsageError('models save --memory-default must be on or off');
      }
    }
    return {
      kind: 'models',
      action: 'save',
      profileId: positionals[1].trim(),
      ...(values.name !== undefined ? { name: values.name } : {}),
      providerId: values.provider.trim(),
      modelId: values.model.trim(),
      ...(effort !== undefined ? { effort } : {}),
      ...(values['clear-effort'] ? { clearEffort: true } : {}),
      ...(memoryDefault !== undefined ? { memoryDefault } : {}),
      ...(values['clear-memory-default'] ? { clearMemoryDefault: true } : {}),
      ...(values.json ? { json: true } : {}),
    };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for models ${action}`);
  }
  return {
    kind: 'models',
    action: action as 'list' | 'profiles',
    ...(values.json ? { json: true } : {}),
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
      bind: { type: 'string' },
      'public-url': { type: 'string' },
      'allow-insecure-http': { type: 'boolean' },
      local: { type: 'boolean' },
      foreground: { type: 'boolean' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true, true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'web' };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for web`);
  }
  const action = positionals[0] ?? 'start';
  if (!WEB_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown web action "${action}": expected start, stop, status, enable, disable, setup-code, or reset-password`,
    );
  }
  if (values.foreground && action !== 'start') {
    throw new UsageError(`Cannot combine --foreground with web ${action}`);
  }
  if (values.json && action !== 'status' && action !== 'start') {
    throw new UsageError(`Cannot combine --json with web ${action}`);
  }
  const port = values.port !== undefined ? parsePort(values.port) : undefined;
  if (action === 'enable' && port === 0) throw new UsageError('Web service requires a stable port');
  const options: WebOptions = {
    ...(values.bind !== undefined ? { bind: values.bind } : {}),
    ...(values['public-url'] !== undefined ? { publicUrl: values['public-url'] } : {}),
    ...(values['allow-insecure-http'] ? { allowInsecureHttp: true } : {}),
    ...(values.local ? { local: true } : {}),
    ...(port !== undefined ? { port } : {}),
  };
  if (Object.keys(options).length && action !== 'start' && action !== 'enable') {
    throw new UsageError('Web access options require web start or enable');
  }
  try {
    resolveWebPolicy(options);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'Invalid web access options');
  }
  return {
    kind: 'web',
    action: action as Extract<CliCommand, { kind: 'web' }>['action'],
    ...options,
    foreground: Boolean(values.foreground),
    json: Boolean(values.json),
  };
}

function parseBackup(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      'checkpoint-plan': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'backup' };
  }
  const checkpointPlanId = values['checkpoint-plan'];
  if (checkpointPlanId !== undefined) {
    if (checkpointPlanId.trim().length === 0) {
      throw new UsageError('backup --checkpoint-plan requires a non-empty plan id');
    }
    if (positionals.length > 0) {
      throw new UsageError('Cannot combine --checkpoint-plan with a target directory');
    }
    return {
      kind: 'backup',
      checkpointPlanId: checkpointPlanId.trim(),
      json: Boolean(values.json),
    };
  }
  if (positionals.length === 0) {
    throw new UsageError('backup requires a target directory');
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for backup`);
  }
  return {
    kind: 'backup',
    directory: positionals[0]!,
    json: Boolean(values.json),
  };
}

function parseRestore(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      check: { type: 'boolean' },
      recover: { type: 'boolean' },
      'allow-dirty': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'restore' };
  }
  if (values.recover) {
    if (values.check) {
      throw new UsageError('Cannot combine --recover and --check');
    }
    if (positionals.length > 0) {
      throw new UsageError('Cannot combine --recover with a snapshot directory');
    }
    return {
      kind: 'restore',
      check: false,
      recover: true,
      allowDirty: Boolean(values['allow-dirty']),
      json: Boolean(values.json),
    };
  }
  if (values['allow-dirty']) {
    throw new UsageError('--allow-dirty requires --recover');
  }
  if (positionals.length === 0) {
    throw new UsageError('restore requires a snapshot directory (or --recover)');
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument "${positionals[1]}" for restore`);
  }
  return {
    kind: 'restore',
    directory: positionals[0]!,
    check: Boolean(values.check),
    recover: false,
    allowDirty: false,
    json: Boolean(values.json),
  };
}

function parseSkills(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      save: { type: 'boolean' },
      enable: { type: 'boolean' },
      consent: { type: 'boolean' },
      'expected-digest': { type: 'string' },
      conversation: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'skills' };
  }
  const action = (positionals[0] ?? 'list') as
    | 'list'
    | 'show'
    | 'validate'
    | 'enable'
    | 'disable'
    | 'add-root'
    | 'offers'
    | 'dismiss'
    | 'suggestions'
    | 'draft';
  if (!SKILLS_ACTIONS.has(action)) {
    throw new UsageError(
      `Invalid skills action "${action}": expected list, show, validate, enable, disable, add-root, offers, dismiss, suggestions, or draft`,
    );
  }
  const rest = positionals.slice(1);
  if (action === 'list' || action === 'offers') {
    if (rest.length > 0) {
      throw new UsageError(`Unexpected argument "${rest[0]}" for skills ${action}`);
    }
    return { kind: 'skills', action, json: Boolean(values.json) };
  }
  if (action === 'suggestions') {
    if (rest.length !== 1 || (rest[0] !== 'on' && rest[0] !== 'off')) {
      throw new UsageError('skills suggestions requires "on" or "off"');
    }
    return {
      kind: 'skills',
      action: 'suggestions',
      enabled: rest[0] === 'on',
      json: Boolean(values.json),
    };
  }
  if (action === 'validate') {
    if (rest.length > 1) {
      throw new UsageError(`Unexpected argument "${rest[1]}" for skills validate`);
    }
    return {
      kind: 'skills',
      action: 'validate',
      ...(rest[0] ? { target: rest[0] } : {}),
      json: Boolean(values.json),
    };
  }
  if (rest.length === 0 || rest[0]!.trim().length === 0) {
    throw new UsageError(`skills ${action} requires a target`);
  }
  if (rest.length > 1) {
    throw new UsageError(`Unexpected argument "${rest[1]}" for skills ${action}`);
  }
  if (action === 'draft') {
    const expectedDigest =
      typeof values['expected-digest'] === 'string' && values['expected-digest'].trim().length > 0
        ? values['expected-digest'].trim()
        : undefined;
    return {
      kind: 'skills',
      action: 'draft',
      target: rest[0]!,
      save: Boolean(values.save || values.enable),
      enable: Boolean(values.enable),
      consent: Boolean(values.consent),
      ...(expectedDigest !== undefined ? { expectedDigest } : {}),
      ...(typeof values.conversation === 'string' ? { conversationId: values.conversation } : {}),
      json: Boolean(values.json),
    };
  }
  return {
    kind: 'skills',
    action,
    target: rest[0]!,
    json: Boolean(values.json),
  };
}

function parseSchedule(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      mount: { type: 'string' },
      'backup-bytes': { type: 'string' },
      time: { type: 'string' },
      weekdays: { type: 'string' },
      daily: { type: 'boolean' },
      skill: { type: 'string' },
      ref: { type: 'string', multiple: true },
      provider: { type: 'string' },
      model: { type: 'string' },
      consent: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'schedule' };
  }
  const action = positionals[0] ?? 'list';
  if (!SCHEDULE_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown schedule action "${action}". Expected one of: create, install, resume, list, show, pause, remove, run`,
    );
  }
  const rest = positionals.slice(1);
  if (action === 'list') {
    if (rest.length > 0) {
      throw new UsageError(`Unexpected argument "${rest[0]}" for schedule list`);
    }
    return { kind: 'schedule', action: 'list', json: Boolean(values.json) };
  }
  if (action === 'create') {
    if (rest.length > 0) {
      throw new UsageError(`Unexpected argument "${rest[0]}" for schedule create`);
    }
    const mountId = typeof values.mount === 'string' ? values.mount.trim() : '';
    if (!mountId) {
      throw new UsageError('schedule create requires --mount <path>');
    }
    const backupBytes =
      typeof values['backup-bytes'] === 'string' ? values['backup-bytes'].trim() : '';
    if (!/^[1-9]\d*$/.test(backupBytes)) {
      throw new UsageError(
        'schedule create requires --backup-bytes <positive decimal byte integer>',
      );
    }
    const timeStr = typeof values.time === 'string' ? values.time.trim() : '';
    const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(timeStr);
    if (!timeMatch) {
      throw new UsageError('schedule create requires --time <HH:MM> (24-hour clock)');
    }
    const hour = Number.parseInt(timeMatch[1]!, 10);
    const minute = Number.parseInt(timeMatch[2]!, 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new UsageError('schedule create --time must be between 00:00 and 23:59');
    }
    let weekdays: number[];
    if (values.daily && values.weekdays !== undefined) {
      throw new UsageError('Cannot combine --daily and --weekdays');
    }
    if (values.daily) {
      weekdays = [0, 1, 2, 3, 4, 5, 6];
    } else if (typeof values.weekdays === 'string' && values.weekdays.trim().length > 0) {
      const parts = values.weekdays.split(',').map((s) => s.trim());
      weekdays = parts.map((p) => {
        if (!/^[0-6]$/.test(p)) {
          throw new UsageError(
            `Invalid weekday "${p}" in --weekdays (expected 0=Sun through 6=Sat)`,
          );
        }
        return Number.parseInt(p, 10);
      });
    } else {
      throw new UsageError('schedule create requires --daily or --weekdays <0-6,...>');
    }
    const skillId =
      typeof values.skill === 'string' && values.skill.trim().length > 0
        ? values.skill.trim()
        : undefined;
    const referenceIds = Array.isArray(values.ref)
      ? values.ref.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : undefined;
    const providerId =
      typeof values.provider === 'string' && values.provider.trim().length > 0
        ? values.provider.trim()
        : undefined;
    const modelId =
      typeof values.model === 'string' && values.model.trim().length > 0
        ? values.model.trim()
        : undefined;
    return {
      kind: 'schedule',
      action: 'create',
      mountId,
      backupBytes,
      hour,
      minute,
      weekdays,
      ...(skillId ? { skillId } : {}),
      ...(referenceIds && referenceIds.length > 0 ? { referenceIds } : {}),
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      consent: Boolean(values.consent),
      json: Boolean(values.json),
    };
  }
  if (rest.length === 0 || rest[0]!.trim().length === 0) {
    throw new UsageError(`schedule ${action} requires an id`);
  }
  if (rest.length > 1) {
    throw new UsageError(`Unexpected argument "${rest[1]}" for schedule ${action}`);
  }
  return {
    kind: 'schedule',
    action: action as 'install' | 'resume' | 'show' | 'pause' | 'remove' | 'run',
    target: rest[0]!,
    json: Boolean(values.json),
  };
}

function parseUpgrade(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      from: { type: 'string' },
      sha256: { type: 'string' },
      prefix: { type: 'string' },
      'stage-only': { type: 'boolean', default: false },
      'system-node': { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      version: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'upgrade' };
  }
  assertNoPositionals(positionals, 'upgrade');
  if (values.check || values.version !== undefined) {
    throw new UsageError(
      'Remote release checks and self-downloads are not enabled. Use a verified local source bundle: tilde upgrade --from <archive> --sha256 <hex>',
    );
  }
  const from = typeof values.from === 'string' ? values.from.trim() : '';
  const sha256 = typeof values.sha256 === 'string' ? values.sha256.trim() : '';
  if (!from || !sha256) {
    throw new UsageError('upgrade requires both --from <archive> and --sha256 <hex>');
  }
  if (!/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new UsageError('--sha256 must be a 64-character hexadecimal SHA-256 digest');
  }
  const prefix = typeof values.prefix === 'string' && values.prefix.trim() ? values.prefix.trim() : undefined;
  return {
    kind: 'upgrade',
    from,
    sha256: sha256.toLowerCase(),
    ...(prefix ? { prefix } : {}),
    stageOnly: Boolean(values['stage-only']),
    systemNode: Boolean(values['system-node']),
    offline: Boolean(values.offline),
    yes: Boolean(values.yes),
    json: Boolean(values.json),
  };
}

function parseUninstall(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      'dry-run': { type: 'boolean', default: false },
      prefix: { type: 'string' },
      yes: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'uninstall' };
  }
  assertNoPositionals(positionals, 'uninstall');
  const prefix = typeof values.prefix === 'string' && values.prefix.trim() ? values.prefix.trim() : undefined;
  return {
    kind: 'uninstall',
    dryRun: Boolean(values['dry-run']),
    ...(prefix ? { prefix } : {}),
    yes: Boolean(values.yes),
    json: Boolean(values.json),
  };
}

function parseOpen(args: string[]): CliCommand {
  const { values, positionals } = runParseArgs(
    args,
    {
      task: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    true,
  );
  if (values.help) {
    return { kind: 'help', topic: 'open' };
  }
  assertNoPositionals(positionals, 'open');
  const taskId = typeof values.task === 'string' && values.task.trim() ? values.task.trim() : undefined;
  if (taskId && !CONVERSATION_ID_RE.test(taskId)) {
    throw new UsageError(`Invalid --task id "${taskId}"`);
  }
  return {
    kind: 'open',
    ...(taskId ? { taskId } : {}),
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
  export: parseExport,
  cancel: parseCancel,
  setup: parseSetup,
  doctor: parseDoctor,
  memory: parseMemory,
  models: parseModels,
  skills: parseSkills,
  schedule: parseSchedule,
  daemon: parseDaemon,
  web: parseWeb,
  backup: parseBackup,
  restore: parseRestore,
  upgrade: parseUpgrade,
  uninstall: parseUninstall,
  open: parseOpen,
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
  export: [
    'Usage: tilde export <conversation-id> [--format markdown|json] [--include-tools]',
    '',
    'Export a conversation transcript in order to stdout (omits private drafts and raw tool output by default).',
    '',
    'Options:',
    '  -f, --format <fmt>       Output format: markdown (default) or json',
    '      --include-tools      Include raw tool and plan execution output',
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
    'Usage: tilde memory [print|edit|path|history|show <rev>|clear [--expected-revision <rev>]|undo <rev> [--expected-revision <rev>]]',
    '',
    'View, edit, inspect revision history, clear, or undo persistent Tilde machine memory (defaults to print).',
  ].join('\n'),
  models: [
    'Usage: tilde models [list|profiles|save <id> --provider <p> --model <m> [--effort <lvl>|--clear-effort] [--memory-default on|off|--clear-memory-default]|favorite <p> <m>|unfavorite <p> <m>|check <p>]',
    '',
    'Inspect configured providers, manage reusable model profiles and favorites, or run a user-initiated provider check.',
  ].join('\n'),
  skills: [
    'Usage: tilde skills [list|show <name|id>|validate [name|id]|enable <name|id>|disable <name|id>|add-root <path>] [--json]',
    '',
    'Discover, inspect, validate, enable, or disable local Markdown skills, or register a read-only external Pi skills directory on this host.',
    'tilde skills offers | dismiss <submissionId> | suggestions on|off',
    'tilde skills draft <submissionId> [--conversation <id>] [--json]',
    'Use --conversation to confirm a completed result even with suggestions off. A terminal opens an editable review.',
    'Generation and saving require a decision inside the review. JSON and redirected output only preview a local draft.',
  ].join('\n'),
  daemon: [
    'Usage: tilde daemon [start|stop|status|foreground]',
    '',
    'Manage the background tilde-agentd daemon (defaults to status).',
  ].join('\n'),
  schedule: [
    'Usage: tilde schedule [create|install <id>|resume <id>|list|show <id>|pause <id>|remove <id>|run <bindingId>] [options]',
    '',
    'Propose, review, install, pause, or remove scheduled disk reports via user cron.',
    '',
    'Options (create):',
    '      --mount <path>         Validated host mount point to inspect',
    '      --backup-bytes <int>   Expected backup size in positive decimal bytes',
    '      --time <HH:MM>         Host-local 24-hour time (00:00–23:59)',
    '      --daily                Run every day (0–6)',
    '      --weekdays <0-6,...>   Comma-separated weekdays (0=Sun..6=Sat)',
    '      --skill <id>           Optional enabled skill for report interpretation',
    '      --ref <path>           Optional approved skill reference path (repeatable)',
    '      --provider <id>        Explicit destination provider for interpretation',
    '      --model <id>           Explicit destination model for interpretation',
    '      --consent              Confirm opt-in model disclosure for interpretation',
    '      --json                 Emit JSON output',
    '  -h, --help                 Show this help',
  ].join('\n'),
  web: [
    'Usage: tilde web [start|stop|status|enable|disable|setup-code|reset-password] [options]',
    '',
    'Start with saved settings or ephemeral loopback by default.',
    'Enable starts a systemd user service (new local default port 8787).',
    'Disable stops that service and keeps saved settings.',
    'Stop before changing access. Remove any proxy before switching to local.',
    'Use setup-code to replace a lost claim code in a terminal.',
    'reset-password revokes the password and sessions and prints a recovery code.',
    '',
    'Options:',
    '      --foreground         Run the web bridge server in the foreground',
    '      --port <0-65535>     Listener port (network modes require a fixed port)',
    '      --public-url <url>   HTTPS origin served by your reverse proxy',
    '      --bind <IPv4>        Specific interface for direct HTTP',
    '      --allow-insecure-http  Accept unencrypted traffic on a trusted network',
    '      --local              Clear saved network settings',
    '      --json               Emit JSON output (start, status)',
    '  -h, --help               Show this help',
  ].join('\n'),
  backup: [
    'Usage: tilde backup [options] <directory>',
    '       tilde backup --checkpoint-plan <plan-id> [--json]',
    '',
    'Create a verified offline backup of Tilde conversations, notes, config, and plan evidence.',
    'Excludes credentials, web login state, locks, and executable launch permits.',
    '',
    'Options:',
    '      --checkpoint-plan <id>  Record a quiesced boot checkpoint for an interrupted legacy plan',
    '      --json                  Emit JSON output',
    '  -h, --help                  Show this help',
  ].join('\n'),
  restore: [
    'Usage: tilde restore [options] <directory>',
    '       tilde restore --recover [--allow-dirty] [--json]',
    '',
    'Check or restore a verified Tilde snapshot across data and config roots.',
    'Explicit restore leaves web serving stopped and requires fresh host claim for network access.',
    '',
    'Options:',
    '      --check              Validate snapshot integrity without modifying anything',
    '      --recover            Recover an interrupted restore journal or stale maintenance fence',
    '      --allow-dirty        Allow clearing a stale dirty maintenance lock during --recover',
    '      --json               Emit JSON output',
    '  -h, --help               Show this help',
  ].join('\n'),
  upgrade: [
    'Usage: tilde upgrade --from <archive> --sha256 <hex> [options]',
    '',
    'Verify and stage a local Tilde source bundle (.tar.gz) against an independently supplied SHA-256 digest.',
    'No remote release check or self-download is performed.',
    '',
    'Options:',
    '      --from <archive>     Local .tar.gz source archive to verify and stage',
    '      --sha256 <hex>       Expected 64-character hex SHA-256 checksum',
    '      --prefix <dir>       Target installation prefix',
    '      --stage-only         Verify and stage without switching the active installation',
    '      --system-node        Require system Node.js >= 22.19.0',
    '      --offline            Require strictly offline dependency resolution',
    '      --yes                Confirm switching after preflight summary',
    '      --json               Emit JSON output',
    '  -h, --help               Show this help',
  ].join('\n'),
  uninstall: [
    'Usage: tilde uninstall [options]',
    '',
    'Remove only verified Tilde-owned artifacts for this installation prefix.',
    'Preserves modified files, shared runtimes, unrelated cron jobs, history, notes, config, credentials, and backups.',
    '',
    'Options:',
    '      --dry-run            Show what would be removed and preserved without making changes',
    '      --prefix <dir>       Target installation prefix',
    '      --yes                Confirm removal without interactive prompt',
    '      --json               Emit JSON output',
    '  -h, --help               Show this help',
  ].join('\n'),
  open: [
    'Usage: tilde open [options]',
    '',
    'Open the verified Tilde browser workspace in your default browser on a graphical session.',
    'Starts local loopback mode only when local mode is configured and an opener is available.',
    'Never starts a stopped network gateway, substitutes loopback, or passes credentials in URLs.',
    '',
    'Options:',
    '      --task <id>          Refresh and navigate to a specific conversation id',
    '      --json               Emit JSON output',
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
    '  export <id>              Export a conversation transcript to stdout',
    '  cancel <id>              Cancel a running conversation',
    '  setup                    Configure model provider and auth',
    '  doctor                   Check daemon, auth, and system health',
    '  memory [print|edit|path] Inspect or edit persistent machine memory',
    '  skills [action]          Discover, validate, enable, or disable local skills',
    '  schedule [action]        Manage scheduled disk reports via user cron',
    '  daemon [action]          Manage the background daemon (start|stop|status|foreground)',
    '  web [action]             Manage the local web UI bridge (start|stop|status)',
    '  open                     Open the verified Tilde browser workspace on demand',
    '  backup <directory>       Create a verified private offline backup',
    '  restore <directory>      Check or restore a verified Tilde snapshot',
    '  upgrade                  Verify and apply a local Tilde release bundle',
    '  uninstall [--dry-run]    Remove verified Tilde-owned files while keeping user data',
    '  help [command]           Show help for a command',
    '',
    'Options:',
    '  -h, --help               Show help',
    '  -v, --version            Show version',
  ].join('\n');
}
