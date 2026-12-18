# Tilde v2

**Make yourself at home on Linux.** Tilde is a strictly local, durable personal assistant for Linux.

It runs as a pure-TypeScript background daemon (`tilde-agentd`) over a user-private Unix socket, paired with a first-class terminal CLI and interactive TUI (`tilde`). Headless installations require only **Node.js `>=22.19.0`** and `npm` — zero GUI libraries, zero Rust, zero C++ compilers, and zero custom native addons.

> **Note:** Tilde v2 (`2.0.0-alpha.1`) is under active development on the `v2` branch. The optional Tauri v2 desktop app (`tilde-desktop`) arrives in Milestone 3.

## Headless Install

Requires **Node.js `>=22.19.0`** and `npm`:

```sh
./scripts/install.sh --headless
```

The installer builds the pure-TypeScript workspaces, stages runtime-only dependencies under `~/.local/lib/tilde` (using `--ignore-scripts`), writes `tilde` and `tilde-agentd` launchers to `~/.local/bin`, and enables the optional `systemd --user` unit when `systemctl --user` is available.

Useful flags:

- `--prefix DIR` — install into `DIR/bin` and `DIR/lib/tilde` instead of `~/.local`
- `--no-systemd` — skip installing or enabling the `systemd --user` unit (Tilde starts `tilde-agentd` on demand)
- `--print-unit` — print the rendered `systemd --user` unit for `--prefix` and exit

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
| `tilde help [command]` / `-h` / `-v` | Show general or per-command help, or print the CLI version. |

Examples:

```sh
journalctl -xe | tilde ask "why did nginx fail?"
tilde ask --bg "audit failed systemd units and summarize"
tilde tasks
tilde attach 1
```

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

See the [Tilde v2 Design Specification](docs/superpowers/specs/2026-12-18-tilde-v2-design.md) for architectural details.

## Security & License

- Report security issues privately following [SECURITY.md](SECURITY.md).
- Original Tilde code is [MIT licensed](LICENSE).
