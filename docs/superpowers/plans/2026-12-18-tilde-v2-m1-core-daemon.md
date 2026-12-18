# Tilde v2 — Milestone 1: Pure-TS Core, Linux Engine & Daemon Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Tilde v0.1 with a clean, pure-TypeScript Milestone 1 backend (`packages/protocol`, `packages/linux`, `packages/core`, `apps/daemon`) delivering a working, crash-resilient `tilde-agentd` over Unix socket IPC with latest Pi Durable (`^1.8`), Pi AI, CodeMode, machine awareness, living memory, parallel conversations, and prudent Plan Checks with elevation brokering.

**Architecture:** Four focused ESM TypeScript workspaces (`protocol` → `linux` → `core` → `daemon`) with zero C++ Node addons and zero GUI libraries. `@earendil-works/pi-durable` on Node's built-in `openNodeSqliteStorage` owns durable conversations, concurrent runs, and QuickJS/WASM CodeMode replay; `packages/linux` owns real-environment tools, frozen Plan Check execution, and `pkexec`/TTY `sudo` brokering; `apps/daemon` serves NDJSON JSON-RPC 2.0 + streaming events over a `0700`/`0600` Unix domain socket.

**Tech Stack:** Node.js `>=22` (built-in `node:test`, `node:sqlite`), TypeScript 5.9+, `@earendil-works/pi-durable@^1.8`, `@earendil-works/pi-ai@^1.8`, `@earendil-works/pi-codemode@^1.8`, `@earendil-works/chord@^1.8`, `typebox`.

**Spec:** [docs/superpowers/specs/2026-12-18-tilde-v2-design.md](../specs/2026-12-18-tilde-v2-design.md)

*(Scope note: Per the spec's 3-milestone structure, Milestone 2 (`apps/cli` + `@earendil-works/pi-tui` + headless `install.sh`) and Milestone 3 (`apps/desktop` Tauri v2 Warm Paper & Ink GUI + desktop `install.sh`) will each get their own standalone plan once Milestone 1's daemon and IPC contract are verified green.)*

## Global Constraints

- **Platform:** Any recent Linux distribution (desktop Wayland/X11 and headless/container servers).
- **Runtime & Build:** Node.js `>=22` LTS, pure TypeScript/ESM, **zero custom C++ Node addons**, **zero Rust/CMake/GUI dependencies** for core/daemon.
- **Clean Slate:** Remove all v0.1 legacy packages, C++ addons, Qt GUI, qualification harness, outdated docs/site, Arch PKGBUILD, and legacy CI workflows; no v0.1 on-disk state migration.
- **Paths & Security:** Data in `$XDG_DATA_HOME/tilde/` (`state.sqlite`, `memory.md`, `runs/`), config in `$XDG_CONFIG_HOME/tilde/config.json`, socket in `$XDG_RUNTIME_DIR/tilde/agentd.sock` (fallback `/tmp/tilde-<uid>/agentd.sock`), `0700` dirs, `0600` socket and auth files, shared compatibility with `~/.pi/agent/auth.json`.
- **Trust & Elevation:** Real user environment (no stripped `PATH`, no folder jails); `shell_run` blocks ambient root (`SUDO_ASKPASS=/bin/false`, no TTY); root and high-impact destructive work require a frozen inspectable Plan Check executed deterministically on `Proceed`; passwords never touch Tilde or IPC.
- **Parallelism & Durability:** Multiple concurrent active conversations (no global single-run lock); crash recovery resumes safe work and marks interrupted side-effecting steps `interrupted` without blind replay.
- **License:** Original Tilde code remains MIT licensed.

## Review Focus

1. **Missing `XDG_RUNTIME_DIR` or stale/hijacked socket directory:** Unset `XDG_RUNTIME_DIR` must fall back to `/tmp/tilde-<uid>/agentd.sock`, refuse symlinked or non-owner directories, unlink a dead stale socket on startup, and refuse to clobber a live daemon. *(Pinned in Task 2 & Task 8 tests.)*
2. **Ambient root leak or catastrophic deletion in `shell_run`:** `shell_run` must block interactive `sudo` prompts (`SUDO_ASKPASS=/bin/false`, `stdin: 'ignore'`) and reject catastrophic targets (`$HOME`, `~/.ssh`, `/`) with `GUARDRAIL_REQUIRES_PLAN` directing the agent to `propose_plan`. *(Pinned in Task 4 tests.)*
3. **Plan Check mutation, double-approval, or blind crash replay:** `Proceed` must execute the exact frozen payload committed at `propose_plan` time, reject duplicate decisions on settled plans, and mark plans whose process vanished without an exit receipt as `interrupted` on restart rather than re-running them. *(Pinned in Task 5 & Task 8 tests.)*
4. **Concurrent conversation starvation:** A slow shell command or pending Plan Check in conversation A must not block starting, streaming, and finishing a quick question in conversation B. *(Pinned in Task 7 & Task 8 tests.)*
5. **Corrupt/missing `~/.pi/agent/auth.json`, secret leakage, or hanging local probe:** Missing or invalid JSON auth files must return structured status without crashing or leaking secret values in errors/responses, and localhost model probing must time out within `<1s` without external network calls. *(Pinned in Task 6 tests.)*

---

## File Map

```text
package.json                                    # Root workspace (packages/*, apps/daemon) + scripts
tsconfig.base.json                              # Shared strict ESM TS compiler config
tsconfig.json                                   # Project references across workspaces
packages/protocol/
  package.json, tsconfig.json
  src/paths.ts                                  # XDG + /tmp fallback path resolution & 0700 private dir checks
  src/types.ts                                  # IPC RPC methods, events, PlanCheck, Profile, Auth, Config types
  src/framing.ts                                # NDJSON frame encoder & streaming line decoder
  src/index.ts
  src/paths.test.ts, src/framing.test.ts
packages/linux/
  package.json, tsconfig.json
  src/profiler.ts                               # MachineProfile collector + /etc/os-release & env parsers
  src/memory.ts                                 # Atomic living memory.md store
  src/guardrails.ts                             # Lightweight catastrophic-target guardrails
  src/shell.ts                                  # Streaming user-env shell runner (no TTY, SUDO_ASKPASS=/bin/false)
  src/files.ts                                  # Direct user-env read/write/edit/list helpers
  src/plans.ts                                  # Frozen PlanCheckPayload store & crash reconciliation
  src/elevation.ts                              # Deterministic plan executor (user / pkexec / client-hosted TTY sudo)
  src/codemode-namespaces.ts                    # Read-oriented Linux inspection tools for pi-durable/codemode
  src/index.ts
  src/*.test.ts
packages/core/
  package.json, tsconfig.json
  src/config.ts                                 # XDG config.json store
  src/auth.ts                                   # Pi auth.json compatible AuthManager + pi-ai Models factory + redaction
  src/local-probe.ts                            # Loopback Ollama/llama.cpp OpenAI-compatible prober
  src/prompt.ts                                 # Tilde persona, prudence rules, profile + memory system prompt
  src/tools.ts                                  # defineTool registrations + createCodemodeExtension wiring
  src/engine.ts                                 # TildeEngine: Pi Durable Harness + parallel runs + event bus
  src/index.ts
  src/*.test.ts
apps/daemon/
  package.json, tsconfig.json
  src/rpc.ts                                    # JSON-RPC 2.0 method dispatcher + subscription manager
  src/server.ts                                 # Unix socket server, stale-socket recovery, graceful shutdown
  src/main.ts                                   # tilde-agentd CLI entrypoint
  src/server.test.ts                            # End-to-end IPC, parallel run, plan approval & restart recovery tests
```

---

### Task 1: Clean-Slate Workspace Refactor & Pi `^1.8` Upgrade

**Files:**
- Remove legacy v0.1 directories/files: `apps/gui`, `apps/desktop-bridge`, `apps/daemon` (old), `packages/agent`, `packages/config`, `packages/credentials`, `packages/protocol` (old), `packages/tools`, `packages/transport`, `tests/integration`, `tests/release`, `tests/qualification`, `packaging/arch`, `packaging/release`, `packaging/licenses`, `docs/public`, `docs/site`, `.github/workflows`, `experiments`, `scripts`, `CMakeLists.txt`, `.node-version`, `THIRD_PARTY_NOTICES.md`. (Keep `LICENSE`, `README.md`, `.gitignore`, `docs/superpowers/`.)
- Create: `package.json`, `tsconfig.base.json`, `tsconfig.json`
- Test: `scripts/verify-pi-stack.test.mjs` (temporary/smoke verification ensuring latest Pi `^1.8` packages and `openNodeSqliteStorage` load cleanly under Node 22+ with zero native addons)

**Interfaces:**
- Produces: Workspace scripts `npm run build`, `npm run typecheck`, `npm test`; installed `@earendil-works/pi-durable@^1.8`, `@earendil-works/pi-ai@^1.8`, `@earendil-works/pi-codemode@^1.8`, `@earendil-works/chord@^1.8`, `typebox`.

- [ ] **Step 1: Remove legacy v0.1 files cleanly**

Remove all legacy v0.1 directories listed in **Files** above while preserving `LICENSE`, `README.md`, `.gitignore`, and `docs/superpowers/`.

- [ ] **Step 2: Create root `package.json`, `tsconfig.base.json`, and `tsconfig.json`**

Configure root `package.json` with:
- `"version": "2.0.0-alpha.1"`, `"type": "module"`, `"engines": { "node": ">=22.0.0" }`
- `"workspaces": ["packages/*", "apps/*"]`
- Scripts: `"build": "tsc -b"`, `"typecheck": "tsc -b --noEmit"`, `"test": "npm run build && node --test 'packages/*/dist/**/*.test.js' 'apps/*/dist/**/*.test.js'"`, `"clean": "rm -rf packages/*/dist apps/*/dist packages/*/tsconfig.tsbuildinfo apps/*/tsconfig.tsbuildinfo"`
- `devDependencies`: `typescript`, `@types/node`

Configure `tsconfig.base.json` with `"target": "ES2024"`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, `"declaration": true`, `"composite": true`, `"sourceMap": true`.

- [ ] **Step 3: Install latest `@earendil-works/pi-*` `^1.8` dependencies**

Run: `npm install --workspace=packages/core` (or root install once package manifests exist, or install pinned `^1.8` packages into root/workspaces via `npm install @earendil-works/pi-durable@^1.8 @earendil-works/pi-ai@^1.8 @earendil-works/pi-codemode@^1.8 @earendil-works/chord@^1.8 typebox`)
Expected: Exit 0, `node_modules/@earendil-works/pi-durable/package.json` version `>= 1.8.0`, zero `node-gyp` / C++ native compilation.

- [ ] **Step 4: Write and run Pi stack smoke test**

Create `scripts/verify-pi-stack.test.mjs` asserting:
- `import('@earendil-works/pi-durable')` exports `Harness`, `createRegistry`, `defineTool`, `MemoryStorage`
- `import('@earendil-works/pi-durable/storage/sqlite/node')` exports `openNodeSqliteStorage`
- `import('@earendil-works/pi-durable/codemode')` exports `createCodemodeExtension`
- `import('@earendil-works/pi-ai/models')` exports `createModels`, `createProvider`
- `openNodeSqliteStorage(':memory:')` opens and closes cleanly.

Run: `node --test scripts/verify-pi-stack.test.mjs`
Expected: PASS (1 passing test).

- [ ] **Step 5: Commit (if in git repo)**

Stage and commit: `"chore: clean slate v2 workspace and upgrade Pi stack to 1.8.x"`.

---

### Task 2: Shared IPC Protocol & Runtime Paths (`packages/protocol`)

**Files:**
- Create: `packages/protocol/package.json`, `packages/protocol/tsconfig.json`
- Create: `packages/protocol/src/paths.ts`, `packages/protocol/src/types.ts`, `packages/protocol/src/framing.ts`, `packages/protocol/src/index.ts`
- Test: `packages/protocol/src/paths.test.ts`, `packages/protocol/src/framing.test.ts`

**Interfaces:**
- Consumes: Node built-ins (`node:path`, `node:os`, `node:fs/promises`).
- Produces (`@tilde/protocol`):
  - `RuntimePaths`: `{ dataDir: string; stateDbPath: string; memoryPath: string; runsDir: string; configDir: string; configPath: string; defaultPiAuthPath: string; socketDir: string; socketPath: string }`
  - `resolveRuntimePaths(env?: NodeJS.ProcessEnv, uid?: number): RuntimePaths`
  - `ensurePrivateDir(dirPath: string, expectedUid?: number): Promise<void>` (creates with `0700`, verifies non-symlink, owner UID, and mode `& 0o077 === 0`)
  - `encodeFrame(message: JsonRpcMessage): string`
  - `createFrameDecoder(onMessage: (msg: unknown) => void, onError: (err: Error) => void, maxLineBytes?: number): (chunk: Buffer | string) => void`
  - Protocol types: `MachineProfile`, `ProviderAuthStatus`, `LocalModelCandidate`, `TildeConfig`, `PlanStep` (`{ kind: 'shell'; command: string; cwd?: string } | { kind: 'write_file'; path: string; content: string } | { kind: 'edit_file'; path: string; oldText: string; newText: string }`), `PlanCheckPayload`, `PlanDecision` (`'proceed' | 'skip'`), `ElevationMode` (`'pkexec' | 'tty_sudo' | 'none'`), `ElevationHandoff`, `ConversationSummary`, `ConversationMessage`, `ActivityItem`, `TaskSummary`, `DaemonEvent`, `JsonRpcRequest`, `JsonRpcResponse`, `JsonRpcNotification`.

- [ ] **Step 1: Write failing tests in `packages/protocol/src/paths.test.ts` and `packages/protocol/src/framing.test.ts`**

Test assertions to pin (including **Review Focus #1**):
- `resolveRuntimePaths` uses `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` when set to absolute paths.
- When `XDG_RUNTIME_DIR` is unset or relative, `socketDir` falls back to `/tmp/tilde-<uid>` and `socketPath` to `/tmp/tilde-<uid>/agentd.sock`.
- `ensurePrivateDir` creates a directory with mode `0700`.
- `ensurePrivateDir` throws `UNSAFE_PRIVATE_DIR` when target path is a symlink or has group/other permissions (`0755`) that cannot be trusted (or refuses symlinks outright via `lstat`).
- `createFrameDecoder` reassembles chunked UTF-8 multi-byte lines, ignores empty trailing newlines, reports malformed JSON via `onError` without crashing subsequent frames, and rejects lines exceeding `maxLineBytes` (default 16 MiB).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/protocol/dist/paths.test.js packages/protocol/dist/framing.test.js`
Expected: FAIL (modules/functions not implemented).

- [ ] **Step 3: Implement `paths.ts`, `types.ts`, `framing.ts`, and `index.ts`**

Implement the exact signatures in **Interfaces** above. In `ensurePrivateDir`, create with `mkdir(..., { recursive: true, mode: 0o700 })`, then `lstat` the target directory and reject if `isSymbolicLink()` or `!isDirectory()` or `uid !== expectedUid`; chmod to `0o700` if needed and re-verify `(mode & 0o077) === 0`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test packages/protocol/dist/paths.test.js packages/protocol/dist/framing.test.js`
Expected: PASS.

- [ ] **Step 5: Commit (if in git repo)**

Stage `packages/protocol` and root `tsconfig.json`; commit `"feat(protocol): add XDG paths, private dir checks, NDJSON framing, and IPC types"`.

---

### Task 3: Machine Profiler & Living Memory (`packages/linux`)

**Files:**
- Create: `packages/linux/package.json`, `packages/linux/tsconfig.json`
- Create: `packages/linux/src/profiler.ts`, `packages/linux/src/memory.ts`
- Test: `packages/linux/src/profiler.test.ts`, `packages/linux/src/memory.test.ts`

**Interfaces:**
- Consumes: `MachineProfile`, `ensurePrivateDir` from `@tilde/protocol`.
- Produces (`@tilde/linux`):
  - `parseOsRelease(raw: string): { id: string; name: string; version: string; prettyName: string }`
  - `detectDesktopSession(env: NodeJS.ProcessEnv): { sessionType: 'wayland' | 'x11' | 'headless'; desktop: string }`
  - `collectMachineProfile(options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<MachineProfile>` (bounded `<500ms` per probe, never throws on missing optional commands like `lspci` or `pactl`)
  - `formatProfileForPrompt(profile: MachineProfile): string`
  - `MemoryStore`: `{ read(): Promise<string>; write(content: string): Promise<void>; append(note: string): Promise<string> }`
  - `createMemoryStore(memoryPath: string, maxBytes?: number): MemoryStore` (default `maxBytes = 131072`)

- [ ] **Step 1: Write failing tests in `packages/linux/src/profiler.test.ts` and `packages/linux/src/memory.test.ts`**

Test assertions:
- `parseOsRelease` parses CachyOS, Debian 12, Ubuntu 24.04, and Fedora `os-release` samples (handling quoted values and missing `VERSION_ID` on rolling distros).
- `detectDesktopSession` detects Hyprland (`HYPRLAND_INSTANCE_SIGNATURE`), Sway (`SWAYSOCK`), GNOME/KDE (`XDG_CURRENT_DESKTOP` + `XDG_SESSION_TYPE`), and `headless` when no display env vars exist.
- `collectMachineProfile()` completes in `<1000ms` on the live host and populates `hostname`, `distro`, `kernel`, `arch`, `initSystem`, `packageManagers`, `session`, `shell`, `cpuModel`, `memoryGb`.
- `createMemoryStore` returns empty string when `memory.md` does not exist yet, writes atomically (`tmp` + `rename`) with `0600` mode, preserves manual user edits across `append()`, and rejects writes exceeding `maxBytes` with `MEMORY_TOO_LARGE`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/linux/dist/profiler.test.js packages/linux/dist/memory.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `profiler.ts` and `memory.ts`**

Probe package managers by checking `PATH` executables (`pacman`, `paru`, `yay`, `apt-get`, `dnf`, `zypper`, `apk`, `flatpak`, `nix`, `snap`), detect init system via `/run/systemd/system`, `/run/openrc`, `/run/runit`, or `/.dockerenv` / container env, read CPU/RAM/disk via `node:os` + `statfs`, and detect GPU/audio/network via fast bounded probes with safe fallbacks.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test packages/linux/dist/profiler.test.js packages/linux/dist/memory.test.js`
Expected: PASS.

- [ ] **Step 5: Commit (if in git repo)**

Commit `"feat(linux): add machine profiler and atomic living memory store"`.

---

### Task 4: User-Environment Shell Runner, File Tools & Guardrails (`packages/linux`)

**Files:**
- Create: `packages/linux/src/guardrails.ts`, `packages/linux/src/shell.ts`, `packages/linux/src/files.ts`
- Test: `packages/linux/src/guardrails.test.ts`, `packages/linux/src/shell.test.ts`, `packages/linux/src/files.test.ts`

**Interfaces:**
- Consumes: Node built-ins (`node:child_process`, `node:fs/promises`, `node:path`).
- Produces (`@tilde/linux`):
  - `GuardrailVerdict`: `{ allowed: true } | { allowed: false; code: 'GUARDRAIL_REQUIRES_PLAN'; reason: string }`
  - `checkCommandGuardrails(command: string, homeDir: string): GuardrailVerdict`
  - `ShellRunOptions`: `{ command: string; cwd?: string; timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void }`
  - `ShellRunResult`: `{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; durationMs: number }`
  - `runUserShell(options: ShellRunOptions): Promise<ShellRunResult>`
  - `readFileSlice(filePath: string, options?: { startLine?: number; endLine?: number; maxBytes?: number }): Promise<{ content: string; totalLines: number; truncated: boolean }>`
  - `writeFileFull(filePath: string, content: string): Promise<{ bytesWritten: number }>`
  - `editFilePatch(filePath: string, oldText: string, newText: string): Promise<{ replacements: number }>`
  - `listDirectory(dirPath: string, options?: { maxEntries?: number }): Promise<Array<{ name: string; kind: 'file' | 'dir' | 'symlink' | 'other'; size: number }>>`

- [ ] **Step 1: Write failing tests in `guardrails.test.ts`, `shell.test.ts`, `files.test.ts`**

Test assertions to pin (including **Review Focus #2**):
- `checkCommandGuardrails` rejects `rm -rf ~`, `rm -rf $HOME`, `rm -rf /`, `rm -rf ~/.ssh`, `rm -rf /home/user/.ssh/`, and raw block-device wipes (`dd of=/dev/sda`, `mkfs.ext4 /dev/nvme0n1`) with `GUARDRAIL_REQUIRES_PLAN`, while allowing ordinary commands (`rm -rf /tmp/build`, `ls -la ~/.ssh`, `systemctl status bluetooth`, `pacman -Qs pipewire`).
- `runUserShell` preserves real user `PATH` and `HOME`, streams `stdout`/`stderr` via `onOutput`, enforces `timeoutMs` and `AbortSignal` by terminating the detached child process group (`process.kill(-pid, 'SIGTERM')`), and truncates output cleanly at `maxOutputBytes`.
- **Ambient root prevention test:** `runUserShell` sets `SUDO_ASKPASS=/bin/false`, `GIT_TERMINAL_PROMPT=0`, and `stdin: 'ignore'`; executing `env` verifies `SUDO_ASKPASS=/bin/false` and running a simulated askpass/tty-check command fails immediately without hanging.
- `files.ts` reads line ranges, creates parent dirs on `writeFileFull`, rejects ambiguous/missing `oldText` in `editFilePatch`, and lists directory entries cleanly without folder-jail restrictions.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/linux/dist/guardrails.test.js packages/linux/dist/shell.test.js packages/linux/dist/files.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `guardrails.ts`, `shell.ts`, and `files.ts`**

Spawn the user shell (`env.SHELL || '/bin/bash'`) with `['-lc', command]` (or `['-c', command]` inheriting full user `process.env` — prefer `['-c', command]` with full inherited `process.env` so startup scripts don't print MOTD noise into tool output while keeping the full user `PATH` and env!), `detached: true`, `stdio: ['ignore', 'pipe', 'pipe']`, and `SUDO_ASKPASS: '/bin/false'`. Kill `-child.pid` on timeout or abort.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test packages/linux/dist/guardrails.test.js packages/linux/dist/shell.test.js packages/linux/dist/files.test.js`
Expected: PASS.

- [ ] **Step 5: Commit (if in git repo)**

Commit `"feat(linux): add user-env shell runner, file tools, and catastrophic guardrails"`.

---

### Task 5: Frozen Plan Store, Elevation Broker & CodeMode Linux Namespaces (`packages/linux`)

**Files:**
- Create: `packages/linux/src/plans.ts`, `packages/linux/src/elevation.ts`, `packages/linux/src/codemode-namespaces.ts`, `packages/linux/src/index.ts`
- Test: `packages/linux/src/plans.test.ts`, `packages/linux/src/elevation.test.ts`, `packages/linux/src/codemode-namespaces.test.ts`

**Interfaces:**
- Consumes: `PlanCheckPayload`, `PlanStep`, `PlanDecision`, `ElevationMode`, `ElevationHandoff`, `ensurePrivateDir` from `@tilde/protocol`; `runUserShell`, `writeFileFull`, `editFilePatch`, `readFileSlice`, `listDirectory`, `collectMachineProfile` from Task 3–4.
- Produces (`@tilde/linux`):
  - `PlanStore`:
    - `create(input: { conversationId: string; summary: string; warning?: string; requiresRoot: boolean; steps: PlanStep[] }): Promise<PlanCheckPayload>`
    - `get(planId: string): Promise<PlanCheckPayload | undefined>`
    - `list(conversationId?: string): Promise<PlanCheckPayload[]>`
    - `transition(planId: string, expectedStatus: PlanCheckPayload['status'] | PlanCheckPayload['status'][], next: Partial<PlanCheckPayload>): Promise<PlanCheckPayload>` (throws `PLAN_ALREADY_SETTLED` if status does not match)
    - `reconcileInterrupted(): Promise<PlanCheckPayload[]>`
  - `renderPlanShellScript(steps: PlanStep[]): string` (compiles frozen `PlanStep[]` into a single `set -euo pipefail` script with safe heredocs/patches so root plans execute in one elevated call with verbatim fidelity)
  - `ElevationBroker`:
    - `executePlan(planId: string, options: { mode: ElevationMode; pkexecBin?: string; onOutput?: (chunk: string) => void; onElevationHandoff?: (handoff: ElevationHandoff) => void; signal?: AbortSignal }): Promise<PlanCheckPayload>`
    - `notifyClientElevationStarted(planId: string, pid?: number): Promise<void>`
  - `createLinuxCodemodeTools(deps: { profile: () => Promise<MachineProfile> }): ToolRegistration[]` (read-only Linux inspection tools grouped under `linux` namespace for `@earendil-works/pi-durable/codemode`: `linux_read_file`, `linux_list_dir`, `linux_command`, `linux_machine_profile`, `linux_systemd_status`, `linux_journal_tail`).

- [ ] **Step 1: Write failing tests in `plans.test.ts`, `elevation.test.ts`, `codemode-namespaces.test.ts`**

Test assertions to pin (including **Review Focus #3**):
- `PlanStore.create` persists a frozen `PlanCheckPayload` atomically in `runsDir` (`0600`) and rejects double transitions (`PLAN_ALREADY_SETTLED`) when trying to approve an already `completed` or `skipped` plan.
- `PlanStore.reconcileInterrupted` finds a `running` plan with an `.exit` file and settles it as `completed`/`failed` with its log tail; finds a `running` plan with a dead PID and NO `.exit` file and marks it `interrupted` without re-running it.
- `ElevationBroker.executePlan` with `requiresRoot: false` executes frozen file + shell steps verbatim and marks the plan `completed`.
- `ElevationBroker.executePlan` with `requiresRoot: true` and `mode: 'pkexec'` (tested with a fake `pkexecBin` script) invokes `pkexecBin` **exactly once** with the frozen script path, captures streamed output, and marks `completed`.
- `ElevationBroker.executePlan` with `requiresRoot: true` and `mode: 'tty_sudo'` creates the `0700` script + log/exit paths, emits `ElevationHandoff` via `onElevationHandoff`, and resolves cleanly once a simulated client writes output to `.log` and `0` to `.exit` (simulating `setsid` detached completion after client disconnect).
- `ElevationBroker.executePlan` with `requiresRoot: true` and `mode: 'none'` transitions cleanly to `awaiting_elevation` without failing destructively.
- `createLinuxCodemodeTools` returns valid `@earendil-works/pi-durable` `ToolRegistration` entries with `replay: 'safe'` that read files and return the machine profile.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/linux/dist/plans.test.js packages/linux/dist/elevation.test.js packages/linux/dist/codemode-namespaces.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `plans.ts`, `elevation.ts`, `codemode-namespaces.ts`, and `index.ts`**

For `tty_sudo`, watch `<runsDir>/<planId>.log` (incremental read) and `<runsDir>/<planId>.exit` (polling/fs.watch with 100ms fallback for reliability across filesystems) so the daemon streams live output and detects completion even if the originating CLI disconnects after starting `sudo -- setsid ...`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test packages/linux/dist/*.test.js`
Expected: PASS.

- [ ] **Step 5: Commit (if in git repo)**

Commit `"feat(linux): add frozen plan store, elevation broker, and CodeMode Linux tools"`.

---

### Task 6: Config Store, Pi-Compatible Auth Manager & Local Model Probing (`packages/core`)

**Files:**
- Create: `packages/core/package.json`, `packages/core/tsconfig.json`
- Create: `packages/core/src/config.ts`, `packages/core/src/auth.ts`, `packages/core/src/local-probe.ts`
- Test: `packages/core/src/auth.test.ts`, `packages/core/src/local-probe.test.ts`

**Interfaces:**
- Consumes: `RuntimePaths`, `TildeConfig`, `ProviderAuthStatus`, `LocalModelCandidate`, `ensurePrivateDir` from `@tilde/protocol`; `@earendil-works/pi-ai` (`builtinProviders`, `createModels`, `createProvider`, `openAICompletionsApi`, `openAIResponsesApi`).
- Produces (`@tilde/core`):
  - `ConfigStore`: `{ load(): Promise<TildeConfig>; update(patch: Partial<TildeConfig>): Promise<TildeConfig> }`
  - `createConfigStore(paths: RuntimePaths): ConfigStore`
  - `redactSecrets(text: string, secrets: Iterable<string>): string`
  - `AuthManager`:
    - `detectPiAuth(): Promise<{ found: boolean; path: string; providers: string[]; error?: string }>`
    - `listProviders(): Promise<ProviderAuthStatus[]>`
    - `setApiKey(providerId: string, apiKey: string): Promise<void>` (writes `0600` to configured `authFile`, default `~/.pi/agent/auth.json`, preserving all other keys in that file)
    - `removeCredential(providerId: string): Promise<void>`
    - `startOAuthLogin(providerId: string): Promise<{ sessionId: string; authUrl?: string; deviceCode?: string; instructions: string; completion: Promise<void> }>`
    - `createModelsForProvider(providerId: string): Promise<Models>` (supports both built-in `pi-ai` providers and custom/local OpenAI-compatible providers with keyless mode)
  - `probeLocalEndpoints(endpoints?: Array<{ name: string; baseUrl: string }>, timeoutMs?: number): Promise<LocalModelCandidate[]>` (strictly loopback `127.0.0.1` / `localhost` / `[::1]`, default `timeoutMs = 800`, default endpoints: Ollama `http://127.0.0.1:11434/v1` and llama.cpp `http://127.0.0.1:8080/v1`)

- [ ] **Step 1: Write failing tests in `packages/core/src/auth.test.ts` and `packages/core/src/local-probe.test.ts`**

Test assertions to pin (including **Review Focus #5**):
- `detectPiAuth` returns `{ found: false, providers: [] }` when `auth.json` is missing, and `{ found: false, providers: [], error: 'INVALID_AUTH_FILE' }` when `auth.json` contains malformed JSON—without throwing.
- `setApiKey` writes mode `0600`, preserves existing providers in `auth.json`, and `listProviders()` never includes raw key values in its returned objects.
- `redactSecrets` replaces known secret tokens (len >= 6) with `[REDACTED]`.
- `createModelsForProvider` builds a working `Models` instance for both a built-in provider (with stored API key or env var) and a keyless local custom OpenAI-compatible provider.
- `probeLocalEndpoints` discovers models from a mock local `http.createServer` returning `/v1/models`, rejects non-loopback URLs, and times out cleanly in `<1000ms` against an unresponsive port without throwing.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/core/dist/auth.test.js packages/core/dist/local-probe.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `config.ts`, `auth.ts`, and `local-probe.ts`**

Read/write `~/.pi/agent/auth.json` atomically (`tmp` + `chmod 0o600` + `rename`) using `@earendil-works/pi-ai`'s `CredentialStore` schema (`{ [providerId]: { type: 'api_key', key } | { type: 'oauth', ... } }`). Verify exact `pi-ai@^1.8` `builtinProviders` and `oauth` login callback types from `node_modules/@earendil-works/pi-ai`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test packages/core/dist/auth.test.js packages/core/dist/local-probe.test.js`
Expected: PASS.

- [ ] **Step 5: Commit (if in git repo)**

Commit `"feat(core): add config store, Pi-compatible auth manager, and local endpoint prober"`.

---

### Task 7: Pi Durable Agent Engine, Parallel Conversations & Prompting (`packages/core`)

**Files:**
- Create: `packages/core/src/prompt.ts`, `packages/core/src/tools.ts`, `packages/core/src/engine.ts`, `packages/core/src/index.ts`
- Test: `packages/core/src/engine.test.ts`

**Interfaces:**
- Consumes: `RuntimePaths`, `ConversationSummary`, `ConversationMessage`, `PlanCheckPayload`, `PlanDecision`, `ElevationMode`, `DaemonEvent`, `TaskSummary` from `@tilde/protocol`; `collectMachineProfile`, `MemoryStore`, `runUserShell`, `checkCommandGuardrails`, `readFileSlice`, `writeFileFull`, `editFilePatch`, `listDirectory`, `PlanStore`, `ElevationBroker`, `createLinuxCodemodeTools` from `@tilde/linux`; `ConfigStore`, `AuthManager` from Task 6; `@earendil-works/pi-durable` (`Harness`, `createRegistry`, `defineTool`, `section`, `watchEvents`, `openNodeSqliteStorage`, `MemoryStorage`, `createCodemodeExtension`).
- Produces (`@tilde/core`):
  - `buildSystemPrompt(profile: MachineProfile, memory: string): string`
  - `TildeEngine`:
    - `start(): Promise<void>` (reconciles interrupted plans, loads profile & harness)
    - `close(): Promise<void>`
    - `getProfile(refresh?: boolean): Promise<MachineProfile>`
    - `listConversations(): Promise<ConversationSummary[]>`
    - `createConversation(options?: { title?: string; providerId?: string; modelId?: string }): Promise<ConversationSummary>`
    - `getConversation(conversationId: string): Promise<{ summary: ConversationSummary; messages: ConversationMessage[]; pendingPlans: PlanCheckPayload[] }>`
    - `sendMessage(conversationId: string, content: string, options?: { providerId?: string; modelId?: string }): Promise<{ submissionId: string }>`
    - `cancelRun(conversationId: string): Promise<void>`
    - `decidePlan(planId: string, decision: PlanDecision, options?: { elevationMode?: ElevationMode }): Promise<PlanCheckPayload>`
    - `notifyClientElevationStarted(planId: string, pid?: number): Promise<void>`
    - `listActiveTasks(): Promise<TaskSummary[]>`
    - `subscribe(listener: (event: DaemonEvent) => void): () => void`
  - `createTildeEngine(options: { paths: RuntimePaths; config: ConfigStore; auth: AuthManager; memory: MemoryStore; storage?: Storage; modelsFactory?: (providerId: string) => Promise<Models>; profile?: MachineProfile; pkexecBin?: string }): Promise<TildeEngine>`

- [ ] **Step 1: Write failing tests in `packages/core/src/engine.test.ts`**

Test assertions to pin (including **Review Focus #3 & #4**):
- `buildSystemPrompt` includes the machine distro/kernel/package managers/desktop session and current `memory.md` content, plus explicit prudence rules for `propose_plan` and `codemode`.
- Basic turn with a mock `Models` provider streams text deltas (`text_delta`), persists conversation history in `SqliteStorage`, and survives closing + reopening `createTildeEngine` on the same `state.sqlite` path.
- **Parallel conversations test (Review Focus #4):** Conversation A starts a slow tool (or pauses on `propose_plan` in `awaiting_plan`). While A is paused/running, Conversation B sends a spot question and completes cleanly with a full response before A finishes.
- **Plan Check deterministic flow:** Mock LLM emits a `propose_plan` tool call (`requiresRoot: false`, writing a temp file + running a shell command). Engine emits `plan_pending` event and suspends the tool waiting for user decision. Calling `decidePlan(planId, 'proceed')` deterministically executes the frozen payload via `ElevationBroker`, returns the result to the mock LLM for a final summary, and emits `run_completed`.
- **CodeMode wiring test:** Registered tools include `codemode` (`@earendil-works/pi-durable/codemode`) exposing the `linux` inspection namespace; a mock LLM calling `codemode` executes a QuickJS script that calls `tools.linux_machine_profile()` and receives the filtered result.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test packages/core/dist/engine.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `prompt.ts`, `tools.ts`, `engine.ts`, and `index.ts`**

Wire `Harness.open(storage, { registry, models, ... })` using `@earendil-works/pi-durable@^1.8` APIs so each conversation has its own Pi Durable conversation ID and independent scheduler turn. Register `propose_plan` with `replay: 'never'` (or explicit PlanStore idempotency check so interrupted plans reconcile via `PlanStore.reconcileInterrupted()` and never re-execute blindly on restart).

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test packages/core/dist/*.test.js`
Expected: PASS.

- [ ] **Step 5: Commit (if in git repo)**

Commit `"feat(core): implement Pi Durable TildeEngine with parallel runs, CodeMode, and Plan Checks"`.

---

### Task 8: `tilde-agentd` Unix Socket Server & End-to-End Integration (`apps/daemon`)

**Files:**
- Create: `apps/daemon/package.json`, `apps/daemon/tsconfig.json`
- Create: `apps/daemon/src/rpc.ts`, `apps/daemon/src/server.ts`, `apps/daemon/src/main.ts`
- Test: `apps/daemon/src/server.test.ts`

**Interfaces:**
- Consumes: `RuntimePaths`, `resolveRuntimePaths`, `ensurePrivateDir`, `encodeFrame`, `createFrameDecoder`, `JsonRpcRequest`, `JsonRpcResponse`, `DaemonEvent` from `@tilde/protocol`; `TildeEngine`, `createTildeEngine`, `ConfigStore`, `AuthManager`, `probeLocalEndpoints` from `@tilde/core`; `MemoryStore` from `@tilde/linux`.
- Produces (`@tilde/daemon` / `tilde-agentd`):
  - `DaemonServer`: `{ socketPath: string; start(): Promise<void>; stop(): Promise<void> }`
  - `createDaemonServer(options: { paths: RuntimePaths; engine: TildeEngine; config: ConfigStore; auth: AuthManager; memory: MemoryStore }): DaemonServer`
  - RPC methods exposed over Unix socket (`agentd.sock`, mode `0600`):
    - `health`
    - `profile.get`, `profile.refresh`
    - `config.get`, `config.update`
    - `auth.detectPi`, `auth.listProviders`, `auth.setApiKey`, `auth.removeCredential`, `auth.startOAuth`, `auth.probeLocal`
    - `memory.get`, `memory.set`
    - `conversations.list`, `conversations.create`, `conversations.get`, `conversations.send`, `conversations.cancel`
    - `plans.decide`, `plans.notifyElevationStarted`, `plans.list`
    - `tasks.list`
    - `events.subscribe` (streams `DaemonEvent` JSON-RPC notifications to this socket connection)

- [ ] **Step 1: Write failing integration tests in `apps/daemon/src/server.test.ts`**

Test assertions to pin (including **Review Focus #1, #3, #4** end-to-end):
- Server creates `0700` socket dir and `0600` Unix socket, responds to `health` with `{ ok: true, pid, version }`.
- **Stale socket recovery & live daemon guard (Review Focus #1):**
  - Placing a dead/unreferenced socket file at `paths.socketPath` is detected (`ECONNREFUSED`), unlinked, and replaced cleanly by `server.start()`.
  - Starting a second `DaemonServer` on the same `paths.socketPath` while the first is live throws `DAEMON_ALREADY_RUNNING` without unlinking the live socket.
- **Multi-client parallel streaming & Plan Check over IPC:** Two socket clients subscribe simultaneously; Client 1 sends a prompt triggering `propose_plan`, receives `plan_pending`, while Client 2 concurrently sends a spot question in a second conversation and receives streamed deltas + `run_completed`; Client 1 approves via `plans.decide` (`proceed`) and sees deterministic completion.
- **Restart recovery:** Stop daemon, restart a fresh `DaemonServer` + `TildeEngine` on the same `dataDir`, verify `conversations.list` and `conversations.get` return persisted history intact and any `running` plan without an exit receipt surfaces as `interrupted`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test apps/daemon/dist/server.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `rpc.ts`, `server.ts`, and `main.ts`**

In `server.ts`, before calling `server.listen(paths.socketPath)`: call `ensurePrivateDir(paths.socketDir)`, probe existing socket with `net.createConnection` (200ms timeout); if connection succeeds throw `DAEMON_ALREADY_RUNNING`, if `ECONNREFUSED`/`ENOENT` unlink stale file then bind and `chmod(paths.socketPath, 0o600)`. Register `SIGINT`/`SIGTERM` handlers in `main.ts` for clean shutdown.

- [ ] **Step 4: Run full workspace build, typecheck, and test suite**

Run: `npm run typecheck && npm test`
Expected: ALL tests across `packages/protocol`, `packages/linux`, `packages/core`, and `apps/daemon` PASS with zero warnings/errors and zero native C++ addons.

- [ ] **Step 5: Remove temporary smoke script & commit (if in git repo)**

Remove `scripts/verify-pi-stack.test.mjs` if superseded by Task 7–8 tests, verify `npm test` stays green, and commit `"feat(daemon): add tilde-agentd Unix socket RPC server and lifecycle"`.
