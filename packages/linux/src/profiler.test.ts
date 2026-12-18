import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  collectMachineProfile,
  detectDesktopSession,
  formatProfileForPrompt,
  parseOsRelease,
} from './profiler.js';

describe('parseOsRelease', () => {
  it('parses CachyOS os-release with missing VERSION_ID', () => {
    const sample = [
      '# Rolling release sample',
      'NAME="CachyOS Linux"',
      'PRETTY_NAME="CachyOS"',
      'ID=cachyos',
      'BUILD_ID=rolling',
      'ANSI_COLOR="38;2;23;147;209"',
    ].join('\n');

    assert.deepEqual(parseOsRelease(sample), {
      id: 'cachyos',
      name: 'CachyOS Linux',
      version: '',
      prettyName: 'CachyOS',
    });
  });

  it('parses Debian 12 os-release', () => {
    const sample = [
      'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
      'NAME="Debian GNU/Linux"',
      'VERSION_ID="12"',
      'VERSION="12 (bookworm)"',
      'ID=debian',
    ].join('\n');

    assert.deepEqual(parseOsRelease(sample), {
      id: 'debian',
      name: 'Debian GNU/Linux',
      version: '12',
      prettyName: 'Debian GNU/Linux 12 (bookworm)',
    });
  });

  it('parses Ubuntu 24.04 os-release', () => {
    const sample = [
      'PRETTY_NAME="Ubuntu 24.04.1 LTS"',
      'NAME="Ubuntu"',
      'VERSION_ID="24.04"',
      'VERSION="24.04.1 LTS (Noble Numbat)"',
      'ID=ubuntu',
    ].join('\n');

    assert.deepEqual(parseOsRelease(sample), {
      id: 'ubuntu',
      name: 'Ubuntu',
      version: '24.04',
      prettyName: 'Ubuntu 24.04.1 LTS',
    });
  });

  it('parses Fedora os-release including single-quoted and unquoted values', () => {
    const sample = [
      '',
      "NAME='Fedora Linux'",
      'VERSION="41 (Workstation Edition)"',
      'ID=fedora',
      'VERSION_ID=41',
      'PRETTY_NAME="Fedora Linux 41 (Workstation Edition)"',
    ].join('\n');

    assert.deepEqual(parseOsRelease(sample), {
      id: 'fedora',
      name: 'Fedora Linux',
      version: '41',
      prettyName: 'Fedora Linux 41 (Workstation Edition)',
    });
  });
});

describe('detectDesktopSession', () => {
  it('detects Hyprland via HYPRLAND_INSTANCE_SIGNATURE', () => {
    assert.deepEqual(
      detectDesktopSession({ HYPRLAND_INSTANCE_SIGNATURE: 'abc123_1700000000' }),
      { sessionType: 'wayland', desktop: 'Hyprland' },
    );
  });

  it('detects Sway via SWAYSOCK', () => {
    assert.deepEqual(
      detectDesktopSession({ SWAYSOCK: '/run/user/1000/sway-ipc.1000.sock' }),
      { sessionType: 'wayland', desktop: 'Sway' },
    );
  });

  it('detects GNOME and KDE via XDG_CURRENT_DESKTOP + XDG_SESSION_TYPE', () => {
    assert.deepEqual(
      detectDesktopSession({
        XDG_CURRENT_DESKTOP: 'GNOME',
        XDG_SESSION_TYPE: 'wayland',
      }),
      { sessionType: 'wayland', desktop: 'GNOME' },
    );

    assert.deepEqual(
      detectDesktopSession({
        XDG_CURRENT_DESKTOP: 'KDE',
        XDG_SESSION_TYPE: 'x11',
      }),
      { sessionType: 'x11', desktop: 'KDE' },
    );
  });

  it('detects headless when no display env vars exist', () => {
    assert.deepEqual(detectDesktopSession({}), {
      sessionType: 'headless',
      desktop: 'headless',
    });

    assert.deepEqual(
      detectDesktopSession({
        PATH: '/usr/bin:/bin',
        TERM: 'xterm-256color',
        XDG_SESSION_TYPE: 'tty',
      }),
      { sessionType: 'headless', desktop: 'headless' },
    );
  });
});

describe('collectMachineProfile', () => {
  it('completes in under 1000ms on live host and populates core fields', async () => {
    const start = performance.now();
    const profile = await collectMachineProfile();
    const elapsedMs = performance.now() - start;

    assert.ok(elapsedMs < 1000, `Expected collectMachineProfile < 1000ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(profile.hostname.length > 0);
    assert.ok(profile.distro.id.length > 0);
    assert.ok(profile.distro.name.length > 0);
    assert.ok(profile.distro.prettyName.length > 0);
    assert.ok(profile.kernel.length > 0);
    assert.ok(profile.arch.length > 0);
    assert.ok(
      ['systemd', 'openrc', 'runit', 'container', 'unknown'].includes(profile.initSystem),
    );
    assert.ok(Array.isArray(profile.packageManagers));
    assert.ok(['wayland', 'x11', 'headless'].includes(profile.session.sessionType));
    assert.ok(profile.session.desktop.length > 0);
    assert.ok(profile.shell.length > 0);
    assert.ok(profile.cpuModel.length > 0);
    assert.ok(profile.memoryGb > 0);
    assert.ok(!Number.isNaN(Date.parse(profile.collectedAt)));
  });

  it('never throws when optional commands are unavailable on PATH', async () => {
    const profile = await collectMachineProfile({
      env: {
        PATH: '/nonexistent-bin-dir-for-tilde-test',
        SHELL: '/bin/bash',
        HOME: '/tmp',
      },
      timeoutMs: 200,
    });

    assert.deepEqual(profile.packageManagers, []);
    assert.equal(profile.shell, '/bin/bash');
    assert.deepEqual(profile.session, { sessionType: 'headless', desktop: 'headless' });
  });
});

describe('formatProfileForPrompt', () => {
  it('formats profile fields into a concise prompt summary', () => {
    const formatted = formatProfileForPrompt({
      hostname: 'workstation',
      distro: {
        id: 'cachyos',
        name: 'CachyOS Linux',
        version: '',
        prettyName: 'CachyOS',
      },
      kernel: '6.12.0-cachyos',
      arch: 'x86_64',
      initSystem: 'systemd',
      systemdUserActive: true,
      packageManagers: ['pacman', 'paru', 'flatpak'],
      session: { sessionType: 'wayland', desktop: 'Hyprland' },
      shell: '/usr/bin/fish',
      user: 'alice',
      homeDir: '/home/alice',
      cpuModel: 'AMD Ryzen 9 7950X',
      cpuCores: 32,
      memoryGb: 64,
      rootDiskFreeGb: 120.5,
      homeDiskFreeGb: 450.2,
      gpus: ['AMD Radeon RX 7900 XTX'],
      audioStack: 'pipewire',
      networkManager: 'NetworkManager',
      collectedAt: '2026-12-18T12:00:00.000Z',
    });

    assert.match(formatted, /workstation/);
    assert.match(formatted, /CachyOS/);
    assert.match(formatted, /6\.12\.0-cachyos/);
    assert.match(formatted, /systemd/);
    assert.match(formatted, /pacman, paru, flatpak/);
    assert.match(formatted, /Hyprland \(wayland\)/);
    assert.match(formatted, /\/usr\/bin\/fish/);
    assert.match(formatted, /AMD Ryzen 9 7950X/);
    assert.match(formatted, /64 GB/);
    assert.match(formatted, /pipewire/);
  });
});
