#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
UNIT_TEMPLATE="$REPO_ROOT/packaging/systemd/tilde-agentd.service"

PREFIX=""
USE_SYSTEMD=1
PRINT_UNIT=0
NODE_MODE="auto"
INSTALL_DESKTOP_ENTRY=0

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Options:
  --prefix DIR       Install prefix (default: $HOME/.local)
  --no-systemd       Do not install or enable the systemd --user unit
  --print-unit       Print the rendered systemd --user unit for --prefix and exit
  --portable-node    Download and use a private Node.js 22 LTS runtime under <prefix>/lib/tilde-node
  --system-node      Require system Node.js >= 22.19.0 and npm on PATH (never download Node.js)
  --desktop-entry    Install optional desktop application entry and icon (off by default)
  -h, --help         Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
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
    --portable-node)
      if [ "$NODE_MODE" = "system" ]; then
        printf 'install.sh: cannot combine --portable-node and --system-node\n' >&2
        exit 2
      fi
      NODE_MODE="portable"
      shift
      ;;
    --system-node)
      if [ "$NODE_MODE" = "portable" ]; then
        printf 'install.sh: cannot combine --portable-node and --system-node\n' >&2
        exit 2
      fi
      NODE_MODE="system"
      shift
      ;;
    --desktop-entry)
      INSTALL_DESKTOP_ENTRY=1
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

dquote() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g'
}

render_unit() {
  placeholder="${3:-@TILDE_AGENTD_BIN@}"
  value="$1"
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
  done < "${2:-$UNIT_TEMPLATE}"
}

if [ "$PRINT_UNIT" -eq 1 ]; then
  render_unit "$BIN/tilde-agentd"
  exit 0
fi

# Refuse installing as root so user services and user crontab operate only on a non-root account.
if [ "$(id -u)" -eq 0 ] && [ "${TILDE_ALLOW_ROOT_INSTALL:-0}" != "1" ]; then
  printf 'install.sh: refusing to install Tilde as root; run as your normal non-root Linux user.\n' >&2
  exit 1
fi

# Refuse bypassing offline backup on populated legacy 0.2.x installations.
TILDE_DATA_DIR=""
TILDE_CONFIG_DIR=""
if [ -n "${XDG_DATA_HOME:-}" ]; then
  TILDE_DATA_DIR="$XDG_DATA_HOME/tilde"
elif [ -n "${HOME:-}" ]; then
  TILDE_DATA_DIR="$HOME/.local/share/tilde"
fi
if [ -n "${XDG_CONFIG_HOME:-}" ]; then
  TILDE_CONFIG_DIR="$XDG_CONFIG_HOME/tilde"
elif [ -n "${HOME:-}" ]; then
  TILDE_CONFIG_DIR="$HOME/.config/tilde"
fi
if [ -n "$TILDE_DATA_DIR" ] && [ -e "$TILDE_DATA_DIR/state.sqlite" ] && [ -n "$TILDE_CONFIG_DIR" ] && [ ! -e "$TILDE_CONFIG_DIR/workspace-manifest.json" ]; then
  printf 'install.sh: found an existing Tilde 0.2.x data root at %s without a 0.3.0 workspace manifest.\n' "$TILDE_DATA_DIR" >&2
  printf 'Build the verified 0.3.0 archive separately. Use its CLI for backup, restore --check and upgrade.\n' >&2
  printf 'See docs/releases/0.3.0.md for the legacy upgrade instructions.\n' >&2
  exit 1
fi

print_node_hints() {
  cat >&2 <<'EOF'
Tilde requires Node.js >= 22.19.0 and npm.

Install them for your distribution (or re-run without --system-node to fetch
a private portable Node.js 22 LTS runtime automatically):
  Arch / CachyOS:  sudo pacman -S nodejs npm
  Debian / Ubuntu: sudo apt install nodejs npm
                   (Debian 12/13 and Ubuntu 22.04/24.04 default repos ship an older Node.js;
                    re-run install.sh without --system-node for portable Node.js 22 LTS,
                    or install Node.js 22+ via NodeSource / nvm / mise.)
  Fedora:          sudo dnf install nodejs
  openSUSE:        sudo zypper install nodejs22
EOF
}

node_version_ok() {
  candidate="$1"
  [ -x "$candidate" ] || return 1
  "$candidate" -e '
    const parts = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
    const [maj = 0, min = 0, pat = 0] = parts;
    const ok = maj > 22 || (maj === 22 && (min > 19 || (min === 19 && pat >= 0)));
    process.exit(ok ? 0 : 1);
  ' >/dev/null 2>&1
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    case "$url" in
      https://*)
        curl -fsSL --proto '=https' --tlsv1.2 -o "$dest" "$url"
        ;;
      *)
        curl -fsSL -o "$dest" "$url"
        ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$dest" "$url"
  else
    printf 'install.sh: curl or wget is required to download portable Node.js\n' >&2
    return 1
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    printf 'install.sh: sha256sum or shasum is required to verify portable Node.js\n' >&2
    return 1
  fi
}

mkdir -p "$PREFIX"
PREFIX=$(CDPATH= cd -- "$PREFIX" && pwd)
if [ "$PREFIX" = "/" ]; then
  LIB="/lib/tilde"
  NODE_LIB="/lib/tilde-node"
  BIN="/bin"
else
  LIB="$PREFIX/lib/tilde"
  NODE_LIB="$PREFIX/lib/tilde-node"
  BIN="$PREFIX/bin"
fi

LIB_NEW="$LIB.new"
LIB_OLD="$LIB.old"
NODE_LIB_NEW="$NODE_LIB.new"
NODE_LIB_OLD="$NODE_LIB.old"
NODE_TMP=""

cleanup() {
  rm -rf "$LIB_NEW" "$NODE_LIB_NEW"
  if [ -n "$NODE_TMP" ]; then
    rm -rf "$NODE_TMP"
  fi
}
trap cleanup EXIT

install_portable_node() {
  if [ "$(uname -s)" != "Linux" ]; then
    printf 'install.sh: portable Node.js auto-download supports Linux only.\n' >&2
    return 1
  fi

  case "$(uname -m)" in
    x86_64|amd64)
      node_arch="x64"
      ;;
    aarch64|arm64)
      node_arch="arm64"
      ;;
    *)
      printf 'install.sh: unsupported Linux architecture "%s" for portable Node.js.\n' "$(uname -m)" >&2
      return 1
      ;;
  esac

  if ! command -v tar >/dev/null 2>&1; then
    printf 'install.sh: tar is required to extract portable Node.js.\n' >&2
    return 1
  fi

  if command -v xz >/dev/null 2>&1; then
    node_ext="tar.xz"
    tar_flag="-xJf"
  elif command -v gzip >/dev/null 2>&1; then
    node_ext="tar.gz"
    tar_flag="-xzf"
  else
    printf 'install.sh: xz or gzip is required to extract portable Node.js.\n' >&2
    return 1
  fi

  dist_url="${TILDE_NODE_DIST_URL:-https://nodejs.org/dist}"
  dist_url="${dist_url%/}"
  channel="${TILDE_NODE_VERSION:-latest-v22.x}"

  mkdir -p "$PREFIX/lib"
  NODE_TMP=$(mktemp -d "$PREFIX/lib/.tilde-node-tmp.XXXXXX")
  shasums_path="$NODE_TMP/SHASUMS256.txt"

  printf 'Fetching portable Node.js 22 LTS (%s, %s)...\n' "$node_arch" "$node_ext"
  if ! download_file "$dist_url/$channel/SHASUMS256.txt" "$shasums_path"; then
    printf 'install.sh: failed to download %s/%s/SHASUMS256.txt\n' "$dist_url" "$channel" >&2
    return 1
  fi

  matched=$(awk -v arch="$node_arch" -v ext="$node_ext" '
    $1 ~ /^[0-9a-f]{64}$/ && $2 ~ ("^node-v22\\.[0-9]+\\.[0-9]+-linux-" arch "\\." ext "$") {
      print $1 " " $2
      exit 0
    }
  ' "$shasums_path")

  if [ -z "$matched" ]; then
    printf 'install.sh: could not find a Node.js 22 Linux %s (%s) entry in SHASUMS256.txt\n' "$node_arch" "$node_ext" >&2
    return 1
  fi

  expected_sha="${matched%% *}"
  tarball_name="${matched#* }"
  tarball_path="$NODE_TMP/$tarball_name"
  node_folder="${tarball_name%.$node_ext}"

  if ! download_file "$dist_url/$channel/$tarball_name" "$tarball_path"; then
    printf 'install.sh: failed to download %s/%s/%s\n' "$dist_url" "$channel" "$tarball_name" >&2
    return 1
  fi

  actual_sha=$(sha256_file "$tarball_path") || return 1
  if [ "$actual_sha" != "$expected_sha" ]; then
    printf 'install.sh: SHA-256 checksum mismatch for %s\n' "$tarball_name" >&2
    printf '  expected: %s\n  actual:   %s\n' "$expected_sha" "$actual_sha" >&2
    return 1
  fi

  mkdir -p "$NODE_TMP/extract" "$PREFIX/lib"
  tar "$tar_flag" "$tarball_path" -C "$NODE_TMP/extract"

  extracted_dir="$NODE_TMP/extract/$node_folder"
  if [ ! -x "$extracted_dir/bin/node" ] || [ ! -x "$extracted_dir/bin/npm" ]; then
    printf 'install.sh: extracted portable Node.js archive is missing bin/node or bin/npm\n' >&2
    return 1
  fi
  if ! node_version_ok "$extracted_dir/bin/node"; then
    printf 'install.sh: downloaded Node.js binary does not satisfy >= 22.19.0\n' >&2
    return 1
  fi

  rm -rf "$NODE_LIB_NEW" "$NODE_LIB_OLD"
  mv "$extracted_dir" "$NODE_LIB_NEW"

  if [ -e "$NODE_LIB" ] || [ -L "$NODE_LIB" ]; then
    mv "$NODE_LIB" "$NODE_LIB_OLD"
  fi
  if ! mv "$NODE_LIB_NEW" "$NODE_LIB"; then
    if [ -e "$NODE_LIB_OLD" ] || [ -L "$NODE_LIB_OLD" ]; then
      mv "$NODE_LIB_OLD" "$NODE_LIB"
    fi
    return 1
  fi
  rm -rf "$NODE_LIB_OLD"
  rm -rf "$NODE_TMP"
  NODE_TMP=""
  printf 'Installed portable Node.js %s to %s\n' "$("$NODE_LIB/bin/node" -v 2>/dev/null || printf '22.x')" "$NODE_LIB"
}

NODE_BIN=""
RUNTIME_OWNED=0
if [ "$NODE_MODE" != "portable" ]; then
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    sys_node=$(command -v node)
    if node_version_ok "$sys_node"; then
      NODE_BIN="$sys_node"
    elif [ "$NODE_MODE" = "system" ]; then
      printf 'Found Node.js %s, which is older than 22.19.0.\n\n' "$("$sys_node" -v 2>/dev/null || printf 'unknown')" >&2
      print_node_hints
      exit 1
    else
      printf 'System Node.js %s is older than 22.19.0; using private portable Node.js 22 LTS.\n' "$("$sys_node" -v 2>/dev/null || printf 'unknown')"
    fi
  elif [ "$NODE_MODE" = "system" ]; then
    print_node_hints
    exit 1
  else
    printf 'Node.js >= 22.19.0 not found on PATH; using private portable Node.js 22 LTS.\n'
  fi
fi

if [ -z "$NODE_BIN" ]; then
  if [ -x "$NODE_LIB/bin/node" ] && [ -x "$NODE_LIB/bin/npm" ] && node_version_ok "$NODE_LIB/bin/node"; then
    printf 'Reusing portable Node.js %s at %s\n' "$("$NODE_LIB/bin/node" -v 2>/dev/null || printf '22.x')" "$NODE_LIB"
  else
    if ! install_portable_node; then
      print_node_hints
      exit 1
    fi
  fi
  NODE_BIN="$NODE_LIB/bin/node"
  RUNTIME_OWNED=1
  PATH="$NODE_LIB/bin:$PATH"
  export PATH
fi

HAD_LEGACY_INSTALL=0
if [ ! -e "$PREFIX/lib/tilde-runtime/installation.json" ] && { [ -e "$LIB" ] || [ -e "$BIN/tilde" ] || [ -e "$BIN/tilde-agentd" ]; }; then
  HAD_LEGACY_INSTALL=1
fi

printf 'Building Tilde...\n'
(
  cd "$REPO_ROOT"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
)

WEB_RUNNING=0
if [ -x "$BIN/tilde" ]; then
  if [ "$USE_SYSTEMD" -eq 1 ] && command -v systemctl >/dev/null 2>&1 &&
      systemctl --user is-active --quiet tilde-web.service 2>/dev/null; then
    WEB_RUNNING=1
  fi
  "$BIN/tilde" web stop >/dev/null 2>&1 || true
  "$BIN/tilde" daemon stop || true
fi

rm -rf "$LIB_NEW" "$LIB_OLD"
mkdir -p "$PREFIX/lib" "$BIN"
mkdir -p "$PREFIX/lib/tilde-runtime"
chmod 0700 "$PREFIX/lib/tilde-runtime"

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

STAGED_VERSION=$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const rootPkg = JSON.parse(fs.readFileSync(path.join(process.argv[1], "package.json"), "utf8"));
  const cliPkg = JSON.parse(fs.readFileSync(path.join(process.argv[1], "apps/cli/package.json"), "utf8"));
  if (!rootPkg.version || rootPkg.version !== cliPkg.version) {
    process.stderr.write("Staged version mismatch between root and CLI package.json\n");
    process.exit(1);
  }
  process.stdout.write(String(rootPkg.version));
' "$LIB_NEW")
"$NODE_BIN" --check "$LIB_NEW/apps/cli/dist/main.js"
"$NODE_BIN" --check "$LIB_NEW/apps/daemon/dist/main.js"
printf 'Verified staged Tilde v%s\n' "$STAGED_VERSION"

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

INSTALLED_AGENTD_UNIT=""
INSTALLED_WEB_UNIT=""
INSTALLED_DESKTOP_ENTRY=""
INSTALLED_DESKTOP_ICON=""

if [ "$INSTALL_DESKTOP_ENTRY" -eq 1 ]; then
  DESKTOP_TEMPLATE="$REPO_ROOT/packaging/desktop/tilde.desktop.in"
  ICON_SOURCE="$REPO_ROOT/apps/web/public/tilde.svg"
  if [ "$PREFIX" = "/" ]; then
    DESKTOP_DIR="/share/applications"
    ICON_DIR="/share/icons/hicolor/scalable/apps"
  else
    DESKTOP_DIR="$PREFIX/share/applications"
    ICON_DIR="$PREFIX/share/icons/hicolor/scalable/apps"
  fi
  DESKTOP_PATH="$DESKTOP_DIR/tilde.desktop"
  ICON_PATH="$ICON_DIR/tilde.svg"
  mkdir -p "$DESKTOP_DIR" "$ICON_DIR"

  # Preserve any user-edited desktop entry or icon when a prior manifest recorded a different digest.
  PRESERVE_DESKTOP=$("$NODE_BIN" -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const manifestPath = process.argv[1];
    const targetPath = process.argv[2];
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (!targetStat.isFile() || targetStat.isSymbolicLink()) process.exit(0);
      const actual = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const rec = (m.desktopResources || []).find((r) => r.path === targetPath);
      if (rec && rec.sha256 && rec.sha256 !== actual) {
        process.stdout.write("1");
      }
    } catch {}
  ' "$PREFIX/lib/tilde-runtime/installation.json" "$DESKTOP_PATH")

  if [ "$PRESERVE_DESKTOP" = "1" ]; then
    printf 'Preserving user-edited desktop entry: %s\n' "$DESKTOP_PATH"
  else
    ESCAPED_BIN=$(dquote "$BIN/tilde")
    render_unit "$ESCAPED_BIN" "$DESKTOP_TEMPLATE" "@TILDE_BIN@" |
      sed "s|@TILDE_ICON@|$(printf '%s' "$ICON_PATH" | sed -e 's/[&|\\]/\\&/g')|g" > "$DESKTOP_PATH.new"
    chmod 0644 "$DESKTOP_PATH.new"
    mv -f "$DESKTOP_PATH.new" "$DESKTOP_PATH"
  fi
  INSTALLED_DESKTOP_ENTRY="$DESKTOP_PATH"

  PRESERVE_ICON=$("$NODE_BIN" -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const manifestPath = process.argv[1];
    const targetPath = process.argv[2];
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (!targetStat.isFile() || targetStat.isSymbolicLink()) process.exit(0);
      const actual = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const rec = (m.desktopResources || []).find((r) => r.path === targetPath);
      if (rec && rec.sha256 && rec.sha256 !== actual) {
        process.stdout.write("1");
      }
    } catch {}
  ' "$PREFIX/lib/tilde-runtime/installation.json" "$ICON_PATH")

  if [ "$PRESERVE_ICON" = "1" ]; then
    printf 'Preserving user-edited desktop icon: %s\n' "$ICON_PATH"
  else
    cp "$ICON_SOURCE" "$ICON_PATH.new"
    chmod 0644 "$ICON_PATH.new"
    mv -f "$ICON_PATH.new" "$ICON_PATH"
  fi
  INSTALLED_DESKTOP_ICON="$ICON_PATH"
fi

if [ "$USE_SYSTEMD" -eq 1 ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    UNIT_PATH="$UNIT_DIR/tilde-agentd.service"
    mkdir -p "$UNIT_DIR"
    render_unit "$BIN/tilde-agentd" > "$UNIT_PATH.new"
    chmod 0644 "$UNIT_PATH.new"
    mv -f "$UNIT_PATH.new" "$UNIT_PATH"
    INSTALLED_AGENTD_UNIT="$UNIT_PATH"
    WEB_UNIT="$UNIT_DIR/tilde-web.service"
    WEB_BIN=$(printf '%s' "$BIN/tilde" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g')
    render_unit "$WEB_BIN" "$REPO_ROOT/packaging/systemd/tilde-web.service" "@TILDE_BIN@" > "$WEB_UNIT.new"
    chmod 0644 "$WEB_UNIT.new"
    mv -f "$WEB_UNIT.new" "$WEB_UNIT"
    INSTALLED_WEB_UNIT="$WEB_UNIT"
  else
    printf 'systemd --user not available — tilde starts tilde-agentd on demand.\n'
  fi
fi

# Atomically record private installation ownership manifest v1 under <prefix>/lib/tilde-runtime.
TILDE_MANIFEST_PREFIX="$PREFIX" \
TILDE_MANIFEST_LIB="$LIB" \
TILDE_MANIFEST_NODE_LIB="$NODE_LIB" \
TILDE_MANIFEST_BIN="$BIN" \
TILDE_MANIFEST_NODE_BIN="$NODE_BIN" \
TILDE_MANIFEST_RUNTIME_OWNED="$RUNTIME_OWNED" \
TILDE_MANIFEST_ADOPTED_LEGACY="$HAD_LEGACY_INSTALL" \
TILDE_MANIFEST_AGENTD_UNIT="$INSTALLED_AGENTD_UNIT" \
TILDE_MANIFEST_WEB_UNIT="$INSTALLED_WEB_UNIT" \
TILDE_MANIFEST_DESKTOP_ENTRY="$INSTALLED_DESKTOP_ENTRY" \
TILDE_MANIFEST_DESKTOP_ICON="$INSTALLED_DESKTOP_ICON" \
"$NODE_BIN" -e '
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");

  const prefix = process.env.TILDE_MANIFEST_PREFIX;
  const libDir = process.env.TILDE_MANIFEST_LIB;
  const nodeLib = process.env.TILDE_MANIFEST_NODE_LIB;
  const binDir = process.env.TILDE_MANIFEST_BIN;
  const nodePath = process.env.TILDE_MANIFEST_NODE_BIN;
  const runtimeOwned = process.env.TILDE_MANIFEST_RUNTIME_OWNED === "1";
  const adoptedFromLegacy = process.env.TILDE_MANIFEST_ADOPTED_LEGACY === "1";
  const agentdUnit = process.env.TILDE_MANIFEST_AGENTD_UNIT || "";
  const webUnit = process.env.TILDE_MANIFEST_WEB_UNIT || "";
  const desktopEntry = process.env.TILDE_MANIFEST_DESKTOP_ENTRY || "";
  const desktopIcon = process.env.TILDE_MANIFEST_DESKTOP_ICON || "";

  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const stateDir = prefix === "/" ? "/lib/tilde-runtime" : path.posix.join(prefix, "lib", "tilde-runtime");
  const manifestPath = path.posix.join(stateDir, "installation.json");
  const runtimeMetaPath = path.posix.join(stateDir, "runtime.json");

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDir, 0o700);

  const hashFile = (filePath) => {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("Expected regular file: " + filePath);
    }
    const content = fs.readFileSync(filePath);
    return {
      sha256: crypto.createHash("sha256").update(content).digest("hex"),
      size: content.length,
      mode: stat.mode & 0o777,
    };
  };

  let installationId = "";
  let installedAt = "";
  for (const candidate of [manifestPath, runtimeMetaPath]) {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.uid === uid && (stat.mode & 0o077) === 0) {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (!installationId && typeof parsed.installationId === "string" && parsed.installationId.trim()) {
          installationId = parsed.installationId.trim();
        }
        if (!installedAt && typeof parsed.installedAt === "string" && parsed.installedAt.trim()) {
          installedAt = parsed.installedAt.trim();
        }
      }
    } catch {
      // Ignore missing or unreadable prior metadata.
    }
  }

  const now = new Date().toISOString();
  if (!installationId) installationId = crypto.randomUUID();
  if (!installedAt) installedAt = now;

  let version = "0.0.0";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.posix.join(libDir, "package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version.trim()) version = pkg.version.trim();
  } catch {}

  const managedFiles = [
    { path: path.posix.join(binDir, "tilde"), kind: "launcher", ...hashFile(path.posix.join(binDir, "tilde")) },
    { path: path.posix.join(binDir, "tilde-agentd"), kind: "launcher", ...hashFile(path.posix.join(binDir, "tilde-agentd")) },
    { path: path.posix.join(libDir, "package.json"), kind: "app-meta", ...hashFile(path.posix.join(libDir, "package.json")) },
  ];

  const ownedDirectories = [libDir];
  let runtimeDigest;
  if (runtimeOwned) {
    ownedDirectories.push(nodeLib);
    try {
      runtimeDigest = hashFile(nodePath).sha256;
    } catch {}
  }

  const ownedUnits = [];
  if (agentdUnit) {
    ownedUnits.push({ name: "tilde-agentd.service", path: agentdUnit, sha256: hashFile(agentdUnit).sha256 });
  }
  if (webUnit) {
    ownedUnits.push({ name: "tilde-web.service", path: webUnit, sha256: hashFile(webUnit).sha256 });
  }

  let priorDesktopResources = [];
  try {
    const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (Array.isArray(prev.desktopResources)) priorDesktopResources = prev.desktopResources;
  } catch {}

  const desktopResources = [];
  if (desktopEntry) {
    const prevRec = priorDesktopResources.find((r) => r.path === desktopEntry);
    const current = hashFile(desktopEntry);
    // If preserved user-edited copy, keep the original installed digest so inspect/uninstall still see it as modified!
    desktopResources.push(prevRec && prevRec.sha256 !== current.sha256 ? prevRec : { path: desktopEntry, kind: "desktop", ...current });
  }
  if (desktopIcon) {
    const prevRec = priorDesktopResources.find((r) => r.path === desktopIcon);
    const current = hashFile(desktopIcon);
    desktopResources.push(prevRec && prevRec.sha256 !== current.sha256 ? prevRec : { path: desktopIcon, kind: "icon", ...current });
  }
  if (!desktopEntry && !desktopIcon && priorDesktopResources.length > 0) {
    // Carry forward previously installed desktop resources that still exist on disk so reinstall without --desktop-entry never orphans them.
    for (const prevRec of priorDesktopResources) {
      try {
        const st = fs.lstatSync(prevRec.path);
        if (st.isFile() && !st.isSymbolicLink()) {
          desktopResources.push(prevRec);
        }
      } catch {}
    }
  }

  const manifest = {
    manifestVersion: 1,
    installationId,
    prefix,
    uid,
    version,
    installedAt,
    updatedAt: now,
    ownerKind: "managed",
    runtimeOwned,
    nodePath,
    nodeVersion: process.versions.node,
    ...(runtimeDigest ? { runtimeDigest } : {}),
    managedFiles,
    ownedDirectories,
    ownedUnits,
    ...(desktopResources.length > 0 ? { desktopResources } : {}),
    ...(adoptedFromLegacy ? { adoptedFromLegacy: true } : {}),
  };

  const tmpPath = path.posix.join(stateDir, ".installation.tmp-" + process.pid + "-" + crypto.randomUUID());
  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmpPath, manifestPath);
    try { fs.unlinkSync(path.posix.join(stateDir, "uninstalled.json")); } catch {}
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
'

# Publish the identity before the first daemon can initialize its scheduler.
if [ -n "$INSTALLED_AGENTD_UNIT" ]; then
  systemctl --user daemon-reload
  systemctl --user enable --now tilde-agentd.service
  if [ "$WEB_RUNNING" -eq 1 ]; then
    systemctl --user start tilde-web.service
  fi
  printf 'Enabled systemd user unit: %s\n' "$UNIT_PATH"
fi

case ":${PATH:-}:" in
  *":$BIN:"*)
    ;;
  *)
    printf 'Add %s to your PATH, for example:\n  export PATH="%s:$PATH"\n' "$BIN" "$BIN"
    ;;
esac

printf 'Next: tilde setup\n'
