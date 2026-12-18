# Tilde v2

**Make yourself at home on Linux.** Tilde is a strictly local, durable personal assistant for Linux.

> **Note:** Tilde v2 (`2.0.0-alpha.1`) is actively under development on the `v2` branch.

## Architecture

- **Pure-TypeScript Core & Daemon (`tilde-agentd`):** Runs on Node.js `>=22.19.0` with zero custom C++ native addons, backed by `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, and `@earendil-works/chord` over a user-private local Unix domain socket.
- **CLI & Interactive TUI (`tilde`, `tilde tui`):** Headless-friendly terminal client requiring only Node.js 22+ and zero GUI dependencies.
- **Optional Desktop UI (`tilde-desktop`):** Tauri v2 + Warm Paper & Ink desktop application with global summon, tray, and desktop notifications.

See the [Tilde v2 Design Specification](docs/superpowers/specs/2026-12-18-tilde-v2-design.md) for architectural details.

## Development

Requires **Node.js >= 22.19.0**.

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Security & License

- Report security issues privately following [SECURITY.md](SECURITY.md).
- Original Tilde code is [MIT licensed](LICENSE).
