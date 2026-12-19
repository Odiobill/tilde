# Tilde

**Make yourself at home on Linux.** Tilde is a personal AI assistant that runs on your Linux machine. Start a task in the terminal, close the client and pick up the same conversation in your browser while the local daemon keeps working.

[Getting started](https://odiobill.github.io/tilde/guide.html) · [Install](#install) · [Command reference](#command-reference) · [Privacy and permissions](#privacy-and-permissions)

[![Tilde Web UI showing a sample disk usage investigation](docs/site/assets/web.png)](docs/site/assets/web.png)

[Terminal view](docs/site/assets/terminal.png) · [Expanded Plan Check](docs/site/assets/plan-check.png) · Screenshots from the running interfaces use synthetic conversations.

Tilde uses a pure-TypeScript background daemon (`tilde-agentd`) over a user-private Unix socket, paired with a first-class terminal CLI and interactive TUI (`tilde`) plus an optional local Web UI (`tilde web`). There are no GUI toolkit, Rust or C++ build requirements.

> **[Tilde 0.2.0 release notes](docs/releases/0.2.0.md)** · Upgrading from 0.1.x? Back up your configuration and state first. There is no automatic migration of earlier conversations or settings.

## Privacy and permissions

The daemon, conversations and machine notes live on this machine. Your chosen model receives conversation context, including tool results, the machine profile and `memory.md`. A cloud model sends that information off the machine. Select a local endpoint in setup for local inference. Changing the model in an existing chat can share earlier messages with the new provider. Start a new conversation to keep histories separate.

Ordinary shell and file tools run with your account’s permissions, without a sandbox. Review plans before approving them and keep secrets out of prompts and memory. Guardrails cover a limited set of destructive operations.

## Install

To install Tilde 0.2.0, use Git and an internet connection as a regular Linux user. If you already have this checkout, skip the first two commands. The installer uses your system **Node.js `>=22.19.0`** and `npm` when available, or automatically downloads a checksum-verified portable Node.js 22 LTS runtime into `~/.local/lib/tilde-node` (leaving system Node, e.g. Debian 13's Node 20, untouched):

```sh
git clone -b v0.2.0 https://github.com/Odiobill/tilde.git
cd tilde
./scripts/install.sh
export PATH="$HOME/.local/bin:$PATH"
tilde --version
```

The installer builds all pure-TypeScript workspaces (`packages/protocol`, `packages/linux`, `packages/core`, `apps/daemon`, `apps/cli`, and `apps/web`, including `apps/web/public`), stages runtime-only dependencies under `~/.local/lib/tilde` (using `--ignore-scripts`), writes `tilde` and `tilde-agentd` launchers to `~/.local/bin`, and enables the optional `systemd --user` unit when `systemctl --user` is available.

Useful flags:

- `--prefix DIR` — install into `DIR/bin` and `DIR/lib/tilde` instead of `~/.local`
- `--no-systemd` — skip installing or enabling the `systemd --user` unit (Tilde starts `tilde-agentd` on demand)
- `--print-unit` — print the rendered `systemd --user` unit for `--prefix` and exit
- `--portable-node` — always install/use a private Node.js 22 LTS runtime under `<prefix>/lib/tilde-node`
- `--system-node` — require system `node >= 22.19.0` and `npm` on `PATH` (never download Node.js)

If `~/.local/bin` is not already on your `PATH`, add it in your shell profile (`export PATH="$HOME/.local/bin:$PATH"`).

## First-Time Setup

```sh
tilde setup
```

`tilde setup` checks for existing Pi credentials (`~/.pi/agent/auth.json`) and standard provider environment variables, supports OAuth/subscription logins (browser redirect or headless paste-code flow), API keys (`--api-key-stdin` for scripts), and local OpenAI-compatible servers (such as Ollama, `llama.cpp`, vLLM, or LM Studio).

To keep inference local, start a model on your machine and select **Use a local model**. Setup checks ports 11434 and 8080. If discovery finds nothing, enter a loopback endpoint such as `http://127.0.0.1:1234/v1`.

Try a new conversation with `tilde ask -n "Which Linux distribution am I using?"`. Run `tilde` for the interactive terminal or `tilde web` to print the local browser URL. If setup fails, run `tilde doctor` and check the [troubleshooting guide](https://odiobill.github.io/tilde/guide.html#troubleshooting).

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
| `tilde web [start\|stop\|status] [--port <n>] [--foreground] [--json]` | Start, inspect, or stop the pure-TS local Web UI bridge on `127.0.0.1` (prints `http://127.0.0.1:<port>`). |
| `tilde help [command]` / `-h` / `-v` | Show general or per-command help, or print the CLI version. |

Examples:

```sh
journalctl -xe | tilde ask "why did nginx fail?"
tilde ask --bg "audit failed systemd units and summarize"
tilde tasks
tilde attach 1  # Use the ID printed by tilde tasks
tilde web
```

## Local Web UI (`tilde web`)

`tilde web` runs a zero-dependency local HTTP + WebSocket gateway (`apps/web`) that connects to `tilde-agentd` over the same user-private Unix socket:

- `tilde web` / `tilde web start` — ensures `tilde-agentd` and `tilde-web` are running and prints `http://127.0.0.1:<port>` without auto-opening a browser.
- `tilde web --foreground` — runs `tilde-web` attached to the current terminal until `SIGINT`/`SIGTERM`.
- `tilde web --port <n>` — binds `127.0.0.1:<n>` instead of an ephemeral port (`0-65535`).
- `tilde web status [--json]` / `tilde web stop` — checks status (never emits secret keys) or stops `tilde-web`.

### Loopback Security Model

- Listens strictly on `127.0.0.1:<port>` (never `0.0.0.0` or `::`).
- Validates `Host` (`127.0.0.1:<port>`), `Origin` (`http://127.0.0.1:<port>`), and `Sec-Fetch-Site` (`same-origin` or omitted for non-browser clients) on HTTP requests and WebSocket upgrades (`/ws`) to block cross-site browser attacks (CSRF / CSWSH) and DNS rebinding.
- Sends strict security headers on every response: `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:<port>; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- Designed for single-user local hosts: serves plain `http://127.0.0.1:<port>` without an expiring `#code=` bootstrap or browser session cookie flow. The `0600` user-owned runtime state file at `$XDG_RUNTIME_DIR/tilde/web.json` (fallback `/tmp/tilde-<uid>/web.json`) stores only `adminSecret` for `tilde web stop`, while `web.log` lives under `$XDG_DATA_HOME/tilde`. On shared multi-user machines where other local OS users can connect to loopback TCP ports, use `tilde` / `tilde tui` over the user-private Unix socket instead.
- `tilde web status --json` exposes only `{ running, pid, url }` (or `{ running: false }`) — zero secrets.

## Root Plans Over SSH (Client-Hosted `sudo`)

`tilde-agentd` runs unprivileged and detached without a controlling TTY, and ordinary `shell_run` calls run with `SUDO_ASKPASS=/bin/false` to disable graphical sudo password prompts.

When a task needs root privileges (or proposes a high-impact change), Tilde pauses with a frozen plan check:

1. Inspect the exact commands and warning, then choose **Proceed**, **Inspect**, **Skip**, or **Decide later** (**Leave paused** after an auth failure).
2. On **Proceed**, your attached terminal client (`tilde`, `tilde ask`, or `tilde attach`) verifies the frozen script on disk and hands the TTY directly to `sudo`. Your password is entered straight into `sudo` — it never passes through Tilde, `tilde-agentd`, or IPC.
3. The approved script is launched detached via `setsid`, writing output and its exit code to daemon-watched files under `$XDG_DATA_HOME/tilde/runs/` as `<planId>.log` and `<planId>.exit`. Even if your SSH session disconnects right after authenticating, the plan finishes in the background and you can reconnect with `tilde attach <id>` or `tilde logs <id>`.
4. If authentication fails, the plan stays paused so you can **Retry**, **Leave paused**, or **Skip** it. If two terminals authenticate the same plan, only one can claim it for execution.

Desktop plans use a detached local process to record output and the exit code across daemon restarts. A system shutdown or a service manager that stops the whole process group can still interrupt work. Check the log and machine state before retrying an interrupted action.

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
