import { spawn } from 'node:child_process';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import type { WebRuntimeState } from '@tilde/web';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';
import { findExecutable } from '../system.js';
import { inspectWebAccessCompatibility } from '../web-service.js';
import { inspectExistingBridge, runWebCommand } from './web.js';

export interface RunOpenOptions {
  inspectRunningBridge?: () => Promise<WebRuntimeState | undefined>;
  startLocalWeb?: () => Promise<string>;
  findOpener?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  spawnOpener?: (openerBin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
}

const CONVERSATION_ID_RE = /^[1-9][0-9]*$/;

function hasGraphicalSession(env: NodeJS.ProcessEnv): boolean {
  const hasDisplay = typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
  const hasWayland =
    typeof env.WAYLAND_DISPLAY === 'string' && env.WAYLAND_DISPLAY.trim().length > 0;
  if (!hasDisplay && !hasWayland) {
    return false;
  }
  const ssh = env.SSH_CONNECTION;
  if (typeof ssh === 'string' && ssh.trim().length > 0 && !hasDisplay && !hasWayland) {
    return false;
  }
  return true;
}

function defaultSpawnOpener(
  openerBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(openerBin, args, {
      env,
      stdio: 'ignore',
      detached: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function validateSafeOpenUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing to open non-HTTP(S) URL: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing to pass credentials in browser URL');
  }
  return parsed.toString();
}

async function defaultStartLocalWeb(ctx: CliContext): Promise<string> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const subCtx: CliContext = {
    ...ctx,
    stdout: out,
  };
  const code = await runWebCommand(subCtx, {
    kind: 'web',
    action: 'start',
    foreground: false,
    json: true,
  });
  if (code !== ExitCode.Ok) {
    throw new Error(`Failed to start local web gateway (exit code ${code})`);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url?: unknown };
  if (typeof parsed.url !== 'string' || !parsed.url.startsWith('http://127.0.0.1:')) {
    throw new Error('Local web gateway did not report a verified loopback URL');
  }
  return parsed.url;
}

/**
 * Opens the existing Tilde browser workspace safely on demand (`tilde open`).
 * - Verifies graphical session and opener BEFORE starting any local listener.
 * - Never starts a stopped network (proxy/direct) gateway and never substitutes loopback.
 * - Never embeds credentials or performs automatic approvals/submissions.
 * - Spawns the desktop opener using an explicit argument vector.
 */
export async function runOpen(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'open' }> = { kind: 'open', json: false },
  options?: RunOpenOptions,
): Promise<number> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;

  // 1. Check graphical session and opener BEFORE starting anything.
  if (!hasGraphicalSession(ctx.env)) {
    const msg =
      'No graphical desktop session detected (DISPLAY/WAYLAND_DISPLAY unset). Use the terminal UI with `tilde` or inspect the gateway with `tilde web status`.';
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, opened: false, error: msg }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  const opener = options?.findOpener
    ? await options.findOpener(ctx.env)
    : await findExecutable('xdg-open', ctx.env);
  if (!opener) {
    const msg =
      'No browser opener (xdg-open) found on PATH. Open the URL manually from `tilde web status` or use `tilde` in the terminal.';
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, opened: false, error: msg }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  // 2. Inspect saved web access policy without mutating or starting anything.
  const webAccess = await inspectWebAccessCompatibility(ctx.paths, uid);
  if (!webAccess.compatible) {
    const msg =
      webAccess.error ??
      'Web access state is not ready. Check `tilde doctor` or reconfigure with `tilde web`.';
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, opened: false, error: msg }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  const running = options?.inspectRunningBridge
    ? await options.inspectRunningBridge()
    : await inspectExistingBridge(ctx.paths).catch(() => undefined);

  if (running && running.mode && running.mode !== webAccess.mode) {
    const msg = `Running web gateway mode (${running.mode}) does not match saved policy (${webAccess.mode}). Refusing to open an unverified listener; inspect with \`tilde web status\` or \`tilde doctor\`.`;
    if (cmd.json) {
      ctx.stdout.write(
        `${JSON.stringify({ ok: false, opened: false, mode: webAccess.mode, runningMode: running.mode, error: msg }, null, 2)}\n`,
      );
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  let targetOrigin: string;
  let startedLocal = false;

  if (webAccess.mode === 'proxy' || webAccess.mode === 'direct') {
    // NEVER start a stopped network gateway and NEVER substitute loopback!
    if (!running) {
      const msg = `Configured ${webAccess.mode} web gateway (${webAccess.origin ?? 'network'}) is stopped. Refusing to start it automatically or substitute loopback. Start it explicitly with \`tilde web start\` or \`systemctl --user start tilde-web.service\`.`;
      if (cmd.json) {
        ctx.stdout.write(
          `${JSON.stringify({ ok: false, opened: false, mode: webAccess.mode, error: msg }, null, 2)}\n`,
        );
      } else {
        ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
      }
      return ExitCode.Error;
    }
    if (!webAccess.origin) {
      const msg = 'Saved network web policy is missing its verified public origin.';
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify({ ok: false, opened: false, error: msg }, null, 2)}\n`);
      } else {
        ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
      }
      return ExitCode.Error;
    }
    targetOrigin = webAccess.origin;
    if (webAccess.mode === 'direct') {
      ctx.stderr.write(
        `${ctx.errStyle.accent('Warning:')} Direct HTTP mode (${targetOrigin}) is unencrypted and does not offer remembered devices.\n`,
      );
    }
  } else {
    // Local loopback mode on a single-user graphical host: reuse if running, else start local mode.
    if (running) {
      targetOrigin = `http://127.0.0.1:${running.port}`;
    } else {
      const startFn = options?.startLocalWeb ?? (() => defaultStartLocalWeb(ctx));
      targetOrigin = await startFn();
      startedLocal = true;
    }
  }

  // 3. Optional task refresh before navigation (strictly read-only; never executes decisions).
  let finalUrl = targetOrigin;
  if (cmd.taskId) {
    if (!CONVERSATION_ID_RE.test(cmd.taskId)) {
      const msg = `Invalid task/conversation id "${cmd.taskId}"`;
      ctx.stderr.write(`${ctx.errStyle.accent('tilde open:')} ${msg}\n`);
      return ExitCode.Usage;
    }
    // Best-effort read-only refresh check before navigating
    let client;
    try {
      client = await ctx.connect({ autostart: false });
      await client.call('conversations.get', { conversationId: cmd.taskId });
      const u = new URL(targetOrigin);
      u.searchParams.set('conversation', cmd.taskId);
      finalUrl = u.toString();
    } catch {
      // If task cannot be refreshed, open the workspace root safely without guessing state.
      finalUrl = targetOrigin;
    } finally {
      client?.close();
    }
  }

  // Strip trailing slash normalization only when no query was added so exact origin matches cleanly.
  const safeUrl = validateSafeOpenUrl(finalUrl);
  const urlToOpen = cmd.taskId ? safeUrl : targetOrigin;

  const spawnFn = options?.spawnOpener ?? defaultSpawnOpener;
  await spawnFn(opener, [urlToOpen], ctx.env);

  if (cmd.json) {
    ctx.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          opened: true,
          url: urlToOpen,
          mode: webAccess.mode,
          startedLocal,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    ctx.stdout.write(`${urlToOpen}\n`);
  }

  return ExitCode.Ok;
}
