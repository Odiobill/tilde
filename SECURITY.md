# Security Policy

## Security Boundaries (Tilde v2)

Tilde is a local Linux assistant daemon (`tilde-agentd`) and client ecosystem designed around explicit boundaries:

- **User-private Unix socket IPC:** `tilde-agentd` binds a local Unix domain socket (`agentd.sock`, mode `0600`) inside a non-symlinked `0700` directory owned by the current user (`$XDG_RUNTIME_DIR/tilde`, falling back to `/tmp/tilde-<uid>`). The daemon exposes no TCP listener. The optional Web UI gateway listens on loopback TCP and is intended for single-user machines. Other local OS accounts can reach loopback, so use the Unix socket clients on shared hosts.
- **Non-privileged `shell_run` boundary:** `shell_run` executes in the user's real login environment with `stdin` ignored (no TTY), `SUDO_ASKPASS=/bin/false`, and `GIT_TERMINAL_PROMPT=0` to discourage interactive password prompts. These settings do not restrict existing passwordless permissions. Destructive-target guardrails reject high-blast-radius commands and direct the model to `propose_plan`. Note: user-space shell and file tools run with your ordinary user account's permissions and are not containerized.
- **Frozen `propose_plan` & explicit elevation:** Privileged (`requiresRoot`) or high-impact actions must go through `propose_plan`, which persists an inspectable plan (`0600` JSON in a `0700` `runs/` directory). After approval, the broker executes the stored user-level steps directly or compiles a frozen script for elevated work.
  - `pkexec`: single-shot system authorization prompt. An unprivileged detached supervisor records output and publishes the exit receipt independently of the daemon.
  - `tty_sudo`: client-hosted terminal handoff where `sudo` prompts directly on the client's own TTY—passwords never pass through Tilde, `tilde-agentd`, or IPC.
- **Client-hosted TTY handoff details:** `tilde-agentd` never spawns `sudo` directly. When an interactive client (`tilde`, `tilde ask`, or `tilde attach`) approves a `requiresRoot` plan, it validates the `planId` and run directory, rejects symlinks (`O_NOFOLLOW` and `lstat`), verifies current-UID ownership and non-group/world-writable permissions on the frozen script, and checks that the file on disk matches the script rendered verbatim from the frozen plan steps. After authentication the launcher atomically claims the daemon’s single-use permit. Skipping a paused plan revokes the permit. All paths are passed strictly as positional parameters to `/bin/sh` (never interpolated into shell code), and the approved script runs detached under `sudo` and `setsid -f` with stdio redirected so it survives terminal or SSH disconnects while writing its log and atomic exit receipt (re-owned to `SUDO_UID:SUDO_GID`) for the daemon. `SIGINT`, `SIGQUIT`, and `SIGTSTP` pass straight through to `sudo` on the shared TTY; if authentication fails, the plan stays paused for retry, defer, or skip.
- **Model context.** The selected provider receives machine profile and memory notes along with chat history and tool results. Select a trusted local endpoint to keep inference local. CodeMode shell commands can have side effects and are excluded from automatic replay after a crash.
- **Credential & secret handling:** Provider API keys and OAuth tokens are stored in `~/.pi/agent/auth.json` (or configured `authFile`) via atomic writes with `0600` permissions inside `0700` directories; RPC error and status payloads redact known secret values.
- **Loopback-only local model probing:** `probeLocalEndpoints` restricts model discovery to loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) over `http`/`https` without credentials and rejects HTTP redirects (`redirect: 'error'`).

## Reporting a Security Issue

Use [GitHub private vulnerability reporting](https://github.com/Odiobill/tilde/security/advisories/new).
Do not post provider keys, credential files, or private transcripts in public issues. If the private route is unavailable, ask for a private contact in a public issue without describing sensitive details, then wait for the maintainer.

Include your Tilde version, Linux/Node.js environment, and a minimal synthetic reproduction. No response-time commitment is implied.
