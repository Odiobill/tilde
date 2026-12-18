import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import type { ActivityItem, PlanCheckPayload, TaskSummary } from '@tilde/protocol';
import {
  createStyle,
  detectThemeName,
  formatActivityLine,
  formatPlanText,
  formatRelativeTime,
  formatTaskTable,
  PALETTES,
  shouldUseColor,
  statusLabel,
} from './format.js';

describe('color & theme helpers', () => {
  it('honors NO_COLOR, FORCE_COLOR, TERM=dumb, and isTTY in shouldUseColor', () => {
    assert.equal(shouldUseColor({ isTTY: true }, { NO_COLOR: '1' }), false);
    assert.equal(shouldUseColor({ isTTY: true }, { NO_COLOR: '1', FORCE_COLOR: '1' }), false);
    assert.equal(shouldUseColor({ isTTY: true }, { NO_COLOR: '' }), true);
    assert.equal(shouldUseColor({ isTTY: false }, { FORCE_COLOR: '1' }), true);
    assert.equal(shouldUseColor({ isTTY: false }, { FORCE_COLOR: '0' }), false);
    assert.equal(shouldUseColor({ isTTY: true }, { TERM: 'dumb' }), false);
    assert.equal(shouldUseColor({ isTTY: false }, {}), false);
    assert.equal(shouldUseColor({ isTTY: true }, {}), true);
  });

  it('detects light and dark themes from TILDE_THEME and COLORFGBG', () => {
    assert.equal(detectThemeName({ COLORFGBG: '0;15' }), 'light');
    assert.equal(detectThemeName({ COLORFGBG: '0;7' }), 'light');
    assert.equal(detectThemeName({ COLORFGBG: '15;0' }), 'dark');
    assert.equal(detectThemeName({ TILDE_THEME: 'light' }), 'light');
    assert.equal(detectThemeName({ TILDE_THEME: 'dark', COLORFGBG: '0;15' }), 'dark');
    assert.equal(detectThemeName({}), 'dark');
  });

  it('exposes exact Warm Paper & Ink palette colors', () => {
    assert.deepEqual(PALETTES.dark, {
      canvas: '#191715',
      surface: '#211e1b',
      ink: '#efe9e1',
      muted: '#a89f96',
      accent: '#df8c66',
      sage: '#9fd19f',
    });
    assert.deepEqual(PALETTES.light, {
      canvas: '#f8f5ef',
      surface: '#ffffff',
      ink: '#221f1c',
      muted: '#6e655c',
      accent: '#c2643a',
      sage: '#3a6b48',
    });
  });

  it('returns plain text with no ESC when Style is disabled', () => {
    const style = createStyle({ enabled: false, theme: 'dark' });
    assert.equal(style.enabled, false);
    for (const fn of [style.ink, style.muted, style.accent, style.sage, style.bold, style.italic]) {
      const out = fn('hello world');
      assert.equal(out, 'hello world');
      assert.equal(out.includes('\x1b'), false);
    }
  });

  it('styles text with foreground-only ANSI when enabled', () => {
    for (const colorMode of ['truecolor', '256color'] as const) {
      const style = createStyle({ enabled: true, theme: 'dark', colorMode });
      assert.equal(style.enabled, true);
      for (const fn of [style.ink, style.muted, style.accent, style.sage, style.bold, style.italic]) {
        const out = fn('tilde');
        assert.ok(out.includes('\x1b['), `Expected ANSI escape sequence in ${JSON.stringify(out)}`);
        assert.equal(out.includes('\x1b[48;'), false, 'Must never emit terminal background ANSI');
        assert.equal(stripTerminalSequences(out), 'tilde');
      }
    }
  });
});

describe('formatting helpers', () => {
  it('maps ConversationStatus values to statusLabel strings', () => {
    assert.equal(statusLabel('running'), 'running');
    assert.equal(statusLabel('awaiting_plan'), 'needs decision');
    assert.equal(statusLabel('awaiting_elevation'), 'needs sudo');
    assert.equal(statusLabel('idle'), 'idle');
    assert.equal(statusLabel('error'), 'error');
  });

  it('formats relative time across boundaries', () => {
    const now = new Date('2026-12-18T12:00:00.000Z');
    const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();

    assert.equal(formatRelativeTime(ago(0), now), 'just now');
    assert.equal(formatRelativeTime(ago(44_000), now), 'just now');
    assert.equal(formatRelativeTime(ago(45_000), now), '1m ago');
    assert.equal(formatRelativeTime(ago(3 * 60_000), now), '3m ago');
    assert.equal(formatRelativeTime(ago(59 * 60_000 + 59_000), now), '59m ago');
    assert.equal(formatRelativeTime(ago(60 * 60_000), now), '1h ago');
    assert.equal(formatRelativeTime(ago(2 * 3_600_000), now), '2h ago');
    assert.equal(formatRelativeTime(ago(23 * 3_600_000 + 3_599_000), now), '23h ago');
    assert.equal(formatRelativeTime(ago(24 * 3_600_000), now), '1d ago');
    assert.equal(formatRelativeTime(ago(4 * 86_400_000), now), '4d ago');
  });

  it('formats task table with awaiting_elevation showing needs sudo and task id', () => {
    const style = createStyle({ enabled: false, theme: 'dark' });
    const now = new Date('2026-12-18T12:00:00.000Z');
    const tasks: TaskSummary[] = [
      {
        conversationId: '17',
        title: 'Upgrade system packages',
        status: 'awaiting_elevation',
        activePlanId: 'plan-1',
        updatedAt: '2026-12-18T11:57:00.000Z',
      },
    ];

    const table = formatTaskTable(tasks, style, now);
    assert.ok(table.includes('17'));
    assert.ok(table.includes('needs sudo'));
    assert.ok(table.includes('3m ago'));
    assert.ok(table.includes('Upgrade system packages'));
  });

  it('formats activity lines for exit 0, running, and failed', () => {
    const style = createStyle({ enabled: false, theme: 'dark' });
    const base = {
      id: 'act-1',
      conversationId: '1',
      kind: 'shell' as const,
      name: 'shell_run',
      title: 'nginx -t',
      startedAt: '2026-12-18T12:00:00.000Z',
    };

    const okLine = formatActivityLine(
      { ...base, status: 'completed', exitCode: 0 } satisfies ActivityItem,
      style,
    );
    assert.ok(okLine.includes('$ nginx -t'));
    assert.ok(okLine.includes('· exit 0'));

    const runningLine = formatActivityLine(
      { ...base, status: 'running' } satisfies ActivityItem,
      style,
    );
    assert.ok(runningLine.includes('$ nginx -t'));
    assert.ok(runningLine.includes('· running'));

    const failedLine = formatActivityLine(
      { ...base, status: 'failed', exitCode: 1 } satisfies ActivityItem,
      style,
    );
    assert.ok(failedLine.includes('$ nginx -t'));
    assert.ok(failedLine.includes('· failed'));
  });

  it('formats plan details with every step and warning when inspect is true', () => {
    const style = createStyle({ enabled: false, theme: 'dark' });
    const plan: PlanCheckPayload = {
      planId: 'plan-42',
      conversationId: '3',
      summary: 'Update packages and configure nginx',
      warning: 'Will restart system services',
      requiresRoot: true,
      steps: [
        { kind: 'shell', command: 'pacman -Syu' },
        { kind: 'write_file', path: '/etc/x.conf', content: 'worker_processes auto;\n' },
        {
          kind: 'edit_file',
          path: '~/.bashrc',
          oldText: 'export EDITOR=vi',
          newText: 'export EDITOR=nvim',
        },
      ],
      status: 'pending',
      createdAt: '2026-12-18T12:00:00.000Z',
      updatedAt: '2026-12-18T12:00:00.000Z',
    };

    const inspected = formatPlanText(plan, style, { inspect: true });
    assert.ok(inspected.includes('$ pacman -Syu'));
    assert.ok(inspected.includes('write /etc/x.conf'));
    assert.ok(inspected.includes('edit ~/.bashrc'));
    assert.ok(inspected.includes('Will restart system services'));

    const compact = formatPlanText(plan, style, { inspect: false });
    assert.ok(compact.includes('Update packages and configure nginx'));
    assert.ok(compact.includes('Will restart system services'));
    assert.equal(compact.includes('worker_processes auto;'), false);
  });
});
