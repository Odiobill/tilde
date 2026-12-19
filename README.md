# Tilde

**Make yourself at home on Linux.** Tilde is a strictly local, durable personal assistant for Linux.

It runs as a pure-TypeScript background daemon (`tilde-agentd`) over a user-private Unix socket, paired with a first-class terminal CLI and interactive TUI (`tilde`) plus an optional local Web UI (`tilde web`). Every install mode (`--headless` and `--desktop`) requires only **Node.js `>=22.19.0`** and `npm` — zero GUI toolkits, zero Rust, zero C++ compilers, and zero custom native addons.

> **Note:** Tilde `0.2.0-alpha.1` includes the Milestone 3 pure-TypeScript local Web UI (`apps/web`) and desktop launcher (`--desktop`).

## Install

Requires **Node.js `>=22.19.0`** and `npm`:

```sh
./scripts/install.sh --headless   # daemon, CLI, TUI, and local web UI files (default)
./scripts/install.sh --desktop    # same pure-TS install + .desktop entry, icon, and shortcut hint
```

Both modes build the pure-TypeScript workspaces (`packages/protocol`, `packages/linux`, `packages/core`, `apps/daemon`, `apps/cli`, and `apps/web`), stage runtime-only dependencies under `~/.local/lib/tilde` (using `--ignore-scripts`), write `tilde` and `tilde-agentd` launchers to `~/.local/bin`, and enable the optional `systemd --user` unit when `systemctl --user` is available.

`--desktop` additionally installs `~/.local/share/applications/tilde.desktop` and `~/.local/share/icons/hicolor/scalable/apps/tilde.svg` (`0644`), and prints a keyboard shortcut hint for your detected desktop environment or window manager.

Useful flags:

- `--headless` — pure-TS install without `.desktop` entry or icon (default)
- `--desktop` — same pure-TS install plus `.desktop` entry, icon, and DE/WM shortcut hint
- `--prefix DIR` — install into `DIR/bin`, `DIR/lib/tilde`, and (with `--desktop`) `DIR/share` instead of `~/.local`
- `--no-systemd` — skip installing or enabling the `systemd --user` unit (Tilde starts `tilde-agentd` on demand)
- `--print-unit` — print the rendered `systemd --user` unit for `--prefix` and exit
- `--print-desktop` — print the rendered `tilde.desktop` entry for `--prefix` and exit

If `~/.local/bin` is not already on your `PATH`, add it in your shell profile (`export PATH="$HOME/.local/bin:$PATH"`).

## First-Time Setup

```sh
tilde setup
```

`tilde setup` checks for existing Pi credentials (`~/.pi/agent/auth.json`) and standard provider environment variables, supports OAuth/subscription logins (browser redirect or headless paste-code flow), API keys (`--api-key-stdin` for scripts), and local OpenAI-compatible servers (such as Ollama, `llama.cpp`, vLLM, or LM Studio).

## Command Reference

| Command | Description |
| --- | --- |
| `tilde` / `tilde tui [-n\|--new] [-c\|--conversation <id>]` | Launch the interactive terminal UI with conversation switching, live background task bar, collapsible tool disclosures, and inline plan checks. |
| `tilde ask [options] [prompt...]` | Send a prompt and stream the answer (reads piped stdin when prompt is empty). Supports `--bg`, `-n`/`--new`, and `--json` (NDJSON events). |
| `tilde tasks [-a\|--all] [--json]` | List running and paused (`awaiting_plan` / `awaiting_elevation`) tasks, or all conversations with `--all`. |
| `tilde attach <id>` | Attach to a running or paused conversation to stream output and respond to pending plans. |
| `tilde logs <id> [-f\|--follow] [--json]` | Print a conversation's transcript and activity log, optionally following live updates. |
| `tilde cancel <id>` | Cancel an active run in a conversation. |
| `tilde setup [-p\|--provider <id>] [-m\|--model <id>] [--api-key-stdin]` | Configure the default model provider and credentials interactively or non-interactively. |
| `tilde doctor [--json]` | Check Node.js, daemon/socket health, `systemd --user` status, auth configuration, privilege tooling (`sudo`, `setsid`, `pkexec`), and machine profile. |
| `tilde memory [print\|edit\|path]` | Print, edit, or show the path to `$XDG_DATA_HOME/tilde/memory.md`. |
| `tilde daemon [start\|stop\|status\|foreground]` | Manage `tilde-agentd` on both systemd and non-systemd systems (defaults to `status`). |
| `tilde web [start\|stop\|status] [--app] [--no-open] [--foreground] [--port <0-65535>] [--json]` | Start, open, inspect, or stop the pure-TS local Web UI bridge on `127.0.0.1` (defaults to open). |
| `tilde help [command]` / `-h` / `-v` | Show general or per-command help, or print the CLI version. |

Examples:

```sh
journalctl -xe | tilde ask "why did nginx fail?"
tilde ask --bg "audit failed systemd units and summarize"
tilde tasks
tilde attach 1
tilde web --app
```

## Local Web UI (`tilde web`)

`tilde web` runs a zero-dependency local HTTP + WebSocket gateway (`apps/web`) that connects to `tilde-agentd` over the same user-private Unix socket:

- `tilde web` — ensures `tilde-agentd` and `tilde-web` are running, mints a one-time bootstrap URL, and opens it via `xdg-open` (prints the URL without launching a browser when headless or over SSH).
- `tilde web --app` — opens the UI in a Chromium-family `--app` window when available (falling back to `xdg-open`).
- `tilde web --no-open` — starts or reuses `tilde-web` and prints the one-time bootstrap URL without opening a browser.
- `tilde web --foreground` — runs `tilde-web` attached to the current terminal until `SIGINT`/`SIGTERM`.
- `tilde web --port <0-65535>` — binds `127.0.0.1:<port>` instead of an ephemeral port.
- `tilde web status [--json]` / `tilde web stop` — checks status (never emits secret keys) or stops `tilde-web`.

### Loopback Security Model

- Listens strictly on `127.0.0.1:<port>` (never `0.0.0.0` or `::`).
- Validates `Host` (`127.0.0.1:<port>`), `Origin` (`http://127.0.0.1:<port>`), and `Sec-Fetch-Site` (`same-origin` or omitted for non-browser clients).
- Uses short-lived, single-use bootstrap codes exchanged into an `HttpOnly; SameSite=Strict; Path=/` session cookie; internal bootstrap/shutdown endpoints require a bearer admin secret stored in a `0600` user-owned runtime state file at `$XDG_RUNTIME_DIR/tilde/web.json` (fallback `/tmp/tilde-<uid>/web.json`), while `web.log` lives under `$XDG_DATA_HOME/tilde`.
- Sends strict security headers on every response: `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:<port>; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- `tilde web status --json` exposes only `{ running, pid, url }` (or `{ running: false }`) — zero secrets.

### Desktop Shortcut Snippets

After `./scripts/install.sh --desktop`, bind a global shortcut to `~/.local/bin/tilde web --app`:

- **Hyprland** (`~/.config/hypr/hyprland.conf`):
  ```ini
  bind = SUPER ALT, T, exec, ~/.local/bin/tilde web --app
  ```
- **Sway** (`~/.config/sway/config`):
  ```text
  bindsym $mod+Alt+t exec ~/.local/bin/tilde web --app
  ```
- **GNOME** (*Settings → Keyboard → Custom Shortcuts*): command `~/.local/bin/tilde web --app`
- **KDE Plasma** (*System Settings → Keyboard → Shortcuts*): command `~/.local/bin/tilde web --app`

## Root Plans Over SSH (Client-Hosted `sudo`)

`tilde-agentd` runs unprivileged and detached without a controlling TTY, and ordinary `shell_run` calls run with `SUDO_ASKPASS=/bin/false` so nothing elevates silently.

When a task needs root privileges (or proposes a high-impact change), Tilde pauses with a frozen plan check:

1. Inspect the exact commands and warning, then choose **Proceed**, **Inspect**, **Skip**, or **Decide later** (**Leave paused** after an auth failure).
2. On **Proceed**, your attached terminal client (`tilde`, `tilde ask`, or `tilde attach`) verifies the frozen script on disk and hands the TTY directly to `sudo`. Your password is entered straight into `sudo` — it never passes through Tilde, `tilde-agentd`, or IPC.
3. The approved script is launched detached via `setsid`, writing output and its exit code to daemon-watched files under `$XDG_DATA_HOME/tilde/runs/<planId>`. Even if your SSH session disconnects right after authenticating, the plan finishes in the background and you can reconnect with `tilde attach <id>` or `tilde logs <id>`.
4. If authentication fails, the plan stays paused so you can **Retry**, **Leave paused**, or **Skip** it.

## Optional `systemd --user`

When `systemd --user` is available during install, `scripts/install.sh` installs and enables `~/.config/systemd/user/tilde-agentd.service`. It runs `tilde-agentd --foreground` through a login shell (`/bin/sh -lc`) so background tasks see your normal user `PATH`.

On headless servers where you want background tasks to keep running after you log out of SSH, enable lingering for your user:

```sh
loginctl enable-linger "$USER"
```

If `systemd --user` is absent (for example in containers or non-systemd distros), pass `--no-systemd` or let the installer fall back automatically: `tilde` starts `tilde-agentd` on demand.

## Development

Requires **Node.js `>=22.19.0`**.

```sh
npm ci --ignore-scripts
node scripts/check-headless-deps.mjs
npm run typecheck
npm run build        # or: npm run build:core
npm test
```

See the [Design Specification](docs/superpowers/specs/2026-12-18-tilde-v2-design.md) for architectural details.

## Security & License

- Report security issues privately following [SECURITY.md](SECURITY.md).
- Original Tilde code is [MIT licensed](LICENSE).
