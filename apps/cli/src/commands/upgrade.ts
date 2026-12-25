import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectInstallation,
  stageRelease,
  type StageReleaseOptions,
  type StagedRelease,
} from '@tilde/linux';
import { resolveInstallationPaths, resolvePrefixFromLauncher } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';
import { findExecutable } from '../system.js';

export interface RunUpgradeOptions {
  stageOptions?: StageReleaseOptions;
}

function resolveUpgradePrefix(
  env: NodeJS.ProcessEnv,
  explicitPrefix?: string,
): string {
  if (explicitPrefix && path.isAbsolute(explicitPrefix)) {
    return path.posix.normalize(explicitPrefix);
  }
  if (env.TILDE_INSTALL_PREFIX && path.isAbsolute(env.TILDE_INSTALL_PREFIX)) {
    return path.posix.normalize(env.TILDE_INSTALL_PREFIX);
  }
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.includes('/lib/tilde/')) {
    return resolvePrefixFromLauncher(selfPath);
  }
  if (env.HOME && path.isAbsolute(env.HOME)) {
    return path.posix.join(path.posix.normalize(env.HOME), '.local');
  }
  return resolvePrefixFromLauncher(selfPath);
}

async function resolveTargetNodeBin(
  prefix: string,
  systemNode: boolean,
  env: NodeJS.ProcessEnv,
): Promise<{ nodeBin: string; runtimeOwned: boolean }> {
  const installPaths = resolveInstallationPaths(prefix);
  const portableNode = path.join(installPaths.portableNodeDir, 'bin', 'node');
  if (!systemNode) {
    try {
      await fs.access(portableNode, fs.constants.X_OK);
      return { nodeBin: portableNode, runtimeOwned: true };
    } catch {
      // Fall back to verified system Node binary.
    }
  }
  const sysNode = await findExecutable('node', env);
  return {
    nodeBin: sysNode ?? process.execPath,
    runtimeOwned: false,
  };
}

/**
 * Runs `tilde upgrade --from <archive> --sha256 <hex> [...]`.
 * Stages and verifies the local source bundle strictly offline before any switch.
 */
export async function runUpgradeCommand(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'upgrade' }>,
  options?: RunUpgradeOptions,
): Promise<number> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
  const prefix = resolveUpgradePrefix(ctx.env, cmd.prefix);
  const currentInstall = await inspectInstallation(prefix, {
    expectedUid: uid,
    paths: ctx.paths,
    env: ctx.env,
  });

  if (currentInstall.status === 'package-managed') {
    const hint =
      currentInstall.packageManagerHint ??
      'This installation is package-managed; use your distribution package manager to upgrade.';
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, error: hint, installation: currentInstall }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde upgrade:')} ${hint}\n`);
    }
    return ExitCode.Error;
  }

  const nodeChoice = await resolveTargetNodeBin(prefix, cmd.systemNode, ctx.env);
  const staged: StagedRelease = await stageRelease(cmd.from, cmd.sha256, prefix, {
    uid,
    env: ctx.env,
    nodeBin: nodeChoice.nodeBin,
    runtimeOwned: nodeChoice.runtimeOwned,
    offline: cmd.offline,
    ...options?.stageOptions,
  });

  if (cmd.json) {
    ctx.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          stageOnly: cmd.stageOnly,
          currentVersion: currentInstall.version ?? null,
          installationStatus: currentInstall.status,
          staged: {
            stageId: staged.stageId,
            stageDir: staged.stageDir,
            prefix: staged.prefix,
            version: staged.version,
            sha256: staged.sha256,
            runtimeOwned: staged.runtimeOwned,
            entryCount: staged.entryCount,
            verifiedAt: staged.verifiedAt,
          },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    ctx.stdout.write(
      `${ctx.style.sage('✓')} Staged verified Tilde v${staged.version} (${staged.sha256.slice(0, 12)}…)\n` +
        `  Prefix: ${staged.prefix}\n` +
        `  Stage:  ${staged.stageDir}\n`,
    );
  }

  return ExitCode.Ok;
}
