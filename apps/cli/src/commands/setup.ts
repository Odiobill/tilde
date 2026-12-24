import type {
  ConnectionEvent,
  CustomProviderConfig,
  LocalModelCandidate,
  MachineProfile,
  OAuthStartResult,
  ProviderAuthStatus,
  TildeConfig,
  TildeEvent,
} from '@tilde/protocol';
import { UsageError, type CliCommand } from '../args.js';
import {
  DaemonRpcError,
  DaemonUnavailableError,
  type DaemonClient,
} from '../client.js';
import { ExitCode, type CliContext } from '../context.js';
import {
  confirm,
  input,
  PromptCancelledError,
  secret,
  select,
  type PromptIO,
} from '../prompts.js';
import { findExecutable, probeSystemdUser, runCommand, SYSTEMD_UNIT } from '../system.js';
import { readPipedStdin } from './ask.js';

const DEFAULT_LOCAL_ENDPOINT = 'http://127.0.0.1:11434/v1';
const MAX_MODEL_CHOICES = 15;
const MAX_API_KEY_BYTES = 65_536;
const MIN_REDACT_LEN = 3;
const USAGE_NON_TTY_MESSAGE =
  'setup is interactive; for scripts use --provider <id> --api-key-stdin [--model <id>]';
const FINISH_MESSAGE = 'You\'re all set. Try: tilde ask "what is using my disk?"';
const SYSTEMD_INSTALL_HINT = 'scripts/install.sh installs the optional unit';

type OAuthFlowInternalResult = 'completed' | 'cancelled' | 'other';

type OAuthAttemptOutcome =
  | { type: 'completed' }
  | { type: 'cancelled' }
  | { type: 'failed'; error: string };

interface LocalProviderGroup {
  id: string;
  name: string;
  baseUrl: string;
  models: string[];
}

function isTtyStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream): boolean {
  return Boolean((stream as { isTTY?: boolean }).isTTY);
}

function writeLine(io: PromptIO, text: string): void {
  io.output.write(`${text}\n`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isConnectionEvent(event: TildeEvent): event is ConnectionEvent {
  return event.type === 'oauth_completed' || event.type === 'oauth_failed';
}

function redactSecretsFromText(text: string, rawSecrets: Iterable<string>): string {
  if (!text) {
    return text;
  }
  const tokens = new Set<string>();
  for (const raw of rawSecrets) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length >= MIN_REDACT_LEN) {
      tokens.add(trimmed);
    }
    try {
      const parsed = new URL(trimmed);
      for (const param of ['code', 'state', 'access_token', 'refresh_token']) {
        const value = parsed.searchParams.get(param);
        if (value && value.length >= MIN_REDACT_LEN) {
          tokens.add(value);
        }
      }
    } catch {
      // Not a URL; raw token already added above.
    }
  }
  if (tokens.size === 0) {
    return text;
  }
  let sanitized = text;
  const ordered = Array.from(tokens).sort((a, b) => b.length - a.length);
  for (const token of ordered) {
    sanitized = sanitized.replaceAll(token, '[REDACTED]');
  }
  return sanitized;
}

function wrapRedactedError(err: unknown, secrets: readonly string[]): Error {
  const safeMessage = redactSecretsFromText(errorMessage(err), secrets);
  if (err instanceof DaemonRpcError) {
    return new DaemonRpcError(safeMessage, err.rpcCode, err.code);
  }
  return new Error(safeMessage);
}

function shouldOpenBrowser(env: NodeJS.ProcessEnv): boolean {
  const hasDisplay = Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
  const isSsh = Boolean(env.SSH_CONNECTION?.trim());
  return hasDisplay && !isSsh;
}

async function defaultOpenBrowser(url: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!shouldOpenBrowser(env)) {
    return;
  }
  const xdgOpen = await findExecutable('xdg-open', env);
  if (!xdgOpen) {
    return;
  }
  await runCommand(xdgOpen, [url], { env, timeoutMs: 3000 }).catch(() => undefined);
}

function slugifyLocalName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'server';
}

function inferLocalProviderName(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port === '11434') {
      return 'Ollama';
    }
    if (parsed.port === '8080') {
      return 'llama.cpp';
    }
    return parsed.hostname || 'Local';
  } catch {
    return 'Local';
  }
}

function groupLocalCandidates(candidates: readonly LocalModelCandidate[]): LocalProviderGroup[] {
  const byBaseUrl = new Map<string, LocalProviderGroup>();
  for (const candidate of candidates) {
    const existing = byBaseUrl.get(candidate.baseUrl);
    if (existing) {
      if (!existing.models.includes(candidate.modelId)) {
        existing.models.push(candidate.modelId);
      }
      continue;
    }
    byBaseUrl.set(candidate.baseUrl, {
      id: `local-${slugifyLocalName(candidate.name)}`,
      name: candidate.name,
      baseUrl: candidate.baseUrl,
      models: [candidate.modelId],
    });
  }
  return Array.from(byBaseUrl.values());
}

function providerModels(provider: ProviderAuthStatus | undefined): string[] {
  if (!provider) {
    return [];
  }
  if (provider.models && provider.models.length > 0) {
    return [...provider.models];
  }
  return provider.defaultModel ? [provider.defaultModel] : [];
}

function formatProfileSummary(profile: MachineProfile): string {
  const parts: string[] = [];
  const distroName = profile.distro.name || profile.distro.prettyName;
  if (distroName) {
    parts.push(distroName);
  }
  const sessionType =
    profile.session.sessionType === 'wayland'
      ? 'Wayland'
      : profile.session.sessionType === 'x11'
        ? 'X11'
        : 'headless';
  if (profile.session.desktop) {
    parts.push(`${profile.session.desktop} (${sessionType})`);
  } else {
    parts.push(sessionType);
  }
  if (profile.packageManagers.length > 0) {
    parts.push(profile.packageManagers.join(', '));
  }
  parts.push(`${profile.memoryGb} GB`);
  return parts.join(' · ');
}

async function runOAuthAttempt(
  client: DaemonClient,
  providerId: string,
  io: PromptIO,
  options: { openBrowser: (url: string) => Promise<void> },
): Promise<OAuthAttemptOutcome> {
  const bufferedEvents: ConnectionEvent[] = [];
  const submittedSecrets: string[] = [];
  const inputAbort = new AbortController();

  let sessionId: string | undefined;
  let settled = false;
  let cancelSent = false;
  let earlyOutcome: OAuthAttemptOutcome | undefined;
  let manualCodePromise: Promise<void> | undefined;
  let onSigInt: (() => void) | undefined;
  let unsubEvent: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;

  let resolveWait!: (outcome: OAuthAttemptOutcome) => void;
  let rejectWait!: (err: Error) => void;
  const waitPromise = new Promise<OAuthAttemptOutcome>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  // Prevent unhandledRejection when an early exit (e.g. auth.startOAuth rejection or buffered event) skips awaiting waitPromise.
  waitPromise.catch(() => undefined);

  const finishOutcome = (outcome: OAuthAttemptOutcome): void => {
    if (settled) {
      return;
    }
    settled = true;
    inputAbort.abort();
    resolveWait(outcome);
  };

  const finishError = (err: Error): void => {
    if (settled) {
      return;
    }
    settled = true;
    inputAbort.abort();
    rejectWait(err);
  };

  const cancelSession = async (targetSessionId: string): Promise<void> => {
    if (cancelSent) {
      return;
    }
    cancelSent = true;
    await client
      .call('auth.cancelOAuth', { sessionId: targetSessionId })
      .catch(() => undefined);
  };

  const registerSigInt = (targetSessionId: string): void => {
    if (onSigInt || settled) {
      return;
    }
    onSigInt = () => {
      if (settled) {
        return;
      }
      settled = true;
      void cancelSession(targetSessionId).finally(() => {
        resolveWait({ type: 'cancelled' });
      });
    };
    process.once('SIGINT', onSigInt);
  };

  const handleConnectionEvent = (event: ConnectionEvent): void => {
    if (event.type === 'events_resync') {
      return;
    }
    if (sessionId === undefined) {
      bufferedEvents.push(event);
      return;
    }
    if (event.sessionId !== sessionId) {
      return;
    }
    if (event.type === 'oauth_completed') {
      const outcome: OAuthAttemptOutcome = { type: 'completed' };
      earlyOutcome = outcome;
      finishOutcome(outcome);
      return;
    }
    const safeError = redactSecretsFromText(event.error, submittedSecrets);
    const outcome: OAuthAttemptOutcome = { type: 'failed', error: safeError };
    earlyOutcome = outcome;
    finishOutcome(outcome);
  };

  try {
    // Register listener before auth.startOAuth so a completion emitted before the response resolves is buffered.
    unsubEvent = client.onEvent((event) => {
      if (isConnectionEvent(event)) {
        handleConnectionEvent(event);
      }
    });

    unsubClose = client.onClose(() => {
      finishError(new DaemonUnavailableError('Daemon connection closed during OAuth sign-in'));
    });

    const start: OAuthStartResult = await client.call('auth.startOAuth', { providerId });
    sessionId = start.sessionId;

    for (const event of bufferedEvents.splice(0)) {
      handleConnectionEvent(event);
      if (settled) {
        break;
      }
    }

    if (earlyOutcome) {
      return earlyOutcome;
    }
    if (settled) {
      return await waitPromise;
    }

    if (start.authUrl) {
      writeLine(io, start.authUrl);
    }
    if (start.deviceCode) {
      writeLine(io, '');
      writeLine(io, `  ${io.style.bold(`Code: ${start.deviceCode}`)}`);
      writeLine(io, '');
    }
    const needsCallbackUrl = providerId === 'openai' && !!start.authUrl && !start.deviceCode;
    if (needsCallbackUrl) {
      writeLine(io, 'If 127.0.0.1:1455 fails to load, copy the full URL from the address bar, including everything after the question mark. Keep it private.');
    } else if (start.instructions) {
      writeLine(io, start.instructions);
    }

    if (start.authUrl) {
      try {
        await options.openBrowser(start.authUrl);
      } catch {
        // The URL is already printed, so browser launch failures are non-fatal.
      }
    }

    if (settled) {
      return await waitPromise;
    }

    const wantsManualCode = Boolean(
      start.acceptsManualCode || (start.authUrl && !start.deviceCode),
    );

    if (wantsManualCode) {
      manualCodePromise = secret(
        io,
        needsCallbackUrl
          ? 'Paste the full callback URL here (input hidden) or finish in the browser'
          : 'Paste the code or final redirect URL here (or finish in the browser)',
        { signal: inputAbort.signal },
      ).then(
        async (rawCode) => {
          if (settled) {
            return;
          }
          // readline has closed; handle Ctrl+C while awaiting completion or submitting the code.
          registerSigInt(start.sessionId);
          const code = rawCode.trim();
          if (!code) {
            return;
          }
          submittedSecrets.push(code);
          try {
            const res = await client.call('auth.submitOAuthCode', {
              sessionId: start.sessionId,
              code,
            });
            if (!settled && !res.accepted) {
              writeLine(
                io,
                io.style.muted('That code was not accepted by the active sign-in session.'),
              );
            }
          } catch (err) {
            if (!settled) {
              const wrapped = wrapRedactedError(err, submittedSecrets);
              await cancelSession(start.sessionId);
              finishError(wrapped);
            }
          }
        },
        async (err: unknown) => {
          if (settled) {
            return;
          }
          if (err instanceof PromptCancelledError) {
            if (inputAbort.signal.aborted) {
              return;
            }
            settled = true;
            await cancelSession(start.sessionId);
            resolveWait({ type: 'cancelled' });
            return;
          }
          const wrapped = wrapRedactedError(err, submittedSecrets);
          await cancelSession(start.sessionId);
          finishError(wrapped);
        },
      );
    } else {
      registerSigInt(start.sessionId);
    }

    return await waitPromise;
  } finally {
    inputAbort.abort();
    if (onSigInt) {
      process.off('SIGINT', onSigInt);
    }
    unsubEvent?.();
    unsubClose?.();
    if (manualCodePromise) {
      await manualCodePromise.catch(() => undefined);
    }
  }
}

async function runOAuthFlowInternal(
  client: DaemonClient,
  providerId: string,
  io: PromptIO,
  options: { openBrowser: (url: string) => Promise<void> },
): Promise<OAuthFlowInternalResult> {
  while (true) {
    const outcome = await runOAuthAttempt(client, providerId, io, options);
    if (outcome.type === 'completed') {
      return 'completed';
    }
    if (outcome.type === 'cancelled') {
      return 'cancelled';
    }
    writeLine(io, `${io.style.accent('!')} Sign-in failed: ${outcome.error}`);
    const next = await select<'retry' | 'other'>(
      io,
      'What would you like to do?',
      [
        { value: 'retry', label: 'Retry sign-in' },
        { value: 'other', label: 'Choose another method' },
      ],
      { defaultValue: 'retry' },
    );
    if (next === 'other') {
      return 'other';
    }
  }
}

/**
 * Runs an interactive OAuth sign-in flow against the daemon, supporting browser
 * redirect, manual code/URL paste, device-code flow, retry on failure, and Ctrl+C cancel.
 */
export async function runOAuthFlow(
  client: DaemonClient,
  providerId: string,
  io: PromptIO,
  options: { openBrowser: (url: string) => Promise<void> },
): Promise<'completed' | 'cancelled'> {
  const result = await runOAuthFlowInternal(client, providerId, io, options);
  return result === 'completed' ? 'completed' : 'cancelled';
}

async function chooseModel(
  io: PromptIO,
  models: readonly string[],
): Promise<string | undefined> {
  if (models.length === 0) {
    const typed = await input(io, 'Default model id');
    return typed || undefined;
  }

  const first = models[0]!;
  while (true) {
    const query = await input(io, `Model (type to filter, Enter for ${first})`);
    if (query === '') {
      return first;
    }

    const lowered = query.toLowerCase();
    const matches = models.filter((modelId) => modelId.toLowerCase().includes(lowered));
    if (matches.length === 0) {
      writeLine(io, `${io.style.accent('!')} No models match "${query}".`);
      continue;
    }

    const capped = matches.slice(0, MAX_MODEL_CHOICES);
    return await select(
      io,
      'Select a default model',
      capped.map((modelId) => ({ value: modelId, label: modelId })),
      { defaultValue: capped[0] },
    );
  }
}

async function runNonInteractiveSetup(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'setup' }>,
): Promise<number> {
  if (!cmd.providerId) {
    throw new UsageError(
      cmd.apiKeyFromStdin
        ? '--api-key-stdin requires --provider <id>'
        : '--model requires --provider <id>',
    );
  }

  const providerId = cmd.providerId;

  if (cmd.apiKeyFromStdin) {
    const piped = await readPipedStdin(ctx.stdin, MAX_API_KEY_BYTES);
    if (piped.truncated) {
      throw new UsageError('API key read from stdin is too large');
    }
    const apiKey = piped.text.trim();
    if (!apiKey) {
      throw new UsageError('API key read from stdin is empty');
    }

    const client = await ctx.connect();
    try {
      try {
        await client.call('auth.setApiKey', { providerId, apiKey });
      } catch (err) {
        throw wrapRedactedError(err, [apiKey]);
      }

      let defaultModel = cmd.modelId;
      if (defaultModel === undefined) {
        const providers = await client.call('auth.listProviders', undefined);
        const provider = providers.find((item) => item.providerId === providerId);
        defaultModel = providerModels(provider)[0];
      }

      await client.call('config.update', {
        defaultProvider: providerId,
        ...(defaultModel !== undefined ? { defaultModel } : {}),
      });
      const label = defaultModel ? `${providerId} / ${defaultModel}` : providerId;
      ctx.stdout.write(`Configured ${label}.\n`);
      return ExitCode.Ok;
    } finally {
      client.close();
    }
  }

  const client = await ctx.connect();
  try {
    const providers = await client.call('auth.listProviders', undefined);
    const provider = providers.find((item) => item.providerId === providerId);
    if (!provider || !provider.configured) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} Provider "${providerId}" is not configured. Run: tilde setup --provider ${providerId} --api-key-stdin\n`,
      );
      return ExitCode.Error;
    }

    const defaultModel = cmd.modelId ?? providerModels(provider)[0];
    await client.call('config.update', {
      defaultProvider: providerId,
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    });
    const label = defaultModel ? `${providerId} / ${defaultModel}` : providerId;
    ctx.stdout.write(`Default provider set to ${label}.\n`);
    return ExitCode.Ok;
  } finally {
    client.close();
  }
}

async function selectConfiguredProvider(
  io: PromptIO,
  providers: readonly ProviderAuthStatus[],
  detectedIds: readonly string[],
): Promise<{ providerId: string; models: string[] }> {
  const configured = providers.filter((item) => item.configured);
  const candidates =
    configured.length > 0
      ? configured
      : providers.filter((item) => detectedIds.includes(item.providerId));

  if (candidates.length === 0) {
    return { providerId: detectedIds[0]!, models: [] };
  }
  if (candidates.length === 1) {
    return { providerId: candidates[0]!.providerId, models: providerModels(candidates[0]) };
  }

  const preferred =
    candidates.find((item) => detectedIds.includes(item.providerId)) ?? candidates[0]!;
  const chosenId = await select(
    io,
    'Choose a default provider',
    candidates.map((item) => ({ value: item.providerId, label: item.name })),
    { defaultValue: preferred.providerId },
  );
  const chosen = candidates.find((item) => item.providerId === chosenId);
  return { providerId: chosenId, models: providerModels(chosen) };
}

/**
 * Runs `tilde setup` interactively or via non-interactive `--provider` / `--api-key-stdin` flags.
 */
export async function runSetup(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'setup' }>,
  io?: PromptIO,
): Promise<number> {
  const hasFlags =
    cmd.providerId !== undefined || cmd.modelId !== undefined || cmd.apiKeyFromStdin;

  if (hasFlags) {
    return await runNonInteractiveSetup(ctx, cmd);
  }

  if (io === undefined && (!isTtyStream(ctx.stdin) || !isTtyStream(ctx.stdout))) {
    throw new UsageError(USAGE_NON_TTY_MESSAGE);
  }

  const promptIo: PromptIO = io ?? {
    input: ctx.stdin,
    output: ctx.stdout,
    style: ctx.style,
  };

  writeLine(promptIo, 'A cloud provider receives chat history, tool results, your machine profile and memory notes. Choose a local model to keep inference on this machine. Shell commands run as your user account without a sandbox.');
  const client = await ctx.connect();
  try {
    const piAuth = await client.call('auth.detectPi', undefined);
    let providers = await client.call('auth.listProviders', undefined);
    let config: TildeConfig = await client.call('config.get', undefined);

    let chosenProviderId: string | undefined;
    let chosenModels: string[] = [];

    if (piAuth.error) {
      writeLine(
        promptIo,
        `${promptIo.style.accent('!')} Could not read Pi sign-ins at ${piAuth.path}: ${piAuth.error}`,
      );
    } else if (piAuth.found && piAuth.providers.length > 0) {
      const usePi = await confirm(
        promptIo,
        `Found your Pi sign-ins at ${piAuth.path} (${piAuth.providers.join(', ')}). Use them?`,
        true,
      );
      if (usePi) {
        const picked = await selectConfiguredProvider(promptIo, providers, piAuth.providers);
        chosenProviderId = picked.providerId;
        chosenModels = picked.models;
      }
    }

    while (!chosenProviderId) {
      const method = await select<'oauth' | 'api_key' | 'local'>(
        promptIo,
        'How would you like to connect a model provider?',
        [
          { value: 'oauth', label: 'Sign in with a subscription' },
          { value: 'api_key', label: 'Paste an API key' },
          { value: 'local', label: 'Use a local model (Ollama, llama.cpp)' },
        ],
      );

      if (method === 'oauth') {
        const oauthProviders = providers.filter((item) => item.supportsOAuth);
        if (oauthProviders.length === 0) {
          writeLine(
            promptIo,
            `${promptIo.style.accent('!')} No subscription providers are available.`,
          );
          continue;
        }
        const providerId = await select(
          promptIo,
          'Choose a provider to sign in to',
          oauthProviders.map((item) => ({ value: item.providerId, label: item.name })),
          { defaultValue: oauthProviders[0]!.providerId },
        );
        const result = await runOAuthFlowInternal(client, providerId, promptIo, {
          openBrowser: (url) => defaultOpenBrowser(url, ctx.env),
        });
        if (result === 'cancelled') {
          writeLine(promptIo, promptIo.style.muted('Setup cancelled.'));
          return ExitCode.Interrupted;
        }
        if (result === 'other') {
          continue;
        }
        providers = await client.call('auth.listProviders', undefined);
        const chosen = providers.find((item) => item.providerId === providerId);
        chosenProviderId = providerId;
        chosenModels = providerModels(chosen);
        break;
      }

      if (method === 'api_key') {
        const builtinProviders = providers.filter((item) => item.kind === 'builtin');
        if (builtinProviders.length === 0) {
          writeLine(
            promptIo,
            `${promptIo.style.accent('!')} No built-in API key providers are available.`,
          );
          continue;
        }
        const providerId = await select(
          promptIo,
          'Choose a provider',
          builtinProviders.map((item) => ({ value: item.providerId, label: item.name })),
          { defaultValue: builtinProviders[0]!.providerId },
        );
        const provider = builtinProviders.find((item) => item.providerId === providerId)!;
        const apiKey = (await secret(promptIo, `API key for ${provider.name}`)).trim();
        if (!apiKey) {
          writeLine(promptIo, `${promptIo.style.accent('!')} API key cannot be empty.`);
          continue;
        }
        try {
          await client.call('auth.setApiKey', { providerId, apiKey });
        } catch (err) {
          throw wrapRedactedError(err, [apiKey]);
        }
        providers = await client.call('auth.listProviders', undefined);
        const chosen = providers.find((item) => item.providerId === providerId);
        chosenProviderId = providerId;
        chosenModels = providerModels(chosen);
        break;
      }

      let candidates: LocalModelCandidate[] = [];
      try {
        candidates = await client.call('auth.probeLocal', undefined);
      } catch (err) {
        writeLine(promptIo, `${promptIo.style.accent('!')} ${errorMessage(err)}`);
        continue;
      }

      if (candidates.length === 0) {
        writeLine(
          promptIo,
          promptIo.style.muted('No local model servers found on default loopback ports.'),
        );
        const endpointUrl = await input(promptIo, 'Endpoint URL', {
          defaultValue: DEFAULT_LOCAL_ENDPOINT,
        });
        try {
          candidates = await client.call('auth.probeLocal', {
            endpoints: [
              { name: inferLocalProviderName(endpointUrl), baseUrl: endpointUrl },
            ],
          });
        } catch (err) {
          writeLine(promptIo, `${promptIo.style.accent('!')} ${errorMessage(err)}`);
          continue;
        }
        if (candidates.length === 0) {
          writeLine(promptIo, `${promptIo.style.accent('!')} No models found at ${endpointUrl}.`);
          continue;
        }
      }

      const groups = groupLocalCandidates(candidates);
      const selectedBaseUrl = await select(
        promptIo,
        'Choose a local model server',
        groups.map((group) => ({
          value: group.baseUrl,
          label: `${group.name} (${group.baseUrl})`,
          hint: `${group.models.length} model${group.models.length === 1 ? '' : 's'}`,
        })),
        { defaultValue: groups[0]!.baseUrl },
      );
      const group = groups.find((item) => item.baseUrl === selectedBaseUrl)!;
      const customProvider: CustomProviderConfig = {
        id: group.id,
        name: group.name,
        baseUrl: group.baseUrl,
        api: 'openai-completions',
        models: group.models,
        keyless: true,
      };
      const existing = config.customProviders ?? [];
      config = await client.call('config.update', {
        customProviders: [
          ...existing.filter((item) => item.id !== customProvider.id),
          customProvider,
        ],
      });
      chosenProviderId = customProvider.id;
      chosenModels = customProvider.models;
    }

    const defaultModel = await chooseModel(promptIo, chosenModels);
    await client.call('config.update', {
      defaultProvider: chosenProviderId,
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    });

    try {
      const profile = await client.call('profile.get', undefined);
      writeLine(promptIo, formatProfileSummary(profile));
    } catch (err) {
      if (!(err instanceof DaemonRpcError)) {
        throw err;
      }
    }

    const systemd = await probeSystemdUser(ctx.env);
    if (systemd.available && systemd.unitInstalled && !systemd.unitEnabled) {
      const enable = await confirm(
        promptIo,
        'Start Tilde automatically at login with systemd --user?',
        true,
      );
      if (enable) {
        const systemctl = await findExecutable('systemctl', ctx.env);
        if (systemctl) {
          const res = await runCommand(
            systemctl,
            ['--user', 'enable', '--now', SYSTEMD_UNIT],
            { env: ctx.env },
          );
          if (res.code !== 0) {
            const detail = (res.stderr || res.stdout).trim() || `exit ${res.code}`;
            writeLine(
              promptIo,
              `${promptIo.style.accent('!')} Could not enable ${SYSTEMD_UNIT}: ${detail}`,
            );
          }
        }
      }
    } else if (systemd.available && !systemd.unitInstalled) {
      writeLine(promptIo, promptIo.style.muted(SYSTEMD_INSTALL_HINT));
    }

    writeLine(promptIo, FINISH_MESSAGE);
    return ExitCode.Ok;
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      writeLine(promptIo, promptIo.style.muted('Setup cancelled.'));
      return ExitCode.Interrupted;
    }
    throw err;
  } finally {
    client.close();
  }
}
