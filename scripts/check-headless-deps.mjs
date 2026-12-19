import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');

const NODE_BINARY_ALLOWLIST_PREFIX = 'node_modules/@earendil-works/pi-tui/native/';
const INSTALL_SCRIPT_ALLOWLIST = new Set(['node_modules/protobufjs']);
const FORBIDDEN_PACKAGES = new Set([
  'electron',
  'node-gyp',
  'node-pty',
  'nan',
  'node-addon-api',
  'prebuild-install',
  'cmake-js',
  '@napi-rs/cli',
]);
const BINDING_SCAN_DIRS = ['node_modules', 'packages', 'apps/daemon', 'apps/cli', 'apps/web'];
const BUILD_FILE_SCAN_DIRS = ['packages', 'apps/daemon', 'apps/cli', 'apps/web'];
const FORBIDDEN_BUILD_FILES = new Set(['Cargo.toml', 'CMakeLists.txt']);

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('--root requires a directory path');
      }
      root = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) {
        throw new Error('--root requires a directory path');
      }
      root = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { root };
}

function toPosixRelative(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join('/');
}

async function walkFiles(dir) {
  const results = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return results;
    }
    throw err;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await walkFiles(fullPath);
      results.push(...nested);
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function packageNameFromLockKey(key, entry) {
  if (entry && typeof entry.name === 'string' && entry.name.length > 0) {
    return entry.name;
  }
  const marker = 'node_modules/';
  const idx = key.lastIndexOf(marker);
  if (idx === -1) {
    return '';
  }
  return key.slice(idx + marker.length);
}

async function checkRoot(root) {
  const violations = [];

  for (const relDir of BINDING_SCAN_DIRS) {
    const files = await walkFiles(path.join(root, relDir));
    for (const file of files) {
      const relPath = toPosixRelative(root, file);
      const base = path.posix.basename(relPath);
      if (base === 'binding.gyp') {
        violations.push(`binding.gyp is forbidden in headless installs: ${relPath}`);
      } else if (relPath.endsWith('.node') && !relPath.startsWith(NODE_BINARY_ALLOWLIST_PREFIX)) {
        violations.push(`disallowed native .node binary: ${relPath}`);
      }
    }
  }

  for (const relDir of BUILD_FILE_SCAN_DIRS) {
    const files = await walkFiles(path.join(root, relDir));
    for (const file of files) {
      const relPath = toPosixRelative(root, file);
      const base = path.posix.basename(relPath);
      if (FORBIDDEN_BUILD_FILES.has(base)) {
        violations.push(`native build manifest is forbidden in headless tree: ${relPath}`);
      }
    }
  }

  const lockPath = path.join(root, 'package-lock.json');
  let lockRaw;
  try {
    lockRaw = await fs.readFile(lockPath, 'utf8');
  } catch (err) {
    violations.push(`unable to read package-lock.json: ${err instanceof Error ? err.message : String(err)}`);
    return violations;
  }

  let lock;
  try {
    lock = JSON.parse(lockRaw);
  } catch (err) {
    violations.push(`invalid package-lock.json: ${err instanceof Error ? err.message : String(err)}`);
    return violations;
  }

  const packages = lock && typeof lock.packages === 'object' && lock.packages !== null
    ? lock.packages
    : {};
  for (const key of Object.keys(packages).sort()) {
    if (key === '') {
      continue;
    }
    const entry = packages[key];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    if (entry.hasInstallScript && !INSTALL_SCRIPT_ALLOWLIST.has(key)) {
      violations.push(`disallowed hasInstallScript entry in package-lock.json: ${key}`);
    }
    const pkgName = packageNameFromLockKey(key, entry);
    if (FORBIDDEN_PACKAGES.has(pkgName) || pkgName.startsWith('@tauri-apps/')) {
      violations.push(`forbidden package in package-lock.json: ${key} (${pkgName})`);
    }
  }

  return violations;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`check-headless-deps: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  const violations = await checkRoot(options.root);
  if (violations.length > 0) {
    for (const line of violations) {
      console.error(line);
    }
    process.exit(1);
  }
}

await main();
