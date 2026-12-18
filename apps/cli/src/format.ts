import {
  foregroundAnsi,
  getTerminalColorMode,
  parseColor,
  styleText,
  styleTextWithAnsi,
  type TerminalColorMode,
} from '@earendil-works/pi-tui';
import type {
  ActivityItem,
  ConversationStatus,
  PlanCheckPayload,
  PlanStep,
  TaskSummary,
} from '@tilde/protocol';

export type ThemeName = 'dark' | 'light';

export interface Palette {
  canvas: string;
  surface: string;
  ink: string;
  muted: string;
  accent: string;
  sage: string;
}

export const PALETTES: Record<ThemeName, Palette> = {
  dark: {
    canvas: '#191715',
    surface: '#211e1b',
    ink: '#efe9e1',
    muted: '#a89f96',
    accent: '#df8c66',
    sage: '#9fd19f',
  },
  light: {
    canvas: '#f8f5ef',
    surface: '#ffffff',
    ink: '#221f1c',
    muted: '#6e655c',
    accent: '#c2643a',
    sage: '#3a6b48',
  },
};

export interface Style {
  enabled: boolean;
  ink(s: string): string;
  muted(s: string): string;
  accent(s: string): string;
  sage(s: string): string;
  bold(s: string): string;
  italic(s: string): string;
}

export function detectThemeName(env: NodeJS.ProcessEnv): ThemeName {
  const override = env.TILDE_THEME?.trim().toLowerCase();
  if (override === 'light' || override === 'dark') {
    return override;
  }

  const colorfgbg = env.COLORFGBG;
  if (colorfgbg) {
    const parts = colorfgbg.split(';');
    const bg = parts[parts.length - 1]?.trim();
    if (bg === '7' || bg === '15') {
      return 'light';
    }
  }

  return 'dark';
}

export function shouldUseColor(
  stream: { isTTY?: boolean },
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return false;
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0') {
    return true;
  }
  if (env.TERM === 'dumb' || !stream.isTTY) {
    return false;
  }
  return true;
}

export function createStyle(options: {
  enabled: boolean;
  theme: ThemeName;
  colorMode?: TerminalColorMode;
}): Style {
  if (!options.enabled) {
    const identity = (s: string): string => s;
    return {
      enabled: false,
      ink: identity,
      muted: identity,
      accent: identity,
      sage: identity,
      bold: identity,
      italic: identity,
    };
  }

  const mode = options.colorMode ?? getTerminalColorMode();
  const palette = PALETTES[options.theme];
  const inkAnsi = foregroundAnsi(parseColor(palette.ink), mode);
  const mutedAnsi = foregroundAnsi(parseColor(palette.muted), mode);
  const accentAnsi = foregroundAnsi(parseColor(palette.accent), mode);
  const sageAnsi = foregroundAnsi(parseColor(palette.sage), mode);

  const wrapFg = (fgAnsi: string) => (s: string): string =>
    s.length === 0 ? s : styleTextWithAnsi(s, fgAnsi, undefined, {});

  return {
    enabled: true,
    ink: wrapFg(inkAnsi),
    muted: wrapFg(mutedAnsi),
    accent: wrapFg(accentAnsi),
    sage: wrapFg(sageAnsi),
    bold: (s: string): string => (s.length === 0 ? s : styleText(s, { bold: true }, mode)),
    italic: (s: string): string => (s.length === 0 ? s : styleText(s, { italic: true }, mode)),
  };
}

export function statusLabel(status: ConversationStatus): string {
  switch (status) {
    case 'running':
      return 'running';
    case 'awaiting_plan':
      return 'needs decision';
    case 'awaiting_elevation':
      return 'needs sudo';
    case 'idle':
      return 'idle';
    case 'error':
      return 'error';
  }
}

export function formatRelativeTime(iso: string, now: Date): string {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) {
    return iso;
  }

  const diffSec = Math.max(0, Math.floor((now.getTime() - targetMs) / 1000));
  if (diffSec < 45) {
    return 'just now';
  }
  if (diffSec < 3600) {
    const minutes = Math.max(1, Math.floor(diffSec / 60));
    return `${minutes}m ago`;
  }
  if (diffSec < 86400) {
    const hours = Math.max(1, Math.floor(diffSec / 3600));
    return `${hours}h ago`;
  }
  const days = Math.max(1, Math.floor(diffSec / 86400));
  return `${days}d ago`;
}

function styleStatus(status: ConversationStatus, label: string, style: Style): string {
  switch (status) {
    case 'running':
      return style.sage(label);
    case 'awaiting_plan':
    case 'awaiting_elevation':
    case 'error':
      return style.accent(label);
    case 'idle':
      return style.muted(label);
  }
}

export function formatTaskTable(tasks: TaskSummary[], style: Style, now: Date): string {
  if (tasks.length === 0) {
    return style.muted('No tasks.');
  }

  const rows = tasks.map((task) => ({
    id: task.conversationId,
    status: task.status,
    statusText: statusLabel(task.status),
    updated: formatRelativeTime(task.updatedAt, now),
    title: task.title || '(untitled)',
  }));

  const idWidth = Math.max(2, ...rows.map((r) => r.id.length));
  const statusWidth = Math.max(6, ...rows.map((r) => r.statusText.length));
  const updatedWidth = Math.max(7, ...rows.map((r) => r.updated.length));

  const header = [
    style.muted('ID'.padEnd(idWidth)),
    style.muted('STATUS'.padEnd(statusWidth)),
    style.muted('UPDATED'.padEnd(updatedWidth)),
    style.muted('TITLE'),
  ].join('  ');

  const body = rows.map((row) =>
    [
      style.bold(row.id.padEnd(idWidth)),
      styleStatus(row.status, row.statusText.padEnd(statusWidth), style),
      style.muted(row.updated.padEnd(updatedWidth)),
      style.ink(row.title),
    ].join('  '),
  );

  return [header, ...body].join('\n');
}

export function formatActivityLine(activity: ActivityItem, style: Style): string {
  const headline =
    activity.kind === 'shell' ? `$ ${activity.title}` : activity.title;

  let statusPart: string;
  switch (activity.status) {
    case 'running':
      statusPart = style.muted('· running');
      break;
    case 'completed':
      if (activity.exitCode !== undefined && activity.exitCode !== null) {
        const suffix = `· exit ${activity.exitCode}`;
        statusPart = activity.exitCode === 0 ? style.sage(suffix) : style.accent(suffix);
      } else {
        statusPart = style.sage('· done');
      }
      break;
    case 'failed': {
      const suffix =
        activity.exitCode !== undefined && activity.exitCode !== null
          ? `· failed (exit ${activity.exitCode})`
          : '· failed';
      statusPart = style.accent(suffix);
      break;
    }
    case 'interrupted':
      statusPart = style.accent('· interrupted');
      break;
  }

  return `${style.ink(headline)} ${statusPart}`;
}

function formatPlanStep(step: PlanStep, index: number, style: Style): string[] {
  const prefix = style.muted(`${index + 1}.`);
  switch (step.kind) {
    case 'shell': {
      const cwdSuffix = step.cwd ? style.muted(` (in ${step.cwd})`) : '';
      return [`  ${prefix} ${style.ink(`$ ${step.command}`)}${cwdSuffix}`];
    }
    case 'write_file': {
      const lines = [`  ${prefix} ${style.ink(`write ${step.path}`)}`];
      if (step.content.length > 0) {
        for (const contentLine of step.content.replace(/\n$/, '').split('\n')) {
          lines.push(`     ${style.muted(contentLine)}`);
        }
      }
      return lines;
    }
    case 'edit_file': {
      const lines = [`  ${prefix} ${style.ink(`edit ${step.path}`)}`];
      if (step.oldText.length > 0) {
        for (const oldLine of step.oldText.replace(/\n$/, '').split('\n')) {
          lines.push(`     ${style.accent(`- ${oldLine}`)}`);
        }
      }
      if (step.newText.length > 0) {
        for (const newLine of step.newText.replace(/\n$/, '').split('\n')) {
          lines.push(`     ${style.sage(`+ ${newLine}`)}`);
        }
      }
      return lines;
    }
  }
}

export function formatPlanText(
  plan: PlanCheckPayload,
  style: Style,
  options: { inspect: boolean },
): string {
  const rootBadge = plan.requiresRoot ? ` ${style.accent('[requires root]')}` : '';
  const lines: string[] = [`${style.bold('Plan:')} ${style.ink(plan.summary)}${rootBadge}`];

  if (plan.warning) {
    lines.push(`${style.accent(`Warning: ${plan.warning}`)}`);
  }

  if (!options.inspect) {
    const countLabel = `${plan.steps.length} ${plan.steps.length === 1 ? 'step' : 'steps'}`;
    lines.push(style.muted(`${countLabel} (${plan.status})`));
    return lines.join('\n');
  }

  lines.push(style.muted(`Steps (${plan.steps.length}):`));
  for (let i = 0; i < plan.steps.length; i++) {
    lines.push(...formatPlanStep(plan.steps[i], i, style));
  }
  return lines.join('\n');
}
