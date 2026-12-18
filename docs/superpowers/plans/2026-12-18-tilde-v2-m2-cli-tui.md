# Tilde v2 — Milestone 2: CLI, Interactive TUI & Headless Install Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the server-complete Tilde v2 release: a pure-TypeScript `tilde` CLI + `@earendil-works/pi-tui` TUI that auto-starts `tilde-agentd`, hosts interactive TTY `sudo` handoff for root Plan Checks, drives OAuth/API-key/local-model setup, and installs headlessly with only Node + npm.

**Architecture:** A new `apps/cli` workspace talks NDJSON JSON-RPC 2.0 to the existing daemon through one typed `DaemonClient`. Non-interactive commands are thin functions over that client; the TUI is a `TuiMainScreen` app whose rendering is driven by a pure event reducer, so components are render-tested without a terminal. Milestone 1 packages change only where M2 exposes gaps: OAuth RPC helpers and connection-scoped events in `apps/daemon`, a persistent single-instance lock plus socket self-heal for unattended servers, and skipping a TTY elevation that never started in `packages/core`.

**Tech Stack:** Node.js `>=22.19.0` (`node:test`, `node:util` `parseArgs`, `node:readline`), TypeScript `7.1.2` (`tsc -b`, `"types": ["node"]`), `@earendil-works/pi-tui@^1.10.0` (alongside the existing Pi `^1.10.0` stack), POSIX `sh`, util-linux `setsid`, `sudo`, optional `systemd --user`.

**Spec:** [docs/superpowers/specs/2026-12-18-tilde-v2-design.md](../specs/2026-12-18-tilde-v2-design.md) — §5.1, §6.1 (TTY `sudo`), §6.3 (lifecycle), §6.5 (CLI/TUI), §6.6 (setup), §6.7 (headless install), §7 item 2.

## Global Constraints

- **Runtime:** Node.js `>=22.19.0` (repo `engines`, also required by `@earendil-works/pi-tui`), pure TypeScript/ESM, **zero custom C++ Node addons**.
- **Headless install:** "Requires only `node >= 22` and `npm`" — "Zero GUI libraries, zero Rust, zero C++ compiler, zero CMake." Installs `tilde` and `tilde-agentd` launchers to `~/.local/bin` (or `--prefix`).
- **Build conventions:** each workspace `tsconfig.json` extends `../../tsconfig.base.json` with `"types": ["node"]`; typecheck is `tsc -b --emitDeclarationOnly`; tests are colocated `src/*.test.ts` compiled to `dist/*.test.js` and picked up by `scripts/run-tests.mjs`.
- **Socket & files:** `$XDG_RUNTIME_DIR/tilde/agentd.sock` (fallback `/tmp/tilde-<uid>/agentd.sock`), `0700` dirs, `0600` socket and private files; always resolve with `resolveRuntimePaths()` from `@tilde/protocol`, never hand-build paths.
- **Elevation:** passwords "never touch Tilde, IPC, or daemon memory"; `sudo` runs on the client's own TTY; the approved frozen script runs under `setsid` writing `handoff.logPath` / `handoff.exitPath`, then the client calls `plans.notifyElevationStarted`.
- **systemd:** `systemd --user` is "provided as a convenience … never required"; every path must work without it.
- **Feel:** Warm Paper & Ink — calm, never a noisy console. Dark Espresso: ink `#efe9e1`, muted `#a89f96`, accent `#df8c66`, sage `#9fd19f`, surface `#211e1b`, canvas `#191715`. Light Paper: ink `#221f1c`, muted `#6e655c`, accent `#c2643a`, sage `#3a6b48`, surface `#ffffff`, canvas `#f8f5ef`. The TUI colors foreground only (never paints the terminal background) and honors `NO_COLOR`.
- **Anti-goals:** no per-command approval prompts for routine work; no global lock blocking quick questions; leaving the TUI never cancels background tasks.
- **License/privacy:** MIT, no telemetry, no network calls except those the user's configured provider/OAuth flow makes.

## Review Focus

1. **Concurrent auto-start / stale state:** two `tilde` commands started at the same moment with no daemon running (or after a crash left a stale socket and lock) must end with exactly one `tilde-agentd`, both clients connected, and no second engine opening `state.sqlite`. *(Pinned in Task 2 lock tests and Task 5 concurrent `ensureDaemon` test.)*
2. **SSH drop / logout mid-task:** the `setsid` root script must finish and its exit receipt be recorded after the client is killed; and when logind removes `/run/user/<uid>` on logout the still-running daemon must recreate its socket instead of letting the next login spawn a second daemon. *(Pinned in Task 7 client-killed test and Task 2 socket self-heal test.)*
3. **Narrow terminals and wide characters:** `@earendil-works/pi-tui` throws if a rendered line exceeds the width; every Tilde component must render at widths 20 and 200 with CJK/emoji titles, long paths, and multi-line command output without exceeding the width. *(Pinned in Task 9 width-property test.)*
4. **`sudo` declined, wrong password, or Ctrl+C at the password prompt:** the TUI must restore cleanly, the plan must stay `awaiting_elevation` with Retry / Leave paused / Skip available, and Skip must work although the daemon is still watching for the receipt. *(Pinned in Task 3, Task 7, and Task 10 tests.)*
5. **Two clients attached to one root plan:** only the client whose `plans.decide` call returned the handoff runs `sudo`; every other client shows "Waiting for sudo in another terminal" and never prompts. *(Pinned in Task 10 test.)*

## Out of Scope for This Plan

- **Desktop-only pieces of §6.6 step 2 and §6.3** (DE/WM shortcut snippet, `pkexec` from a GUI, `tilde-desktop` auto-start) — Milestone 3.
- **§6.1 "helpers that refuse root" (`paru`/`yay`) on TTY** — running a helper *as the user* with its own interactive `sudo` prompt needs a new `PlanStep` flavor in `@tilde/protocol` and broker support; this plan does not add it. Until then the model decomposes such work (unprivileged `makepkg` + root `pacman -U`), which the existing root handoff already runs.

---

## File Map

```text
package.json                                  # + @earendil-works/pi-tui, build chmod for apps/cli
tsconfig.json                                 # + apps/cli reference
packages/protocol/src/types.ts                # + ConnectionEvent, TildeEvent, OAuth start result
packages/protocol/src/rpc-methods.ts          # NEW: typed RPC method map (params/result)
packages/protocol/src/index.ts
packages/core/src/auth.ts                     # buffered manual code, acceptsManualCode
packages/core/src/engine.ts                   # skip an un-started tty_sudo handoff
apps/daemon/package.json                      # export ./package.json
apps/daemon/src/rpc.ts                        # auth.submitOAuthCode, auth.cancelOAuth, OAuth events, per-connection context
apps/daemon/src/lock.ts                       # NEW: persistent single-instance lock in dataDir
apps/daemon/src/server.ts                     # socket self-heal watchdog
apps/daemon/src/main.ts                       # acquire/release lock
apps/cli/
  package.json, tsconfig.json
  src/main.ts                                 # entry: parse → dispatch → exit code
  src/args.ts                                 # parseCli(), UsageError, help text
  src/context.ts                              # CliContext, ExitCode, openTty()
  src/client.ts                               # DaemonClient over the Unix socket
  src/format.ts                               # palettes, Style, plain-text renderers
  src/system.ts                               # findExecutable, runCommand, systemd --user probes
  src/autostart.ts                            # ensureDaemon, stopDaemon, daemon entry resolution
  src/handoff.ts                              # client-hosted TTY sudo handoff
  src/prompts.ts                              # readline prompts (select/confirm/input/secret)
  src/plan-prompt.ts                          # line-mode Plan Check for `tilde ask`
  src/commands/{daemon,tasks,logs,cancel,memory,doctor,ask,setup}.ts
  src/tui/theme.ts                            # pi-tui themes from palettes
  src/tui/state.ts                            # pure ConversationState reducer
  src/tui/activity-view.ts, plan-check-view.ts, task-bar.ts, conversation-view.ts, switcher.ts
  src/tui/app.ts                              # TildeTuiApp controller, runTui()
  src/**/*.test.ts, src/test-helpers.ts       # FakeDaemonClient, FakeTerminal, temp paths
packaging/systemd/tilde-agentd.service        # NEW: optional user unit template
scripts/install.sh                            # NEW: portable headless installer
scripts/check-headless-deps.mjs (+ .test.mjs) # NEW: zero GUI/C++ dependency gate
scripts/install.test.mjs                      # NEW: installer arg/unit-render tests
.github/workflows/ci.yml                      # + dep gate, --ignore-scripts, headless-install container job
README.md, docs/site/index.html               # v2 headless install & CLI reference
```

---

### Task 1: Typed RPC Map & Interactive OAuth IPC (`packages/protocol`, `packages/core`, `apps/daemon`)

**Files:**
- Create: `packages/protocol/src/rpc-methods.ts`
- Modify: `packages/protocol/src/types.ts`, `packages/protocol/src/index.ts`, `packages/core/src/auth.ts`, `apps/daemon/src/rpc.ts`, `apps/daemon/package.json`
- Test: `packages/core/src/auth.test.ts`, `apps/daemon/src/server.test.ts`

**Interfaces:**
- Consumes: existing `AuthManager.startOAuthLogin/submitOAuthCode/cancelOAuthLogin`, `createRpcDispatcher`.
- Produces (`@tilde/protocol`):
  - `ConnectionEvent = { type: 'oauth_completed'; sessionId: string; providerId: string; timestamp: string } | { type: 'oauth_failed'; sessionId: string; providerId: string; error: string; timestamp: string }`
  - `TildeEvent = DaemonEvent | ConnectionEvent` (both delivered as JSON-RPC notification `method: 'event'`).
  - `OAuthStartResult = { sessionId: string; authUrl?: string; deviceCode?: string; instructions: string; acceptsManualCode: boolean }`
  - `TildeRpcMethods` — one entry per daemon method, `{ params: P; result: R }`, covering every method in `rpc.ts` (e.g. `'health': { params: undefined; result: { ok: true; pid: number; version: string } }`, `'conversations.get': { params: { conversationId: string }; result: { summary: ConversationSummary; messages: ConversationMessage[]; pendingPlans: PlanCheckPayload[] } }`, `'auth.startOAuth': { params: { providerId: string }; result: OAuthStartResult }`, `'auth.submitOAuthCode': { params: { sessionId: string; code: string }; result: { accepted: boolean } }`, `'auth.cancelOAuth': { params: { sessionId: string }; result: { cancelled: boolean } }`, `'events.subscribe': { params: { conversationId?: string } | undefined; result: { ok: true; subscribed: true } }`). `PiAuthDetection` moves its shape into protocol as `PiAuthStatus` (`{ found: boolean; path: string; providers: string[]; error?: string }`) and `core` re-exports it under the old name.
- Produces (`@tilde/core`): `OAuthLoginSession` gains `acceptsManualCode: boolean`; `submitOAuthCode(sessionId, code): boolean` returns `true` whenever the session is active, delivering now or buffering for the next `manual_code` prompt.
- Produces (`apps/daemon`): RPC `auth.submitOAuthCode`, `auth.cancelOAuth`; `package.json` `exports` adds `"./package.json": "./package.json"`.

- [ ] **Step 1: Write failing tests**

In `auth.test.ts`:
- `submitOAuthCode buffers a code sent before the manual_code prompt exists` — provider `login` does `notify({ type: 'auth_url', ... })`, then `await new Promise(r => setTimeout(r, 30))`, then `prompt({ type: 'manual_code' })`; calling `submitOAuthCode(id, 'early-1')` right after `startOAuthLogin` resolves returns `true` and the saved credential's `access` is `'access-early-1'`.
- `startOAuthLogin reports acceptsManualCode` — `true` for a provider that prompts `manual_code` synchronously after `auth_url`; `false` for a device-code-only provider.

In `server.test.ts` (fake `AuthManager` object with spies, as the existing `auth.startOAuth` test does):
- `auth.submitOAuthCode` → `{ accepted: true }`, delegating `(sessionId, code)`; an unknown session → `{ accepted: false }`; a code string never appears in any error message (send `code: 'sekret-code-123'` to a throwing fake; assert the error text contains `[REDACTED]`).
- `auth.cancelOAuth` → `{ cancelled: true }` and calls `cancelOAuthLogin(sessionId)`.
- `OAuth completion is delivered only to the starting connection` — two clients; client A calls `auth.startOAuth` against a fake whose `completion` resolves after 20 ms; A receives `{ method: 'event', params: { type: 'oauth_completed', sessionId, providerId } }`; B (subscribed to `events.subscribe`) receives nothing. A rejecting `completion` yields `oauth_failed` with the redacted error message.
- `closing the starting connection cancels its pending OAuth session` — A starts OAuth whose completion never settles, then destroys its socket; within 200 ms the fake's `cancelOAuthLogin` was called with that `sessionId`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/core/dist/auth.test.js apps/daemon/dist/server.test.js`
Expected: FAIL (`acceptsManualCode` undefined; `Method not found: auth.submitOAuthCode`).

- [ ] **Step 3: Implement**

- `auth.ts`: add `pendingCode?: string` to `ActiveOAuthSession`; `manual_code` prompt consumes a buffered code immediately; after `readyPromise`, `await new Promise(r => setImmediate(r))` then set `acceptsManualCode = sessionState.submitCode !== undefined || sessionState.pendingCode !== undefined`. Keep the existing auto-answers for `select` (first option) and `text` (`''`) unchanged.
- `rpc.ts`: change `RpcMethodHandler` to `(params, sensitiveInputs, conn: ConnectionContext) => Promise<unknown>` where `ConnectionContext = { sendEvent(event: ConnectionEvent): void; oauthSessions: Set<string> }`, created once per `attachConnection`. `auth.startOAuth` adds the session to `conn.oauthSessions` and attaches `completion.then/catch` that removes it and calls `conn.sendEvent(...)` (error text passed through `redactSecrets`). `dispose()` calls `deps.auth.cancelOAuthLogin(id)` for every remaining id. `auth.submitOAuthCode` pushes `code` to `sensitiveInputs` before delegating.
- `types.ts`/`rpc-methods.ts`/`index.ts`: add the types above; export `TildeRpcMethods`, `TildeRpcMethod = keyof TildeRpcMethods`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS (all M1 tests plus the new ones).

- [ ] **Step 5: Commit**

`git commit -m "feat(daemon): add interactive OAuth code/cancel RPC with connection-scoped completion events"`

---

### Task 2: Persistent Single-Instance Lock & Socket Self-Heal (`apps/daemon`)

**Files:**
- Create: `apps/daemon/src/lock.ts`
- Modify: `apps/daemon/src/server.ts`, `apps/daemon/src/main.ts`, `apps/daemon/src/index.ts`
- Test: `apps/daemon/src/lock.test.ts`, `apps/daemon/src/server.test.ts`

**Interfaces:**
- Consumes: `RuntimePaths`, `ensurePrivateDir` (`@tilde/protocol`); `isPidAlive` (`@tilde/linux`); `DaemonAlreadyRunningError`.
- Produces:
  - `DaemonLock = { lockPath: string; release(): Promise<void> }`
  - `acquireDaemonLock(paths: RuntimePaths, options?: { pid?: number }): Promise<DaemonLock>` — lock file `path.join(paths.dataDir, 'agentd.lock')`, mode `0600`, content `{"pid":<pid>,"starttime":"<field 22 of /proc/<pid>/stat>"}`. Throws `DaemonAlreadyRunningError` when the recorded process is alive **and** its current starttime matches; otherwise treats the lock as stale, unlinks it, and retries once. `release()` unlinks only if the file still holds this pid.
  - `CreateDaemonServerOptions.watchdogIntervalMs?: number` (default `2000`; `0` disables).

- [ ] **Step 1: Write failing tests**

`lock.test.ts`:
- `acquires a 0600 lock in dataDir and releases it` — `stat(lockPath).mode & 0o777 === 0o600`; file gone after `release()`.
- `second acquisition while the first is held throws DAEMON_ALREADY_RUNNING`.
- `stale lock from a dead pid is replaced` — write `{"pid":<pid of a spawned-and-exited child>,"starttime":"1"}`; acquire succeeds.
- `pid reuse is detected via starttime` — write `{"pid":process.pid,"starttime":"0"}` from a different `options.pid`; acquire succeeds.
- `concurrent acquisitions: exactly one wins` — `Promise.allSettled` of 5 `acquireDaemonLock(paths, { pid: process.pid })` calls → exactly 1 fulfilled, 4 rejected with code `DAEMON_ALREADY_RUNNING`.

`server.test.ts`:
- `recreates its socket after the socket directory is removed` — start server with `watchdogIntervalMs: 50`; `fs.rm(paths.socketDir, { recursive: true })`; within 1 s a new client gets `health` → `{ ok: true }`; socket mode is `0600`, dir mode `0700`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/daemon/dist/lock.test.js apps/daemon/dist/server.test.js`
Expected: FAIL (`lock.js` missing; health never answers after removal).

- [ ] **Step 3: Implement**

- `lock.ts`: create with `fs.open(lockPath, 'wx', 0o600)`; on `EEXIST` parse JSON (unparseable ⇒ stale).
- `server.ts`: when listening and `watchdogIntervalMs > 0`, an `unref()`'d interval `lstat`s `socketPath`; on `ENOENT` it closes the orphaned `net.Server` listener (keeping connected clients), runs `ensurePrivateDir(socketDir)`, listens a fresh `net.Server` with the same connection handler, and `chmod`s `0600`. Never unlink a path it did not create. `stop()` clears the interval.
- `main.ts`: `acquireDaemonLock(paths)` immediately after `--help`/`--version` handling and **before** `assertDaemonSocketAvailable` and `createTildeEngine`; release in `shutdown()` and on startup failure. On `DAEMON_ALREADY_RUNNING` print `tilde-agentd is already running (pid N)` and exit `0` (an auto-start race is not an error).

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(daemon): add persistent single-instance lock and socket self-heal watchdog"`

---

### Task 3: Skip a TTY Elevation That Never Started (`packages/core`)

**Files:**
- Modify: `packages/core/src/engine.ts` (`decidePlan`)
- Test: `packages/core/src/engine.test.ts`

**Interfaces:**
- Consumes: `activeElevations`, `PlanStore.transition`, `trackElevationRun` (existing).
- Produces: `decidePlan(planId, 'skip')` succeeds for a plan in `awaiting_elevation` with `elevationMode: 'tty_sudo'` even while its receipt watcher is active, provided the handoff never started (`pid === undefined` and no file at `exitPath`). Otherwise it throws `ElevationAlreadyStartedError` (`code = 'ELEVATION_ALREADY_STARTED'`, exported from `@tilde/core`).

- [ ] **Step 1: Write failing tests**

Using the existing faux-model `propose_plan` fixture with `requiresRoot: true`:
- `skip after an abandoned tty_sudo handoff settles the plan as skipped and resumes the run` — `decidePlan(id, 'proceed', { elevationMode: 'tty_sudo' })` returns `status: 'awaiting_elevation'`; then `decidePlan(id, 'skip')` returns `status: 'skipped'`; exactly one `plan_updated` with `skipped` is emitted; the faux model receives exactly one plan-outcome tool result; `run_completed` follows; `<runsDir>/<planId>.exit` was never written.
- `skip is refused once the client reported elevation started` — after `notifyClientElevationStarted(id, process.pid)`, `decidePlan(id, 'skip')` rejects with code `ELEVATION_ALREADY_STARTED` and the plan stays `running`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/core/dist/engine.test.js`
Expected: FAIL (`PLAN_ALREADY_SETTLED` thrown by the `activeElevations.has` guard).

- [ ] **Step 3: Implement**

At the top of `decidePlan`, before the `inflightPlanDecisions`/`activeElevations` guard: if `decision === 'skip'` and `activeElevations.get(planId)` exists, load the plan; if it qualifies, `planStore.transition(planId, 'awaiting_elevation', { status: 'skipped', decision: 'skip' })`, then `active.controller.abort(new Error('Plan skipped'))` and return `await active.promise` (the watcher resolves with the already-terminal `skipped` record and `trackElevationRun` emits `plan_updated` and signals the outcome once — do **not** call `signalPlanOutcome` again here). If it does not qualify, throw `ElevationAlreadyStartedError`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(core): allow skipping a tty_sudo plan whose handoff never started"`

---

### Task 4: `apps/cli` Workspace, Argument Parsing, Styling & `DaemonClient`

**Files:**
- Create: `apps/cli/package.json`, `apps/cli/tsconfig.json`, `apps/cli/src/{main,args,context,client,format,test-helpers}.ts`
- Modify: root `package.json` (deps + build), root `tsconfig.json`
- Test: `apps/cli/src/args.test.ts`, `apps/cli/src/client.test.ts`, `apps/cli/src/format.test.ts`

**Interfaces:**
- Consumes: `TildeRpcMethods`, `TildeEvent`, `encodeFrame`, `createFrameDecoder`, `resolveRuntimePaths`, `RuntimePaths` (`@tilde/protocol`); `styleText`, `parseColor`, `getTerminalColorMode`, `TerminalColorMode` (`@earendil-works/pi-tui`).
- Produces:
  - `package.json`: name `@tilde/cli`, `bin: { "tilde": "./dist/main.js" }`, deps `@tilde/protocol`, `@tilde/linux`, `@tilde/daemon` (all `"*"`), `@earendil-works/pi-tui: ^1.10.0`. Root `package.json` adds `@earendil-works/pi-tui` and builds with `tsc -b && chmod +x apps/daemon/dist/main.js apps/cli/dist/main.js`.
  - `args.ts`:
    ```ts
    type CliCommand =
      | { kind: 'tui'; conversationId?: string; newConversation: boolean }
      | { kind: 'ask'; prompt: string; background: boolean; newConversation: boolean; json: boolean }
      | { kind: 'tasks'; all: boolean; json: boolean }
      | { kind: 'attach'; conversationId: string }
      | { kind: 'logs'; conversationId: string; follow: boolean; json: boolean }
      | { kind: 'cancel'; conversationId: string }
      | { kind: 'setup'; providerId?: string; modelId?: string; apiKeyFromStdin: boolean }
      | { kind: 'doctor'; json: boolean }
      | { kind: 'memory'; action: 'print' | 'edit' | 'path' }
      | { kind: 'daemon'; action: 'start' | 'stop' | 'status' | 'foreground' }
      | { kind: 'help'; topic?: string }
      | { kind: 'version' };
    class UsageError extends Error { readonly code = 'USAGE' }
    function parseCli(argv: string[]): CliCommand
    function helpText(topic?: string): string
    ```
    Bare `tilde` → `tui`; `tilde tui --new | --conversation <id>`; `ask` joins positional words into `prompt` (may be empty when stdin is piped — validated in Task 8); conversation ids must match `/^[1-9][0-9]*$/`; `daemon` with no action → `status`; `memory` with no action → `print`; unknown command/flag → `UsageError` naming it.
  - `context.ts`:
    ```ts
    const ExitCode = { Ok: 0, Error: 1, Usage: 2, AwaitingUser: 3, DaemonUnavailable: 4, Interrupted: 130 } as const;
    interface CliContext {
      env: NodeJS.ProcessEnv; paths: RuntimePaths;
      stdin: NodeJS.ReadStream | NodeJS.ReadableStream; stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
      stderr: NodeJS.WritableStream & { isTTY?: boolean };
      style: Style; errStyle: Style;
      connect(options?: { autostart?: boolean }): Promise<DaemonClient>;   // wired to ensureDaemon in Task 5
    }
    function openTty(): { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; close(): void } | undefined  // '/dev/tty', undefined on ENXIO/ENOENT
    ```
  - `client.ts`:
    ```ts
    interface DaemonClient {
      call<M extends TildeRpcMethod>(method: M, params: TildeRpcMethods[M]['params'], options?: { timeoutMs?: number }): Promise<TildeRpcMethods[M]['result']>;
      onEvent(listener: (event: TildeEvent) => void): () => void;
      onClose(listener: (error?: Error) => void): () => void;
      close(): void;
    }
    function connectDaemon(socketPath: string, options?: { timeoutMs?: number }): Promise<DaemonClient>  // default connect timeout 1000 ms
    class DaemonRpcError extends Error { readonly rpcCode: number; readonly code?: string }  // code = error.data.code
    class DaemonUnavailableError extends Error { readonly code = 'DAEMON_UNAVAILABLE' }
    ```
    Pending calls reject with `DaemonUnavailableError` when the socket closes; calls have no default timeout (runs are long) unless `timeoutMs` is given.
  - `format.ts`:
    ```ts
    type ThemeName = 'dark' | 'light';
    interface Palette { canvas: string; surface: string; ink: string; muted: string; accent: string; sage: string }
    const PALETTES: Record<ThemeName, Palette>;      // exact hex values from Global Constraints
    interface Style { enabled: boolean; ink(s: string): string; muted(s: string): string; accent(s: string): string; sage(s: string): string; bold(s: string): string; italic(s: string): string }
    function detectThemeName(env: NodeJS.ProcessEnv): ThemeName      // TILDE_THEME=dark|light, else COLORFGBG bg 7 or 15 ⇒ light, else dark
    function shouldUseColor(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv): boolean  // NO_COLOR non-empty ⇒ false; FORCE_COLOR non-empty & ≠'0' ⇒ true; TERM=dumb or !isTTY ⇒ false
    function createStyle(options: { enabled: boolean; theme: ThemeName; colorMode?: TerminalColorMode }): Style
    function statusLabel(status: ConversationStatus): string   // running | needs decision | needs sudo | idle | error
    function formatRelativeTime(iso: string, now: Date): string // "just now" (<45 s), "3m ago", "2h ago", "4d ago"
    function formatTaskTable(tasks: TaskSummary[], style: Style, now: Date): string
    function formatActivityLine(activity: ActivityItem, style: Style): string   // "$ <title> · exit 0" / "· running" / "· failed"
    function formatPlanText(plan: PlanCheckPayload, style: Style, options: { inspect: boolean }): string
    ```
  - `test-helpers.ts`: `makeTempPaths(): Promise<{ root: string; paths: RuntimePaths; env: NodeJS.ProcessEnv }>`, `class FakeDaemonClient implements DaemonClient` (records `calls`, `respond(method, fn)`, `emit(event)`, `disconnect()`), `class FakeTerminal implements Terminal` (pi-tui `Terminal`; records `writes`, `startCount`, `stopCount`; `type(data)` feeds input; `output(): string` = all writes joined and passed through pi-tui `stripTerminalSequences`; fixed `columns`/`rows`; `drainInput` resolves immediately).
  - `main.ts`: `#!/usr/bin/env node`; builds the real `CliContext`, dispatches by `kind`, maps `UsageError` → exit 2 (message + `tilde help`), `DaemonUnavailableError` → exit 4, other errors → exit 1 with `tilde: <message>`. Commands are added by later tasks; until then unimplemented kinds print `not implemented yet` and exit 1. `version` prints `apps/cli/package.json` version.

- [ ] **Step 1: Write failing tests**

- `args.test.ts`: table-driven: `[]` → `{ kind: 'tui', newConversation: false }`; `['ask','why','is','nginx','down','--bg','--json']` → prompt `'why is nginx down'`, `background: true`, `json: true`; `['attach','abc']` throws `UsageError` mentioning `abc`; `['daemon']` → `status`; `['daemon','restart']` throws; `['logs','12','-f']` → `follow: true`; `['setup','--provider','openai','--api-key-stdin']`; `['--version']` → `version`; `['bogus']` throws `UsageError` containing `bogus`.
- `client.test.ts` (against an in-test `net.createServer` speaking `encodeFrame`/`createFrameDecoder`): resolves results by id with out-of-order responses; JSON-RPC errors become `DaemonRpcError` with `rpcCode` and `code`; `method: 'event'` notifications reach `onEvent`; server-side socket destroy rejects pending calls with `DaemonUnavailableError` and fires `onClose`; connecting to a missing socket rejects with `DaemonUnavailableError` within 1100 ms.
- `format.test.ts`: `shouldUseColor({ isTTY: true }, { NO_COLOR: '1' }) === false`; a disabled `Style` returns input unchanged (no `\x1b`); `detectThemeName({ COLORFGBG: '0;15' }) === 'light'`; `formatTaskTable` with one `awaiting_elevation` task contains `needs sudo` and the id; `formatPlanText(plan, style, { inspect: true })` lists every step (`$ pacman -Syu`, `write /etc/x.conf`, `edit ~/.bashrc`) and the warning; `formatRelativeTime` boundaries.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm install && npm run build && node --test apps/cli/dist/args.test.js apps/cli/dist/client.test.js apps/cli/dist/format.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement** the signatures above. `parseCli` uses `node:util` `parseArgs` per subcommand with `strict: true`. `createStyle` precomputes ANSI with `foregroundAnsi(parseColor(hex), mode)` once per color.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS; `node apps/cli/dist/main.js --version` prints `2.0.0-alpha.1`.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): scaffold tilde CLI with typed daemon client, argument parsing, and Warm Paper styling"`

---

### Task 5: Daemon Auto-Start & `tilde daemon [start|stop|status|foreground]`

**Files:**
- Create: `apps/cli/src/system.ts`, `apps/cli/src/autostart.ts`, `apps/cli/src/commands/daemon.ts`
- Modify: `apps/cli/src/main.ts` (real `connect`, dispatch `daemon`)
- Test: `apps/cli/src/autostart.test.ts`, `apps/cli/src/commands/daemon.test.ts`

**Interfaces:**
- Consumes: `connectDaemon`, `DaemonUnavailableError` (Task 4); `ensurePrivateDir`, `RuntimePaths`.
- Produces:
  - `system.ts`: `findExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined>`; `runCommand(file: string, args: string[], options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{ code: number | null; stdout: string; stderr: string }>` (default timeout 5000 ms, never throws on non-zero); `SYSTEMD_UNIT = 'tilde-agentd.service'`; `probeSystemdUser(env): Promise<{ available: boolean; unitInstalled: boolean; unitActive: boolean; unitEnabled: boolean }>` (`systemctl --user show-environment` ⇒ available; `cat` ⇒ installed; `is-active` = `active`; `is-enabled` = `enabled`; missing `systemctl` ⇒ all false).
  - `autostart.ts`:
    ```ts
    type DaemonManager = 'systemd' | 'spawned';
    interface DaemonStatus { running: boolean; pid?: number; version?: string; manager?: DaemonManager; socketPath: string }
    function resolveDaemonEntry(env: NodeJS.ProcessEnv): string   // TILDE_AGENTD_ENTRY, else dirname(require.resolve('@tilde/daemon/package.json')) + '/dist/main.js'
    function getDaemonStatus(paths: RuntimePaths, env: NodeJS.ProcessEnv): Promise<DaemonStatus>
    function ensureDaemon(options: { paths: RuntimePaths; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<DaemonStatus & { started: boolean }>
    function stopDaemon(options: { paths: RuntimePaths; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{ wasRunning: boolean }>
    ```
    `ensureDaemon`: (1) `health` with a 300 ms connect timeout → return `started: false`; (2) `TILDE_NO_AUTOSTART=1` → throw `DaemonUnavailableError('tilde-agentd is not running (auto-start disabled)')`; (3) if `probeSystemdUser().unitInstalled` run `systemctl --user start tilde-agentd.service`, falling back to (4) on non-zero; (4) `ensurePrivateDir(paths.dataDir)`, open `<dataDir>/agentd.log` (`'a'`, `0600`), `spawn(process.execPath, [entry, '--foreground'], { detached: true, stdio: ['ignore', fd, fd], env })`, `unref()`; (5) poll `health` every 100 ms until `timeoutMs` (default 8000); on timeout throw `DaemonUnavailableError` whose message ends with the last 20 lines of `agentd.log`. `manager` is `'systemd'` when the unit is active, else `'spawned'`.
    `stopDaemon`: unit active ⇒ `systemctl --user stop`; else `process.kill(health.pid, 'SIGTERM')`; then wait until `health` fails (default 5000 ms) else throw.
  - `commands/daemon.ts`: `runDaemonCommand(ctx: CliContext, action: 'start' | 'stop' | 'status' | 'foreground'): Promise<number>`. `status` prints `tilde-agentd 2.0.0-alpha.1 · running · pid N · systemd|on demand` plus the socket path, exit 0; not running ⇒ `tilde-agentd is not running`, exit 4. `start`/`stop` are idempotent (exit 0, explain). `foreground` refuses (exit 1) when already running, else spawns the entry with `stdio: 'inherit'`, forwards `SIGINT`/`SIGTERM`, exits with the child's code.

- [ ] **Step 1: Write failing tests**

All tests use `makeTempPaths()` env (XDG dirs under a temp root) plus `PATH` prefixed with a temp `bin/` holding a fake `systemctl` shell script, and the real built daemon entry `apps/daemon/dist/main.js`; every test stops what it started.
- `spawns a detached daemon when no systemd unit is installed` — fake `systemctl` exits 1 for everything; `ensureDaemon` → `started: true`, `manager: 'spawned'`; `health.pid` ≠ `process.pid`; `<dataDir>/agentd.log` mode `0600`.
- `returns immediately when the daemon is already running` — second call → `started: false`, same pid.
- `concurrent ensureDaemon calls converge on one daemon` (Review Focus #1) — `Promise.all` of 3 calls → identical `pid`s; after 500 ms, exactly one process has the daemon entry in `/proc/<pid>/cmdline` **and** this test's `XDG_DATA_HOME` in `/proc/<pid>/environ`.
- `uses systemctl --user start when the unit is installed` — fake `systemctl` logs argv to a file, exits 0 for `cat`, and for `start` launches `node <entry> --foreground` detached; the log contains `--user start tilde-agentd.service`.
- `surfaces the daemon log tail on startup failure` — `TILDE_AGENTD_ENTRY` → script printing `boom: cannot open state` and exiting 1; rejects with `DaemonUnavailableError` whose message contains `boom: cannot open state`, using `timeoutMs: 1500`.
- `TILDE_NO_AUTOSTART=1 never spawns`.
- `daemon.test.ts`: `status` exit codes 0/4 and output text; `stop` on a stopped daemon exits 0 printing `not running`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/autostart.test.js apps/cli/dist/commands/daemon.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above; wire `CliContext.connect({ autostart = true })` to `ensureDaemon` then `connectDaemon(paths.socketPath)`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): auto-start tilde-agentd on demand with optional systemd --user and daemon subcommands"`

---

### Task 6: `tilde tasks`, `logs`, `cancel`, `memory`, `doctor`

**Files:**
- Create: `apps/cli/src/commands/{tasks,logs,cancel,memory,doctor}.ts`
- Modify: `apps/cli/src/main.ts`
- Test: `apps/cli/src/commands/{tasks,logs,memory,doctor}.test.ts`

**Interfaces:**
- Consumes: `CliContext`, `DaemonClient`, `formatTaskTable`, `formatActivityLine`, `formatPlanText`, `statusLabel` (Task 4); `getDaemonStatus`, `probeSystemdUser`, `findExecutable`, `runCommand` (Task 5).
- Produces:
  - `runTasks(ctx, cmd): Promise<number>` — `tasks.list`; `--all` uses `conversations.list` (20 most recent by `updatedAt`); empty ⇒ `No tasks running.`; `--json` prints the raw array.
  - `runLogs(ctx, cmd): Promise<number>` — `conversations.get` rendered chronologically: user messages prefixed `›`, assistant text, each activity via `formatActivityLine` followed by its `output` indented `  │ `, plans via `formatPlanText(…, { inspect: true })` plus `outputTail`. `--follow` first calls `events.subscribe { conversationId }` then `conversations.get`, prints history, then streams `text_delta`/activity/plan events until `SIGINT` (exit 130). `--json` prints the `conversations.get` result, and NDJSON events when following.
  - `runCancel(ctx, cmd): Promise<number>` — `conversations.cancel`; prints `Cancelled #<id>.`; a root process already launched by `sudo` keeps running, and the message says so when the conversation had a `running` root plan.
  - `runMemory(ctx, cmd): Promise<number>` — `print`: `memory.get` content (empty ⇒ muted hint `memory.md is empty — Tilde adds notes as she learns your machine.`); `path`: `paths.memoryPath`; `edit`: copy to `mkdtemp` (`0700`) file, spawn `$VISUAL || $EDITOR || 'vi'` via `sh -c '"$0" "$1"'` with `stdio: 'inherit'`; on editor exit 0 re-read `memory.get`; if it changed since the copy was taken, keep the temp file, print its path, exit 1; else `memory.set`.
  - `DoctorReport`:
    ```ts
    interface DoctorReport {
      node: { version: string; ok: boolean };                      // ok ⇔ >= 22.19.0
      daemon: DaemonStatus & { error?: string };
      systemd: { available: boolean; unitInstalled: boolean; unitActive: boolean; unitEnabled: boolean; linger?: boolean };
      auth: { piAuthPath: string; piAuthFound: boolean; error?: string; configuredProviders: string[]; defaultProvider?: string; defaultModel?: string };
      privilege: { sudo?: string; setsid?: string; pkexec?: string; tty: boolean };
      profile?: MachineProfile;
    }
    function collectDoctorReport(ctx: CliContext): Promise<DoctorReport>
    function runDoctor(ctx, cmd): Promise<number>
    ```
    `doctor` auto-starts the daemon but still reports when that fails (`daemon.error`); it fetches the machine profile with `profile.refresh` (spec §6.2: the profile is "refreshable via `tilde doctor`"); `linger` from `loginctl show-user $USER -p Linger --value` when available. Exit 0 iff daemon running and `configuredProviders.length > 0` and `defaultProvider` set, else 1. Human output: sections *Daemon*, *Model access*, *Privileges*, *Machine*, with sage `✓` / accent `!` marks; when `systemd.available && !linger` add the hint `Background tasks stop at logout unless you run: loginctl enable-linger`.

- [ ] **Step 1: Write failing tests** (all with `FakeDaemonClient`, `Style` disabled)

- `tasks`: empty list text; `--json` round-trips `JSON.parse`; `--all` orders by `updatedAt` desc and caps at 20.
- `logs`: output contains `› restart nginx`, `$ systemctl restart nginx · exit 0`, indented output lines, and the plan summary; `--follow` sends `events.subscribe` **before** `conversations.get` (assert `calls` order).
- `memory edit`: with `EDITOR` set to a temp script that appends `- prefers paru`, `memory.set` receives the appended content; when the fake's `memory.get` returns different content on the second call, `memory.set` is not called and exit is 1.
- `doctor`: with an unreachable daemon (`TILDE_NO_AUTOSTART=1`, real `connect`) `--json` parses, `daemon.running === false`, exit 1; with a fake reporting configured `anthropic` + default model, exit 0 and human output contains `✓`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/commands/*.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above and dispatch them from `main.ts`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): add tasks, logs, cancel, memory, and doctor commands"`

---

### Task 7: Client-Hosted TTY `sudo` Handoff (`apps/cli/src/handoff.ts`)

**Files:**
- Create: `apps/cli/src/handoff.ts`
- Test: `apps/cli/src/handoff.test.ts`

**Interfaces:**
- Consumes: `PlanCheckPayload`, `PlanStep` (`@tilde/protocol`); `renderPlanShellScript` (`@tilde/linux`); `findExecutable` (Task 5).
- Produces:
  ```ts
  interface HandoffRequest { planId: string; conversationId: string; summary: string; steps: PlanStep[]; scriptPath: string; logPath: string; exitPath: string }
  type HandoffResult =
    | { status: 'started'; pid?: number }
    | { status: 'auth_failed'; exitCode: number | null }   // sudo exited non-zero: wrong password, Ctrl+C, not in sudoers
    | { status: 'unavailable'; reason: string }            // no sudo / setsid / tty
    | { status: 'rejected'; reason: string };              // artifact verification failed; sudo never ran
  interface HandoffOptions { runsDir: string; env: NodeJS.ProcessEnv; sudoBin?: string; setsidBin?: string; uid?: number; pidWaitMs?: number; hasTty?: boolean }
  function handoffFromPlan(plan: PlanCheckPayload): HandoffRequest | undefined  // only for awaiting_elevation + tty_sudo + all three paths set
  function verifyHandoffArtifacts(request: HandoffRequest, runsDir: string, uid: number): Promise<void>  // throws HandoffRejectedError
  function buildSudoArgv(request: HandoffRequest, bins: { sudo: string; setsid: string }, pidPath: string): string[]
  function runSudoHandoff(request: HandoffRequest, options: HandoffOptions): Promise<HandoffResult>
  ```
  - `pidPath = path.join(path.dirname(request.exitPath), `${request.planId}.pid`)`.
  - `verifyHandoffArtifacts` requires: `scriptPath`, `logPath`, `exitPath` equal `path.join(runsDir, planId + '.sh' | '.log' | '.exit')`; `lstat(scriptPath)` is a regular file (not a symlink) owned by `uid` with `(mode & 0o022) === 0`; file content `=== renderPlanShellScript(request.steps)`.
  - `buildSudoArgv` returns exactly (paths are positional parameters, never interpolated into shell text):
    ```ts
    const OUTER_SH = 'exec "$1" -f /bin/sh -c "$2" tilde-plan "$3" "$4" "$5" "$6" </dev/null >/dev/null 2>&1';
    const INNER_SH = 'echo $$ >"$4"; "$1" </dev/null >>"$2" 2>&1; rc=$?; printf "%s\\n" "$rc" >"$3.tmp"; chown "${SUDO_UID:-0}:${SUDO_GID:-0}" "$3.tmp" "$4" 2>/dev/null; mv -f "$3.tmp" "$3"';
    [bins.sudo, '--', '/bin/sh', '-c', OUTER_SH, 'tilde-handoff', bins.setsid, INNER_SH, request.scriptPath, request.logPath, request.exitPath, pidPath]
    ```
  - `runSudoHandoff`: `hasTty === false` ⇒ `unavailable`; missing `sudo`/`setsid` (via `findExecutable` unless overridden) ⇒ `unavailable` naming the binary; verification failure ⇒ `rejected`; `rm -f pidPath`; while `sudo` runs (`spawn(argv[0], argv.slice(1), { stdio: 'inherit' })`) install a no-op `SIGINT`/`SIGQUIT`/`SIGTSTP` handler so Ctrl+C reaches only `sudo`, removed afterwards; exit 0 ⇒ poll `pidPath` every 50 ms up to `pidWaitMs` (default 3000) and return `started` with the parsed pid (or without one on timeout); non-zero ⇒ `auth_failed`.
  - The handoff module never reads, prompts for, or forwards a password.

- [ ] **Step 1: Write failing tests**

Fixture: a temp `runsDir` (`0700`) holding a plan's `.sh` written as `renderPlanShellScript(steps)` with mode `0700`, `.log` empty `0600`; a fake `sudo` script (`#!/bin/sh` — drop a leading `--`, append `"$*"` to `<tmp>/sudo-argv.log`, `exec "$@"`); the real `setsid` from `findExecutable('setsid')` (skip the suite with a clear message if absent).
- `runs the frozen script detached and writes log, exit receipt, and pid` — steps `[{ kind: 'shell', command: 'echo hello-root; exit 3' }]` → `started` with integer `pid`; within 2 s `.log` contains `hello-root` and `.exit` content is `3\n`.
- `the script keeps running after the client process is killed` (Review Focus #2) — a child `node -e` process imports `dist/handoff.js`, runs a handoff for `sleep 1; echo survived`, prints `STARTED` when `runSudoHandoff` returns; the test `SIGKILL`s the child on `STARTED`; within 3 s `.exit` is `0\n` and `.log` contains `survived`.
- `rejects a tampered script without invoking sudo` — append `rm -rf ~` to the `.sh`; result `rejected`; `sudo-argv.log` does not exist.
- `rejects a symlinked script` and `rejects a script path outside runsDir`.
- `reports auth_failed when sudo exits non-zero` — fake `sudo` = `exit 1` → `{ status: 'auth_failed', exitCode: 1 }`; no `.exit` file.
- `reports unavailable without a tty or setsid` — `hasTty: false` ⇒ `unavailable`; `setsidBin: '/nonexistent/setsid'` ⇒ `unavailable` mentioning `setsid`.
- `buildSudoArgv keeps hostile paths as single arguments` — a `planId` whose runs dir contains a space and `$(touch pwned)`; argv elements equal the literal paths and executing the handoff creates no `pwned` file.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/handoff.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): add client-hosted TTY sudo handoff with setsid detachment and script verification"`

---

### Task 8: `tilde ask` with Piped Stdin, `--bg`, `--new`, `--json`, and Line-Mode Plan Checks

**Files:**
- Create: `apps/cli/src/prompts.ts`, `apps/cli/src/plan-prompt.ts`, `apps/cli/src/commands/ask.ts`
- Modify: `apps/cli/src/main.ts`
- Test: `apps/cli/src/prompts.test.ts`, `apps/cli/src/plan-prompt.test.ts`, `apps/cli/src/commands/ask.test.ts`

**Interfaces:**
- Consumes: `CliContext`, `openTty`, `ExitCode`, `DaemonClient`, `formatPlanText`, `formatActivityLine` (Task 4); `runSudoHandoff`, `handoffFromPlan`, `HandoffResult` (Task 7).
- Produces:
  - `prompts.ts`: `interface PromptIO { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; style: Style }`; `select<T extends string>(io, question: string, choices: Array<{ value: T; label: string; hint?: string }>, options?: { defaultValue?: T }): Promise<T>` (numbered list; Enter = default; invalid input re-asks); `confirm(io, question, defaultYes: boolean): Promise<boolean>`; `input(io, question, options?: { defaultValue?: string }): Promise<string>`; `secret(io, question): Promise<string>` (no echo); `class PromptCancelledError` (Ctrl+C or EOF).
  - `plan-prompt.ts`: `type LinePlanOutcome = 'proceeded' | 'skipped' | 'deferred'`; `runLinePlanCheck(client: DaemonClient, plan: PlanCheckPayload, io: PromptIO, handoff: (request: HandoffRequest) => Promise<HandoffResult>): Promise<LinePlanOutcome>`. Shows `formatPlanText(plan, style, { inspect: false })`, then `select`: Proceed / Inspect (re-render with `inspect: true`, ask again) / Skip / Decide later. Proceed calls `plans.decide { planId, decision: 'proceed', elevationMode: plan.requiresRoot ? 'tty_sudo' : undefined }`; when the result yields `handoffFromPlan(result)`, prints `Tilde needs administrator rights for this plan. sudo will ask for your password directly — Tilde never sees it.`, runs `handoff`; `started` ⇒ `plans.notifyElevationStarted { planId, pid }` ⇒ `'proceeded'`; `auth_failed` ⇒ `select` Retry / Leave paused (`'deferred'`) / Skip (`plans.decide skip`); `unavailable`/`rejected` ⇒ print reason, `'deferred'`.
  - `ask.ts`: `runAsk(ctx: CliContext, cmd: Extract<CliCommand, { kind: 'ask' }>): Promise<number>` and `readPipedStdin(stdin: NodeJS.ReadableStream, maxBytes = 1_048_576): Promise<{ text: string; truncated: boolean }>` (keeps the first `maxBytes`, decodes UTF-8 with replacement characters).
    - Prompt assembly: prompt + piped ⇒ `` `${prompt}\n\n<stdin>\n${text}\n</stdin>` `` (append `\n[stdin truncated at 1 MiB]` inside the block when truncated); piped only ⇒ `text`; neither ⇒ `UsageError('ask needs a prompt or piped input')`.
    - Preflight: `config.get`; no `defaultProvider` ⇒ stderr `No model is set up yet. Run: tilde setup`, exit 1.
    - Conversation: `--new` or no reusable one ⇒ `conversations.create`; otherwise reuse `lastAskConversationId` from `<dataDir>/cli-state.json` (`0600`, `{ "lastAskConversationId": "12" }`) when that conversation exists and is `idle`. Record the id used.
    - `--bg`: `conversations.send`, print `#<id> started in the background · tilde attach <id>` (`--json`: `{"conversationId","submissionId"}`), exit 0.
    - Foreground: `events.subscribe { conversationId }` **before** `conversations.send`; `text_delta` → stdout; activities → one muted `formatActivityLine` per completed activity on stderr when stderr is a TTY; `plan_pending` → `runLinePlanCheck` using stdin if it is a TTY, else `openTty()`; with no TTY print the plan and `Waiting for your decision: tilde attach <id>`, exit 3; outcome `'deferred'` ⇒ exit 3. `run_completed` ⇒ trailing newline if needed, exit 0; `run_failed` ⇒ stderr message, exit 1; `run_cancelled` ⇒ exit 130. Ctrl+C ⇒ `conversations.cancel`, stderr `Cancelled. (Use --bg to keep long tasks running.)`, exit 130. Only terminal events whose `submissionId` matches ours (or is absent) end the command.
    - `--json`: every received event as one NDJSON line on stdout, then `{"type":"result","conversationId","status":"completed|failed|cancelled|awaiting_user","text":"<full answer>"}`; plan checks are never prompted in `--json` mode (exit 3 on `plan_pending`).

- [ ] **Step 1: Write failing tests** (`FakeDaemonClient`; streams are `PassThrough`)

- `prompts.test.ts`: `select` returns the default on empty line, re-asks on `9` then accepts `2`; `secret` output stream never contains the typed text; EOF rejects with `PromptCancelledError`.
- `plan-prompt.test.ts`: root plan + input `1\n` → `plans.decide` with `elevationMode: 'tty_sudo'`, the fake `handoff` receives the request built from the decide result, `plans.notifyElevationStarted` receives `{ planId, pid: 4242 }` → `'proceeded'`; handoff `auth_failed` then input `3\n` → `plans.decide skip` → `'skipped'`; non-root plan never calls `handoff` and sends no `elevationMode`.
- `ask.test.ts`:
  - `streams deltas to stdout and exits 0` — fake emits `run_started`, two `text_delta`, `run_completed`; stdout equals `Hello there\n`; `events.subscribe` precedes `conversations.send` in `calls`.
  - `combines prompt and piped stdin` and `caps piped stdin at 1 MiB` — 2 MiB of `x` piped ⇒ sent content length < 1_100_000 and contains `[stdin truncated at 1 MiB]`; invalid UTF-8 bytes become `\uFFFD` without throwing.
  - `--bg prints the id and does not subscribe`.
  - `exits 3 on plan_pending with no tty`.
  - `--json emits parseable NDJSON ending in a result line`.
  - `reuses the last idle conversation unless --new`.
  - `refuses to run before setup`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/prompts.test.js apps/cli/dist/plan-prompt.test.js apps/cli/dist/commands/ask.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): add tilde ask with piped stdin, background mode, JSON output, and line-mode plan checks"`

---

### Task 9: TUI Theme, Event Reducer & Components (`apps/cli/src/tui/*`)

**Files:**
- Create: `apps/cli/src/tui/{theme,state,activity-view,plan-check-view,task-bar,conversation-view,switcher}.ts`
- Test: `apps/cli/src/tui/state.test.ts`, `apps/cli/src/tui/components.test.ts`

**Interfaces:**
- Consumes: `PALETTES`, `ThemeName`, `statusLabel` (Task 4); pi-tui `Component`, `Container`, `Markdown`, `MarkdownTheme`, `EditorTheme`, `SelectList`, `SelectListTheme`, `truncateToWidth`, `wrapTextWithAnsi`, `visibleWidth`, `matchesKey`, `Key`.
- Produces:
  - `theme.ts`: `interface TuiTheme { name: ThemeName; fg: { ink; muted; accent; sage: (s: string) => string }; bold(s): string; italic(s): string; markdown: MarkdownTheme; editor: EditorTheme; selectList: SelectListTheme }`; `createTuiTheme(name: ThemeName, colorMode: TerminalColorMode | 'none'): TuiTheme` (`'none'` ⇒ identity functions). Markdown headings/bold use ink, code/links accent, quotes/hr/list bullets muted; editor border muted.
  - `state.ts`:
    ```ts
    const MAX_ACTIVITY_OUTPUT_CHARS = 65_536;
    interface ActivityState extends ActivityItem { liveOutput: string }
    interface ConversationState { summary: ConversationSummary; messages: ConversationMessage[]; streamingText: string; activities: Map<string, ActivityState>; plans: Map<string, PlanCheckPayload>; running: boolean; lastError?: string }
    function initConversationState(snapshot: { summary: ConversationSummary; messages: ConversationMessage[]; pendingPlans: PlanCheckPayload[] }): ConversationState
    function reduceEvent(state: ConversationState, event: TildeEvent): ConversationState   // pure; returns `state` unchanged for other conversations and ConnectionEvents
    ```
    `run_started` ⇒ `running = true`, `streamingText = ''`; `text_delta` appends; `activity_started/completed` upsert; `activity_output` appends to `liveOutput`, keeping the last `MAX_ACTIVITY_OUTPUT_CHARS`; `plan_pending/plan_updated` upsert; `run_completed` appends `event.message` (if any), clears `streamingText`, `running = false`; `run_failed` sets `lastError`; `conversation_updated` replaces `summary`.
  - `activity-view.ts`: `class ActivityDisclosure implements Component` — `constructor(activity: ActivityState, theme: TuiTheme)`, `update(activity: ActivityState): void`, `setExpanded(expanded: boolean): void`. Collapsed: `▸ <title> · exit N` (muted; `· running…` while running; failed in accent). Expanded: `▾ <title>` then the last 40 output lines, each prefixed muted `  │ `.
  - `plan-check-view.ts`: `class PlanCheckView implements Component` — `constructor(plan: PlanCheckPayload, theme: TuiTheme)`, `setPlan(plan)`, `setInspecting(on: boolean)`, `setNotice(text: string | undefined)`, `onDecision?: (decision: 'proceed' | 'skip') => void`, `onDefer?: () => void`, `handleInput(data)`: `p` proceed, `s` skip, `i` toggle inspect, `Esc` defer; keys ignored unless `plan.status === 'pending'` (or a notice offering choices — see Task 10). Every line starts with an accent `┃ `; header `Plan check` (+ accent `· requires root`); summary in ink; warning `⚠ <warning>` in accent; inspect lists steps like `formatPlanText`; footer `[p] Proceed   [i] Inspect   [s] Skip   [esc] Later` when pending, else a status line: `Running…`, `Waiting for sudo in this terminal`, `Waiting for sudo in another terminal`, `Completed · exit 0`, `Skipped`, `Failed · <error>`, `Interrupted · <error>`.
  - `task-bar.ts`: `class TaskBar implements Component` — `setTasks(tasks: TaskSummary[], currentConversationId?: string)`; renders `[]` when no task other than the current one; otherwise one line: sage `●` `N running` · accent `◆ M need you` (awaiting plan/sudo) · `#12 Upgrade system · #15 Fix nginx` · muted `ctrl+t`, truncated to width.
  - `conversation-view.ts`: `class ConversationView extends Container` — `constructor(theme: TuiTheme)`, `sync(state: ConversationState): void` (reuses component instances keyed by message/activity/plan id so expansion state survives), `setAllExpanded(expanded: boolean)`, `getFocusablePlan(): PlanCheckView | undefined` (newest `pending` plan). User messages render as muted `› ` + ink text; assistant messages as `Markdown`; the streaming answer as a `Markdown` updated in place.
  - `switcher.ts`: `buildSwitcherItems(tasks: TaskSummary[], conversations: ConversationSummary[]): SelectItem[]` — first `{ value: 'new', label: '+ New conversation' }`, then tasks (`● running` / `◆ needs decision` / `◆ needs sudo`), then remaining conversations by `updatedAt` desc, values = conversation ids; `createSwitcher(items, theme, onSelect: (value: string) => void, onCancel: () => void): SelectList` (max 10 visible).

- [ ] **Step 1: Write failing tests**

- `state.test.ts`: full event sequence (`run_started` → 2× `text_delta` → `activity_started` → 3× `activity_output` → `activity_completed` → `plan_pending` → `run_completed` with message) yields the expected state; events for conversation `"99"` leave state `===` unchanged; 100 000 chars of output keep exactly the last 65 536; reducer does not mutate its input (deep-freeze the input state).
- `components.test.ts`:
  - **Width property (Review Focus #3):** for each component (`ActivityDisclosure` collapsed/expanded, `PlanCheckView` pending/inspecting/each status, `TaskBar`, `ConversationView` with markdown + activities + plan, switcher), with fixtures containing `日本語のタイトル🙂`, a 300-char path, tab characters, and 200-line output, assert `render(w).every(line => visibleWidth(line) <= w)` for `w` in `[20, 40, 80, 200]`.
  - `PlanCheckView`: `p` calls `onDecision('proceed')`; `s` → `'skip'`; `i` toggles inspect and the steps appear; keys are ignored when `status === 'running'`; root badge present only when `requiresRoot`.
  - `TaskBar`: renders nothing for only-current-conversation; shows `2 running` and `1 need you`.
  - `ConversationView.sync` twice with the same activity id keeps the same `ActivityDisclosure` instance and its expanded state.
  - `createTuiTheme('dark', 'none')` output contains no `\x1b`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/tui/state.test.js apps/cli/dist/tui/components.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above; every `render()` clamps with `truncateToWidth`/`wrapTextWithAnsi` and expands tabs to spaces before measuring.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): add Warm Paper TUI theme, conversation event reducer, and width-safe components"`

---

### Task 10: Interactive TUI App — `tilde`, `tilde tui`, `tilde attach`

**Files:**
- Create: `apps/cli/src/tui/app.ts`
- Modify: `apps/cli/src/main.ts`
- Test: `apps/cli/src/tui/app.test.ts`

**Interfaces:**
- Consumes: everything in Task 9; `DaemonClient`, `CliContext`, `ExitCode`, `detectThemeName`, `shouldUseColor` (Task 4); `runSudoHandoff`, `handoffFromPlan`, `HandoffResult` (Task 7); pi-tui `TuiMainScreen`, `ProcessTerminal`, `Terminal`, `Editor`, `CombinedAutocompleteProvider`, `getTerminalColorMode`, `matchesKey`, `Key`.
- Produces:
  ```ts
  interface TuiAppOptions {
    connect: () => Promise<DaemonClient>;                         // ctx.connect with autostart
    terminal: Terminal;
    theme: TuiTheme;
    initialConversationId?: string;
    newConversation?: boolean;
    handoff: (request: HandoffRequest) => Promise<HandoffResult>;
    onNeedsSetup?: () => Promise<boolean>;                        // returns true when setup completed
  }
  class TildeTuiApp { constructor(options: TuiAppOptions); run(): Promise<number> }   // resolves with an ExitCode when the user leaves
  function runTui(ctx: CliContext, cmd: Extract<CliCommand, { kind: 'tui' | 'attach' }>): Promise<number>
  ```
  Behavior contract:
  - **Startup:** `connect`; `config.get` — no `defaultProvider` ⇒ `onNeedsSetup` (Task 11 wires `runSetup`) and exit 1 if it returns false; `events.subscribe` (all conversations) **before** loading; `tasks.list`; conversation = `initialConversationId` ⇒ `conversations.get`; `newConversation` ⇒ none until first submit; otherwise most recently updated conversation. Header line: italic accent `~` + ` tilde` + muted ` · <title> · <provider/model>`.
  - **Layout (children of `TuiMainScreen`, in order):** header, `ConversationView`, `TaskBar`, `Editor` (focused), muted hint line `enter send · ctrl+t switch · ctrl+n new · ctrl+o details · ctrl+d leave`.
  - **Submit:** Editor `onSubmit` with no current conversation ⇒ `conversations.create` first; then `conversations.send`. Slash commands via `CombinedAutocompleteProvider`: `/new`, `/switch`, `/cancel`, `/help`, `/quit`.
  - **Events:** every event goes through `reduceEvent` for the current conversation then `view.sync`; `conversation_updated`/`run_*`/`plan_*` for any conversation schedule a `tasks.list` refresh debounced 250 ms.
  - **Plan Checks:** when `view.getFocusablePlan()` exists, focus moves from the Editor to that `PlanCheckView`; `onDefer` returns focus to the Editor. Proceed ⇒ `plans.decide { decision: 'proceed', elevationMode: requiresRoot ? 'tty_sudo' : undefined }`; Skip ⇒ `plans.decide { decision: 'skip' }`.
  - **TTY handoff (only from this client's own `plans.decide` result — never from a broadcast `elevation_handoff`):** if `handoffFromPlan(result)` ⇒ `await terminal.drainInput(200, 50)`, `tui.stop()`, write the plain-text explanation line from Task 8, `await handoff(request)`, then `tui.start()` and `tui.requestRender(true)`. `started` ⇒ `plans.notifyElevationStarted`. `auth_failed` ⇒ `setNotice('sudo did not authorize this plan.  [r] Retry   [l] Leave paused   [s] Skip')` with `r` re-running the handoff from the stored request, `l` deferring, `s` calling `plans.decide skip`. `unavailable`/`rejected` ⇒ notice with the reason and leave paused. A plan reaching `awaiting_elevation` with `elevationMode: 'tty_sudo'` that this client did not hand off shows `Waiting for sudo in another terminal` and a `[r] Run sudo here` key that builds the request with `handoffFromPlan(plan)`.
  - **Attach:** `tilde attach <id>` = `initialConversationId: id`; an `awaiting_elevation` plan with `elevationMode: 'none'` (paused background task) shows the pending footer, and Proceed sends `elevationMode: 'tty_sudo'` (allowed by `decidePlan` for `awaiting_elevation`). `attach` without a TTY on stdin/stdout ⇒ stderr `attach needs a terminal; try: tilde logs <id> --follow`, exit 2.
  - **Keys:** `ctrl+t` opens the switcher overlay (`tui.showOverlay`, `width: '80%'`, `maxHeight: '60%'`), selecting loads that conversation (`'new'` ⇒ empty view); `ctrl+n` new conversation; `ctrl+o` toggles `setAllExpanded`; `ctrl+c` clears a non-empty editor, otherwise while the current conversation is running first shows `Press ctrl+c again to cancel this task` and a second press within 2000 ms calls `conversations.cancel`; `ctrl+d` on an empty editor (or `/quit`) stops the TUI and resolves `0` **without** cancelling anything, printing `Tasks keep running in the background · tilde tasks` when any are active.
  - **Reconnect:** on client `onClose`, show muted notice `Lost connection to tilde-agentd — reconnecting…`, retry `connect` every 1000 ms for up to 30 s, then re-subscribe and reload the current conversation and tasks; after 30 s exit 4.
  - `runTui` builds `TuiMainScreen(new ProcessTerminal())`, theme from `detectThemeName` + `getTerminalColorMode()` (`'none'` when `shouldUseColor` is false), and `handoff = (r) => runSudoHandoff(r, { runsDir: ctx.paths.runsDir, env: ctx.env, hasTty: true })`.

- [ ] **Step 1: Write failing tests** (`FakeTerminal` + `FakeDaemonClient`; drive input with `terminal.type()`, await a tick, assert on `client.calls` and on `terminal.output()`)

- `subscribes before loading and renders history`.
- `submitting text creates a conversation when needed and sends it`.
- `deltas for another conversation only refresh the task bar` — the transcript does not contain the other conversation's text; `tasks.list` is called once after a 250 ms debounce for 5 rapid events.
- `proceeding a root plan stops the TUI, runs the handoff, resumes, and notifies` — fake `plans.decide` returns an `awaiting_elevation` `tty_sudo` payload; fake `handoff` asserts `terminal.stopCount === 1` at call time and returns `{ status: 'started', pid: 77 }`; afterwards `startCount === 2` and `plans.notifyElevationStarted` got `{ planId, pid: 77 }`.
- `auth_failed offers retry/leave/skip` (Review Focus #4) — first handoff returns `auth_failed`; pressing `r` calls `handoff` again; on a second `auth_failed`, pressing `s` sends `plans.decide skip`; the terminal ends started (TUI restored).
- `a broadcast elevation_handoff never triggers sudo in another client` (Review Focus #5) — emit `plan_updated` (`awaiting_elevation`, `tty_sudo`) and `elevation_handoff` without this client calling `plans.decide`: `handoff` is never called and the plan view shows `Waiting for sudo in another terminal`.
- `ctrl+d leaves without cancelling` — no `conversations.cancel` call; `run()` resolves `0`.
- `double ctrl+c cancels the running conversation`; a single press does not.
- `reconnects after the daemon restarts` — `client.disconnect()`; the second `connect` returns a fresh fake; `events.subscribe` and `conversations.get` are called again.
- `ctrl+t switcher loads the selected conversation`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/tui/app.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the contract above; dispatch `tui` and `attach` from `main.ts`.

- [ ] **Step 4: Run tests, typecheck, and a manual smoke**

Run: `npm run typecheck && npm test`
Expected: PASS.
Manual (with a configured provider): `node apps/cli/dist/main.js` → ask a question, `ctrl+t`, `ctrl+o`, `ctrl+d`; then `node apps/cli/dist/main.js tasks`.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): add interactive pi-tui app with switcher, task bar, disclosures, inline plan checks, and sudo handoff"`

---

### Task 11: `tilde setup` — Pi Auth Detection, OAuth (Browser & Headless), API Keys, Local Models

**Files:**
- Create: `apps/cli/src/commands/setup.ts`
- Modify: `apps/cli/src/main.ts`, `apps/cli/src/tui/app.ts` (wire `onNeedsSetup`)
- Test: `apps/cli/src/commands/setup.test.ts`

**Interfaces:**
- Consumes: `select`, `confirm`, `input`, `secret`, `PromptCancelledError` (Task 8); `probeSystemdUser`, `runCommand` (Task 5); RPC `auth.detectPi`, `auth.listProviders`, `auth.setApiKey`, `auth.startOAuth`, `auth.submitOAuthCode`, `auth.cancelOAuth`, `auth.probeLocal`, `config.get`, `config.update`, `profile.get`; `ConnectionEvent` (Task 1).
- Produces: `runSetup(ctx: CliContext, cmd: Extract<CliCommand, { kind: 'setup' }>, io?: PromptIO): Promise<number>` and `runOAuthFlow(client: DaemonClient, providerId: string, io: PromptIO, options: { openBrowser: (url: string) => Promise<void> }): Promise<'completed' | 'cancelled'>`.
  - **Step 1 — connect a provider.** `auth.detectPi`; if `found` with configured providers: `Found your Pi sign-ins at <path> (<ids>). Use them?` (default yes) ⇒ skip to model choice restricted to configured providers. An `error` (e.g. `INVALID_AUTH_FILE`) is shown calmly and setup continues. Otherwise `select`: *Sign in with a subscription* (providers with `supportsOAuth`) / *Paste an API key* (builtin providers) / *Use a local model (Ollama, llama.cpp)*.
  - **OAuth:** register `client.onEvent` **before** calling `auth.startOAuth`, buffering `ConnectionEvent`s (a fast completion can arrive before the response). Print `authUrl` and `instructions`; if `deviceCode`, print `Code: <deviceCode>` prominently. `openBrowser(url)` runs `xdg-open` only when `DISPLAY` or `WAYLAND_DISPLAY` is set and `SSH_CONNECTION` is not. When `acceptsManualCode` (or `authUrl` without `deviceCode`), concurrently `input('Paste the code or final redirect URL here (or finish in the browser)')` and send it with `auth.submitOAuthCode`. The first matching `oauth_completed` ⇒ `'completed'`; `oauth_failed` ⇒ show the error and offer retry / choose another method; Ctrl+C ⇒ `auth.cancelOAuth`, `'cancelled'`.
  - **API key:** `secret('API key for <name>')` ⇒ `auth.setApiKey`; the key is never echoed, logged, or included in thrown messages.
  - **Local:** `auth.probeLocal`; candidates grouped by `baseUrl` into `select`; none found ⇒ `input('Endpoint URL', { defaultValue: 'http://127.0.0.1:11434/v1' })` and probe that one endpoint (the daemon rejects non-loopback). Persist with `config.update({ customProviders: [...existing without same id, { id: 'local-<slug of name>', name, baseUrl, api: 'openai-completions', models, keyless: true }] })`.
  - **Step 2 — default model.** From the chosen provider's `models`: `input('Model (type to filter, Enter for <first>)')` then `select` among up to 15 matches; `config.update({ defaultProvider, defaultModel })`.
  - **Step 3 — machine & autostart.** `profile.get` one-line summary (`CachyOS · Hyprland (Wayland) · pacman, paru · 64 GB`). If `probeSystemdUser` shows the unit installed but not enabled: `confirm('Start Tilde automatically at login with systemd --user?', true)` ⇒ `systemctl --user enable --now tilde-agentd.service`. If systemd is available but the unit is not installed: hint `scripts/install.sh --headless installs the optional unit`.
  - Finish: `You're all set. Try: tilde ask "what is using my disk?"`, exit 0. `PromptCancelledError` ⇒ exit 130. (The DE/WM shortcut snippet from §6.6 step 2 belongs to the desktop onboarding in Milestone 3.)
  - **Non-interactive:** `--provider X --api-key-stdin [--model Y]` reads the key from stdin (trimmed), `auth.setApiKey`, then sets defaults (model defaults to the provider's first). `--provider X --model Y` alone requires X to be configured. No TTY and no flags ⇒ `UsageError('setup is interactive; for scripts use --provider <id> --api-key-stdin [--model <id>]')`.

- [ ] **Step 1: Write failing tests** (`FakeDaemonClient`, `PassThrough` IO)

- `uses detected Pi credentials` — `auth.detectPi` → `{ found: true, providers: ['anthropic'] }`; answers `\n` (yes), then model `\n`; `config.update` gets `{ defaultProvider: 'anthropic', defaultModel: <first model> }`.
- `headless OAuth with a pasted redirect URL` — `auth.startOAuth` → `{ sessionId: 's1', authUrl: 'https://auth.example/x', instructions: '…', acceptsManualCode: true }`; input `http://localhost:1455/cb?code=abc\n`; `auth.submitOAuthCode` gets `{ sessionId: 's1', code: 'http://localhost:1455/cb?code=abc' }`; then the fake emits `oauth_completed` for `s1` → flow completes; `openBrowser` not called when `SSH_CONNECTION` is set.
- `OAuth completion arriving before the start response is not lost` — fake emits `oauth_completed` synchronously before resolving `auth.startOAuth`; flow still completes.
- `device-code OAuth prints the code and waits for completion` — no `auth.submitOAuthCode` call.
- `Ctrl+C during OAuth cancels the session` — input stream ends ⇒ `auth.cancelOAuth { sessionId: 's1' }`, exit 130.
- `API key input is masked and never echoed` — output stream does not contain the key; `auth.setApiKey` gets it.
- `local probe persists a keyless custom provider` — candidates `[{ name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'qwen3:8b' }]` ⇒ `config.update.customProviders[0]` equals `{ id: 'local-ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', models: ['qwen3:8b'], keyless: true }`.
- `non-interactive --api-key-stdin` and `no tty without flags is a usage error`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/cli/dist/commands/setup.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** the contract above; in `runTui`, `onNeedsSetup` stops nothing (setup runs before `tui.start()`), calls `runSetup`, and returns `exitCode === 0`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(cli): add tilde setup with Pi auth detection, browser and headless OAuth, API keys, and local model probing"`

---

### Task 12: Headless Installer, Optional systemd Unit, Dependency Gate, CI, README & Pages

**Files:**
- Create: `scripts/install.sh` (mode `0755`), `packaging/systemd/tilde-agentd.service`, `scripts/check-headless-deps.mjs`, `scripts/check-headless-deps.test.mjs`, `scripts/install.test.mjs`
- Modify: `.github/workflows/ci.yml`, `README.md`, `docs/site/index.html`, `SECURITY.md` (TTY handoff paragraph), root `package.json` (add `"build:core": "npm run build"`, the spec §6.7 alias)
- Test: `scripts/check-headless-deps.test.mjs`, `scripts/install.test.mjs` (picked up by `scripts/run-tests.mjs`)

**Interfaces:**
- Consumes: built `apps/cli/dist/main.js`, `apps/daemon/dist/main.js`; `tilde daemon stop|start`.
- Produces:
  - `packaging/systemd/tilde-agentd.service`:
    ```ini
    [Unit]
    Description=Tilde local Linux assistant daemon
    Documentation=https://github.com/Odiobill/tilde

    [Service]
    Type=simple
    ExecStart=/bin/sh -lc 'exec "$0" --foreground' @TILDE_AGENTD_BIN@
    Restart=on-failure
    RestartSec=2

    [Install]
    WantedBy=default.target
    ```
    (`sh -l` so the daemon sees the user's login `PATH`, matching the spec's "real user environment".)
  - `scripts/install.sh [--headless] [--prefix DIR] [--no-systemd] [--print-unit] [-h|--help]`:
    - POSIX `sh`, `set -eu`. Default mode headless; `--desktop` ⇒ `Desktop install arrives with Milestone 3.` exit 2; unknown flag ⇒ exit 2.
    - Preflight: `node` ≥ 22.19.0 and `npm` present, else print the distro-specific install hint (`pacman -S nodejs npm`, `apt install nodejs npm` + NodeSource note for Debian 12/Ubuntu 22.04 whose repo Node is too old, `dnf install nodejs`, `zypper install nodejs22`) and exit 1. Never checks for or invokes a C/C++ compiler, CMake, Rust, or GUI packages.
    - `PREFIX` default `$HOME/.local`; `LIB="$PREFIX/lib/tilde"`, `BIN="$PREFIX/bin"`.
    - Build in the repo: `npm ci --ignore-scripts --no-audit --no-fund && npm run build`.
    - If `$BIN/tilde` exists: `"$BIN/tilde" daemon stop || true`.
    - Stage `"$LIB.new"`: copy root `package.json` + `package-lock.json`, and `package.json` + `dist/` of `packages/{protocol,linux,core}` and `apps/{daemon,cli}`; inside it `npm ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund`; swap atomically (`$LIB` → `$LIB.old`, `$LIB.new` → `$LIB`, remove `$LIB.old`).
    - Launchers `$BIN/tilde` and `$BIN/tilde-agentd`: `#!/bin/sh` + `exec "<absolute node path>" "$LIB/apps/<cli|daemon>/dist/main.js" "$@"` (absolute node path resolved at install time so systemd and non-login shells find it).
    - systemd: unless `--no-systemd`, when `systemctl --user show-environment` succeeds, render the unit (replace `@TILDE_AGENTD_BIN@` with `$BIN/tilde-agentd`) to `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/tilde-agentd.service` (replacing any previous one), `daemon-reload`, `enable --now`. Otherwise print `systemd --user not available — tilde starts tilde-agentd on demand.`
    - Print a `PATH` hint when `$BIN` is not on `PATH`, then `Next: tilde setup`.
    - `--print-unit` prints the rendered unit for the given `--prefix` and exits 0 (used by tests).
  - `scripts/check-headless-deps.mjs` (exit 0 clean, 1 with one line per violation), checking the installed tree and lockfile:
    1. No `binding.gyp` anywhere under `node_modules/`, `packages/`, `apps/daemon/`, `apps/cli/`.
    2. `.node` binaries only under the allowlist `node_modules/@earendil-works/pi-tui/native/` (upstream optional X11 clipboard prebuilds, loaded lazily only when `DISPLAY` is set; never compiled).
    3. `hasInstallScript` lockfile entries only in the allowlist `['node_modules/protobufjs']` (pure-JS postinstall notice; installs use `--ignore-scripts` regardless).
    4. No lockfile package named `electron`, `node-gyp`, `node-pty`, `nan`, `node-addon-api`, `prebuild-install`, `cmake-js`, `@napi-rs/cli`, or starting with `@tauri-apps/`.
    5. No `Cargo.toml` or `CMakeLists.txt` in `packages/` or `apps/daemon|cli`.
    Accepts `--root <dir>` for tests.
  - `.github/workflows/ci.yml`: `verify` job (Node 22 and 24) uses `npm ci --ignore-scripts`, then `node scripts/check-headless-deps.mjs`, `npm run typecheck`, `npm test`. New `headless-install` job: `runs-on: ubuntu-latest`, `container: node:22-bookworm-slim` (Debian 12, no compiler), installs `sudo util-linux` only, asserts `! command -v gcc && ! command -v cc && ! command -v cmake && ! command -v cargo`, creates a non-root user, and as that user runs `scripts/install.sh --headless --prefix "$HOME/.local" --no-systemd`, then `tilde --version`, `tilde daemon start`, `tilde daemon status`, `tilde doctor --json | node -e '<assert daemon.running === true>'`, `tilde tasks --json`, `tilde daemon stop`.
  - `README.md`: what Tilde is; headless install (one command); `tilde setup`; command reference table for every subcommand from §6.5; how root plans work over SSH (client-hosted `sudo`, `setsid`, survives disconnect, Skip/Leave paused); optional systemd and the `loginctl enable-linger` note for servers; development commands.
  - `docs/site/index.html`: add a headless install + `tilde` quickstart section in the existing Warm Paper & Ink styling (this also triggers `pages.yml`).

- [ ] **Step 1: Write failing tests**

- `check-headless-deps.test.mjs`: build fixture roots in a temp dir — clean fixture ⇒ exit 0; fixtures adding `node_modules/foo/binding.gyp`, `node_modules/bar/build/Release/x.node`, lock entry `node_modules/sharp` with `hasInstallScript: true`, lock entry `node_modules/electron`, and `apps/cli/Cargo.toml` ⇒ exit 1 with one violation line each; `node_modules/@earendil-works/pi-tui/native/linux/prebuilds/linux-x64/linux-platform-x11.node` alone ⇒ exit 0. Plus: running against the real repo root exits 0.
- `install.test.mjs`: `sh -n scripts/install.sh` exits 0; `--help` exits 0 and mentions `--headless`, `--prefix`, `--no-systemd`; `--desktop` exits 2; `--bogus` exits 2; `--print-unit --prefix /opt/t` output contains `ExecStart=/bin/sh -lc 'exec "$0" --foreground' /opt/t/bin/tilde-agentd` and `WantedBy=default.target`; the script text contains no `gcc`, `g++`, `cmake`, `cargo`, `rustc`, `webkit`, or `gtk` (case-insensitive).

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/check-headless-deps.test.mjs scripts/install.test.mjs`
Expected: FAIL (files missing).

- [ ] **Step 3: Implement** the installer, unit, gate, CI, README, site, and SECURITY paragraph as specified.

- [ ] **Step 4: Verify locally**

Run: `npm run typecheck && npm test && node scripts/check-headless-deps.mjs`
Expected: PASS, gate prints nothing and exits 0.
Run: `scripts/install.sh --headless --prefix "$(mktemp -d)" --no-systemd`, then the printed `tilde --version`, `tilde daemon start`, `tilde daemon status`, `tilde daemon stop`.
Expected: each exits 0; `status` shows `running · on demand`.
Run (if available): `actionlint`.
Expected: no findings.

- [ ] **Step 5: Commit**

`git commit -m "feat: add portable headless installer, optional systemd unit, zero-native dependency gate, and v2 CLI docs"`

---

## Definition of Done (whole milestone)

- `npm run typecheck && npm test` green on Node 22 and 24; `node scripts/check-headless-deps.mjs` exits 0.
- The `headless-install` CI job passes in `node:22-bookworm-slim` with no compiler present; the Pages workflow deploys the updated site.
- Manual check on a real machine with `sudo`: in `tilde`, ask for something needing root (e.g. "install htop with the system package manager"), Proceed, enter the password at `sudo`'s own prompt, close the terminal right after authenticating; reopen, run `tilde attach <id>`, and see the completed plan with its log and exit code.
