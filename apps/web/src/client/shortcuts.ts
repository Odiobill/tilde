import type { MachineProfile } from '@tilde/protocol';

export interface ShortcutGuide {
  desktopLabel: string;
  snippet: string;
  instructions: string;
}

/**
 * Produces copyable desktop-environment shortcut configuration for launching Tilde.
 */
export function buildShortcutGuide(
  profile: MachineProfile | undefined,
  command = 'tilde web --app',
): ShortcutGuide {
  const cmd = command.trim().length > 0 ? command.trim() : 'tilde web --app';
  const desktop = (profile?.session?.desktop ?? '').toLowerCase();

  if (desktop.includes('hyprland')) {
    return {
      desktopLabel: 'Hyprland',
      snippet: `bind = SUPER, A, exec, ${cmd}`,
      instructions:
        'Add this line to ~/.config/hypr/hyprland.conf (adjust SUPER, A if preferred) and reload Hyprland.',
    };
  }

  if (desktop.includes('sway')) {
    return {
      desktopLabel: 'Sway',
      snippet: `bindsym $mod+a exec ${cmd}`,
      instructions:
        'Add this line to ~/.config/sway/config (adjust $mod+a if preferred) and run swaymsg reload.',
    };
  }

  if (desktop.includes('gnome')) {
    return {
      desktopLabel: 'GNOME',
      snippet: cmd,
      instructions:
        'Open Settings → Keyboard → View and Customize Shortcuts → Custom Shortcuts, add a Custom Shortcut, and set the Command to the snippet above.',
    };
  }

  if (desktop.includes('kde') || desktop.includes('plasma')) {
    return {
      desktopLabel: 'KDE Plasma',
      snippet: cmd,
      instructions:
        'Open System Settings → Keyboard → Shortcuts → Add Command, paste the snippet above, and assign your preferred hotkey.',
    };
  }

  return {
    desktopLabel: 'Linux Desktop',
    snippet: cmd,
    instructions: `Bind your preferred hotkey in your desktop environment or window manager to run: ${cmd}`,
  };
}
