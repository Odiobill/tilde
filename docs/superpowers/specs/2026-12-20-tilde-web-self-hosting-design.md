# Tilde Web & Self-Hosting

**20 December 2026 · Design for review · Release number open**

The owner can install Tilde on a headless Linux machine, enable web access and configure an HTTPS proxy, then finish setup on a phone without running `tilde setup`. After a reboot, opening the installed app returns them to the same server and conversations. The PC, phone and terminal all use one assistant running as one Linux user.

This is a proposed extension to the [0.2.0 design](2026-12-18-tilde-v2-design.md). The initial target was 0.2.1. The scope also makes a minor release reasonable. This document leaves existing roadmap drafts and package versions alone. Commands below describe future behavior.

## Approaches

| Approach | Benefit | Cost |
| --- | --- | --- |
| Keep SSH port forwarding | Preserves today's local deployment and works well from a PC | Maintaining a tunnel on a phone complicates everyday use |
| Delegate login and HTTPS to the proxy | Integrates with an existing identity provider | Every installation must secure all routes and WebSocket upgrades correctly. Tilde cannot directly manage devices |
| **Built-in single-owner login and user-managed HTTPS** | Same login, recovery and device controls across proxies. Reuses the existing browser client | Tilde must protect credentials, sessions and upgrades, including during reconnects |

We chose the third approach. One stable HTTPS origin makes installation useful across devices. The proxy remains trusted with the traffic it terminates. Remote access gives the owner the ability to run tools with the Linux account's permissions. Recommend a private network or VPN and explain that risk before enabling it.

## From terminal to phone

1. **Enable the gateway.** After installing Tilde, run `tilde web enable --port 8787 --public-url https://tilde.example.com`. Print the origin, service status and a one-time claim code in the terminal. An optional QR code contains only the origin. The owner points their proxy at `127.0.0.1:8787` and enables WebSocket forwarding. The port shown is an example.
2. **Verify ownership.** Open the origin, paste or type the grouped code and choose Continue. A visitor who arrives first cannot register. Codes expire in 15 minutes. `tilde web setup-code` replaces an expired or lost code while unclaimed. Never put secrets in links, process arguments, journal output or status JSON.
3. **Create a web password.** Show password and confirmation fields with password-manager support, paste and reveal controls. No email or username is required. This credential belongs solely to the web gateway. Linux, sudo and provider passwords are separate. Sign the owner in when creation succeeds.
4. **Connect a provider.** Offer detected Pi credentials, provider sign-in, API key entry or a local model. Explain what data a cloud provider receives before connecting. “Local” means the server running Tilde. Preserve loopback-only model probing. Select the default model and confirm the machine profile. Skip these screens for an already usable configuration. If only a credential or model is missing, open that step and keep the rest.
5. **Start a conversation.** Identify the server clearly in the workspace and on Plan Checks. Offer installation where supported. Keep the ordinary browser experience complete.

Once claimed, show the configured hostname, password, **Remember this device**, **Sign in** and a **Forgot password?** link to terminal recovery instructions. A session lasts 12 hours or 30 days when remembered. Use fixed server-side expiry. Remembered sessions survive gateway and machine restarts. A newly installed app may require a separate login. Never transfer a session via a link.

## Service and deployment

- Preserve plain `tilde web` on an ephemeral loopback port by default, with no new login requirement for existing single-user local deployments. Allow a stable port for local installation. Never enable the web service implicitly during installation or upgrade.
- `tilde web enable` records a stable port and enables an optional `tilde-web.service` under the user's systemd manager. Start the daemon first, run the web gateway in the foreground and restart on failure. Keep one gateway per user. Report a conflicting instance or occupied port with recovery instructions. Never silently choose another port.
- `start`, `stop` and `status` respect service ownership. Stop leaves boot policy intact. `disable` stops the service and removes autostart while retaining the security policy, owner and data. A manual restart honors saved remote settings. Changing or removing remote access requires an explicit terminal action and revokes sessions. An ordinary restart must never restore anonymous access to a proxy target.
- `tilde doctor` distinguishes a running gateway, daemon reachability and boot readiness. Explain user lingering when needed for startup before login. Leave that system-wide choice to the administrator. Without user systemd, support the same saved configuration and code issuance with `tilde web --foreground --port 8787 --public-url https://tilde.example.com` under another supervisor. Issue codes only to an interactive terminal. Preserve manual start and `--no-systemd`.
- Document a complete HTTPS proxy example, including certificate ownership, a dedicated hostname, preserved Host and Origin, WebSocket upgrade handling, blocked internal paths, no caching or sensitive logging, and a reboot check. Do not instruct users to rewrite the browser's Origin to loopback.

## Proposed security contract

The following implementation choices make the agreed flows testable. Review them against [SECURITY.md](../../../SECURITY.md) and [AGENTS.md](../../../AGENTS.md) before implementation. Remote mode extends the current local-only scope. Its different browser origin and authenticated sessions require an explicit amendment to the gateway rules before shipping. The existing local checks remain intact.

**Boundary.** Keep `tilde-agentd` exclusively on its private Unix socket. Only the pure-TypeScript web gateway listens on IPv4 loopback. Keep the CLI and TUI independent of web credentials. Route browser access through `TildeTransport`, including a gateway-specific session interface. Never forward web passwords or session cookies through daemon RPC.

**Two modes.** Local mode keeps today's exact loopback Host, Origin, fetch metadata and CSP rules. In remote mode require one configured HTTPS origin at the site root. Reject credentials, paths beyond root, query strings, fragments and wildcards. Match the exact configured authority on browser HTTP requests and upgrades. Require the exact HTTPS Origin on upgrades and state-changing browser requests, enforce same-origin fetch metadata when present and reject duplicate security headers. Derive CSP and the allowed WSS endpoint from configuration. Ignore forwarded identity, scheme and host headers. A loopback source address conveys no browser authority.

**Public entry.** Allow top-level GET navigation to the public shell from typed URLs, bookmarks, installed apps and external links, including [fetch metadata indicating user navigation](https://www.w3.org/TR/fetch-metadata/). The shell embeds no private state and performs no mutations. Apply the same-origin rule above to protected requests, authentication submissions and upgrades.

**Route separation.** Serve only public login assets, installation metadata and minimal authentication endpoints before sign-in. Deny private data and WebSocket upgrades until a valid session exists. In remote mode the loopback Host serves only CLI control routes. Keep shutdown protected by the separate runtime admin secret and reject any Origin. Keep control routes off the public authority. Preserve the existing static path protections, safe DOM construction and no-store policy. Never use a provider key as a gateway credential.

**Claim and recovery.** Use random single-use codes, store only verifiers, bound attempts and throttle both claim and login across connections. Exchange a valid code atomically for a short-lived, browser-bound grant limited to setting the password. Only one claim can succeed. Replacement invalidates outstanding grants. An abandoned setup requires a fresh code after expiry. Once claimed, normal code generation is disabled. Local `tilde web reset-password` invalidates the password, sessions, grants and active sockets and issues a recovery code. Leave providers, memory, tasks and conversations intact. Missing or corrupt owner state in remote mode must fail closed.

**Sessions.** Use a salted, memory-hard password hash via Node's asynchronous scrypt and opaque random session tokens. Store only token digests and limited device metadata server-side. Use a host-only Secure, HttpOnly, SameSite=Strict cookie with Path=/ and a __Host- prefix. Protect mutations against CSRF, including login. Require current-password confirmation for a password change. Revoke all sessions on change. Logout, expiry and device revocation close affected sockets immediately and block reconnect. Clear private views on sign-out. Never replay a send or approval after reconnect.

**Storage.** Resolve paths through `resolveRuntimePaths()`. Keep durable policy and owner/session records separate from ephemeral `web.json` and shared Pi credentials. Use private directories (0700), files (0600), atomic updates and serialized ownership transitions across CLI and gateway. Redact credentials, cookies, setup grants and OAuth material from errors and logs. Preserve Plan Checks, pkexec and terminal-only sudo handoff.

## Settings and mobile behavior

Reuse [onboarding](../../../apps/web/src/client/views/onboarding.ts), [Settings](../../../apps/web/src/client/views/settings.ts) and the existing provider RPCs. Use sidebar navigation on desktop and a full-screen list with Back on phones. Owners can change one setting without repeating onboarding.

| Screen | Owner actions |
| --- | --- |
| Providers | See connected providers, add, reconnect, replace a key, test a connection on demand and disconnect. Never redisplay keys. Warn before removing credentials shared with Pi and explain effects on the default model |
| Models | Search models grouped by configured provider. Change the default for new chats. Keep each existing conversation's model and allow explicit changes from chat. Never silently switch providers |
| Machine profile and Living memory | Refresh server details, inspect and edit notes, preserve unsaved-change warnings |
| Appearance and Notifications | Retain Warm Paper & Ink themes, reduced motion and browser permissions |
| Security and Connected devices | Change password, inspect approximate browser labels and last use, identify this session, revoke one or all others and sign out |
| About | Show version, server identity and connection state without secrets |

**Proposed provider controls.** Use a non-billable authenticated metadata check where supported, or the existing local probe. Report exactly what succeeded. If no such check exists, show “Configured · connection unverified” and skip inference. Never send a test prompt, history or machine data. Label the destructive action **Remove saved credential**. Confirm the shared Pi impact, refresh the [provider state](../../../packages/core/src/auth.ts) after removal and show any remaining environment or keyless access. Explain how to remove that source separately. Never edit shell configuration. If access is lost, keep affected chats and defaults visible and offer reconnection or explicit model selection.

**Provider sign-in on phones.** Prefer device codes when the provider supports them. Show copyable instructions, safe links, cancellation, timeout and retry. Keep each WebSocket paired with its own daemon connection and OAuth events isolated. The [daemon currently cancels pending OAuth on disconnect](../../../apps/daemon/src/rpc.ts). On return, recheck provider state first. Resume only a still-live flow owned by that session. For an interrupted flow, offer a fresh authorization without repeating earlier setup. For providers requiring a server-local callback, document the supported manual or terminal path. Test each advertised provider flow before promising phone-only login.

**Installation and resume.** Serve a manifest, standalone display mode, stable launch URL and appropriate mobile and desktop icons. Keep the native ESM build. Respect safe areas, the on-screen keyboard and touch targets. On wake or network change, revalidate the session and refresh conversation, task and plan state. Distinguish connecting, unreachable and signed out. Show an actionable offline screen without caching private content or queuing actions.

## Release evidence

- From a fresh install, complete claim, provider configuration, model selection and a conversation on a phone. Repeat with an existing CLI configuration. Verify that neither path overwrites working credentials.
- Test simultaneous claims, expiration, replacement, failed sign-ins, password reset and restart during recovery. Revoke an open device from another browser and confirm its live socket closes and reconnect fails.
- Exercise a real HTTPS proxy with HTTP and WSS. Verify rejection of wrong origins and hosts, cross-site requests, unauthenticated upgrades, direct loopback UI access in remote mode and external control requests. Check logs for secrets. Include a focused security review.
- Reboot before login with lingering enabled. Test intentional stop, disable, port conflict, daemon restart and foreground operation without systemd. Verify existing local-only users see no change.
- Check installed and browser modes on mobile and desktop, including switching apps during OAuth, keyboard overlap, expired sessions, interrupted Plan Checks and recovery without duplicate actions. Verify the default model remains independent of existing chats.
- Keep the repository's build, typecheck, tests, headless dependency gate and installer checks green. Use temporary XDG roots, real loopback sockets and synthetic credentials.

Passkeys, push notifications, offline history, queued actions, multi-user accounts, managed TLS, desktop wrappers and messaging gateways are outside this scope. The implementation plan can choose internal module boundaries, storage schema, exact throttling parameters, icon assets and the proxy used for the reference deployment.

Security review should check the design against OWASP guidance for [one-time codes](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html), [password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [session cookies](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) and [WebSocket lifecycle](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).
