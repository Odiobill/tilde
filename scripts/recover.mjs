#!/usr/bin/env node
/**
 * Standalone recovery entry point runnable directly from an extracted verified Tilde
 * source/release directory even when the installed launcher (`<prefix>/bin/tilde`) is broken.
 *
 * From a freshly extracted source archive, build first:
 *   npm ci --ignore-scripts && npm run build
 * Then run:
 *   node scripts/recover.mjs --check <snapshot-dir> [--json]
 *   node scripts/recover.mjs --restore <snapshot-dir> [--json]
 *   node scripts/recover.mjs --recover [--prefix <dir>] [--allow-dirty] [--json]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

async function loadCompiledModules() {
  const linuxModPath = path.resolve(SCRIPT_DIR, '../packages/linux/dist/index.js');
  const protoModPath = path.resolve(SCRIPT_DIR, '../packages/protocol/dist/index.js');
  try {
    await fs.access(linuxModPath);
    await fs.access(protoModPath);
  } catch {
    throw new Error(
      'Compiled workspace outputs not found. From an extracted source release, run `npm ci --ignore-scripts && npm run build` first, then re-run `node scripts/recover.mjs`.',
    );
  }
  const [linuxMod, protoMod] = await Promise.all([import(linuxModPath), import(protoModPath)]);
  return { linuxMod, protoMod };
}

function printUsage() {
  process.stdout.write(
    [
      'Tilde offline recovery entry point (runs without the installed launcher)',
      '',
      'From a freshly extracted source release, first run:',
      '  npm ci --ignore-scripts && npm run build',
      '',
      'Usage:',
      '  node scripts/recover.mjs --check <snapshot-dir> [--json]',
      '  node scripts/recover.mjs --restore <snapshot-dir> [--json]',
      '  node scripts/recover.mjs --recover [--prefix <dir>] [--allow-dirty] [--json]',
      '',
      'Notes:',
      '  - Stop running tilde-agentd and tilde-web before running --restore or --recover.',
      '  - Explicit --restore from a backup snapshot leaves web serving stopped and requires',
      '    fresh host confirmation before resuming network access.',
    ].join('\n') + '\n',
  );
}

function parseArgs(argv) {
  let mode = '';
  let targetDir = '';
  let prefixDir = '';
  let allowDirty = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--allow-dirty') {
      allowDirty = true;
      continue;
    }
    if (arg === '--check' || arg === '--restore') {
      if (mode) {
        throw new Error(`Cannot combine --${mode} and ${arg}`);
      }
      mode = arg.slice(2);
      targetDir = argv[i + 1] ?? '';
      if (!targetDir || targetDir.startsWith('-')) {
        throw new Error(`${arg} requires a snapshot directory`);
      }
      i += 1;
      continue;
    }
    if (arg === '--recover') {
      if (mode) {
        throw new Error(`Cannot combine --${mode} and --recover`);
      }
      mode = 'recover';
      continue;
    }
    if (arg === '--prefix') {
      prefixDir = argv[i + 1] ?? '';
      if (!prefixDir || prefixDir.startsWith('-')) {
        throw new Error('--prefix requires a directory path');
      }
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!mode) {
    throw new Error('Specify one of --check <dir>, --restore <dir>, or --recover');
  }
  return { help: false, mode, targetDir, prefixDir, allowDirty, json };
}

function emit(json, payload, humanText) {
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${humanText}\n`);
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`recover.mjs: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  }

  if (parsed.help) {
    printUsage();
    return;
  }

  const { linuxMod, protoMod } = await loadCompiledModules();
  const paths = protoMod.resolveRuntimePaths(process.env);
  const currentBootId = process.env.TILDE_CURRENT_BOOT_ID || undefined;

  if (parsed.mode === 'check') {
    const manifest = await linuxMod.checkSnapshot(path.resolve(parsed.targetDir), paths);
    emit(
      parsed.json,
      {
        ok: true,
        mode: manifest.mode,
        sourceVersion: manifest.sourceVersion,
        workspaceSchema: manifest.workspaceSchema ?? null,
        fileCount: manifest.files.length,
        includesWebAccessState: manifest.includesWebAccessState,
        createdAt: manifest.createdAt,
      },
      `Snapshot OK (${manifest.mode}, v${manifest.sourceVersion}, ${manifest.files.length} files)`,
    );
    return;
  }

  if (parsed.mode === 'restore') {
    const resolvedDir = path.resolve(parsed.targetDir);
    const manifest = await linuxMod.checkSnapshot(resolvedDir, paths);
    await linuxMod.restoreSnapshot(resolvedDir, paths, {
      ...(currentBootId ? { currentBootId } : {}),
    });
    emit(
      parsed.json,
      {
        ok: true,
        restored: true,
        mode: manifest.mode,
        sourceVersion: manifest.sourceVersion,
        fileCount: manifest.files.length,
      },
      `Restored verified ${manifest.mode} snapshot (v${manifest.sourceVersion}, ${manifest.files.length} files).`,
    );
    return;
  }

  if (parsed.mode === 'recover') {
    let upgradeRecovery = {
      recovered: false,
      action: 'none',
      detail: 'No prefix specified for upgrade journal check.',
    };
    const prefix = parsed.prefixDir || process.env.TILDE_INSTALL_PREFIX || '';
    if (prefix) {
      const cliUpgradeModPath = path.resolve(SCRIPT_DIR, '../apps/cli/dist/upgrade-transaction.js');
      let hasCliUpgradeMod = false;
      try {
        await fs.access(cliUpgradeModPath);
        hasCliUpgradeMod = true;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          throw err;
        }
      }
      if (!hasCliUpgradeMod) {
        throw new Error(
          `Compiled CLI upgrade recovery module missing at ${cliUpgradeModPath}. Run \`npm ci --ignore-scripts && npm run build\` before recovering prefix "${prefix}".`,
        );
      }
      // Never swallow errors from recoverUpgradeJournal — corrupt journals or unsafe rollback paths must fail!
      const mod = await import(cliUpgradeModPath);
      upgradeRecovery = await mod.recoverUpgradeJournal(prefix, paths, {
        ...(currentBootId ? { currentBootId } : {}),
      });
    }

    // A matched upgrade journal takes over its stale fence atomically above.
    // Never clear a dirty upgrade lock on its own or leave a gap before rollback.
    const lockRecovery = await protoMod.recoverStaleMaintenance(paths, {
      allowDirtyPhase: parsed.allowDirty,
    });
    const restoreRecovery = await linuxMod.recoverInterruptedRestore(paths);

    emit(
      parsed.json,
      {
        ok: true,
        restoreRecovery,
        lockRecovery,
        upgradeRecovery,
      },
      `Recovery complete: restore=${restoreRecovery.action}, maintenance=${lockRecovery.recovered ? 'cleared' : 'none'}, upgrade=${upgradeRecovery.action}`,
    );
  }
}

main().catch((err) => {
  process.stderr.write(`recover.mjs failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
