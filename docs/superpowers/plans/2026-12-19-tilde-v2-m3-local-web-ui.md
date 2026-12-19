# Tilde v2 — Milestone 3: Pure-TS Local Web UI Gateway (`apps/web`) & Packaging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Milestone 3 of Tilde v0.2: a 100% pure-TypeScript, compiler-free local Web UI gateway (`apps/web`, bound strictly to `127.0.0.1`) with hardened loopback auth/Origin/Host security, Warm Paper & Ink native-ESM UI, `tilde web` launcher (`--app`, `--foreground`, `--no-open`, `--port`, `start|stop|status`), the M2→M3 `plan-check-view.ts` seam fix, and unified compiler-free `install.sh --desktop` packaging.

**Architecture:** `tilde-agentd` stays strictly Unix-socket-only (`agentd.sock`). `connectDaemon` moves into `@tilde/protocol` so `apps/cli`, `apps/web`, and future Telegram/Discord/Tauri gateways share one typed IPC client. `apps/web` runs as a standalone pure-TS local HTTP + RFC 6455 WebSocket bridge (zero new runtime dependencies, zero bundlers, zero `.node` binaries) connecting 1:1 per authenticated WebSocket session to `agentd.sock`, and serves native ES modules compiled straight by `tsc -b` (`apps/web/dist/client`) behind a thin `TildeTransport` seam reusable by a future Milestone 4 Tauri shell.

**Tech Stack:** Node.js `>=22.19.0` (`node:http`, `node:crypto`, `node:net`, `node:test`, native `WebSocket` client for tests), TypeScript `7.1.2` (`tsc -b`, composite project references), existing Pi `^1.10.0` workspace stack (zero new npm packages), plain modern CSS custom properties, POSIX `sh`.

**Spec:** [docs/superpowers/specs/2026-12-18-tilde-v2-design.md](../specs/2026-12-18-tilde-v2-design.md) — §2–§5, §6.3, §6.4, §6.6, §6.7, §7 item 3, §8.

## Global Constraints

- **Runtime & Zero Native Toolchain:** Node.js `>=22.19.0`, 100% pure TypeScript/ESM; **zero Rust, zero C++, zero CMake, zero webkit2gtk/GTK development headers, zero native-binary bundlers**, and zero disallowed `.node` binaries or `hasInstallScript` packages. `npm ci --ignore-scripts && npm run typecheck && npm test && node scripts/check-headless-deps.mjs` and `./scripts/install.sh` (both `--headless` and `--desktop`) must pass on bare `node:22-bookworm-slim` without compilers.
- **Build & Test Conventions:** Every workspace `tsconfig*.json` extends `../../tsconfig.base.json`. Server/CLI configs use `"types": ["node"]`; browser client config (`apps/web/tsconfig.client.json`) uses `"lib": ["ES2024", "DOM", "DOM.Iterable"]` and `"types": []` so browser code never imports Node globals. Typecheck is `tsc -b --emitDeclarationOnly`; `scripts/run-tests.mjs` automatically runs all `packages/*/dist/**/*.test.js`, `apps/*/dist/**/*.test.js`, and `scripts/*.test.mjs`.
- **Loopback Security & Paths:** `tilde-agentd` stays strictly on `$XDG_RUNTIME_DIR/tilde/agentd.sock` (`0700` dir, `0600` socket). `apps/web` binds strictly to `127.0.0.1` (never `0.0.0.0` or `::`). Runtime state `web.json` lives at `resolveRuntimePaths().webStatePath` (`$XDG_RUNTIME_DIR/tilde/web.json`, fallback `/tmp/tilde-<uid>/web.json`), mode `0600`, written atomically with `O_NOFOLLOW` inside the verified `0700` `socketDir`. Bootstrap uses single-use 60s `#code=<token>` fragment cleared via `history.replaceState` → `POST /api/auth/session` → `Set-Cookie: tilde_session=...; HttpOnly; SameSite=Strict; Path=/`. Strict `Host === 127.0.0.1:<port>`, strict `Origin === http://127.0.0.1:<port>` on browser mutating/WS routes, CSP `default-src 'self'`, constant-time secret comparison, and zero secrets in URLs, logs, status output, or error messages.
- **Warm Paper & Ink Palette (exact spec tokens):**
  - *Dark Espresso:* canvas `#191715`, surface `#211e1b`, ink `#efe9e1`, muted `#a89f96`, accent `#df8c66`, sage `#9fd19f`.
  - *Light Paper:* canvas `#f8f5ef`, surface `#ffffff`, ink `#221f1c`, muted `#6e655c`, accent `#c2643a`, sage `#3a6b48`.
  - Adaptive via `prefers-color-scheme` with manual override; honors `prefers-reduced-motion`. Editorial italic serif `~` mark; calm, never a noisy console.
- **Prudence & Elevation:** Root plans from the Web UI send `elevationMode: 'pkexec'` when `profile.session.sessionType !== 'headless'` and `'none'` when headless. Plans awaiting `tty_sudo` in a terminal show clear status + copyable `tilde attach <id>` without double-prompting. Leaving/closing the browser never cancels running tasks.
- **Future Tauri & Gateway Compatibility:** `apps/web/dist/client` talks only through `TildeTransport` (matching `@tilde/protocol` RPCs + events), and `apps/web/src/server` connects to `tilde-agentd` exclusively through `@tilde/protocol`'s `connectDaemon`. No new daemon RPC methods are added in Milestone 3.
- **License & Privacy:** MIT, zero telemetry, zero external CDN fonts/scripts/assets.

## Review Focus

1. **DNS rebinding, CSRF, and Cross-Site WebSocket Hijacking on `127.0.0.1`:** Requests carrying a non-loopback `Host` (`evil.com`, `localhost:<port>`), missing/mismatched `Origin` on `/api/auth/session`, `/api/auth/logout`, or `/ws`, any `Origin` header on `/api/internal/*`, or an invalid/missing session cookie on `/ws` must be rejected (`421`/`403`/`401`) before touching `tilde-agentd` or mutating state. *(Pinned in Task 3 security & server tests.)*
2. **Bootstrap code replay, expiry, and secret leakage:** Reusing a consumed `#code`, presenting an expired code, or hitting errors during auth/OAuth/API-key flows must return `401`/redacted responses and never leak `adminSecret`, bootstrap codes, session cookies, or API keys in HTTP responses, URLs, `tilde web status`, or server logs. *(Pinned in Task 3 & Task 4 tests.)*
3. **XSS via untrusted LLM, shell, or diff content:** Script tags, inline HTML event handlers, `javascript:` links, or crafted diffs in assistant messages, tool outputs, or Plan Check steps must render strictly via safe DOM APIs (`textContent`, never `innerHTML`) with `http:`/`https:` link allowlisting and `Content-Security-Policy: default-src 'self'`. *(Pinned in Task 5 `markdown.test.ts` & Task 7 `e2e.test.ts`.)*
4. **Cross-client Plan Check elevation seam (`pkexec` vs `tty_sudo`):** A `requiresRoot` plan running `pkexec` from the Web UI must not render "Waiting for sudo in another terminal" or accept `[r] Run sudo here` in a concurrent TUI client; conversely, a `tty_sudo` plan owned by a terminal must display awaiting-terminal status with a copyable `tilde attach <id>` command in the Web UI rather than launching a competing `pkexec`. *(Pinned in Task 1 & Task 6 tests.)*
5. **Stale `web.json`, port conflicts, and compiler-free desktop install:** After `SIGKILL` leaves a stale `web.json`, `tilde web` must clean it up and start cleanly; passing an explicit `--port` that conflicts with an already-running bridge must fail with a clear message; and `./scripts/install.sh --desktop` must succeed inside `node:22-bookworm-slim` with zero compilers/GUI libs and pass `node scripts/check-headless-deps.mjs`. *(Pinned in Task 3, Task 4 & Task 8 tests.)*

---

## File Map

```text
package.json                                    # + build chmod for apps/web/dist/server/main.js
tsconfig.json                                   # + ./apps/web reference
packages/protocol/src/
  paths.ts (+ paths.test.ts)                    # + RuntimePaths.webStatePath
  client.ts (+ client.test.ts)                  # MOVED from apps/cli: shared typed DaemonClient over Unix socket
  index.ts                                      # export connectDaemon, DaemonClient, DaemonRpcError, DaemonUnavailableError
apps/cli/
  package.json                                  # + @tilde/web dependency
  tsconfig.json                                 # + ../../apps/web/tsconfig.server.json reference (or runtime resolve)
  src/client.ts (+ client.test.ts)              # re-export from @tilde/protocol
  src/args.ts (+ args.test.ts)                  # + tilde web [start|stop|status] flags & help text
  src/web-launcher.ts                           # NEW: --app Chromium-family detection + xdg-open fallback
  src/commands/web.ts (+ web.test.ts)           # NEW: tilde web lifecycle, reuse, bootstrap mint, stop/status
  src/main.ts                                   # dispatch cmd.kind === 'web'
  src/tui/plan-check-view.ts                    # M2→M3 seam fix: elevationMode === 'tty_sudo' + pkexec state
  src/tui/components.test.ts                    # tests pinning pkexec rendering & key handling in TUI
apps/web/                                       # NEW workspace (@tilde/web)
  package.json
  tsconfig.json                                 # solution config referencing server, client, test
  tsconfig.server.json                          # Node ESM server ("types": ["node"])
  tsconfig.client.json                          # Browser native ESM ("lib": ["ES2024","DOM","DOM.Iterable"], "types": [])
  tsconfig.test.json                            # Client unit tests under node:test
  public/
    index.html                                  # minimal semantic shell
    styles.css                                  # Warm Paper & Ink Dark Espresso / Light Paper stylesheet
    tilde.svg                                   # editorial serif ~ icon (favicon + desktop icon)
  src/server/
    ws.ts (+ ws.test.ts)                        # pure-TS RFC 6455 WebSocket server over node:http upgrade
    security.ts (+ security.test.ts)            # Host/Origin/CSP/cookie/bootstrap/redaction/timingSafeEqual
    state-file.ts (+ state-file.test.ts)        # atomic 0600 web.json read/write/stale-PID cleanup
    notifications.ts (+ notifications.test.ts)  # best-effort notify-send when no tab is visible
    server.ts (+ server.test.ts)                # 127.0.0.1 HTTP/WS bridge, 1:1 WS ↔ agentd.sock, static serving
    main.ts                                     # tilde-web CLI entrypoint (--port, --print-bootstrap)
    index.ts                                    # exports for programmatic use & tests
    e2e.test.ts                                 # full HTTP + CSP + bootstrap + cookie + WS + DaemonServer flow
  src/client/
    transport.ts                                # decoupled TildeTransport + WebSocket/cookie bootstrap impl
    state.ts                                    # pure reducer & reactive store
    markdown.ts                                 # XSS-proof DOM-node Markdown + fenced code + unified diff renderer
    shortcuts.ts                                # copyable DE/WM shortcut snippets (Hyprland/Sway/GNOME/KDE)
    dom.ts                                      # small typed DOM element helpers (strictly textContent)
    views/
      rail.ts                                   # collapsible History & Running Tasks rail (Ctrl+B)
      plan-card.ts                              # terracotta Plan Check card (pkexec/tty_sudo/none + Inspect diffs)
      conversation.ts                           # message stream, quiet activity disclosures, composer, model picker
      onboarding.ts                             # 2-step onboarding (Pi auth, OAuth, API key, local probe, profile/DE)
      settings.ts                               # living memory.md editor, machine profile, provider/theme settings
    main.ts                                     # app bootstrap, top bar, shortcuts, Browser Notification API
  src/client-tests/
    fake-dom.ts                                 # minimal DOM harness for testing views in Node (zero jsdom)
    state.test.ts, markdown.test.ts, transport.test.ts, shortcuts.test.ts
    workspace.test.ts, onboarding-settings.test.ts
packaging/desktop/tilde.desktop                 # NEW: .desktop launcher template (Exec=@TILDE_BIN@ web --app)
scripts/check-headless-deps.mjs (+ .test.mjs)   # extend scan dirs to include apps/web
scripts/install.sh (+ install.test.mjs)         # copy apps/web, implement compiler-free --desktop & --print-desktop
.github/workflows/ci.yml                        # smoke-test tilde web + install.sh --desktop in node:22-bookworm-slim
README.md                                       # document pure-TS local Web UI, tilde web, security & install --desktop
```

---

### Task 1: Shared `DaemonClient`, `webStatePath` & M2→M3 `PlanCheckView` Seam Fix (`packages/protocol`, `apps/cli`)

**Files:**
- Modify: `packages/protocol/src/paths.ts`, `packages/protocol/src/paths.test.ts`, `packages/protocol/src/index.ts`
- Create: `packages/protocol/src/client.ts`, `packages/protocol/src/client.test.ts`
- Modify: `apps/cli/src/client.ts`, `apps/cli/src/tui/plan-check-view.ts`, `apps/cli/src/tui/components.test.ts`

**Interfaces:**
- Consumes: `createFrameDecoder`, `encodeFrame`, `TildeEvent`, `TildeRpcMethod`, `TildeRpcMethods`, `RuntimePaths` (`packages/protocol`).
- Produces (`@tilde/protocol`):
  - `RuntimePaths.webStatePath: string` — `path.join(socketDir, 'web.json')`.
  - `DaemonClient`, `DaemonRpcError`, `DaemonUnavailableError`, `connectDaemon(socketPath: string, options?: { timeoutMs?: number }): Promise<DaemonClient>` — moved verbatim from `apps/cli/src/client.ts` and exported from `@tilde/protocol` (with `apps/cli/src/client.ts` re-exporting them so existing CLI imports stay untouched).
- Produces (`apps/cli/src/tui/plan-check-view.ts`):
  - `PlanCheckView`: `isOwnerAuthNotice()` and `isOtherTerminalSudo()` match `this.plan.elevationMode === 'tty_sudo'` (not `!== 'none'`). When `status === 'awaiting_elevation'` and `elevationMode === 'pkexec'`, renders `'Waiting for desktop authentication (pkexec)…'` and `'[i] Inspect   [esc] Later'`, ignoring `'r'` and `'p'`/`'s'`.

- [ ] **Step 1: Write failing tests**

In `packages/protocol/src/paths.test.ts`:
- Assert `resolveRuntimePaths({ HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000' }, 1000).webStatePath === '/run/user/1000/tilde/web.json'`.
- Assert unset `XDG_RUNTIME_DIR` produces `webStatePath === '/tmp/tilde-1000/web.json'`.

In `packages/protocol/src/client.test.ts`:
- Migrate/copy the Unix-socket client tests (RPC call/result, `DaemonRpcError` code propagation, `onEvent` notifications, `onClose` rejection of in-flight calls, connect timeout `DaemonUnavailableError`) against `@tilde/protocol`'s `connectDaemon`.

In `apps/cli/src/tui/components.test.ts` (under `describe('PlanCheckView', ...)` — pins Review Focus #4):
- `renders pkexec awaiting_elevation without claiming another terminal sudo or allowing [r] retry`: construct `PlanCheckView` with `makePlan({ status: 'awaiting_elevation', elevationMode: 'pkexec' })`, attach `onRetry` and `onDecision` spies; assert rendered lines include `'Waiting for desktop authentication (pkexec)'`, do **not** include `'Waiting for sudo in another terminal'` or `'[r] Run sudo here'`; send `'r'` and `'p'` to `handleInput` and assert neither `onRetry` nor `onDecision` fires; send `'i'` and assert steps toggle; send `Key.escape` and assert `onDefer` fires.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/protocol/dist/paths.test.js apps/cli/dist/tui/components.test.js`
Expected: FAIL (`webStatePath` undefined; `PlanCheckView` renders `'Waiting for sudo in another terminal'` for `pkexec`).

- [ ] **Step 3: Implement**

- `packages/protocol/src/paths.ts`: add `webStatePath: path.join(socketDir, 'web.json')` to `RuntimePaths` and `resolveRuntimePaths()`.
- `packages/protocol/src/client.ts`: move implementation from `apps/cli/src/client.ts` (importing `./framing.js`, `./rpc-methods.js`, `./types.js`); export `connectDaemon`, `DaemonClient`, `DaemonRpcError`, `DaemonUnavailableError` from `packages/protocol/src/index.ts`.
- `apps/cli/src/client.ts`: replace body with `export { connectDaemon, DaemonRpcError, DaemonUnavailableError, type DaemonClient } from '@tilde/protocol';`.
- `apps/cli/src/tui/plan-check-view.ts`:
  - Update `isOwnerAuthNotice()` and `isOtherTerminalSudo()` to require `this.plan.elevationMode === 'tty_sudo'`.
  - Add `private isPkexecElevation(): boolean { return this.plan.status === 'awaiting_elevation' && this.plan.elevationMode === 'pkexec'; }`.
  - In `handleInput`: when `isPkexecElevation()`, handle only `'i'` (toggle inspect) and `Key.escape` (`onDefer?.()`).
  - In `buildFooterLines()` `case 'awaiting_elevation':`: if `this.plan.elevationMode === 'pkexec'`, return `[{ text: 'Waiting for desktop authentication (pkexec)…', style: this.theme.fg.muted }, { text: '[i] Inspect   [esc] Later', style: this.theme.fg.muted }]`.

- [ ] **Step 4: Run typecheck and full test suite**

Run: `npm run typecheck && npm test`
Expected: PASS (all existing 361+ tests plus new protocol & PlanCheckView tests).

- [ ] **Step 5: Commit**

```bash
git add packages/protocol apps/cli/src/client.ts apps/cli/src/tui/plan-check-view.ts apps/cli/src/tui/components.test.ts
git commit -m "feat(protocol,cli): lift shared DaemonClient, add webStatePath, fix TUI pkexec plan state"
```

---

### Task 2: `apps/web` Workspace Scaffolding & Pure-TS RFC 6455 WebSocket Server (`apps/web`, `scripts/check-headless-deps.mjs`)

**Files:**
- Create: `apps/web/package.json`, `apps/web/tsconfig.json`, `apps/web/tsconfig.server.json`
- Create: `apps/web/src/server/ws.ts`, `apps/web/src/server/ws.test.ts`, `apps/web/src/server/index.ts`
- Modify: `tsconfig.json`, `package-lock.json`, `scripts/check-headless-deps.mjs`, `scripts/check-headless-deps.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_MAX_LINE_BYTES` (`@tilde/protocol`), Node `node:crypto`, `node:http`, `node:stream`.
- Produces (`apps/web/src/server/ws.ts`):
  - `WebSocketConnection`:
    ```ts
    export interface WebSocketConnection {
      send(text: string): void;
      close(code?: number, reason?: string): void;
      onMessage(listener: (text: string) => void): () => void;
      onClose(listener: (code: number, reason: string) => void): () => void;
      readonly isOpen: boolean;
    }
    ```
  - `acceptWebSocketUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, options?: { maxPayloadBytes?: number }): WebSocketConnection` — validates `Upgrade: websocket`, `Connection` includes `upgrade`, `Sec-WebSocket-Version: 13`, valid 16-byte base64 `Sec-WebSocket-Key`; writes HTTP `101 Switching Protocols` with computed `Sec-WebSocket-Accept`; handles masked client text/continuation/ping/pong/close frames; rejects unmasked client frames (close `1002`), binary/unknown opcodes (`1003`), oversized frames (`1009`, default `DEFAULT_MAX_LINE_BYTES`), and invalid UTF-8 (`1007`); responds to `ping` (`0x9`) with `pong` (`0xA`). Throws `WebSocketHandshakeError` (status `400`) on malformed upgrade headers without crashing the process.
- Produces (`apps/web/package.json`): `"name": "@tilde/web"`, `"exports": { ".": "./dist/server/index.js", "./package.json": "./package.json" }`, `"dependencies": { "@tilde/protocol": "*" }`, zero external npm dependencies.

- [ ] **Step 1: Scaffold `apps/web` workspace configs and update dependency gate**

- Create `apps/web/package.json` (`"version": "0.2.0-alpha.1"`, `"type": "module"`, `"private": true`, `"files": ["dist", "public"]`, `"dependencies": { "@tilde/protocol": "*" }`).
- Create `apps/web/tsconfig.server.json` (`extends: "../../tsconfig.base.json"`, `rootDir: "src/server"`, `outDir: "dist/server"`, `types: ["node"]`, `references: [{ "path": "../../packages/protocol" }]`, `include: ["src/server/**/*.ts"]`).
- Create `apps/web/tsconfig.json` (`files: []`, `references: [{ "path": "./tsconfig.server.json" }]`) and add `{ "path": "./apps/web" }` to root `tsconfig.json`. (Client and client-test project references are added in Task 5 when `src/client/` and `src/client-tests/` are created, avoiding `TS18003` empty-input errors.)
- Sync workspace symlinks and `package-lock.json` via `npm install --ignore-scripts --no-audit --no-fund` (zero new external packages).
- Update `scripts/check-headless-deps.mjs` so `BINDING_SCAN_DIRS` and `BUILD_FILE_SCAN_DIRS` both include `'apps/web'`, and add a test in `scripts/check-headless-deps.test.mjs` proving `apps/web/Cargo.toml` and `apps/web/foo.node` are flagged.

- [ ] **Step 2: Write failing WebSocket tests in `apps/web/src/server/ws.test.ts`**

- `exchanges text messages with Node native WebSocket client (small, >125B, and >65535B payloads)`: spin up `http.createServer` on `127.0.0.1:0`, call `acceptWebSocketUpgrade` on `'upgrade'`, connect with `new globalThis.WebSocket('ws://127.0.0.1:<port>/ws')`, echo payloads of length 10, 500, and 70_000 bytes (including multi-byte UTF-8 emoji/CJK), and verify exact round-trip plus clean close handshake (`1000`).
- `handles fragmented client text frames and replies to ping with pong`: send a raw masked 2-frame fragmented text message (`FIN=0, op=1` then `FIN=1, op=0`) and a masked `ping` frame over raw `net.Socket`, assert reassembled text received and matching unmasked `pong` frame echoed.
- `closes with 1002 on unmasked client frame and 1009 on payload exceeding maxPayloadBytes`: send raw unmasked text frame → server sends close frame `1002` and ends socket; send masked frame exceeding `maxPayloadBytes: 64` → server sends close frame `1009` and ends socket.
- `rejects invalid upgrade headers with WebSocketHandshakeError`: missing `Sec-WebSocket-Key` or wrong `Sec-WebSocket-Version` throws `WebSocketHandshakeError`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm run build && node --test apps/web/dist/server/ws.test.js scripts/check-headless-deps.test.mjs`
Expected: FAIL (`acceptWebSocketUpgrade` not implemented yet).

- [ ] **Step 4: Implement `apps/web/src/server/ws.ts` and `apps/web/src/server/index.ts`**

Implement RFC 6455 handshake, buffered incremental frame parser (consuming `head` first, then `socket.on('data')`), masking XOR, continuation assembly with strict UTF-8 decoding (`new TextDecoder('utf-8', { fatal: true })`), control frame interleaving (`ping`/`pong`/`close`), and clean `send`/`close` framing. Keep zero external dependencies.

- [ ] **Step 5: Run typecheck, tests, and headless dependency gate**

Run: `npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS, zero violations.

- [ ] **Step 6: Commit**

```bash
git add package-lock.json tsconfig.json apps/web scripts/check-headless-deps.mjs scripts/check-headless-deps.test.mjs
git commit -m "feat(web): scaffold pure-TS apps/web workspace and RFC 6455 WebSocket server"
```

---

### Task 3: Hardened `127.0.0.1` Security, Runtime State File, Notifications & HTTP/WS Bridge (`apps/web`)

**Files:**
- Create: `apps/web/src/server/security.ts`, `apps/web/src/server/security.test.ts`
- Create: `apps/web/src/server/state-file.ts`, `apps/web/src/server/state-file.test.ts`
- Create: `apps/web/src/server/notifications.ts`, `apps/web/src/server/notifications.test.ts`
- Create: `apps/web/src/server/server.ts`, `apps/web/src/server/server.test.ts`
- Create: `apps/web/src/server/main.ts`
- Modify: `apps/web/src/server/index.ts`, `package.json` (`build` script `chmod +x apps/web/dist/server/main.js`)

**Interfaces:**
- Consumes: `connectDaemon`, `DaemonClient`, `DaemonRpcError`, `ensurePrivateDir`, `resolveRuntimePaths`, `RuntimePaths`, `TildeEvent`, `TildeRpcMethod` (`@tilde/protocol`); `acceptWebSocketUpgrade` (`./ws.js`).
- Produces (`apps/web/src/server/security.ts`):
  - `WebAuthStore`:
    - `readonly adminSecret: string`
    - `mintBootstrapCode(ttlMs?: number): { code: string; expiresAt: number }` (32-byte `base64url`, default `ttlMs = 60_000`, bounded cap 16 pruning expired)
    - `exchangeBootstrapCode(code: string): string | undefined` (constant-time match; consumes code atomically; returns new 32-byte `base64url` session token; bounded cap 32)
    - `verifySessionCookie(cookieHeader: string | undefined): boolean` (parses `tilde_session=...`; constant-time match)
    - `revokeSessionCookie(cookieHeader: string | undefined): void`
    - `verifyAdminAuth(authHeader: string | undefined): boolean` (`Bearer <adminSecret>`, constant-time)
    - `redact(text: string): string` (redacts `adminSecret`, active bootstrap codes, active session tokens, and any additional sensitive values)
  - `validateLoopbackHost(hostHeader: string | undefined, expectedPort: number): boolean` — strictly `hostHeader === '127.0.0.1:' + expectedPort`.
  - `validateLoopbackOrigin(originHeader: string | undefined, expectedPort: number): boolean` — strictly `originHeader === 'http://127.0.0.1:' + expectedPort`.
  - `validateFetchSite(secFetchSite: string | undefined): boolean` — allows `undefined` or `'same-origin'`, rejects `'cross-site'`, `'same-site'`, `'none'` on mutating/WS routes.
  - `buildSecurityHeaders(port: number, contentType?: string): Record<string, string>` — includes `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:<port>; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
- Produces (`apps/web/src/server/state-file.ts`):
  - `WebRuntimeState = { pid: number; port: number; adminSecret: string; startedAt: string; version: string }`
  - `writeWebState(paths: RuntimePaths, state: WebRuntimeState): Promise<void>` — verifies `0700` `paths.socketDir`, writes atomic temp file (`O_NOFOLLOW`, `0600`) and renames to `paths.webStatePath`.
  - `readWebState(paths: RuntimePaths): Promise<WebRuntimeState | undefined>` — refuses symlinks or group/other-readable files (`mode & 0o077 !== 0`), parses JSON safely.
  - `removeWebState(paths: RuntimePaths, expectedPid?: number): Promise<void>` — unlinks only when `expectedPid` matches (if given).
- Produces (`apps/web/src/server/notifications.ts`):
  - `DesktopNotifier = { handleEvent(event: TildeEvent): void; setVisibleClientCount(count: number): void; close(): void }`
  - `createDesktopNotifier(options?: { env?: NodeJS.ProcessEnv; enabled?: boolean; spawnFn?: ... }): DesktopNotifier` — skips silently when headless (no `DISPLAY`/`WAYLAND_DISPLAY` or `SSH_CONNECTION` set), disabled, `visibleClientCount > 0`, or `notify-send` missing. Fires best-effort `notify-send` on `plan_pending`, `run_completed`, and `run_failed` with deduped summary text.
- Produces (`apps/web/src/server/server.ts`):
  - `WebBridgeServer = { readonly port: number; readonly host: '127.0.0.1'; readonly url: string; readonly adminSecret: string; mintBootstrapUrl(): string; start(): Promise<void>; stop(): Promise<void> }`
  - `createWebBridgeServer(options: CreateWebBridgeServerOptions): WebBridgeServer` — options include `paths`, `port?: number` (default `0`), `publicDir?: string`, `clientDistDir?: string`, `bootstrapTtlMs?: number`, `notifications?: boolean`, `connectDaemonFn?: typeof connectDaemon`, `writeState?: boolean` (default `true`).
  - Routes:
    - `GET /`, `GET /styles.css`, `GET /tilde.svg`, `GET /assets/<relpath>.js` (strict path-normalization preventing `..`/symlink traversal outside `publicDir`/`clientDistDir`, exact `Host` check).
    - `GET /api/auth/status` (exact `Host` check → `{ authenticated: boolean }`).
    - `POST /api/auth/session` (exact `Host`, exact `Origin`, `Sec-Fetch-Site`, body `<= 4 KiB` JSON `{ code }` → `Set-Cookie: tilde_session=...; HttpOnly; SameSite=Strict; Path=/`, `200 { ok: true }` or `401`).
    - `POST /api/auth/logout` (exact `Host`, exact `Origin`, `Sec-Fetch-Site` → revokes cookie, clears with `Max-Age=0`).
    - `POST /api/internal/bootstrap` (exact `Host`, MUST NOT have `Origin` header, `Authorization: Bearer <adminSecret>` → `200 { code, url, expiresAt }`).
    - `POST /api/internal/shutdown` (exact `Host`, MUST NOT have `Origin` header, `Authorization: Bearer <adminSecret>` → `200 { ok: true }` and triggers graceful `stop()`).
    - `GET /ws` upgrade (exact `Host`, exact `Origin`, `Sec-Fetch-Site`, valid `tilde_session` cookie → 1:1 `connectDaemon(paths.socketPath)` bridge; handles internal `{ jsonrpc: '2.0', method: 'bridge.visibility', params: { visible: boolean } }` control notification without forwarding to daemon; validates all forwarded JSON-RPC methods against an explicit `ALLOWED_RPC_METHODS` set matching `TildeRpcMethods`; forwards `DaemonClient.onEvent` to WS; closes daemon socket immediately when WS closes; closes WS `1001`/`1011` if daemon disconnects).

- [ ] **Step 1: Write failing tests**

`apps/web/src/server/security.test.ts` (pins Review Focus #1 & #2):
- `validateLoopbackHost accepts exact 127.0.0.1:<port> and rejects localhost, evil.com, wrong port, and missing Host`.
- `validateLoopbackOrigin accepts exact http://127.0.0.1:<port> and rejects https, evil origin, localhost, and missing Origin`.
- `bootstrap code is single-use, expires after ttlMs, and yields a verifiable session cookie`.
- `redact strips adminSecret, bootstrap codes, session tokens, and extra secrets from error text`.

`apps/web/src/server/state-file.test.ts` (pins Review Focus #5):
- `writeWebState creates 0600 web.json inside 0700 socketDir and refuses symlink or group-readable pre-existing files`.
- `removeWebState only unlinks when pid matches`.

`apps/web/src/server/notifications.test.ts`:
- `sends notify-send for plan_pending/run_completed/run_failed when visibleClientCount is 0 on desktop session`.
- `skips notifications when visibleClientCount > 0, SSH_CONNECTION is set, DISPLAY/WAYLAND_DISPLAY are absent, or notify-send is missing`.

`apps/web/src/server/server.test.ts` (pins Review Focus #1, #2 & 1:1 OAuth isolation):
- `rejects DNS rebinding Host header with 421 on HTTP and closes TCP on WS upgrade`.
- `rejects /api/auth/session and /ws with missing or mismatched Origin (403) and rejects /api/internal/bootstrap when Origin header is present (403)`.
- `rejects unauthenticated /ws upgrade with 401 and replays/expired bootstrap codes with 401`.
- `exchanges single-use bootstrap code for HttpOnly SameSite=Strict cookie and bridges 1:1 RPC + streaming events over /ws`.
- `closing a WebSocket immediately closes its dedicated daemon connection and isolates connection-scoped oauth_completed events between two concurrent WS clients`.
- `blocks static path traversal (/assets/../../package.json -> 403/404) and serves strict CSP + no-referrer headers`.
- `redacts secrets in RPC error responses and never exposes adminSecret in HTTP responses`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/web/dist/server/security.test.js apps/web/dist/server/state-file.test.js apps/web/dist/server/notifications.test.js apps/web/dist/server/server.test.js`
Expected: FAIL (modules not implemented yet).

- [ ] **Step 3: Implement `security.ts`, `state-file.ts`, `notifications.ts`, `server.ts`, `main.ts`, and `index.ts`**

- Implement each module to satisfy the exact `Interfaces` above.
- In `apps/web/src/server/main.ts`: parse `--port <n>`, `--no-notifications`, `--print-bootstrap` (prints JSON `{ port, url }` on stdout when ready — keeping `adminSecret` strictly in `0600` `web.json`, never printed), handle `SIGINT`/`SIGTERM` cleanly to stop server and remove `web.json`.
- Update root `package.json` `"build"` script to also `chmod +x apps/web/dist/server/main.js`.

- [ ] **Step 4: Run typecheck, tests, and headless dep gate**

Run: `npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add package.json apps/web/src/server
git commit -m "feat(web): implement hardened 127.0.0.1 HTTP/WS bridge, session auth, and notifications"
```

---

### Task 4: `tilde web` CLI Command, Reuse Lifecycle & `--app` Browser Launcher (`apps/cli`)

**Files:**
- Create: `apps/cli/src/web-launcher.ts`, `apps/cli/src/commands/web.ts`, `apps/cli/src/commands/web.test.ts`
- Modify: `package-lock.json`, `apps/cli/package.json`, `apps/cli/tsconfig.json`, `apps/cli/src/args.ts`, `apps/cli/src/args.test.ts`, `apps/cli/src/main.ts`

**Interfaces:**
- Consumes: `RuntimePaths`, `resolveRuntimePaths` (`@tilde/protocol`); `ensureDaemon` (`../autostart.js`); `findExecutable`, `runCommand` (`../system.js`); `readWebState`, `removeWebState`, `createWebBridgeServer` (`@tilde/web`); `isPidAlive` (`@tilde/linux`).
- Produces (`apps/cli/src/args.ts`):
  - `CliCommand` union gains:
    ```ts
    | {
        kind: 'web';
        action: 'open' | 'start' | 'stop' | 'status';
        app: boolean;
        foreground: boolean;
        noOpen: boolean;
        port?: number;
        json: boolean;
      }
    ```
  - `tilde web [start|stop|status] [--app] [--foreground] [--no-open] [--port <0-65535>] [--json] [-h|--help]`. Rejects invalid port, `--foreground` combined with `stop`/`status`, or `--json` outside `status`/`start`/`open`.
- Produces (`apps/cli/src/web-launcher.ts`):
  - `BrowserLaunchResult = { launched: boolean; method: 'app' | 'xdg-open' | 'none'; browser?: string }`
  - `openWebUrl(url: string, options: { app: boolean; env?: NodeJS.ProcessEnv; findExecutableFn?: typeof findExecutable; spawnDetachedFn?: (cmd: string, args: string[]) => void }): Promise<BrowserLaunchResult>` — returns `{ launched: false, method: 'none' }` when headless (`!DISPLAY && !WAYLAND_DISPLAY`) or `SSH_CONNECTION` is set. When `app: true`, searches `['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'brave-browser', 'brave', 'microsoft-edge', 'vivaldi']`, spawning `<bin> --app=<url>` detached; falls back cleanly to `xdg-open <url>`.
- Produces (`apps/cli/src/commands/web.ts`):
  - `resolveWebBridgeEntry(env?: NodeJS.ProcessEnv): string` (honors `TILDE_WEB_ENTRY`, else resolves `@tilde/web/package.json` → `dist/server/main.js`).
  - `runWebCommand(ctx: CliContext, cmd: Extract<CliCommand, { kind: 'web' }>): Promise<number>`:
    - `status`: reads `web.json`, probes `GET /api/auth/status` on `127.0.0.1:<port>`, reports `{ running, pid?, url? }` (NEVER outputs `adminSecret` or bootstrap code). Cleans up stale `web.json` if PID is dead.
    - `stop`: reads `web.json`, calls `POST /api/internal/shutdown` with `Bearer <adminSecret>` (falling back to `SIGTERM` if PID alive), waits for exit, cleans stale `web.json`.
    - `open` / `start`: ensures `tilde-agentd` via `ensureDaemon`, checks existing healthy bridge in `web.json`:
      - If healthy and `--port` was explicitly given and differs from running port → returns `ExitCode.Error` with clear message (`"tilde web is already running on 127.0.0.1:<runningPort>; stop it first to bind port <requested>"`).
      - If healthy and `--foreground` was NOT set → calls `POST /api/internal/bootstrap` to mint a fresh one-time URL.
      - If stale `web.json` (dead PID or unreachable) → unlinks stale `web.json` cleanly.
      - If not running:
        - With `--foreground`: starts `createWebBridgeServer` in-process, prints/opens one-time URL, and waits cleanly until `SIGINT`/`SIGTERM`.
        - Without `--foreground`: spawns detached `tilde-web` process (`stdio: ['ignore', logFd, logFd]` to `0600` `$XDG_DATA_HOME/tilde/web.log`), polls `web.json` + `/api/auth/status` until ready, then mints a fresh one-time URL via `POST /api/internal/bootstrap`.
      - Unless `cmd.noOpen`: calls `openWebUrl(bootstrapUrl, { app: cmd.app })`; always prints the URL when `--no-open`, `--foreground`, or headless/launch-failed (and prints clean status summary when browser launched).

- [ ] **Step 1: Write failing tests**

In `apps/cli/src/args.test.ts`:
- Parse `tilde web`, `tilde web --app`, `tilde web --no-open --port 4321`, `tilde web start --foreground`, `tilde web status --json`, `tilde web stop`, `tilde help web`.
- Reject invalid ports (`--port abc`, `--port 70000`, `--port -1`), `tilde web stop --foreground`, and unknown actions.

In `apps/cli/src/commands/web.test.ts` (pins Review Focus #2 & #5):
- `openWebUrl prefers Chromium-family --app flag, falls back to xdg-open, and returns none over SSH or headless`.
- `tilde web starts bridge, reuses running bridge on second invocation minting a new bootstrap code, and stops cleanly`.
- `tilde web recovers cleanly when web.json points to a dead PID (stale state)`.
- `tilde web rejects conflicting explicit --port when a bridge is already running on another port`.
- `tilde web status and status --json never print adminSecret or any bootstrap token`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/args.test.js apps/cli/dist/commands/web.test.js`
Expected: FAIL (`Unknown command "web"`, modules missing).

- [ ] **Step 3: Implement `args.ts`, `web-launcher.ts`, `commands/web.ts`, and wire `main.ts`**

- Add `"@tilde/web": "*"` to `apps/cli/package.json`, sync `package-lock.json` via `npm install --ignore-scripts --no-audit --no-fund`, and reference `../../apps/web/tsconfig.server.json` in `apps/cli/tsconfig.json`.
- Implement `args.ts`, `web-launcher.ts`, `commands/web.ts`, and dispatch `case 'web': return await runWebCommand(ctx, cmd);` in `apps/cli/src/main.ts`.

- [ ] **Step 4: Run typecheck and full test suite**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add package-lock.json apps/cli/package.json apps/cli/tsconfig.json apps/cli/src
git commit -m "feat(cli): add tilde web lifecycle command, single-instance reuse, and --app launcher"
```

---

### Task 5: Client Transport, Pure State Store, Safe Markdown/Diff Renderer & DE Shortcut Helper (`apps/web`)

**Files:**
- Create: `apps/web/tsconfig.client.json`, `apps/web/tsconfig.test.json`
- Modify: `apps/web/tsconfig.json` (add references to `./tsconfig.client.json` and `./tsconfig.test.json`)
- Create: `apps/web/src/client/dom.ts`
- Create: `apps/web/src/client/transport.ts`
- Create: `apps/web/src/client/state.ts`
- Create: `apps/web/src/client/markdown.ts`
- Create: `apps/web/src/client/shortcuts.ts`
- Create: `apps/web/src/client-tests/fake-dom.ts`
- Create: `apps/web/src/client-tests/state.test.ts`, `apps/web/src/client-tests/markdown.test.ts`, `apps/web/src/client-tests/transport.test.ts`, `apps/web/src/client-tests/shortcuts.test.ts`

**Interfaces:**
- Consumes: **type-only** imports from `@tilde/protocol` (`ConversationMessage`, `ConversationSummary`, `MachineProfile`, `PlanCheckPayload`, `ProviderAuthStatus`, `TaskSummary`, `TildeConfig`, `TildeEvent`, `TildeRpcMethod`, `TildeRpcMethods`, `ActivityItem`, `ElevationMode`).
- Produces (`apps/web/src/client/transport.ts`):
  - `TransportStatus = 'connecting' | 'connected' | 'reconnecting' | 'auth_required' | 'disconnected'`
  - `TildeTransport`:
    ```ts
    export interface TildeTransport {
      call<M extends TildeRpcMethod>(
        method: M,
        params: TildeRpcMethods[M]['params'],
      ): Promise<TildeRpcMethods[M]['result']>;
      onEvent(listener: (event: TildeEvent) => void): () => void;
      onStatus(listener: (status: TransportStatus, detail?: string) => void): () => void;
      setVisible(visible: boolean): void;
      connect(): Promise<void>;
      close(): void;
    }
    ```
  - `extractBootstrapCode(hash: string): string | undefined` — parses `#code=<value>`.
  - `createWebSocketTransport(deps?: { location?: Location; history?: History; fetchFn?: typeof fetch; WebSocketCtor?: typeof WebSocket }): TildeTransport` — extracts `#code` from `location.hash`, immediately strips hash via `history.replaceState(null, '', location.pathname || '/')`, `POST`s `{ code }` to `/api/auth/session` when code is present (or checks `/api/auth/status`), sets `'auth_required'` on `401`, opens `/ws`, correlates JSON-RPC ids, emits `TildeEvent` notifications, sends `bridge.visibility`, and reconnects with bounded backoff when closed unexpectedly (checking `/api/auth/status` on reconnect to distinguish daemon restart vs expired session).
- Produces (`apps/web/src/client/state.ts`):
  - `ThemePreference = 'system' | 'dark' | 'light'`
  - `WebAppState` & `WebAction` discriminated union + pure `reduceState(state: WebAppState, action: WebAction): WebAppState` + `createAppStore(initial?: Partial<WebAppState>)` (`getState`, `dispatch`, `subscribe`).
  - Handles full snapshot hydration, streaming `text_delta`, `activity_started`/`activity_output`/`activity_completed`, `plan_pending`/`plan_updated`, `run_started`/`run_completed`/`run_failed`/`run_cancelled`, `conversation_updated`, `oauth_completed`/`oauth_failed`, rail open/closed (compact-first default `railOpen: false`), settings drawer open/closed, onboarding visibility (auto-shown when `!config.defaultProvider`), and active theme preference.
- Produces (`apps/web/src/client/markdown.ts`):
  - `renderMarkdown(doc: Document, source: string): DocumentFragment` — pure DOM-node builder supporting headings, paragraphs, unordered/ordered lists, blockquotes, fenced code blocks (with language label), inline `code`, `**bold**`, `*italic*`, and `[label](url)` restricted strictly to `https:` and `http:` schemes (any `javascript:`, `data:`, or `file:` URL renders as plain text). Zero `innerHTML`.
  - `renderUnifiedDiff(doc: Document, oldText: string, newText: string): HTMLElement` — line-oriented diff block with `-` (accent/removed) and `+` (sage/added) lines built strictly via `textContent`.
- Produces (`apps/web/src/client/shortcuts.ts`):
  - `ShortcutGuide = { desktopLabel: string; snippet: string; instructions: string }`
  - `buildShortcutGuide(profile: MachineProfile | undefined, command?: string): ShortcutGuide` — tailored snippets for Hyprland (`bind = SUPER, A, exec, tilde web --app`), Sway (`bindsym $mod+a exec tilde web --app`), GNOME (Custom Shortcut command `tilde web --app`), KDE Plasma (Custom Shortcut command `tilde web --app`), and generic Linux fallback.

- [ ] **Step 1: Add client/test TS configs, create `apps/web/src/client-tests/fake-dom.ts`, and write failing tests**

- Create `apps/web/tsconfig.client.json` (`extends: "../../tsconfig.base.json"`, `rootDir: "src/client"`, `outDir: "dist/client"`, `lib: ["ES2024", "DOM", "DOM.Iterable"]`, `types: []`, `references: [{ "path": "../../packages/protocol" }]`, `include: ["src/client/**/*.ts"]`).
- Create `apps/web/tsconfig.test.json` (`extends: "../../tsconfig.base.json"`, `rootDir: "src/client-tests"`, `outDir: "dist/client-tests"`, `lib: ["ES2024", "DOM", "DOM.Iterable"]`, `types: ["node"]`, `references: [{ "path": "./tsconfig.client.json" }, { "path": "../../packages/protocol" }]`, `include: ["src/client-tests/**/*.ts"]`).
- Add `./tsconfig.client.json` and `./tsconfig.test.json` to `apps/web/tsconfig.json` `references`.

`fake-dom.ts`: minimal pure-TS fake `Document` / `Element` / `TextNode` / `DocumentFragment` supporting `createElement`, `createTextNode`, `createDocumentFragment`, `appendChild`, `setAttribute`, `getAttribute`, `textContent`, `classList`, `dataset`, `addEventListener`, `dispatchEvent`, and **throwing an error if any code tries to set `innerHTML`** (structural XSS guard across all client tests!).

`apps/web/src/client-tests/markdown.test.ts` (pins Review Focus #3):
- `renders headings, lists, blockquotes, inline formatting, fenced code blocks, and https links using safe DOM nodes`.
- `neutralizes <script>, <img onerror=...>, javascript: links, and data: links as plain text without touching innerHTML`.
- `renderUnifiedDiff marks removed and added lines safely with textContent`.

`apps/web/src/client-tests/state.test.ts`:
- `reduces streaming text deltas, activity output chunks, plan_pending/plan_updated, and conversation_updated without mutating previous state`.
- `opens onboarding automatically when config.defaultProvider is unset and closes once configured`.
- `routes events for background conversations to task badges without corrupting the active conversation transcript`.

`apps/web/src/client-tests/transport.test.ts`:
- `extracts #code fragment, immediately clears URL hash via replaceState, exchanges cookie via POST /api/auth/session, and connects WebSocket`.
- `enters auth_required status when session exchange returns 401 or /api/auth/status reports unauthenticated`.
- `correlates concurrent RPC calls, dispatches TildeEvent notifications, and sends bridge.visibility`.

`apps/web/src/client-tests/shortcuts.test.ts`:
- `produces tailored Hyprland, Sway, GNOME, KDE, and fallback shortcut guides pointing to tilde web --app`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/web/dist/client-tests/*.test.js`
Expected: FAIL (client modules missing).

- [ ] **Step 3: Implement `dom.ts`, `transport.ts`, `state.ts`, `markdown.ts`, `shortcuts.ts`**

Ensure `apps/web/src/client/*.ts` uses ONLY relative `.js` imports and type-only `@tilde/protocol` imports so `tsconfig.client.json` compiles with `"types": []` cleanly.

- [ ] **Step 4: Run typecheck, tests, and headless dep gate**

Run: `npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/tsconfig.json apps/web/tsconfig.client.json apps/web/tsconfig.test.json apps/web/src/client apps/web/src/client-tests
git commit -m "feat(web): add client transport, state store, safe DOM markdown/diff renderer, and shortcut guides"
```

---

### Task 6: Warm Paper & Ink Stylesheet, Workspace Views & Plan Check / Activity UI (`apps/web`)

**Files:**
- Create: `apps/web/public/index.html`, `apps/web/public/tilde.svg`, `apps/web/public/styles.css`
- Create: `apps/web/src/client/views/rail.ts`
- Create: `apps/web/src/client/views/plan-card.ts`
- Create: `apps/web/src/client/views/conversation.ts`
- Create: `apps/web/src/client-tests/workspace.test.ts`

**Interfaces:**
- Consumes: `WebAppState` (`../state.js`), `renderMarkdown`, `renderUnifiedDiff` (`../markdown.js`), `el`, `clear` (`../dom.js`), type-only `@tilde/protocol`.
- Produces:
  - `apps/web/public/index.html`, `tilde.svg`, `styles.css` — implements exact Dark Espresso (`#191715`, `#211e1b`, `#efe9e1`, `#a89f96`, `#df8c66`, `#9fd19f`) and Light Paper (`#f8f5ef`, `#ffffff`, `#221f1c`, `#6e655c`, `#c2643a`, `#3a6b48`) palettes, `@media (prefers-color-scheme: light)` + `[data-theme="dark"|"light"]`, `@media (prefers-reduced-motion: reduce)`, compact-first single-column workspace expanding cleanly when `.rail-open` is toggled, quiet left-bordered activity disclosures, terracotta Plan Check cards, and responsive narrow `--app` window styling (`480px+`).
  - `renderRail(doc: Document, state: WebAppState, callbacks: { onSelectConversation(id: string): void; onNewConversation(): void; onClose(): void }): HTMLElement` — groups active/paused tasks (`running`, `awaiting_plan`, `awaiting_elevation`) above recent conversations, with sage/terracotta indicators and "New conversation" button.
  - `resolveWebElevationMode(plan: PlanCheckPayload, profile: MachineProfile | undefined): ElevationMode | undefined` — returns `undefined` when `!plan.requiresRoot`; `'pkexec'` when `profile?.session.sessionType !== 'headless'`; `'none'` when headless.
  - `renderPlanCard(doc: Document, plan: PlanCheckPayload, options: { profile?: MachineProfile; expanded: boolean; onToggleInspect(): void; onProceed(): void; onSkip(): void; onCopyAttach(cmd: string): void }): HTMLElement` — terracotta card showing summary, optional warning, `requires root` badge, Inspect view (exact shell commands, `write_file` content, `edit_file` unified diff), and status-specific actions:
    - `pending` → `Proceed`, `Inspect`, `Skip`.
    - `awaiting_elevation` + `elevationMode === 'tty_sudo'` → status `"Waiting for sudo in a terminal"` + copyable `tilde attach <conversationId>` button (no competing `Proceed` button).
    - `awaiting_elevation` + `elevationMode === 'pkexec'` → status `"Waiting for desktop authentication (pkexec)…"` + `Inspect`.
    - `awaiting_elevation` + `elevationMode === 'none'` → status `"Paused awaiting elevation"` + copyable `tilde attach <conversationId>` (plus `Proceed` if on a graphical desktop session, and `Skip`).
    - `running` / `completed` / `failed` / `skipped` / `interrupted` → calm terminal status + output tail disclosure if present.
  - `renderConversationView(doc: Document, state: WebAppState, callbacks: ConversationCallbacks): HTMLElement` — renders message stream, quiet collapsible activity disclosures (expandable to full output + exit code), inline Plan Check cards, streaming assistant response, and bottom composer (auto-growing textarea, Enter submit / Shift+Enter newline, inline model switcher dropdown, Cancel button while running).

- [ ] **Step 1: Write failing tests in `apps/web/src/client-tests/workspace.test.ts` (pins Review Focus #4)**

- `resolveWebElevationMode returns pkexec on wayland/x11, none on headless, and undefined for non-root plans`.
- `renderPlanCard dispatches Proceed/Skip/Inspect on pending plans and renders edit_file unified diff when inspected`.
- `renderPlanCard for awaiting_elevation with tty_sudo renders terminal sudo notice + tilde attach <id> copy action and no Proceed button`.
- `renderPlanCard for awaiting_elevation with pkexec renders desktop authentication status`.
- `renderRail groups running and awaiting_plan tasks above idle recent conversations and selects on click`.
- `renderConversationView toggles quiet activity disclosures to show command output and exit code without innerHTML`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/web/dist/client-tests/workspace.test.js`
Expected: FAIL (view modules missing).

- [ ] **Step 3: Implement `public/{index.html,tilde.svg,styles.css}` and `src/client/views/{rail,plan-card,conversation}.ts`**

Verify all hex palette tokens in `styles.css` match the spec verbatim and zero `innerHTML` calls exist anywhere in `src/client/`.

- [ ] **Step 4: Run typecheck, tests, and headless dep gate**

Run: `npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/public apps/web/src/client/views apps/web/src/client-tests/workspace.test.ts
git commit -m "feat(web): implement Warm Paper & Ink styles, History/Tasks rail, conversation, and Plan Check UI"
```

---

### Task 7: 2-Step Onboarding Wizard, Settings / Living Memory Editor, App Shell & Full E2E Test (`apps/web`)

**Files:**
- Create: `apps/web/src/client/views/onboarding.ts`
- Create: `apps/web/src/client/views/settings.ts`
- Create: `apps/web/src/client/main.ts`
- Create: `apps/web/src/client-tests/onboarding-settings.test.ts`
- Create: `apps/web/src/server/e2e.test.ts`

**Interfaces:**
- Consumes: `TildeTransport`, `createWebSocketTransport` (`../transport.js`), `createAppStore`, `WebAppState` (`../state.js`), `buildShortcutGuide` (`../shortcuts.js`), `renderRail`, `renderConversationView`, `resolveWebElevationMode` (`./*.js`).
- Produces (`apps/web/src/client/views/onboarding.ts`):
  - `renderOnboarding(doc: Document, state: WebAppState, callbacks: OnboardingCallbacks): HTMLElement` — 2-step flow matching `tilde setup`:
    - **Step 1 (Provider & Model):**
      - Auto-detected `~/.pi/agent/auth.json` banner with one-click **Continue with detected Pi auth** when `piAuth.found && piAuth.providers.length > 0`.
      - Provider selector tabs/cards: **OAuth / Subscription** (starts `auth.startOAuth`, displays clickable `authUrl` opening in new tab + optional `deviceCode` + manual code input when `acceptsManualCode` + Cancel calling `auth.cancelOAuth` + reacts live to `oauth_completed`/`oauth_failed`), **API Key** (`type="password"` input cleared immediately after `auth.setApiKey`), and **Local Endpoint** (one-click `auth.probeLocal` + manual base URL probe + keyless `customProviders` save).
      - Default model picker + `config.update({ defaultProvider, defaultModel })` → advances to Step 2.
    - **Step 2 (Machine Profile & Desktop Shortcut):**
      - Displays detected distro, kernel, desktop session, package managers, CPU/RAM/GPU summary, and `systemd --user` status (`active` vs inactive with copyable `systemctl --user enable --now tilde-agentd.service` / `./scripts/install.sh` hint — read-only, zero new daemon RPCs).
      - Displays copyable DE/WM shortcut snippet from `buildShortcutGuide(state.profile, 'tilde web --app')`.
      - **Finish** button dismisses onboarding straight into the focused composer.
- Produces (`apps/web/src/client/views/settings.ts`):
  - `renderSettingsDrawer(doc: Document, state: WebAppState, callbacks: SettingsCallbacks): HTMLElement`:
    - **Living Memory (`memory.md`):** textarea bound to `memory.get`, dirty indicator, Save (`memory.set`) and Reload buttons.
    - **Machine Profile:** summary + Refresh (`profile.refresh`) button.
    - **Model & Provider:** current default provider/model selector + **Re-run setup** button.
    - **Appearance & Notifications:** Theme selector (`System`, `Dark Espresso`, `Light Paper`) persisted to `localStorage`; Browser Notification permission status + Enable button; copyable DE shortcut snippet.
- Produces (`apps/web/src/client/main.ts`):
  - `mountTildeWebApp(deps?: { doc?: Document; win?: Window; transport?: TildeTransport }): { destroy(): void }` — mounts top bar (`~` italic serif mark, current model badge, quiet sage running-tasks pill, theme quick-toggle, Settings button, Rail toggle), wires keyboard shortcuts (`Ctrl+B` rail, `Ctrl+N` new conversation, `Esc` close settings/rail), syncs `document.visibilitychange` → `transport.setVisible(!doc.hidden)`, fires browser `Notification` when `doc.hidden && Notification.permission === 'granted'` on `plan_pending`/`run_completed`/`run_failed`, renders calm `"Session expired — run tilde web to reopen"` recovery view when `status === 'auth_required'`, and auto-mounts when loaded in a real browser (`typeof document !== 'undefined'`).

- [ ] **Step 1: Write failing tests**

`apps/web/src/client-tests/onboarding-settings.test.ts`:
- `Onboarding Step 1 renders detected Pi auth continue action, OAuth start/manual-code/cancel controls, API key submit, and local probe flow`.
- `Onboarding Step 2 displays machine profile, systemd --user inactive copyable hint, and DE shortcut snippet for tilde web --app`.
- `Settings drawer edits and saves living memory via memory.set, triggers profile.refresh, and switches Dark/Light/System theme`.
- `Main app shell renders session-expired recovery message on auth_required status and toggles rail on Ctrl+B`.

`apps/web/src/server/e2e.test.ts` (pins Review Focus #1, #2, #3 end-to-end against real `createDaemonServer` + `createWebBridgeServer` + Node native `fetch` & `WebSocket`):
- `serves index.html, styles.css, tilde.svg, and compiled /assets/main.js with strict CSP and no-referrer headers`.
- `executes full bootstrap -> HttpOnly cookie -> authenticated /ws -> conversations.create -> profile.get -> memory.set/get -> plan_pending -> plans.decide(pkexec) flow`.
- `confirms dist/client/*.js contains zero node:* imports and zero innerHTML assignments`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/web/dist/client-tests/onboarding-settings.test.js apps/web/dist/server/e2e.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement `onboarding.ts`, `settings.ts`, and `main.ts`**

Keep `main.ts` cleanly decomposed, calling `mountTildeWebApp()` guarded by `if (typeof document !== 'undefined' && document.getElementById('app'))` so importing `main.ts` in Node tests never auto-mounts.

- [ ] **Step 4: Run typecheck, tests, and headless dep gate**

Run: `npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/client/views/onboarding.ts apps/web/src/client/views/settings.ts apps/web/src/client/main.ts apps/web/src/client-tests/onboarding-settings.test.ts apps/web/src/server/e2e.test.ts
git commit -m "feat(web): add 2-step onboarding, living memory settings drawer, app shell, and E2E bridge tests"
```

---

### Task 8: Unified Pure-TS Packaging, `.desktop` Entry, CI Smoke Tests & Docs (`packaging/`, `scripts/`, `.github/workflows/ci.yml`, `README.md`)

**Files:**
- Create: `packaging/desktop/tilde.desktop`
- Modify: `scripts/install.sh`, `scripts/install.test.mjs`
- Modify: `.github/workflows/ci.yml`, `README.md`

**Interfaces:**
- Consumes: `apps/web/dist`, `apps/web/public/tilde.svg`, `apps/cli/dist/main.js`, `apps/daemon/dist/main.js`, `packaging/systemd/tilde-agentd.service`.
- Produces (`packaging/desktop/tilde.desktop`):
  - Standard freedesktop `.desktop` template with `Name=Tilde`, `Comment=Local Linux personal assistant`, `Exec=@TILDE_BIN@ web --app`, `Icon=tilde`, `Terminal=false`, `Type=Application`, `Categories=Utility;System;`, `StartupWMClass=tilde`.
- Produces (`scripts/install.sh`):
  - Always copies `packages/protocol`, `packages/linux`, `packages/core`, `apps/daemon`, `apps/cli`, and `apps/web` (copying `package.json`, `dist`, and `public` when present) into `$LIB_NEW`, installs runtime deps with `npm ci --omit=dev --ignore-scripts`, and writes `$BIN/tilde` and `$BIN/tilde-agentd`. Zero compilers or GUI libraries in every mode.
  - `--headless` (default): skips `.desktop` and icon installation.
  - `--desktop`: performs the exact same pure-TS install, installs rendered `$PREFIX/share/applications/tilde.desktop` (`0644`) and `$PREFIX/share/icons/hicolor/scalable/apps/tilde.svg` (`0644`), and prints the detected DE/WM shortcut hint for `tilde web --app` (Hyprland, Sway, GNOME, KDE, or generic).
  - `--print-desktop`: prints the rendered `tilde.desktop` for `--prefix` and exits `0` (mirroring `--print-unit`).
  - Retains the invariant tested by `install.test.mjs`: zero references to `gcc`, `g++`, `cmake`, `cargo`, `rustc`, `webkit`, or `gtk`.

- [ ] **Step 1: Write failing tests in `scripts/install.test.mjs` (pins Review Focus #5)**

- Update existing `--desktop` test: remove the M2 placeholder check (`exits 2 with Milestone 3 notice`); add:
  - `--print-desktop renders tilde.desktop with Exec=/opt/t/bin/tilde web --app and Icon=tilde`.
  - `--help documents --desktop, --headless, --print-desktop, --print-unit, --prefix, --no-systemd`.
  - `install.sh --desktop installs tilde.desktop and tilde.svg into a temp prefix (or verifies rendered template + icon source)` and keeps the `no native toolchain or GUI library references` assertion passing.

- [ ] **Step 2: Run installer test to verify it fails**

Run: `node --test scripts/install.test.mjs`
Expected: FAIL (`--print-desktop` unknown, `--desktop` still exits 2).

- [ ] **Step 3: Implement `packaging/desktop/tilde.desktop`, update `scripts/install.sh`, `.github/workflows/ci.yml`, and `README.md`**

- Create `packaging/desktop/tilde.desktop`.
- Update `scripts/install.sh` to include `apps/web` (both `dist` and `public`) in the workspace copy loop, implement `--desktop` and `--print-desktop`, and print the DE shortcut snippet when `--desktop` is used.
- Update `.github/workflows/ci.yml` `headless-install` job (inside `node:22-bookworm-slim` where `! command -v gcc && ! command -v cc && ! command -v cmake && ! command -v cargo` is already asserted):
  - After existing headless smoke tests, also verify `./scripts/install.sh --desktop --prefix "$HOME/.local" --no-systemd`, assert `$HOME/.local/share/applications/tilde.desktop` and `$HOME/.local/share/icons/hicolor/scalable/apps/tilde.svg` exist, run `tilde web --no-open`, `tilde web status --json` (assert `running === true` and zero secret keys present), and `tilde web stop`.
- Update `README.md` with clear, concise Milestone 3 v0.2 documentation: pure-TS `tilde web` (`--app`, `--no-open`, `--foreground`, `--port`, `status`, `stop`), hardened `127.0.0.1` security summary, `./scripts/install.sh --desktop` vs `--headless`, and DE shortcut snippets.

- [ ] **Step 4: Run full verification suite**

Run: `npm ci --ignore-scripts && npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS (0 failures, 0 dependency gate violations).

- [ ] **Step 5: Commit**

```bash
git add packaging/desktop/tilde.desktop scripts/install.sh scripts/install.test.mjs .github/workflows/ci.yml README.md
git commit -m "feat(packaging): add compiler-free install --desktop, .desktop launcher, CI web smoke test, and docs"
```
