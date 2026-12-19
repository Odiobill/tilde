# Tilde v2 — Design Specification

**Date:** 2026-12-18
**Status:** Approved by owner on 2026-12-18 (Milestone 3 amended on 2026-12-18: pure-TS local Web UI gateway on `127.0.0.1`; optional Tauri v2 wrapper deferred to Milestone 4 / 0.3)
**Scope:** Full architectural refactor of Tilde from v0.1 to v2

---

## 1. Intent & Why

Tilde is a strictly local, calm, trustworthy personal assistant that lives on your Linux installation and knows everything about it. You press a key (or run a command on a server) and delegate installs, fixes, debugging, configuration changes, or casual questions about your machine—without opening a heavy general-purpose app or babysitting a terminal.

### Why v0.1 Fell Short
The initial v0.1 prototype proved durable daemon execution, but felt clunky in daily use:
- **Too much friction:** Every `shell_run` required explicit one-shot approval, ran with a stripped `PATH='/usr/bin:/bin'`, required pre-declared filesystem roots, blocked all other work globally whenever one run was unsettled, and omitted privilege escalation, machine awareness, and production CodeMode.
- **Poor portability:** Even headless builds required Node `>=22.19`, matching C++ Node/libuv headers, CMake `>=3.24`, and a C++17 compiler to build two custom native addons (`tilde_peer`, `tilde_scoped_fs`), plus a mandatory `systemd --user` manager. The GUI required Qt `>=6.8` (newer than Debian/Ubuntu LTS) and had no CLI or TUI.
- **Impersonal experience:** Users found themselves falling back to opening a shell with Pi for quick questions rather than summoning Tilde.

### What Success Looks Like in v2
- Pressing a shortcut brings up a warm, calm, compact window instantly—fast enough for a 5-second spot question, and capable of expanding into a full workspace for deeper work.
- Long tasks run durably in the background even after the UI closes, without blocking quick questions in parallel.
- Tilde is trusted: she acts autonomously in your real user environment, warns prudently when a request is risky or ill-advised, confirms a clear plan before high-impact or privileged actions, and elevates cleanly when root is genuinely required.
- Headless/server installations need **only Node 22+** with zero GUI libraries, zero C++/Rust compilers, and first-class CLI + TUI support.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **Trusted Linux competence:** Knows your machine (distro, packages, services, hardware, DE/WM, shell) and can inspect, diagnose, install, configure, and explain things using real user-environment tools and Pi CodeMode.
2. **Prudent autonomy:** Autonomous by default for ordinary read/inspect/debug/user-level tasks; proactive warnings and clear plan acknowledgment before destructive, high-blast-radius, or root-privileged actions.
3. **Parallel durable work:** Multiple conversations/tasks run independently in a background daemon backed by the latest `@earendil-works/pi-durable` (`^1.8`), surviving UI close, crashes, and restarts.
4. **Outstanding Warm Paper & Ink local UI:** Lightweight, pure-TypeScript local Web UI (`apps/web`, bound strictly to `127.0.0.1`) that works cleanly across Linux desktop environments (Hyprland, KDE Plasma, GNOME, Sway, X11/Wayland) via any browser or chromeless `--app` window, compact-first on launch, with notifications and zero native GUI compilation.
5. **First-class server & terminal experience:** Pure-TypeScript `tilde` CLI and interactive `tilde tui` (built on `@earendil-works/pi-tui`) with zero GUI library dependencies and optional (not mandatory) `systemd --user`.
6. **Extreme source-build portability:** Easy to build and install from source on any recent Linux distro (Debian 12+, Ubuntu 22.04/24.04+, Fedora, Arch/CachyOS, openSUSE, minimal/container servers) using only Node.js `>=22.19.0` and npm—zero Rust, C++, CMake, or GUI header dependencies.
7. **Effortless multi-provider setup:** Zero-friction onboarding across `@earendil-works/pi-ai` providers (auto-detecting `~/.pi/agent/auth.json`, OAuth/subscription logins, API keys, and local OpenAI-compatible servers like Ollama/llama.cpp).

### Non-Goals (Initial v2 Releases)
- Connecting a UI to remote/multi-host daemons or exposing the local Web UI on non-loopback network interfaces (strictly local `127.0.0.1` / Unix socket per machine for now).
- Voice interaction, mobile clients, or a multi-user/remote hosted web service.
- GUI computer-use / automated desktop clicking or replacing a full coding IDE / general-purpose ChatGPT desktop app.
- An always-on root daemon, password caching, or setuid binaries.
- Transactional rollback of arbitrary shell commands (Pi Durable provides checkpoint/crash recovery, not OS filesystem snapshots).
- Proactive background monitoring/alerting daemons outside user-initiated tasks.

### Anti-Goals
- Robotic per-command approval popups for routine reads, diagnostics, or user-level actions.
- Stripped `PATH` or pre-configured filesystem allowlist jails that hobble normal Linux administration.
- A global single-run lock that prevents asking a quick question while a long task runs.
- Hidden or unauditable system changes or silent privilege escalation.
- Requiring GUI headers, Rust, C++, or `systemd --user` on headless server installs.
- A heavy Chromium/Electron memory footprint that feels like launching another browser.

---

## 3. Constraints

- **Platform:** Any recent Linux distribution (desktop Wayland/X11 and headless/container servers).
- **Runtime & Build (All Workspaces):** Node.js `>=22.19.0` LTS, 100% pure TypeScript/ESM, **zero custom C++ Node addons, zero Rust, zero CMake, zero webkit2gtk/GTK development headers**, and zero native-binary bundlers or install scripts across the workspace (`npm ci --ignore-scripts && npm run typecheck && npm test && node scripts/check-headless-deps.mjs` passes on bare Node).
- **Pi Ecosystem Stack:** Latest `@earendil-works/pi-durable` (`^1.10`), `@earendil-works/pi-ai`, `@earendil-works/pi-codemode` / `@earendil-works/pi-durable/codemode`, `@earendil-works/chord`, and `@earendil-works/pi-tui`.
- **Security & Privacy:** Strictly local Unix domain socket (`0700` dir, `0600` socket) for `tilde-agentd`; strictly `127.0.0.1` hardened HTTP/WebSocket bridge (`0600` runtime secret, single-use `#code` bootstrap exchanged into `HttpOnly; SameSite=Strict` cookie, strict `Host`/`Origin` checks, CSP) for `apps/web`; no telemetry; credentials stored only in user-private files (`0600`), compatible with `~/.pi/agent/auth.json`; root privilege acquired only per acknowledged operation via system `pkexec` (desktop) or interactive `sudo` (TTY).
- **Licensing:** Original Tilde code remains MIT licensed.

---

## 4. Approaches Considered

All approaches share the same **clean v2 pure-TypeScript core** (replacing v0.1's minified, over-restricted backend and dropping both C++ Node addons `tilde_peer` and `tilde_scoped_fs`) and keep `tilde-agentd` strictly Unix-socket-only so every interface (CLI, Web UI, and future messaging gateways such as Telegram or Discord) attaches as an isolated adapter over `@tilde/protocol`. The key architectural choice for Milestone 3 was the graphical UI stack:

| Approach | Description | Trade-offs | Outcome |
|---|---|---|---|
| **1. Pure-TS Local Web UI Gateway (`apps/web` on `127.0.0.1`)** | Standalone pure-TypeScript HTTP/WebSocket gateway (`tilde web`) bridging `127.0.0.1` to `tilde-agentd` over `agentd.sock` (1:1 per WS session), serving a Warm Paper & Ink native-ESM frontend; optional `--app` chromeless browser launch + `.desktop` entry. | **Pros:** Zero Rust/C++/CMake/WebKitGTK dependencies anywhere in v0.2; identical visual ceiling for Warm Paper & Ink craft; clean gateway pattern reusable for future Telegram/Discord adapters; `apps/web/dist/client` can later be wrapped directly by Tauri without rewriting the UI; works over SSH port-forwarding with `--no-open`. **Cons:** Requires hardened loopback auth/Origin/Host security instead of Unix peer isolation; no native system tray icon until an optional wrapper is added. | **Selected for Milestone 3 / v0.2** (owner choice + recommended) |
| **2. Tauri v2 Desktop Wrapper** | Tiny native Rust shell around the same Warm Paper & Ink web UI talking to `tilde-agentd` over Unix socket; system `webkit2gtk-4.1` + `gtk3`; native tray & single-instance global summon. | **Pros:** Native system tray, instant warm window toggle, no loopback TCP socket. **Cons:** Desktop source builds require Rust + `webkit2gtk-4.1` + `gtk3` dev headers and WebKitGTK Wayland/NVIDIA DMABUF workarounds; slows shipping v0.2. | **Deferred to Milestone 4 / v0.3** (optional wrapper reusing `apps/web/dist/client`) |
| **3. Refactored Qt 6.4+ / QML** | Rewrite `apps/gui` cleanly in C++/QML targeting Qt 6.4+ LTS so Debian/Ubuntu LTS ship it. | **Pros:** Native Wayland/X11 rendering, low RAM (~35–50 MB), no WebKit quirks. **Cons:** Much harder to achieve editorial-grade typography, rich Markdown/diffs, and calm bespoke polish in QML; compositor/focus quirks across DEs remain costly. | Rejected |
| **4. Electron** | Same bespoke web UI hosted in an optional Electron app. | **Pros:** Zero native compilation for desktop builds, identical Chromium rendering everywhere. **Cons:** Heavy ~150–250 MB RAM footprint and large bundle—works against the featherweight press-a-button utility feel. | Rejected |

---

## 5. System Architecture

```text
  Local Web UI Gateway (apps/web)      Terminal / Server (apps/cli)      Future Gateways (0.3+)
┌─────────────────────────────────┐  ┌──────────────────────────────┐  ┌────────────────────────┐
│ Browser / --app window          │  │ tilde CLI & tilde tui        │  │ Telegram / Discord /   │
│ Warm Paper & Ink (native ESM)   │  │ (@earendil-works/pi-tui)     │  │ optional Tauri wrapper │
└───────────────┬─────────────────┘  │ One-shot, tasks, setup, TUI  │  └───────────┬────────────┘
                │ 127.0.0.1 HTTP/WS  └──────────────┬───────────────┘              │
                │ (cookie + Host/Origin)            │                              │
┌───────────────▼─────────────────┐                 │                              │
│ tilde web bridge (Pure TS)      │                 │                              │
│ 1:1 WS ↔ Unix socket adapter    │                 │                              │
└───────────────┬─────────────────┘                 │                              │
                │         Local Unix Socket IPC     │   (@tilde/protocol client)   │
                │   ($XDG_RUNTIME_DIR/tilde/agentd.sock, 0700 dir / 0600 socket)   │
                └─────────────────────────┬─────────┴──────────────────────────────┘
                                          ▼
                        ┌───────────────────────────────────────┐
                        │   tilde-agentd (Pure TS / Node 22+)   │
                        │  • @earendil-works/pi-durable (^1.10) │
                        │  • @earendil-works/pi-ai              │
                        │  • CodeMode (QuickJS/WASM sandbox)    │
                        │  • Parallel conversation scheduler    │
                        │  • Machine profile & living memory    │
                        │  • Prudence gate & elevation broker   │
                        └─────────┬───────────────────┬─────────┘
                                  │                   │
                      ┌───────────▼──────┐  ┌─────────▼──────────────────┐
                      │ SQLite (Durable) │  │ Linux Capabilities         │
                      │ + memory.md      │  │ • Full user shell (stream) │
                      │ + auth.json      │  │ • File read/write/edit     │
                      └──────────────────┘  │ • CodeMode inspection APIs │
                                            │ • pkexec / TTY sudo broker │
                                            └────────────────────────────┘
```

### 5.1 Repository & Package Structure (Clean Slate)
v2 is a **clean slate** on this repository (preserving git history; no v0.1 user-data migration since there are no existing production users):
- **Clean break from v0.1 state:** Fresh on-disk state under `$XDG_DATA_HOME/tilde/` (`state.sqlite`, `memory.md`, `runs/`) and socket `$XDG_RUNTIME_DIR/tilde/agentd.sock`. Only `~/.pi/agent/auth.json` is shared. Reinstalling cleanly replaces any prior `tilde-agentd.service` unit.
- **Clean repo cleanup:** Remove v0.1's C++ native addons (`packages/transport/native`, `packages/tools/native`), Qt `apps/gui`, `apps/desktop-bridge`, the v0.1 release-qualification harness (`tests/release/`, `packaging/release/`, `scripts/qualify-*.mjs`, `scripts/ci-*.mjs`), outdated `docs/public/`, `docs/site/`, `packaging/arch/PKGBUILD`, and legacy `.github/workflows/*` in favor of a clean v2 README/docs, portable `install.sh`, and fresh CI. (Arch `PKGBUILD` and a refreshed docs site can be added cleanly once v2 stabilizes.)

Target workspace layout:

- `packages/protocol`: Shared TypeScript schemas, local IPC protocol types (`TildeRpcMethods`, `TildeEvent`), path/permission helpers (`resolveRuntimePaths`, `ensurePrivateDir`), NDJSON framing, and the reusable typed Unix-socket `DaemonClient` (`connectDaemon`) shared by `apps/cli`, `apps/web`, and future gateway adapters.
- `packages/linux`: Machine profiler, living memory store, user-environment shell runner, file tools, CodeMode Linux inspection namespaces, and privilege elevation broker (`pkexec` / TTY `sudo`).
- `packages/core`: Pi Durable `Harness` integration, `SqliteStorage`, parallel conversation/run manager, `@earendil-works/pi-ai` provider/auth catalog (with `~/.pi/agent/auth.json` compatibility), prudence/plan-check orchestration, and Tilde's system prompt assembly.
- `apps/daemon`: `tilde-agentd` executable, strictly Unix-socket JSON-RPC/event server, persistent single-instance lock, socket self-heal watchdog, and connection-scoped OAuth event routing.
- `apps/cli`: `tilde` CLI + `tilde tui` (built on `@earendil-works/pi-tui`) + `tilde web` launcher/subcommand + `tilde setup` + `tilde doctor` + `tilde daemon`.
- `apps/web`: Pure-TypeScript local Web UI gateway (`src/server/` hardened `127.0.0.1` HTTP/WebSocket bridge + `src/client/` Warm Paper & Ink native-ESM frontend + static assets), cleanly structured so `apps/web/dist/client` can also be loaded by an optional future Tauri shell.
- `packaging/`: Portable pure-TS `scripts/install.sh` (unified install; `--desktop` optionally installs `.desktop` entry + SVG icon + DE shortcut hints, `--headless` skips desktop launcher files), optional `systemd --user` unit (`packaging/systemd/tilde-agentd.service`), `.desktop` entry template (`tilde web --app`), SVG icon, and desktop shortcut setup guides (Hyprland, GNOME, KDE, Sway).

---

## 6. Core Product Design

### 6.1 Trust, Prudence, and Privilege Escalation
- **Real User Environment:** Commands run with the user's real login environment (`HOME`, user `PATH`, `XDG_*`, locale, default shell) and unrestricted access to user-owned files—no folder jails or stripped `PATH`.
- **Autonomous by Default:** Reading files, inspecting logs/services/hardware, running diagnostic commands, editing user configs/files, and installing user-space tools proceed directly without interrupting the user.
- **Prudent Plan Check — Enforcement & Execution Contract (Our Call):**
  - Tilde is instructed and tool-assisted to act like a prudent senior Linux admin. If the user asks for something risky, contradictory, or potentially harmful (e.g., removing system packages, wiping directories, altering bootloader/fstab/network/firewall configs, force-killing critical services), Tilde warns clearly in plain language.
  - **Hard boundary on privilege escalation:** Ordinary `shell_run` executes without a controlling TTY and with `SUDO_ASKPASS=/bin/false` (and no ambient polkit escalation), structurally preventing silent root elevation outside the Plan Check + elevation broker.
  - **Frozen inspectable Plan Check payload:** High-impact destructive or privileged operations go through a dedicated `propose_plan` tool that commits a **frozen payload** (plain-language summary, warning if any, exact commands and/or file changes, and `requiresRoot` flag).
  - **Deterministic execution on Proceed:** Clicking **Proceed** (or approving in TUI/CLI) deterministically executes *that exact committed payload* directly via the broker—with no LLM turn in between, guaranteeing verbatim fidelity to `Inspect`—batching root steps into a single elevated invocation when `requiresRoot` is true, and returning the structured result to the LLM for verification and summary.
  - **Non-root destructive actions:** Prudence is primarily model-initiated via `propose_plan`, backed by lightweight guardrails in `packages/linux` on obviously catastrophic targets (e.g., recursive deletion of `$HOME` or `~/.ssh`) that refuse direct `shell_run` execution and direct Tilde to present a Plan Check—avoiding a brittle shell AST parser while keeping ordinary work friction-free.
  - Actions on a Plan Check: **Proceed**, **Inspect** (shows exact commands/file diffs), or **Skip / Cancel**.
- **Privilege Escalation Broker (Our Call on Mechanism):**
  - **Desktop clients (`pkexec`):** Elevated payloads invoke `pkexec` (polkit), triggering the desktop environment's native authentication dialog. All root steps in an acknowledged plan run inside a single `pkexec` invocation rather than prompting repeatedly.
  - **Terminal / Server clients (Client-Hosted TTY `sudo` with Detached Supervision):** Because `tilde-agentd` runs detached with no controlling TTY and zero C++ addons (`node-pty` is not used), when an attached TTY client (`tilde` / `tilde tui` / `tilde attach`) approves a `requiresRoot` plan, the daemon sends the frozen payload reference (`operationId`, script path, and daemon-owned log/receipt paths under `$XDG_DATA_HOME/tilde/runs/<opId>`) over IPC. The CLI client suspends TUI rendering, runs `sudo` directly on its own TTY (passwords never touch Tilde, IPC, or daemon memory), and launches the approved script under `setsid` writing live output and final exit status to the daemon-watched run directory. Even if the terminal or SSH session drops after auth, the operation completes durably and `tilde-agentd` captures its full log and exit status.
  - **Helpers that refuse root (e.g., Arch `paru`/`yay`):** On TTY, acknowledged helper commands run via the same client-hosted TTY handoff so internal `sudo` prompts naturally; on desktop, Tilde either passes `--sudo pkexec` (when supported) or decomposes into unprivileged build (`makepkg`) plus an elevated `pkexec pacman -U` step.
  - **Detached / Background elevation:** If a background task reaches an elevated step with no graphical polkit agent and no attached TTY, the task pauses cleanly in `awaiting_elevation` state and notifies the user (or surfaces in `tilde tasks`) so they can run `tilde attach <id>` to authorize it.
- **Full Transparency & Auditability:** Every shell command, file change, CodeMode execution, and elevated action is durably recorded with timestamps, exit codes, and bounded outputs—collapsed quietly in the UI by default, always one click/key away to inspect.

### 6.2 Machine Awareness, CodeMode & Living Memory
- **Automatic Machine Profile:** On daemon start (and refreshable via `tilde doctor` or on demand), `packages/linux` collects a lightweight, fast (<500ms) snapshot:
  - Distro name/ID/version (`/etc/os-release`), kernel (`uname -r`), architecture
  - Init system (`systemd`, OpenRC, runit, container/none) and whether `systemd --user` is active
  - Available package managers (`pacman`, `paru`/`yay`, `apt`, `dnf`, `zypper`, `flatpak`, `nix`, `snap`, etc.)
  - Desktop session (Wayland/X11, DE/WM such as Hyprland, KDE, GNOME, Sway, or headless/SSH)
  - Basic hardware summary (CPU, GPU(s), RAM, root/home disk free, audio stack PipeWire/PulseAudio, network manager)
  - User shell and key environment details
- **CodeMode for Low-Token System Inspection:**
  - Powered by `@earendil-works/pi-durable/codemode` (QuickJS/WASM sandbox with journaled replay across restarts).
  - Exposes focused read-oriented Linux inspection helpers alongside general tools so Tilde can compose multi-step checks (e.g., querying `journalctl`, filtering `systemctl`, inspecting `/etc`, checking USB/PCI/network state) inside a single script and return only the distilled diagnosis to the conversation context.
- **Living Machine Memory:**
  - Stored as a plain, user-editable Markdown file at `$XDG_DATA_HOME/tilde/memory.md` (default `~/.local/share/tilde/memory.md`).
  - Tilde can append concise, durable facts about the machine and user preferences (e.g., preferred AUR helper, custom mount layout, recurring hardware quirks) and respects manual user edits. Viewable/editable in Settings and via `tilde memory`.

### 6.3 Durability, Parallelism, and Daemon Lifecycle
- **Parallel Conversations:** Removing v0.1's global single-run lock, `tilde-agentd` supports concurrent active conversations/runs (e.g., an AUR/system upgrade or long build running in one conversation while you summon Tilde for a quick spot question in a fresh conversation). Within a single conversation, turns remain ordered.
- **Crash & Restart Recovery:**
  - Backed by `@earendil-works/pi-durable` `Harness` and `SqliteStorage` (`$XDG_DATA_HOME/tilde/state.sqlite`).
  - Pure model turns, read-only tools, and CodeMode steps replay/resume cleanly across daemon restarts.
  - If the daemon is killed mid-execution of a side-effecting shell or elevated command, recovery marks that step honestly as `interrupted` with any captured output and pauses that conversation with a clear summary so the user can decide whether to re-run or continue—never blindly re-running an uncertain mutation.
- **Daemon Lifecycle & Zero-systemd Portability:**
  - Socket path: `$XDG_RUNTIME_DIR/tilde/agentd.sock` (mode `0700` dir, `0600` socket); if `XDG_RUNTIME_DIR` is unset (minimal servers/containers), falls back to `/tmp/tilde-<uid>/agentd.sock` with strict ownership and `0700` verification.
  - **Auto-start on demand:** If `tilde`, `tilde tui`, or `tilde web` connects and no daemon is running, it automatically spawns `tilde-agentd` detached in the background (or uses `systemd --user` if the unit is installed and active).
  - **Optional `systemd --user`:** Provided as a convenience unit during install when `systemd --user` is available; never required. Manual control via `tilde daemon start|stop|status|foreground`.

### 6.4 Local Web UI Gateway (`apps/web` — Pure TypeScript, Warm Paper & Ink)
- **Visual Direction (Owner-Approved: Warm Paper & Ink):**
  - Calm, editorial personal-assistant aesthetic—never a noisy developer console.
  - **Adaptive Dark & Light Themes:**
    - *Dark Espresso:* `#191715` primary canvas, `#211e1b` elevated surface, `#efe9e1` ink, `#a89f96` muted text, `#df8c66` warm terracotta accent, `#9fd19f` sage status indicator.
    - *Light Paper:* `#f8f5ef` primary canvas, `#ffffff` elevated surface, `#221f1c` ink, `#6e655c` muted text, `#c2643a` terracotta accent, `#3a6b48` sage status indicator.
    - Follows system dark/light preference (`prefers-color-scheme`) by default, with manual override persisted in browser `localStorage`.
  - **Typography & Craft:** Editorial serif italic `~` brand mark, clean sans-serif reading prose with generous line-height, crisp monospace for commands/paths/code, safe DOM-rendered Markdown & unified diffs (never injecting untrusted HTML), subtle motion honoring `prefers-reduced-motion`.
- **Gateway Architecture & Launch Lifecycle (`tilde web` — Owner-Approved):**
  - `tilde-agentd` stays strictly Unix-socket-only; `apps/web` runs as a standalone pure-TypeScript local HTTP + WebSocket bridge connecting to `agentd.sock` via `@tilde/protocol`'s shared `DaemonClient` (the same gateway boundary future Telegram/Discord/Tauri adapters will use).
  - **CLI surface:** `tilde web [start|stop|status]` with `--app` (launch in a chromeless Chromium/Chrome/Brave/Edge `--app=<url>` window, falling back cleanly to `xdg-open`), `--foreground`, `--no-open` (print the bootstrap URL without launching a browser—ideal for SSH port forwarding or headless servers), and `--port <n>` (ephemeral port by default).
  - **Single-instance reuse:** Running `tilde web` ensures `tilde-agentd` is running, checks `$XDG_RUNTIME_DIR/tilde/web.json` for a healthy running bridge (spawning one detached if absent, or running inline with `--foreground`), mints a fresh single-use bootstrap link, and opens/prints it.
  - **Decoupled static client (`apps/web/dist/client`):** Frontend modules and assets live cleanly under `apps/web/dist/client` behind a thin client transport abstraction so an optional Milestone 4 / 0.3 Tauri wrapper can load the exact same UI without rewriting it.
- **Hardened `127.0.0.1` Security Model (Our Call on Exact Exchange Flow):**
  - **Loopback-only bind:** Listens exclusively on `127.0.0.1` (never `0.0.0.0` or `::`).
  - **Private runtime state (`0600`):** Bridge metadata (`{ pid, port, adminSecret, startedAt }`) is written atomically with mode `0600` inside the verified `0700` `socketDir` (`$XDG_RUNTIME_DIR/tilde/web.json`, fallback `/tmp/tilde-<uid>/web.json`), isolating it from other local OS users.
  - **Zero-leak bootstrap exchange:** Each `tilde web` invocation mints a high-entropy (256-bit), single-use, short-TTL (60s) bootstrap code (via an authenticated loopback call `POST /api/internal/bootstrap` authorized with `adminSecret` in `Authorization: Bearer ...` when reusing an existing bridge, or directly on startup). The opened URL carries the code only in the URL fragment: `http://127.0.0.1:<port>/#code=<one-time-code>`—never in query params, so it never appears in HTTP request lines, server logs, or `Referer` headers.
  - **Session cookie upgrade:** On load, client JS immediately removes the fragment via `history.replaceState(null, '', '/')`, exchanges `{ code }` via `POST /api/auth/session`, and receives `Set-Cookie: tilde_session=<opaque-256-bit-token>; HttpOnly; SameSite=Strict; Path=/`. Invalid/expired/reused codes return `401` and render a clean "Session expired — run `tilde web` to reopen" state.
  - **DNS rebinding, CSRF, and CSWSH defense:** Every HTTP request and WebSocket upgrade (`/ws`) validates exact `Host === 127.0.0.1:<port>` (rejecting DNS-rebinding hostnames). Every mutating HTTP route and every WebSocket upgrade validates exact `Origin === http://127.0.0.1:<port>` (plus `Sec-Fetch-Site: same-origin` when present) and constant-time session cookie comparison (`crypto.timingSafeEqual`). HTML responses set `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws://127.0.0.1:<port>; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. All logs and error payloads redact tokens and API keys.
  - **1:1 Daemon Connection Isolation:** Each authenticated WebSocket client opens its own dedicated Unix-socket connection to `tilde-agentd` (closing it when the WS closes), preserving connection-scoped OAuth completion/cancellation events and event subscriptions cleanly.
- **Compact/Expanded Workspace & Linux-Tailored UI Elements:**
  - **Compact-First Layout & Collapsible Rail:** Opens clean and focused (top bar with `~` mark, model badge, theme toggle, settings button, and quiet sage pill showing running background tasks; focused composer; calm conversation stream) and expands smoothly when toggling the collapsible **History & Running Tasks rail** (`Ctrl+B`), grouping active background tasks above recent conversations.
  - **Quiet Activity Disclosures:** Left-bordered, collapsible summaries of what Tilde inspected or ran (e.g., `Inspected bluetooth.service & PipeWire journal · 2 steps ▸`), streaming live output while executing and expandable on click to view full commands, exit codes, and output.
  - **Terracotta Plan Check Cards:** Distinct warm-bordered cards for prudent warnings and privileged plans with **Proceed**, **Inspect** (exact commands and unified file diffs), and **Skip**:
    - Approving a `requiresRoot` plan from the Web UI sends `elevationMode: 'pkexec'` when a graphical desktop session is available (triggering the DE's native polkit dialog cleanly) or `elevationMode: 'none'` on headless sessions (pausing cleanly in `awaiting_elevation` with a copyable `tilde attach <id>` hint).
    - When a plan is already awaiting TTY `sudo` in a terminal (`elevationMode === 'tty_sudo'`), the Web UI displays a clear status badge and copyable `tilde attach <id>` command rather than double-prompting.
    - **M2→M3 Seam Fix:** `apps/cli/src/tui/plan-check-view.ts` checks `elevationMode === 'tty_sudo'` (instead of `!== 'none'`) so `pkexec` plans initiated from the Web UI render accurately in any concurrent TUI client.
  - **Living Memory Editor & Settings Drawer:** View/edit `$XDG_DATA_HOME/tilde/memory.md` (`memory.get`/`memory.set`), inspect detected machine profile (`profile.get`/`profile.refresh`), switch provider/default model, and toggle Light/Dark/System theme.
  - **2-Step Onboarding Flow (Matching `tilde setup`):** Automatically shown when no default provider/model is configured (and re-accessible from Settings): Step 1 connects a provider (detected `~/.pi/agent/auth.json`, OAuth with clickable auth URL + manual code input + live completion/cancel, API key, or local OpenAI-compatible probe/manual endpoint) and picks a default model; Step 2 confirms the detected machine profile (including `systemd --user` status with a copyable `systemctl --user enable --now tilde-agentd.service` / `scripts/install.sh` hint when inactive—no new side-effecting daemon RPC added in Milestone 3) and displays copyable shortcut snippets for the detected DE/WM (Hyprland, GNOME, KDE, Sway) pointing to `tilde web --app`.
  - **Lightweight Notifications:** Uses the browser `Notification` API (when permitted and the page is backgrounded) plus best-effort `notify-send` from the local bridge when a background task completes, fails, or pauses for a Plan Check (silently skipped if `notify-send` is not installed).

### 6.5 CLI & TUI (`apps/cli` — Pure TypeScript)
- **`tilde` / `tilde tui`:** Interactive terminal interface built on `@earendil-works/pi-tui`, mirroring the Warm Paper & Ink visual calm (adapting to terminal color capabilities):
  - Conversation list / switcher, live status bar for parallel background tasks, streaming responses, collapsible tool disclosures, inline Plan Check prompts, and clean TTY handoff for `sudo`.
- **CLI Subcommands:**
  - `tilde ask "<prompt>"` (or piped stdin `journalctl -xe | tilde ask "why did nginx fail?"`): One-shot answer streaming to stdout; `--bg` submits as a durable background task and returns its ID immediately; `--new` forces a fresh conversation; `--json` emits structured output.
  - `tilde tasks`: Lists running, paused (`awaiting_plan` / `awaiting_elevation`), and recent durable tasks.
  - `tilde attach <id>` / `tilde logs <id>` / `tilde cancel <id>`: Interact with, inspect, or stop any task.
  - `tilde setup`: Interactive terminal wizard matching the GUI onboarding flow.
  - `tilde doctor`: Displays the detected machine profile, daemon/socket health, auth status, and privilege tooling (`pkexec`/`sudo`).
  - `tilde memory`: Opens or prints `$XDG_DATA_HOME/tilde/memory.md`.
  - `tilde daemon [start|stop|status|foreground]`: Manages `tilde-agentd` on both systemd and non-systemd systems.

### 6.6 Zero-Friction Multi-Provider Setup
- **Automatic Detection:** On first run (both GUI and `tilde setup`), Tilde checks `~/.pi/agent/auth.json` and standard provider environment variables. Existing Pi users can click **Continue** once and start immediately using their configured credentials (read/write shared with Pi, or optional isolated auth file in Settings).
- **Full `@earendil-works/pi-ai` Coverage:**
  - **OAuth / Subscription logins** supported by `pi-ai` (e.g., OpenAI/ChatGPT, Anthropic/Claude, Google/Gemini, etc.) with browser redirect or device-code fallback for headless servers.
  - **API Keys** for any `pi-ai` provider.
  - **Local OpenAI-Compatible Models** (Ollama, `llama.cpp`, vLLM, LM Studio): Optional one-click localhost probe during setup (e.g. `127.0.0.1:11434`, `127.0.0.1:8080`) or manual endpoint URL + model picker, with no API key required.
- **2-Step Onboarding Flow:**
  1. Connect provider (detected Pi auth, OAuth, API key, or local endpoint) and select default model (quick model switcher also available right in the composer).
  2. Quick confirmation of detected machine profile + optional autostart (`systemd --user` if available) and copyable desktop shortcut snippet for the detected DE/WM (Hyprland `bind`, GNOME/KDE shortcut instructions, Sway `bindsym`).

### 6.7 Portability & Source Installation
- **Unified Pure-TS Install (`./scripts/install.sh`):**
  - Requires **only `node >= 22.19.0` and `npm`** for every installation mode—**zero GUI libraries, zero Rust, zero C++ compiler, zero CMake, zero install scripts**.
  - Builds `packages/*`, `apps/daemon`, `apps/cli`, and `apps/web` (pure TypeScript) and installs `tilde` and `tilde-agentd` launchers to `~/.local/bin` (or configurable `--prefix`), optionally enabling `systemd --user` if active.
  - `--headless` (default): Installs the full pure-TS daemon, CLI, TUI, and `tilde web` gateway without touching desktop launcher directories.
  - `--desktop`: Performs the exact same compiler-free pure-TS install, plus installs the `.desktop` entry (`~/.local/share/applications/tilde.desktop` launching `tilde web --app`), installs the Warm Paper & Ink SVG icon (`~/.local/share/icons/hicolor/scalable/apps/tilde.svg`), and prints the exact shortcut setup for the user's detected DE/WM (Hyprland, GNOME, KDE, Sway).
  - `scripts/check-headless-deps.mjs` scans `packages`, `apps/daemon`, `apps/cli`, `apps/web`, and `node_modules` to guarantee zero `.node` binaries (outside `@earendil-works/pi-tui/native/`), zero `Cargo.toml`/`CMakeLists.txt`/`binding.gyp`, and zero disallowed `hasInstallScript` packages across the entire repository.

---

## 7. Phased Delivery Strategy (Our Call)

To keep implementation verifiable and ship value early, the implementation plan is structured in three cohesive v0.2 milestones, with optional native wrappers and remote messaging gateways cleanly deferred:
1. **Milestone 1 — Pure-TS Core, Daemon, Linux Engine & Setup:** Clean repo refactor, `packages/protocol`, `packages/linux` (profiler, memory, shell, CodeMode namespaces, elevation broker), `packages/core` (Pi Durable, parallel runs, `pi-ai` auth/setup), `apps/daemon`. *(Merged to `main`.)*
2. **Milestone 2 — CLI & Interactive TUI (Server-Complete Release):** `apps/cli` (`tilde`, `tilde tui` on `@earendil-works/pi-tui`, `tilde ask`, `tilde tasks`, `tilde setup`, `tilde doctor`, `tilde daemon`) + headless `install.sh` verified end-to-end with zero GUI dependencies. *(Merged to `main`.)*
3. **Milestone 3 — Pure-TS Local Web UI Gateway (`apps/web`), Hardened Loopback Security & Packaging:** Shared `DaemonClient` in `@tilde/protocol`, `apps/web` hardened `127.0.0.1` HTTP/WS gateway + Warm Paper & Ink native-ESM frontend (compact/expanded workspace, History & Running Tasks rail, quiet activity disclosures, `pkexec`/TTY-aware Plan Check cards, living memory editor, 2-step onboarding, notifications), `tilde web` launcher (`--app`, `--foreground`, `--no-open`, `--port`, `stop`/`status`), M2→M3 `plan-check-view.ts` seam fix, unified `install.sh --desktop`, and CI verification.
4. **Future Milestone 4 / v0.3 (Deferred):** Optional thin Tauri v2 tray/global-summon wrapper reusing `apps/web/dist/client`, plus additional standalone gateway adapters (e.g., Telegram, Discord) built on the same `@tilde/protocol` Unix-socket client boundary.

---

## 8. Explicitly Left to the Builder

The following decisions are intentionally left to the implementation planner/builder and do not require owner sign-off:
- **Zero-bundler frontend implementation inside `apps/web/src/client/` (Our Call):** Pure TypeScript compiled via `tsc -b` to native browser ES modules + plain CSS custom properties + safe DOM-built Markdown/diff renderer (zero bundler, zero `.node` binaries, zero `hasInstallScript` packages). Exact internal view decomposition and state store shape are left to the builder.
- **WebSocket server framing inside `apps/web/src/server/`:** Either a focused pure-TypeScript RFC 6455 WebSocket server over `node:http` `upgrade` (zero extra dependencies) or a pure-JS WebSocket package passing `scripts/check-headless-deps.mjs` (zero `.node` binaries, zero install scripts).
- Exact IPC wire framing (newline-delimited JSON-RPC 2.0 over Unix socket), event types, and custom SQLite tables alongside Pi Durable's `SqliteStorage`.
- Exact TypeScript API bindings for `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, and `@earendil-works/pi-tui`.
- Exact heuristics and prompt phrasing for Tilde's persona, prudence classification, and machine-profile collection.
- Exact unit/integration test runner setup and CI workflow structure.
