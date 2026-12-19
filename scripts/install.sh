#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
UNIT_TEMPLATE="$REPO_ROOT/packaging/systemd/tilde-agentd.service"
DESKTOP_TEMPLATE="$REPO_ROOT/packaging/desktop/tilde.desktop"
ICON_SOURCE="$REPO_ROOT/apps/web/public/tilde.svg"

MODE="headless"
PREFIX=""
USE_SYSTEMD=1
PRINT_UNIT=0
PRINT_DESKTOP=0

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Options:
  --headless       Install the pure-TypeScript daemon, CLI, TUI, and local web UI (default)
  --desktop        Same pure-TS install plus .desktop launcher, icon, and shortcut hint
  --prefix DIR     Install prefix (default: $HOME/.local)
  --no-systemd     Do not install or enable the systemd --user unit
  --print-unit     Print the rendered systemd --user unit for --prefix and exit
  --print-desktop  Print the rendered desktop entry for --prefix and exit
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
      MODE="desktop"
      shift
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
    --print-desktop)
      PRINT_DESKTOP=1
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
  SHARE="/share"
else
  LIB="$PREFIX/lib/tilde"
  BIN="$PREFIX/bin"
  SHARE="$PREFIX/share"
fi

dquote() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g'
}

desktop_exec_arg() {
  val="$1"
  escaped=""
  rest="$val"
  while :; do
    case "$rest" in
      *%*)
        escaped="${escaped}${rest%%\%*}%%"
        rest="${rest#*\%}"
        ;;
      *)
        escaped="${escaped}${rest}"
        break
        ;;
    esac
  done
  case "$escaped" in
    *' '*|*'	'*|*'"'*|*"'"*|*"\\"*|*'$'*|*'`'*|*'<'*|*'>'*|*'~'*|*'|'*|*'&'*|*';'*|*'*'*|*'?'*|*'#'*|*'('*|*')'*)
      # Freedesktop applies string unescaping before Exec double-quote unescaping,
      # so double backslashes once more after dquote().
      printf '"%s"' "$(dquote "$escaped" | sed 's/\\/\\\\/g')"
      ;;
    *)
      printf '%s' "$escaped"
      ;;
  esac
}

render_template() {
  template="$1"
  placeholder="$2"
  value="$3"
  while IFS= read -r line || [ -n "$line" ]; do
    out=""
    rest="$line"
    while :; do
      case "$rest" in
        *"$placeholder"*)
          out="${out}${rest%%"$placeholder"*}${value}"
          rest="${rest#*"$placeholder"}"
          ;;
        *)
          out="${out}${rest}"
          break
          ;;
      esac
    done
    printf '%s\n' "$out"
  done < "$template"
}

render_unit() {
  render_template "$UNIT_TEMPLATE" "@TILDE_AGENTD_BIN@" "$1"
}

render_desktop() {
  render_template "$DESKTOP_TEMPLATE" "@TILDE_BIN@" "$(desktop_exec_arg "$1")"
}

print_desktop_shortcut_hint() {
  tilde_bin="$1"
  exec_cmd="$tilde_bin web --app"
  case "$tilde_bin" in
    *' '*|*'	'*|*'"'*|*"'"*|*'$'*|*'`'*)
      exec_cmd="\"$(dquote "$tilde_bin")\" web --app"
      ;;
  esac
  desktop_id=$(printf '%s %s' "${XDG_CURRENT_DESKTOP:-}" "${DESKTOP_SESSION:-}" | tr '[:upper:]' '[:lower:]')
  if [ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]; then
    desktop_id="hyprland $desktop_id"
  fi
  if [ -n "${SWAYSOCK:-}" ]; then
    desktop_id="sway $desktop_id"
  fi
  case "$desktop_id" in
    *hyprland*)
      printf 'Shortcut hint (Hyprland — ~/.config/hypr/hyprland.conf):\n'
      printf '  bind = SUPER ALT, T, exec, %s\n' "$exec_cmd"
      ;;
    *sway*)
      printf 'Shortcut hint (Sway — ~/.config/sway/config):\n'
      printf '  bindsym $mod+Alt+t exec %s\n' "$exec_cmd"
      ;;
    *gnome*)
      printf 'Shortcut hint (GNOME — Settings -> Keyboard -> Custom Shortcuts):\n'
      printf '  Command: %s\n' "$exec_cmd"
      ;;
    *kde*|*plasma*)
      printf 'Shortcut hint (KDE Plasma — System Settings -> Keyboard -> Shortcuts):\n'
      printf '  Command: %s\n' "$exec_cmd"
      ;;
    *)
      printf 'Shortcut hint — bind a keyboard shortcut to:\n'
      printf '  %s\n' "$exec_cmd"
      ;;
  esac
}

if [ "$PRINT_UNIT" -eq 1 ]; then
  render_unit "$BIN/tilde-agentd"
  exit 0
fi

if [ "$PRINT_DESKTOP" -eq 1 ]; then
  render_desktop "$BIN/tilde"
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
  SHARE="/share"
else
  LIB="$PREFIX/lib/tilde"
  BIN="$PREFIX/bin"
  SHARE="$PREFIX/share"
fi

printf 'Building Tilde (%s)...\n' "$MODE"
(
  cd "$REPO_ROOT"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
)

if [ -x "$BIN/tilde" ]; then
  "$BIN/tilde" web stop >/dev/null 2>&1 || true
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

for ws in packages/protocol packages/linux packages/core apps/daemon apps/cli apps/web; do
  mkdir -p "$LIB_NEW/$ws"
  cp "$REPO_ROOT/$ws/package.json" "$LIB_NEW/$ws/package.json"
  cp -R "$REPO_ROOT/$ws/dist" "$LIB_NEW/$ws/dist"
  if [ -d "$REPO_ROOT/$ws/public" ]; then
    cp -R "$REPO_ROOT/$ws/public" "$LIB_NEW/$ws/public"
  fi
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

if [ "$MODE" = "desktop" ]; then
  APP_DIR="$SHARE/applications"
  ICON_DIR="$SHARE/icons/hicolor/scalable/apps"
  mkdir -p "$APP_DIR" "$ICON_DIR"
  render_desktop "$BIN/tilde" > "$APP_DIR/tilde.desktop.new"
  chmod 0644 "$APP_DIR/tilde.desktop.new"
  mv -f "$APP_DIR/tilde.desktop.new" "$APP_DIR/tilde.desktop"
  cp "$ICON_SOURCE" "$ICON_DIR/tilde.svg.new"
  chmod 0644 "$ICON_DIR/tilde.svg.new"
  mv -f "$ICON_DIR/tilde.svg.new" "$ICON_DIR/tilde.svg"
  printf 'Installed desktop entry: %s\n' "$APP_DIR/tilde.desktop"
  printf 'Installed icon: %s\n' "$ICON_DIR/tilde.svg"
  print_desktop_shortcut_hint "$BIN/tilde"
fi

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
