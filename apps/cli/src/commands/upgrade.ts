import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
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
import {
  applyUpgrade,
  buildUpgradePreflight,
  type ApplyUpgradeOptions,
} from '../upgrade-transaction.js';

export interface RunUpgradeOptions {
  stageOptions?: StageReleaseOptions;
  applyOptions?: ApplyUpgradeOptions;
  confirm?: (summaryText: string) => Promise<boolean>;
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

async function defaultConfirmPrompt(ctx: CliContext, summaryText: string): Promise<boolean> {
  const stdinIsTty = Boolean('isTTY' in ctx.stdin && ctx.stdin.isTTY);
  if (!stdinIsTty) {
    return false;
  }
  ctx.stdout.write(`${summaryText}\n`);
  const rl = readline.createInterface({
    input: ctx.stdin as NodeJS.ReadableStream,
    output: ctx.stdout as NodeJS.WritableStream,
  });
  try {
    const answer = (await rl.question('Proceed with switching to the staged release? [y/N] '))
      .trim()
      .toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * Runs `tilde upgrade --from <archive> --sha256 <hex> [...]`.
 * Stages and verifies the local source bundle strictly offline, displays a preflight
 * summary, requires explicit confirmation, and switches generations atomically with
 * maintenance-only verification and automatic pre-admission rollback.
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

  if (cmd.stageOnly) {
    if (cmd.json) {
      ctx.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            stageOnly: true,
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

  const preflight = await buildUpgradePreflight(staged, ctx.paths, {
    env: ctx.env,
    uid,
    services: options?.applyOptions?.services,
  });

  if (preflight.readinessBlockers.length > 0) {
    await fs.rm(staged.stageDir, { recursive: true, force: true }).catch(() => undefined);
    const msg = `Cannot upgrade while unresolved plan/writer blockers exist: ${preflight.readinessBlockers.join('; ')}`;
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, error: msg, preflight }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde upgrade:')} ${msg}\n`);
    }
    return ExitCode.Error;
  }

  const summaryLines = [
    `Upgrade plan for ${preflight.prefix} (UID ${preflight.ownerUid})`,
    `  Current version:  ${preflight.currentVersion ?? 'none'} (${preflight.installationStatus})`,
    `  Target version:   ${preflight.targetVersion}`,
    `  Verified SHA-256: ${preflight.archiveSha256}`,
    `  Migration:        ${preflight.migrationImpact}`,
    `  Downtime:         ${preflight.expectedDowntime}`,
    `  Web access:       ${preflight.webAccessMode}${preflight.webPublicOrigin ? ` (${preflight.webPublicOrigin})` : ''}`,
    `  Recovery dir:     ${preflight.recoveryLocation}`,
  ].join('\n');

  const confirmed = cmd.yes
    ? true
    : options?.confirm
      ? await options.confirm(summaryLines)
      : await defaultConfirmPrompt(ctx, summaryLines);

  if (!confirmed) {
    await fs.rm(staged.stageDir, { recursive: true, force: true }).catch(() => undefined);
    const msg = 'Upgrade cancelled before switching. Pass --yes in non-interactive scripts after reviewing.';
    if (cmd.json) {
      ctx.stdout.write(`${JSON.stringify({ ok: false, cancelled: true, preflight, error: msg }, null, 2)}\n`);
    } else {
      ctx.stderr.write(`${ctx.errStyle.accent('tilde upgrade:')} ${msg}\n`);
    }
    return ExitCode.AwaitingUser;
  }

  const result = await applyUpgrade(staged, ctx.paths, {
    env: ctx.env,
    uid,
    ...options?.applyOptions,
  });

  if (cmd.json) {
    ctx.stdout.write(`${JSON.stringify({ ok: result.outcome === 'upgraded', preflight, result }, null, 2)}\n`);
  } else if (result.outcome === 'upgraded') {
    ctx.stdout.write(
      `${ctx.style.sage('✓')} Upgraded Tilde to v${result.activeVersion}\n` +
        `  Rollback snapshot: ${result.rollbackDir}\n`,
    );
  } else if (result.outcome === 'rolled_back') {
    ctx.stderr.write(
      `${ctx.errStyle.accent('!')} Upgrade failed before admission and rolled back cleanly to v${result.activeVersion ?? 'previous'}.\n` +
        `  Reason: ${result.error ?? 'verification failed'}\n` +
        `  Rollback snapshot: ${result.rollbackDir}\n`,
    );
  } else {
    ctx.stderr.write(
      `${ctx.errStyle.accent('!')} Upgrade failed and automatic rollback could not be proved complete; services remain stopped.\n` +
        `  Reason: ${result.error ?? 'unknown'}\n` +
        `  Recovery: ${result.recoveryCommand ?? `node scripts/recover.mjs --restore "${result.rollbackDir}"`}\n`,
    );
  }

  return result.outcome === 'upgraded' ? ExitCode.Ok : ExitCode.Error;
}
