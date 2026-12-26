# Tilde

**Make yourself at home on Linux.** Tilde is a personal AI assistant that runs on your Linux machine. Start a task in the terminal, close the client and pick up the same conversation in your browser while the local daemon keeps working.

[Getting started](https://odiobill.github.io/tilde/guide.html) · [Install](#install) · [Command reference](#command-reference) · [Privacy and permissions](#privacy-and-permissions)

[![Tilde Web UI showing a sample disk usage investigation](docs/site/assets/web.png)](docs/site/assets/web.png)

[Terminal view](docs/site/assets/terminal.png) · [Expanded Plan Check](docs/site/assets/plan-check.png) · Screenshots from the running interfaces use synthetic conversations.

Tilde uses a pure-TypeScript background daemon (`tilde-agentd`) over a user-private Unix socket, paired with a first-class terminal CLI and interactive TUI (`tilde`) plus an optional Web UI (`tilde web`). There are no GUI toolkit, Rust or C++ build requirements.

> **[Tilde 0.3.0 release notes](docs/releases/0.3.0.md)** · [Upgrade from 0.2.x](docs/releases/0.3.0.md#upgrade-from-02x) · [Set up phone access](https://odiobill.github.io/tilde/guide.html#self-hosting)

> **[Tilde 0.2.0 release notes](docs/releases/0.2.0.md)** · Upgrading from 0.1.x? Back up your configuration and state first. There is no automatic migration of earlier conversations or settings.

## Privacy and permissions

The daemon, conversations and machine notes live on this machine. Your chosen model receives conversation context, including tool results, the machine profile and enabled memory notes. A cloud model sends that information off the machine. Select a local endpoint in setup for local inference. Changing the model in an existing chat can share earlier messages with the new provider. Start a new conversation to keep histories separate.

Ordinary shell and file tools run with your account’s permissions, without a sandbox. Review plans before approving them and keep secrets out of prompts and memory. Guardrails cover a limited set of destructive operations.

## Install

**Already running 0.2.0 or 0.2.1?** Use the [verified bundle, backup and upgrade steps](docs/releases/0.3.0.md#upgrade-from-02x) for your current Node runtime. The commands below are for a fresh installation.

To install Tilde 0.3.0, use Git and an internet connection as a regular Linux user. If you already have the stable tag checked out, skip the first two commands. The installer uses your system **Node.js `>=22.19.0`** and `npm` when available, or automatically downloads a checksum-verified portable Node.js 22 LTS runtime into `~/.local/lib/tilde-node` (leaving system Node, e.g. Debian 13's Node 20, untouched):

```sh
git clone -b v0.3.0 https://github.com/Odiobill/tilde.git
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

Try a new conversation with `tilde ask -n "Which Linux distribution am I using?"`. Run `tilde` for the interactive terminal or `tilde web` to print the browser URL. If setup fails, run `tilde doctor` and check the [troubleshooting guide](https://odiobill.github.io/tilde/guide.html#troubleshooting).

## Working across devices

Open the same conversation from your terminal and browser. Enable **Save drafts** to keep an unfinished prompt on the daemon. If two devices edit it, compare both versions before choosing one. Search by title or preview, pin a chat or export a copy with `tilde export 1 --format markdown`. Replace `1` with your conversation ID.

- **Skills.** After a successful task, choose **Save as skill**. Review the procedure, save it and enable it separately. [Try a backup checklist](https://odiobill.github.io/tilde/guide.html#skills).
- **Scheduled reports.** Check free space before a nightly backup without contacting a model. Each schedule starts disabled. Confirm the timing and crontab entry on the host. [Set up a daily check](https://odiobill.github.io/tilde/guide.html#schedules).
- **Memory.** Use `/memory off` to exclude saved notes from a conversation. Check `tilde memory history` to review revisions. Review the provider and model before switching destinations.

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
| `tilde web [start\|stop\|status] [--port <n>] [--foreground] [--json]` | Manage the web gateway. See [web access options](#web-access) for self-hosting. |
| `tilde open` | Open the browser workspace on demand. |
| `tilde export <id>` | Write a transcript to standard output. Add `--format json` for JSON. |
| `tilde models profiles` | List saved model profiles. |
| `tilde skills list` | Inspect available skills and their approval state. |
| `tilde schedule list` | Check scheduled disk reports and their status. |
| `tilde backup <dir>` / `tilde restore <dir> --check` | Create or check a private offline backup with services stopped. |
| `tilde uninstall --dry-run` | Preview removal of managed files. |
| `tilde help [command]` / `-h` / `-v` | Show general or per-command help, or print the CLI version. |

Examples:

```sh
journalctl -xe | tilde ask "why did nginx fail?"
tilde ask --bg "audit failed systemd units and summarize"
tilde tasks
tilde attach 1  # Use the ID printed by tilde tasks
tilde web
```

## Web access

On a fresh install, `tilde web` starts the daemon and gateway and prints a random loopback URL. Use `tilde web status --json` to find it again and `tilde web stop` to stop the gateway. Local mode has no login. Other accounts can reach loopback, so use the terminal on shared machines.

Tilde saves network settings for subsequent starts. Stop the gateway before changing them. Follow the [phone setup guide](https://odiobill.github.io/tilde/guide.html#self-hosting) for the full nginx configuration and firewall scope. For a trusted HTTPS proxy on the same host, run the following command.

```sh
tilde web --port 8787 --public-url https://tilde.example.com
```

Open your public HTTPS URL and enter the one-time terminal code within 15 minutes. Set a unique web password. Use `tilde web setup-code` to replace a lost initial code or `tilde web reset-password` to invalidate an existing password and all devices. Both require an interactive terminal.

Direct HTTP requires an assigned IPv4 address, a fixed port and `--allow-insecure-http`. Anyone on the traffic path can steal credentials and sessions or change commands. Limit access to trusted devices on an isolated network. Tilde never opens firewall ports.

Use `tilde web enable` for the installed systemd user unit or supervise `tilde web --foreground`. To return to anonymous loopback, **remove any proxy and firewall exception first**, then run `tilde web disable` for the service or stop the manual gateway, followed by `tilde web --local`.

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
