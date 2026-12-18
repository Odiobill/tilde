# Tilde v2 — Design Specification

**Date:** 2026-12-18
**Status:** Approved by owner on 2026-12-18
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
4. **Outstanding Warm Paper & Ink desktop UI:** Purpose-built Tauri v2 desktop app that works cleanly across Linux desktop environments (Hyprland, KDE Plasma, GNOME, Sway, X11/Wayland), compact-first on summon, with tray and notifications.
5. **First-class server & terminal experience:** Pure-TypeScript `tilde` CLI and interactive `tilde tui` (built on `@earendil-works/pi-tui`) with zero GUI library dependencies and optional (not mandatory) `systemd --user`.
6. **Extreme source-build portability:** Easy to build and install from source on any recent Linux distro (Debian 12+, Ubuntu 22.04/24.04+, Fedora, Arch/CachyOS, openSUSE, minimal/container servers).
7. **Effortless multi-provider setup:** Zero-friction onboarding across `@earendil-works/pi-ai` providers (auto-detecting `~/.pi/agent/auth.json`, OAuth/subscription logins, API keys, and local OpenAI-compatible servers like Ollama/llama.cpp).

### Non-Goals (Initial v2 Releases)
- Connecting a desktop GUI to remote/multi-host daemons (strictly local per machine for now).
- Voice interaction, mobile clients, or a remote web UI.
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
- **Server/Core Runtime:** Node.js `>=22` LTS, pure TypeScript/ESM, **zero custom C++ Node addons**.
- **Desktop GUI Build (Optional):** Rust toolchain + system `webkit2gtk-4.1` and `gtk3` development packages (available in standard repos of Debian, Ubuntu, Fedora, Arch/CachyOS, openSUSE). Completely skipped for server/headless builds.
- **Pi Ecosystem Stack:** Latest `@earendil-works/pi-durable` (`^1.8`), `@earendil-works/pi-ai`, `@earendil-works/pi-codemode` / `@earendil-works/pi-durable/codemode`, `@earendil-works/chord`, and `@earendil-works/pi-tui`.
- **Security & Privacy:** Strictly local Unix domain socket (`0700` dir, `0600` socket); no telemetry; credentials stored only in user-private files (`0600`), compatible with `~/.pi/agent/auth.json`; root privilege acquired only per acknowledged operation via system `pkexec` (desktop) or interactive `sudo` (TTY).
- **Licensing:** Original Tilde code remains MIT licensed.

---

## 4. Approaches Considered

All approaches share the same **clean v2 pure-TypeScript core** (replacing v0.1's minified, over-restricted backend and dropping both C++ Node addons `tilde_peer` and `tilde_scoped_fs`). The key architectural choice was the optional Desktop GUI stack:

| Approach | Description | Trade-offs | Outcome |
|---|---|---|---|
| **1. Tauri v2 + Bespoke Web UI** | Tiny native Rust shell around a custom HTML/CSS/TS UI talking to `tilde-agentd` over Unix socket; system `webkit2gtk-4.1` + `gtk3`; native tray & notifications. | **Pros:** Highest visual ceiling for bespoke Warm Paper & Ink craft, lightweight (~50 MB resident when warm), broad distro repo availability, completely optional for servers. **Cons:** Desktop source builds need Rust + `webkit2gtk` dev headers; requires automatic WebKitGTK Wayland/NVIDIA DMABUF fallback handling. | **Selected** (owner choice + recommended) |
| **2. Refactored Qt 6.4+ / QML** | Rewrite `apps/gui` cleanly in C++/QML targeting Qt 6.4+ LTS so Debian/Ubuntu LTS ship it. | **Pros:** Native Wayland/X11 rendering, low RAM (~35–50 MB), no WebKit quirks. **Cons:** Much harder to achieve editorial-grade typography, rich Markdown/diffs, and calm bespoke polish in QML; compositor/focus quirks across DEs remain costly. | Rejected |
| **3. Electron** | Same bespoke web UI hosted in an optional Electron app. | **Pros:** Zero native compilation for desktop builds, identical Chromium rendering everywhere. **Cons:** Heavy ~150–250 MB RAM footprint and large bundle—works against the featherweight press-a-button utility feel. | Rejected |

---

## 5. System Architecture

```text
  Desktop (optional)                 Terminal / Server (always available)
┌─────────────────────────┐        ┌───────────────────────────────────────┐
│ tilde-desktop (Tauri v2)│        │ tilde CLI & tilde tui (@pi-tui)       │
│ Warm Paper & Ink UI     │        │ One-shot, tasks, setup, interactive   │
│ Tray · Summon · Notify  │        │ Zero GUI libs · Zero native compile   │
└────────────┬────────────┘        └───────────────────┬───────────────────┘
             │         Local Unix Socket IPC           │
             │   ($XDG_RUNTIME_DIR/tilde/agentd.sock)  │
             └───────────────────┬─────────────────────┘
                                 ▼
               ┌───────────────────────────────────────┐
               │   tilde-agentd (Pure TS / Node 22+)   │
               │  • @earendil-works/pi-durable (^1.8)  │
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

- `packages/protocol`: Shared TypeScript schemas & local IPC protocol types (conversations, runs, streaming deltas, tool activity, plan checks, elevation requests, setup/auth, machine profile).
- `packages/linux`: Machine profiler, living memory store, user-environment shell runner, file tools, CodeMode Linux inspection namespaces, and privilege elevation broker (`pkexec` / TTY `sudo`).
- `packages/core`: Pi Durable `Harness` integration, `SqliteStorage`, parallel conversation/run manager, `@earendil-works/pi-ai` provider/auth catalog (with `~/.pi/agent/auth.json` compatibility), prudence/plan-check orchestration, and Tilde's system prompt assembly.
- `apps/daemon`: `tilde-agentd` executable, Unix socket JSON-RPC/event server, single-instance lock, lifecycle management, and desktop notification dispatch hooks.
- `apps/cli`: `tilde` CLI + `tilde tui` (built on `@earendil-works/pi-tui`) + `tilde setup` + `tilde doctor` + `tilde daemon`.
- `apps/desktop`: Optional Tauri v2 desktop application (`src-tauri/` Rust shell + web frontend implementing Warm Paper & Ink).
- `packaging/`: Portable `install.sh` (supporting `--headless` and `--desktop`), optional `systemd --user` unit (`tilde-agentd.service`), `.desktop` entry, icon, and desktop shortcut setup guides (Hyprland, GNOME, KDE, Sway).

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
  - **Auto-start on demand:** If `tilde`, `tilde tui`, or `tilde-desktop` connects and no daemon is running, it automatically spawns `tilde-agentd` detached in the background (or uses `systemd --user` if the unit is installed and active).
  - **Optional `systemd --user`:** Provided as a convenience unit during install when `systemd --user` is available; never required. Manual control via `tilde daemon start|stop|status|foreground`.

### 6.4 Desktop GUI (`apps/desktop` — Tauri v2, Warm Paper & Ink)
- **Visual Direction (Owner-Approved: Warm Paper & Ink):**
  - Calm, editorial personal-assistant aesthetic—never a noisy developer console.
  - **Adaptive Dark & Light Themes:**
    - *Dark Espresso:* `#191715` primary canvas, `#211e1b` elevated surface, `#efe9e1` ink, `#a89f96` muted text, `#df8c66` warm terracotta accent, `#9fd19f` sage status indicator.
    - *Light Paper:* `#f8f5ef` primary canvas, `#ffffff` elevated surface, `#221f1c` ink, `#6e655c` muted text, `#c2643a` terracotta accent, `#3a6b48` sage status indicator.
    - Follows system dark/light preference by default, with manual override in Settings.
  - **Typography & Craft:** Editorial serif italic `~` brand mark, clean sans-serif reading prose with generous line-height, crisp monospace for commands/paths/code, smooth syntax-highlighted Markdown & diffs, subtle motion honoring `prefers-reduced-motion`.
- **Compact-First Window & Instant Summon:**
  - Single standard OS window (works reliably across Hyprland, KDE, GNOME, Sway, and X11) kept warm in the background/tray for instant show/hide.
  - Invoking `tilde-desktop` (via desktop global shortcut like `Super+A`, app launcher, or tray icon) raises and focuses the existing instance via Tauri single-instance IPC, focusing the composer immediately without losing drafts.
  - **Compact Summon State:** Opens lean for quick spot questions (top bar with `~` mark + quiet sage pill showing any running background tasks, focused composer, and concise answer view). `Esc` dismisses to background/tray without stopping running work.
  - **Expanded Workspace State:** Automatically expands (or expands via shortcut/button) for longer tasks, multi-turn work, or when toggling the collapsible **History & Running Tasks rail** (`Ctrl+B`), which groups active background tasks above recent conversations.
- **Linux-Tailored UI Elements:**
  - **Quiet Activity Disclosures:** Left-bordered, collapsible summaries of what Tilde inspected or ran (e.g., `Inspected bluetooth.service & PipeWire journal · 2 steps ▸`), streaming live status while executing and expandable on click to view full commands and output.
  - **Terracotta Plan Check Cards:** Distinct warm-bordered cards for prudent warnings and privileged plans with `Proceed`, `Inspect`, and `Skip`.
  - **Desktop Notifications & Tray:** Native tray icon showing active/idle/attention state; optional freedesktop desktop notifications when a background task finishes or pauses for a plan check, clicking through directly to that conversation.
- **Linux WebKitGTK Portability Safeguard (Our Call):**
  - On startup, the Tauri launcher detects known problematic Wayland + NVIDIA DMABUF environments (unless overridden by user env) and safely applies `WEBKIT_DISABLE_DMABUF_RENDERER=1` fallback so the window never renders blank on NVIDIA Wayland desktops.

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
- **Headless / Server Install (`./scripts/install.sh --headless` or `npm run build:core`):**
  - Requires only `node >= 22` and `npm`.
  - Builds `packages/*`, `apps/daemon`, and `apps/cli` (pure TypeScript).
  - Installs `tilde` and `tilde-agentd` launchers to `~/.local/bin` (or configurable `--prefix`), optionally enables `systemd --user` if active.
  - **Zero GUI libraries, zero Rust, zero C++ compiler, zero CMake.**
- **Desktop Install (`./scripts/install.sh --desktop`):**
  - Runs the headless build plus builds `apps/desktop` via Cargo/Tauri v2 using system `webkit2gtk-4.1` and `gtk3`.
  - Installs `tilde-desktop`, `.desktop` file (`~/.local/share/applications/tilde.desktop`), icon, and prints the exact shortcut setup for the user's detected DE/WM.
  - Preflight check in `install.sh` prints the exact distro-specific package install command (`pacman`, `apt`, `dnf`, `zypper`) if any desktop build prerequisite is missing.

---

## 7. Phased Delivery Strategy (Our Call)

To keep implementation verifiable and ship value early, the implementation plan will be structured in three cohesive milestones:
1. **Milestone 1 — Pure-TS Core, Daemon, Linux Engine & Setup:** Clean repo refactor, `packages/protocol`, `packages/linux` (profiler, memory, shell, CodeMode namespaces, elevation broker), `packages/core` (Pi Durable `1.8.x`, parallel runs, `pi-ai` auth/setup), `apps/daemon`.
2. **Milestone 2 — CLI & Interactive TUI (Server-Complete Release):** `apps/cli` (`tilde`, `tilde tui` on `@earendil-works/pi-tui`, `tilde ask`, `tilde tasks`, `tilde setup`, `tilde doctor`, `tilde daemon`) + headless `install.sh --headless` verified end-to-end with zero GUI dependencies.
3. **Milestone 3 — Tauri v2 Desktop GUI (Warm Paper & Ink) & Packaging:** `apps/desktop` (compact summon, expanded workspace, Warm Paper & Ink dark/light themes, quiet disclosures, Plan Check cards, tray, notifications, WebKitGTK fallback, onboarding wizard) + `install.sh --desktop` and cross-DE shortcut docs.

---

## 8. Explicitly Left to the Builder

The following decisions are intentionally left to the implementation planner/builder and do not require owner sign-off:
- Choice of web UI framework inside `apps/desktop` (e.g., Svelte 5 or React + TypeScript + Vite) and CSS tooling, provided it delivers the approved Warm Paper & Ink visual design cleanly and keeps bundle/runtime overhead small.
- Exact IPC wire framing (e.g., newline-delimited JSON-RPC 2.0 over Unix socket), event types, and custom SQLite tables alongside Pi Durable's `SqliteStorage`.
- Exact TypeScript API bindings for `@earendil-works/pi-durable@^1.8`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, and `@earendil-works/pi-tui` (verified against installed package types during Milestone 1).
- Exact heuristics and prompt phrasing for Tilde's persona, prudence classification, and machine-profile collection.
- Exact unit/integration test runner setup and CI workflow structure.
