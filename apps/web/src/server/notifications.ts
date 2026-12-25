import { spawn, type SpawnOptions } from 'node:child_process';
import type { TildeEvent } from '@tilde/protocol';

const MAX_DEDUPE_ENTRIES = 256;
const MAX_BODY_CHARS = 200;

export interface NotificationChildProcess {
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown;
  unref?: () => void;
}

export type NotificationSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => NotificationChildProcess;

export interface DesktopNotifier {
  handleEvent(event: TildeEvent): void;
  setVisibleClientCount(count: number): void;
  close(): void;
}

export interface CreateDesktopNotifierOptions {
  env?: NodeJS.ProcessEnv;
  enabled?: boolean;
  spawnFn?: NotificationSpawnFn;
  redactFn?: (text: string) => string;
}

function hasDesktopSession(env: NodeJS.ProcessEnv): boolean {
  const ssh = env.SSH_CONNECTION;
  if (typeof ssh === 'string' && ssh.trim().length > 0) {
    return false;
  }
  const hasDisplay = typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
  const hasWayland =
    typeof env.WAYLAND_DISPLAY === 'string' && env.WAYLAND_DISPLAY.trim().length > 0;
  return hasDisplay || hasWayland;
}

function sanitizeText(raw: string, redactFn?: (text: string) => string): string {
  const redacted = redactFn ? redactFn(raw) : raw;
  const singleLine = redacted.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (singleLine.length <= MAX_BODY_CHARS) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_BODY_CHARS - 1)}…`;
}

function extractNotification(
  event: TildeEvent,
  redactFn?: (text: string) => string,
): { key: string; title: string; body: string } | undefined {
  switch (event.type) {
    case 'plan_pending': {
      const summary = sanitizeText(event.plan.summary, redactFn) || 'A plan is waiting for review.';
      return {
        key: `plan_pending:${event.plan.planId}`,
        title: 'Tilde: Approval needed',
        body: summary,
      };
    }
    case 'run_completed': {
      const content = event.message?.content ?? '';
      const body = sanitizeText(content, redactFn) || 'A background task finished.';
      return {
        key: `run_completed:${event.conversationId}:${event.submissionId ?? event.timestamp}`,
        title: 'Tilde: Task completed',
        body,
      };
    }
    case 'run_failed': {
      const body = sanitizeText(event.error, redactFn) || 'A background task failed.';
      return {
        key: `run_failed:${event.conversationId}:${event.submissionId ?? event.timestamp}`,
        title: 'Tilde: Task failed',
        body,
      };
    }
    case 'memory_updated': {
      if (event.origin !== 'assistant') {
        return undefined;
      }
      return {
        key: `memory_updated:${event.revision}`,
        title: 'Tilde: Memory updated',
        body: 'Machine notes were updated. Open Tilde to review or undo.',
      };
    }
    default:
      return undefined;
  }
}

/**
 * Best-effort desktop notifications via `notify-send` for background runs when no
 * web client tab is currently visible. Silently skips on headless/SSH sessions or
 * when `notify-send` is unavailable.
 */
export function createDesktopNotifier(options: CreateDesktopNotifierOptions = {}): DesktopNotifier {
  const env = options.env ?? process.env;
  const enabled = options.enabled ?? true;
  const spawnFn: NotificationSpawnFn =
    options.spawnFn ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
  const redactFn = options.redactFn;

  let visibleClientCount = 0;
  let notifySendMissing = false;
  let closed = false;
  const seenKeys = new Set<string>();

  const recordKey = (key: string): boolean => {
    if (seenKeys.has(key)) {
      return false;
    }
    while (seenKeys.size >= MAX_DEDUPE_ENTRIES) {
      const oldest = seenKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      seenKeys.delete(oldest);
    }
    seenKeys.add(key);
    return true;
  };

  return {
    handleEvent(event: TildeEvent): void {
      if (closed || !enabled || notifySendMissing || visibleClientCount > 0) {
        return;
      }
      if (!hasDesktopSession(env)) {
        return;
      }
      const notification = extractNotification(event, redactFn);
      if (!notification || !recordKey(notification.key)) {
        return;
      }
      try {
        const child = spawnFn(
          'notify-send',
          ['--app-name=Tilde', '--', notification.title, notification.body],
          { stdio: 'ignore', detached: false },
        );
        child.on('error', (err) => {
          if (err.code === 'ENOENT') {
            notifySendMissing = true;
          }
        });
        child.unref?.();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          notifySendMissing = true;
        }
      }
    },

    setVisibleClientCount(count: number): void {
      if (!Number.isFinite(count)) {
        visibleClientCount = 0;
        return;
      }
      visibleClientCount = Math.max(0, Math.floor(count));
    },

    close(): void {
      closed = true;
      seenKeys.clear();
    },
  };
}
