#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
UNIT_TEMPLATE="$REPO_ROOT/packaging/systemd/tilde-agentd.service"

MODE="headless"
PREFIX=""
USE_SYSTEMD=1
PRINT_UNIT=0

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Options:
  --headless       Install the pure-TypeScript daemon, CLI, and TUI (default)
  --desktop        Placeholder for the optional desktop app (Milestone 3)
  --prefix DIR     Install prefix (default: $HOME/.local)
  --no-systemd     Do not install or enable the systemd --user unit
  --print-unit     Print the rendered systemd --user unit for --prefix and exit
  -h, --help       Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --headless)
      MODE="headless"
      shift
      ;;
    --desktop)
      printf 'Desktop install arrives with Milestone 3.\n' >&2
      exit 2
      ;;
    --prefix)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf 'install.sh: --prefix requires a directory argument\n' >&2
        exit 2
      fi
      PREFIX="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#--prefix=}"
      if [ -z "$PREFIX" ]; then
        printf 'install.sh: --prefix requires a directory argument\n' >&2
        exit 2
      fi
      shift
      ;;
    --no-systemd)
      USE_SYSTEMD=0
      shift
      ;;
    --print-unit)
      PRINT_UNIT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'install.sh: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$PREFIX" ]; then
  if [ -z "${HOME:-}" ]; then
    printf 'install.sh: HOME is not set; pass --prefix DIR\n' >&2
    exit 1
  fi
  PREFIX="$HOME/.local"
fi

while [ "${PREFIX%/}" != "$PREFIX" ] && [ "$PREFIX" != "/" ]; do
  PREFIX="${PREFIX%/}"
done

if [ "$PREFIX" = "/" ]; then
  LIB="/lib/tilde"
  BIN="/bin"
else
  LIB="$PREFIX/lib/tilde"
  BIN="$PREFIX/bin"
fi

render_unit() {
  agentd_bin="$1"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *@TILDE_AGENTD_BIN@*)
        before="${line%%@TILDE_AGENTD_BIN@*}"
        after="${line#*@TILDE_AGENTD_BIN@}"
        printf '%s%s%s\n' "$before" "$agentd_bin" "$after"
        ;;
      *)
        printf '%s\n' "$line"
        ;;
    esac
  done < "$UNIT_TEMPLATE"
}

if [ "$PRINT_UNIT" -eq 1 ]; then
  render_unit "$BIN/tilde-agentd"
  exit 0
fi

print_node_hints() {
  cat >&2 <<'EOF'
Tilde requires Node.js >= 22.19.0 and npm.

Install them for your distribution:
  Arch / CachyOS:  sudo pacman -S nodejs npm
  Debian / Ubuntu: sudo apt install nodejs npm
                   (Debian 12 / Ubuntu 22.04 default repos ship an older Node.js;
                    install Node.js 22+ from NodeSource or a Node version manager.)
  Fedora:          sudo dnf install nodejs
  openSUSE:        sudo zypper install nodejs22
EOF
}

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  print_node_hints
  exit 1
fi

NODE_BIN=$(command -v node)
if ! "$NODE_BIN" -e '
  const parts = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
  const [maj = 0, min = 0, pat = 0] = parts;
  const ok = maj > 22 || (maj === 22 && (min > 19 || (min === 19 && pat >= 0)));
  process.exit(ok ? 0 : 1);
'; then
  printf 'Found Node.js %s, which is older than 22.19.0.\n\n' "$("$NODE_BIN" -v 2>/dev/null || printf 'unknown')" >&2
  print_node_hints
  exit 1
fi

mkdir -p "$PREFIX"
PREFIX=$(CDPATH= cd -- "$PREFIX" && pwd)
if [ "$PREFIX" = "/" ]; then
  LIB="/lib/tilde"
  BIN="/bin"
else
  LIB="$PREFIX/lib/tilde"
  BIN="$PREFIX/bin"
fi

if [ "$MODE" = "headless" ]; then
  printf 'Building Tilde (headless)...\n'
  (
    cd "$REPO_ROOT"
    npm ci --ignore-scripts --no-audit --no-fund
    npm run build
  )
fi

if [ -x "$BIN/tilde" ]; then
  "$BIN/tilde" daemon stop || true
fi

LIB_NEW="$LIB.new"
LIB_OLD="$LIB.old"
cleanup() {
  rm -rf "$LIB_NEW"
}
trap cleanup EXIT

rm -rf "$LIB_NEW" "$LIB_OLD"
mkdir -p "$PREFIX/lib" "$BIN"

for ws in packages/protocol packages/linux packages/core apps/daemon apps/cli; do
  mkdir -p "$LIB_NEW/$ws"
  cp "$REPO_ROOT/$ws/package.json" "$LIB_NEW/$ws/package.json"
  cp -R "$REPO_ROOT/$ws/dist" "$LIB_NEW/$ws/dist"
done
cp "$REPO_ROOT/package.json" "$LIB_NEW/package.json"
cp "$REPO_ROOT/package-lock.json" "$LIB_NEW/package-lock.json"

(
  cd "$LIB_NEW"
  npm ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund
)

if [ -e "$LIB" ] || [ -L "$LIB" ]; then
  mv "$LIB" "$LIB_OLD"
fi
if ! mv "$LIB_NEW" "$LIB"; then
  if [ -e "$LIB_OLD" ] || [ -L "$LIB_OLD" ]; then
    mv "$LIB_OLD" "$LIB"
  fi
  exit 1
fi
rm -rf "$LIB_OLD"

dquote() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g'
}

write_launcher() {
  name="$1"
  entry="$2"
  target="$BIN/$name"
  tmp="$target.new"
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(dquote "$NODE_BIN")" "$(dquote "$entry")" > "$tmp"
  chmod 0755 "$tmp"
  mv -f "$tmp" "$target"
}

write_launcher "tilde" "$LIB/apps/cli/dist/main.js"
write_launcher "tilde-agentd" "$LIB/apps/daemon/dist/main.js"

if [ "$USE_SYSTEMD" -eq 1 ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    UNIT_PATH="$UNIT_DIR/tilde-agentd.service"
    mkdir -p "$UNIT_DIR"
    render_unit "$BIN/tilde-agentd" > "$UNIT_PATH.new"
    chmod 0644 "$UNIT_PATH.new"
    mv -f "$UNIT_PATH.new" "$UNIT_PATH"
    systemctl --user daemon-reload
    systemctl --user enable --now tilde-agentd.service
    printf 'Enabled systemd user unit: %s\n' "$UNIT_PATH"
  else
    printf 'systemd --user not available — tilde starts tilde-agentd on demand.\n'
  fi
fi

case ":${PATH:-}:" in
  *":$BIN:"*)
    ;;
  *)
    printf 'Add %s to your PATH, for example:\n  export PATH="%s:$PATH"\n' "$BIN" "$BIN"
    ;;
esac

printf 'Next: tilde setup\n'
