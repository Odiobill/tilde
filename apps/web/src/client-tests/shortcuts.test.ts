import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MachineProfile } from '@tilde/protocol';
import { buildShortcutGuide } from '../client/shortcuts.js';

function makeProfile(desktop: string): MachineProfile {
  return {
    hostname: 'workstation',
    distro: { id: 'arch', name: 'Arch Linux', version: '', prettyName: 'Arch Linux' },
    kernel: '6.12.0',
    arch: 'x64',
    initSystem: 'systemd',
    packageManagers: ['pacman'],
    session: { sessionType: 'wayland', desktop },
    shell: '/bin/bash',
    cpuModel: 'AMD Ryzen',
    memoryGb: 32,
    collectedAt: '2026-12-19T00:00:00.000Z',
  };
}

describe('shortcut guides', () => {
  it('produces tailored Hyprland, Sway, GNOME, KDE, and fallback shortcut guides pointing to tilde web --app', () => {
    const hypr = buildShortcutGuide(makeProfile('Hyprland'));
    assert.equal(hypr.desktopLabel, 'Hyprland');
    assert.equal(hypr.snippet, 'bind = SUPER, A, exec, tilde web --app');
    assert.match(hypr.instructions, /hyprland\.conf/i);

    const sway = buildShortcutGuide(makeProfile('sway'));
    assert.equal(sway.desktopLabel, 'Sway');
    assert.equal(sway.snippet, 'bindsym $mod+a exec tilde web --app');
    assert.match(sway.instructions, /sway/i);

    const gnome = buildShortcutGuide(makeProfile('ubuntu:GNOME'));
    assert.equal(gnome.desktopLabel, 'GNOME');
    assert.equal(gnome.snippet, 'tilde web --app');
    assert.match(gnome.instructions, /Custom Shortcut/i);

    const kde = buildShortcutGuide(makeProfile('KDE'));
    assert.equal(kde.desktopLabel, 'KDE Plasma');
    assert.equal(kde.snippet, 'tilde web --app');
    assert.match(kde.instructions, /Shortcuts/i);

    const fallback = buildShortcutGuide(undefined);
    assert.equal(fallback.desktopLabel, 'Linux Desktop');
    assert.equal(fallback.snippet, 'tilde web --app');
    assert.match(fallback.instructions, /tilde web --app/);
  });
});
