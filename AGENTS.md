# AGENTS.md

Guidance for coding agents and ADEs working in the **Tilde** repository.

## Project Overview

Tilde is a strictly local, durable Linux personal assistant written in **100% pure TypeScript/ESM** on **Node.js `>=22.19.0`**.

- **Current version / status:** `0.3.0` local candidate on `feat/tilde-0.3.0` (published stable release remains `0.2.1`). Milestones 1–5 are implemented on this branch:
  - **Core & 0.2.x baseline:** Durable engine (`@earendil-works/pi-durable`, `pi-ai`, `pi-codemode`), Linux tools/profiler/memory/elevation broker, Unix-socket `tilde-agentd`, `tilde` CLI/TUI, pure-TS local/network Web UI gateway (`apps/web`).
  - **0.3.0 M1–M5:** Versioned `workspace.sqlite` (schema v12), bounded pagination & durable request identity, CLI offline backup/restore & `scripts/recover.mjs`, shared drafts & task center, memory revision history & explicit destination-switch review (`CLIENT_UPGRADE_REQUIRED`), digest-pinned local skills & proposals, host-confirmed user-cron scheduled reports with tool-free interpretation, manifest v1 ownership, verified offline `tilde upgrade --from <archive> --sha256 <hex>`, `tilde uninstall`, `tilde open` & opt-in `--desktop-entry`, and qualification/packaging scripts (`scripts/qualify*.mjs`, `scripts/package-release.mjs`).
  - **Deferred outside 0.3.0:** Full message indexing, permanent deletion, online self-downloading updates, optional Tauri v2 desktop wrapper, and additional messaging gateways (Telegram, Discord).
- **Authoritative Design Spec:** `docs/superpowers/specs/2026-12-18-tilde-v2-design.md`
- **Implementation Plans:** `docs/superpowers/plans/2026-12-18-tilde-v2-m1-core-daemon.md`, `2026-12-18-tilde-v2-m2-cli-tui.md`, `2026-12-19-tilde-v2-m3-local-web-ui.md`

## Repository Layout

```text
packages/
  protocol/   # Shared RPC/event types, NDJSON framing, XDG paths (resolveRuntimePaths), shared Unix-socket DaemonClient
  linux/      # Machine profiler, living memory.md store, user-env shell/file tools, guardrails, CodeMode namespaces, PlanStore & ElevationBroker (pkexec / tty_sudo)
  core/       # Pi Durable Harness + node:sqlite storage, parallel conversation runs, pi-ai auth/setup (~/.pi/agent/auth.json), local model prober, system prompt
apps/
  daemon/     # tilde-agentd executable: strictly Unix-socket JSON-RPC 2.0 server, persistent single-instance lock, socket self-heal watchdog, connection-scoped OAuth events
  cli/        # tilde CLI + pi-tui TUI + TTY sudo handoff + setup/doctor/daemon/web commands
  web/        # Standalone pure-TS local Web UI gateway (src/server/: HTTP + RFC 6455 WS; src/client/: zero-bundler native ESM; public/: index.html, styles.css, tilde.svg)
packaging/
  systemd/    # Optional tilde-agentd.service user unit template
scripts/
  install.sh               # Unified POSIX sh installer (auto-fetches checksum-verified portable Node 22 LTS if system Node < 22.19.0)
  check-headless-deps.mjs  # Native-binary / install-script dependency gate (must exit 0)
  run-tests.mjs            # Runs node --test across all compiled workspace *.test.js and scripts/*.test.mjs
```

## Essential Commands

```sh
# Install dependencies (must always work with --ignore-scripts and zero compilers)
npm ci --ignore-scripts

# Typecheck all TypeScript project references
npm run typecheck

# Full build + test suite (Node built-in test runner)
npm test

# Verify zero disallowed native binaries / install scripts / Rust / CMake manifests
node scripts/check-headless-deps.mjs

# Clean all dist/ and tsconfig*.tsbuildinfo outputs
npm run clean

# Run a single test file (after npm run build)
node --test apps/web/dist/server/server.test.js

# Local install (supports --prefix DIR, --no-systemd, --portable-node, --system-node)
./scripts/install.sh
```

## Non-Negotiable Architecture & Security Invariants

1. **100% Pure TypeScript, Zero Compilers, Zero Native Bundlers:**
   - Runtime is Node.js `>=22.19.0` (required by `@earendil-works/pi-*` `^1.10.0` for `node:sqlite`, etc.).
   - **Never** add Rust, C++, CMake, GTK/WebKitGTK, `node-gyp`, `node-pty`, Electron, `@tauri-apps/*`, or native-binary frontend bundlers (Vite, esbuild, Rollup v4, SWC, Tailwind v4).
   - `scripts/check-headless-deps.mjs` scans `node_modules`, `packages`, `apps/daemon`, `apps/cli`, and `apps/web`: zero `.node` binaries (outside `@earendil-works/pi-tui/native/`), zero `Cargo.toml`/`CMakeLists.txt`/`binding.gyp`, and zero `hasInstallScript` packages (outside `node_modules/protobufjs`). Keep `npm ci --ignore-scripts` green.

2. **Gateway Architecture (`tilde-agentd` Stays Unix-Socket-Only):**
   - `tilde-agentd` listens **exclusively** on `$XDG_RUNTIME_DIR/tilde/agentd.sock` (fallback `/tmp/tilde-<uid>/agentd.sock`, `0700` dir / `0600` socket).
   - Every client and gateway (`apps/cli`, `apps/web`, and future Telegram/Discord/Tauri adapters) connects over `agentd.sock` via `@tilde/protocol`'s `connectDaemon()`. Do not embed HTTP/WS servers or platform SDKs into `apps/daemon`.
   - Always resolve runtime/data/config paths via `resolveRuntimePaths()` from `@tilde/protocol` — never hand-build paths.

3. **Zero-Bundler Browser Client (`apps/web/src/client/`):**
   - Compiled directly by `tsc -b` via `apps/web/tsconfig.client.json` (`"lib": ["ES2024", "DOM", "DOM.Iterable"]`, `"types": []`) into native browser ES modules (`apps/web/dist/client/*.js`).
   - Browser files may use **only** relative `.js` runtime imports and **type-only** imports from `@tilde/protocol` (zero bare-specifier runtime imports, zero `node:*` imports).
   - **Zero `innerHTML` / `outerHTML` / `insertAdjacentHTML`:** build all DOM nodes safely via `dom.ts` (`textContent`) and `markdown.ts` (strict `http:`/`https:` link allowlist). `apps/web/src/client-tests/fake-dom.ts` enforces this by throwing on unsafe HTML sinks.
   - Keep frontend code talking exclusively through `TildeTransport` (`apps/web/src/client/transport.ts`) so a future Tauri wrapper can reuse `apps/web/dist/client` without rewriting the UI.

4. **Web UI (`apps/web/src/server/`) Access Security:**
   - Pure-TS RFC 6455 WebSocket server (`ws.ts`) with zero external dependencies.
   - [0.2.1 access modes](docs/superpowers/specs/2026-12-20-tilde-web-self-hosting-design.md) preserve ephemeral loopback by default, permit an explicitly configured HTTPS reverse proxy on a fixed loopback port, and permit direct HTTP only on a specific assigned non-loopback unicast IPv4 address with a fixed port and explicit insecure HTTP opt-in. Never bind a wildcard or fall back on configuration failure.
   - Local mode enforces exact `Host === 127.0.0.1:<port>` on all HTTP (`421`) and WS upgrade (destroy socket), exact `Origin === http://127.0.0.1:<port>` + `Sec-Fetch-Site` (`403`) on `/ws`, strict CSP (`default-src 'self'`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and static path/symlink containment (`O_NOFOLLOW` + `realpath`).
   - Local mode serves plain `http://127.0.0.1:<port>` (no expiring `#code=`/cookie flow; intended for single-user local hosts). `POST /api/internal/shutdown` rejects any `Origin` header (`403`) and requires constant-time `Authorization: Bearer <adminSecret>` from `0600` `$XDG_RUNTIME_DIR/tilde/web.json`.
   - Planned network modes require owner authentication and exact browser Host and Origin policy, ignore forwarded authority headers, and isolate private administration from browser listeners. Remembered devices require HTTPS.
   - Each authorized WebSocket opens a dedicated **1:1** `DaemonClient` connection to `agentd.sock` (closing it on WS close so connection-scoped OAuth events stay isolated). Redact `adminSecret` and sensitive RPC inputs (`apiKey`, OAuth `code`) from all logs and error responses.

5. **Trust, Prudence & Privilege Elevation:**
   - User-level shell commands run in the user's real environment (no stripped `PATH`, no folder jails) with `SUDO_ASKPASS=/bin/false` and no TTY so ambient root elevation is structurally blocked.
   - Destructive/root actions go through frozen, inspectable Plan Checks executed deterministically on `Proceed`.
   - Passwords never touch Tilde, IPC, or daemon memory (`pkexec` on local desktop sessions; client-hosted `setsid` TTY `sudo` on terminals). Keep `PlanCheckView` (`apps/cli/src/tui/plan-check-view.ts`) and `plan-card.ts` (`apps/web/src/client/views/plan-card.ts`) aligned across `pkexec`, `tty_sudo`, and `none`.

6. **Portability Without `systemd --user`:**
   - `systemd --user` is optional and never required (must keep working cleanly on headless servers, containers, and DietPi where `XDG_RUNTIME_DIR` is unset and `systemctl --user` is unavailable).
   - `scripts/install.sh` must remain POSIX `sh` (`sh -n` clean) and must never reference `gcc`, `g++`, `cmake`, `cargo`, `rustc`, `webkit`, or `gtk` (enforced by `scripts/install.test.mjs`).

## Visual Direction (Warm Paper & Ink)

Maintain exact palette tokens across TUI (`apps/cli/src/format.ts`, `src/tui/theme.ts`) and Web UI (`apps/web/public/styles.css`):

| Token | Dark Espresso | Light Paper |
| --- | --- | --- |
| Canvas | `#191715` | `#f8f5ef` |
| Surface | `#211e1b` | `#ffffff` |
| Ink | `#efe9e1` | `#221f1c` |
| Muted | `#a89f96` | `#6e655c` |
| Accent (terracotta) | `#df8c66` | `#c2643a` |
| Sage (status) | `#9fd19f` | `#3a6b48` |

- TUI paints foreground colors only (never terminal background) and honors `NO_COLOR`.
- Web UI adapts via `prefers-color-scheme` with manual override in `localStorage` and honors `prefers-reduced-motion`.

## Testing & Workflow Conventions

- **TypeScript setup:** Every workspace `tsconfig*.json` extends `tsconfig.base.json` (`target: ES2024`, `module: NodeNext`, `strict: true`, `composite: true`). Node configs set `"types": ["node"]`; `apps/web/tsconfig.client.json` sets `"types": []`.
- **Tests:** Colocated `src/**/*.test.ts` (and `apps/web/src/client-tests/*.test.ts` for DOM-free client tests using `fake-dom.ts`), run via `node:test`. Prefer real behavior tests (real Unix sockets, loopback HTTP/WS, temp XDG dirs) over brittle mocks.
- **Before finishing any change:** Run `npm run typecheck && npm test && node scripts/check-headless-deps.mjs` and confirm all checks pass cleanly.
- **Git hygiene:** Keep commits focused; never push to remotes without explicit user confirmation. Ignore untracked legacy v0.1 planning notes under `docs/superpowers/` unless explicitly asked to touch them.
