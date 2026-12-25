import fs from 'node:fs';
import path from 'node:path';
import {
  describeCadence,
  formatDecimalBytes,
  formatLocalDateTime,
  nextExpected,
} from '@tilde/core';
import {
  createSystemCrontabRunner,
  crontabReferencesBinding,
  guideCrontabInstall,
  parseTildeCronMarkers,
  quoteCronLauncher,
  readUserCrontab,
  renderCron,
  validateLauncherExecutable,
  verifyCronEntriesRemoved,
  type CrontabRunner,
} from '@tilde/linux';
import {
  DEFAULT_INTERPRETATION_MAX_INPUT_BYTES,
  DEFAULT_INTERPRETATION_MAX_OUTPUT_TOKENS,
  DEFAULT_INTERPRETATION_TIMEOUT_MS,
  resolvePrefixFromLauncher,
  type Interpretation,
  type PinnedSkillPreview,
  type Schedule,
} from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';
import { confirmInteractiveTty, hasInteractiveTty, PromptCancelledError } from '../prompts.js';
import {
  runBinding,
  writeScheduleRuntimeMetadata,
  type RunBindingOptions,
} from '../schedule-runtime.js';

export type ScheduleCommand = Extract<CliCommand, { kind: 'schedule' }>;

export interface RunScheduleCommandOptions {
  launcherPath?: string;
  prefixDir?: string;
  uid?: number;
  cronRunner?: CrontabRunner;
  skipLauncherFsCheck?: boolean;
  skipRuntimeMetadataWrite?: boolean;
  runBindingOptions?: RunBindingOptions;
  now?: () => Date;
}

export function resolveDefaultLauncher(ctx: CliContext, entryPath?: string): string {
  const entry = entryPath ?? process.argv[1];
  if (entry && path.isAbsolute(entry)) {
    const normalized = path.posix.normalize(entry);
    const prefix = resolvePrefixFromLauncher(normalized);
    const installedWrapper =
      prefix === '/' ? '/bin/tilde' : path.posix.join(prefix, 'bin', 'tilde');
    try {
      if (fs.existsSync(installedWrapper)) {
        return installedWrapper;
      }
    } catch {
      // Fall through to normalized entry path.
    }
    return normalized;
  }
  const home = ctx.env.HOME && path.isAbsolute(ctx.env.HOME) ? ctx.env.HOME : '';
  return home ? path.posix.join(home, '.local', 'bin', 'tilde') : '/usr/local/bin/tilde';
}

function writeSchedulePreview(
  ctx: CliContext,
  schedule: Schedule,
  options: {
    nextExpectedText?: string;
    pinnedSkill?: PinnedSkillPreview;
    cronBlock?: string;
  },
): void {
  const lines: string[] = [
    `Schedule:       ${schedule.id} (revision ${schedule.revision})`,
    `Status:         ${schedule.status ?? 'disabled'}`,
    `Cadence:        ${describeCadence(schedule)}`,
    `Time zone:      ${schedule.zone} (host zone)`,
    `Next expected:  ${options.nextExpectedText ?? 'unavailable'}`,
    `Report:         disk_headroom (read-only statfs)`,
    `Mount:          ${schedule.mountId}`,
    `Expected size:  ${formatDecimalBytes(schedule.backupBytes)}`,
  ];

  if (schedule.interpretation) {
    const interp = schedule.interpretation;
    lines.push(
      `Model usage:    1 tool-free interpretation call (opt-in)`,
      `Destination:    ${interp.destination.providerId}/${interp.destination.modelId} (${interp.destination.endpointId})`,
      `Disclosure:     Bounded disk observation + pinned skill text leave machine to destination; no chat history, memory, profile, credentials, or interactive tools.`,
      `Cost & limits:  At most 1 call/occurrence; max ${interp.budgets.maxInputBytes} input bytes, ${interp.budgets.maxOutputTokens} output tokens, ${Math.round(interp.budgets.timeoutMs / 1000)}s timeout, 0 automatic retries.`,
    );
    if (options.pinnedSkill) {
      lines.push(
        `Pinned skill:   ${options.pinnedSkill.name} (${options.pinnedSkill.digest})`,
        `References:     ${options.pinnedSkill.references.length > 0 ? options.pinnedSkill.references.map((r) => `${r.path} (${r.digest.slice(0, 16)})`).join(', ') : '(none)'}`,
        `--- Pinned instructions ---`,
        options.pinnedSkill.instructions.trim(),
        `--- End pinned instructions ---`,
      );
    } else if (interp.skill) {
      lines.push(`Pinned skill:   ${interp.skill.id} (${interp.skill.digest})`);
    }
  } else {
    lines.push(
      `Model usage:    Deterministic local report (0 model calls, zero network disclosure)`,
      `Cost & limits:  Local statfs only; no paid usage, no interactive tools.`,
    );
  }

  if (options.cronBlock) {
    lines.push('', 'User crontab entry to add verbatim:', options.cronBlock);
  }

  ctx.stdout.write(`${lines.join('\n')}\n`);
}

export async function runScheduleCommand(
  ctx: CliContext,
  cmd: ScheduleCommand,
  options?: RunScheduleCommandOptions,
): Promise<number> {
  const nowFn = options?.now ?? (() => new Date());

  if (cmd.action === 'run') {
    return await runBinding(cmd.target ?? '', {
      ...(options?.prefixDir ? { prefixDir: options.prefixDir } : {}),
      ...(options?.uid !== undefined ? { uid: options.uid } : {}),
      env: ctx.env,
      ...options?.runBindingOptions,
    });
  }

  if (cmd.action === 'create') {
    const client = await ctx.connect();
    try {
      let interpretation: Interpretation | undefined;
      if (cmd.skillId || cmd.providerId || cmd.modelId || cmd.consent) {
        if (!cmd.consent) {
          ctx.stderr.write(
            `${ctx.errStyle.accent('tilde:')} Model interpretation requires explicit --consent.\n`,
          );
          return ExitCode.Usage;
        }
        const cfg = await client.call('config.get', undefined);
        const providerId = cmd.providerId ?? cfg.defaultProvider;
        const modelId = cmd.modelId ?? cfg.defaultModel;
        if (!providerId || !modelId) {
          ctx.stderr.write(
            `${ctx.errStyle.accent('tilde:')} Specify --provider and --model (or configure a default provider/model) for interpretation.\n`,
          );
          return ExitCode.Usage;
        }
        let skillRef: { id: string; digest: string } | undefined;
        if (cmd.skillId) {
          const shown = await client.call('skills.show', { id: cmd.skillId });
          skillRef = { id: shown.view.id, digest: shown.view.digest };
        }
        interpretation = {
          destination: {
            providerId,
            modelId,
            endpointId: 'resolve',
          },
          consent: true,
          ...(skillRef ? { skill: skillRef } : {}),
          referenceIds: cmd.referenceIds ?? [],
          budgets: {
            maxInputBytes: DEFAULT_INTERPRETATION_MAX_INPUT_BYTES,
            maxOutputTokens: DEFAULT_INTERPRETATION_MAX_OUTPUT_TOKENS,
            timeoutMs: DEFAULT_INTERPRETATION_TIMEOUT_MS,
          },
        };
      }

      const created = await client.call('schedules.propose', {
        definition: {
          hour: cmd.hour!,
          minute: cmd.minute!,
          weekdays: cmd.weekdays!,
          mountId: cmd.mountId!,
          backupBytes: cmd.backupBytes!,
          ...(interpretation ? { interpretation } : {}),
        },
      });
      const nextDate = nextExpected(created, nowFn(), { hostZone: created.zone });
      const nextText = nextDate ? formatLocalDateTime(nextDate, created.zone) : undefined;
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify({ schedule: created, nextExpected: nextText })}\n`);
      } else {
        writeSchedulePreview(ctx, created, { nextExpectedText: nextText });
        ctx.stdout.write(
          `\nSchedule saved disabled. Review and confirm on this host with:\n  tilde schedule install ${created.id}\n`,
        );
      }
      return ExitCode.Ok;
    } finally {
      client.close();
    }
  }

  if (cmd.action === 'install' || cmd.action === 'resume') {
    if (!hasInteractiveTty(ctx.stdin, ctx.stdout)) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} schedule ${cmd.action} requires an interactive host terminal (TTY).\n`,
      );
      return ExitCode.Error;
    }

    const uid =
      options?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    if (uid === 0) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} Refusing to manage root crontab; run as your normal non-root Linux user.\n`,
      );
      return ExitCode.Error;
    }

    const launcherPath = options?.launcherPath ?? resolveDefaultLauncher(ctx);
    if (!options?.skipLauncherFsCheck && !options?.cronRunner) {
      await validateLauncherExecutable(launcherPath, uid);
    }

    const client = await ctx.connect();
    try {
      const prepared = await client.call('schedules.prepare', {
        id: cmd.target!,
        launcherPath,
      });
      const cronBlock = renderCron(prepared.schedule, prepared.binding, launcherPath);
      writeSchedulePreview(ctx, prepared.schedule, {
        nextExpectedText: prepared.nextExpected,
        pinnedSkill: prepared.pinnedSkill,
        cronBlock,
      });

      const io = { input: ctx.stdin, output: ctx.stdout, style: ctx.style };
      let confirmed = false;
      try {
        confirmed = await confirmInteractiveTty(
          io,
          `Confirm revision ${prepared.schedule.revision} and open crontab -e to add this exact entry?`,
        );
      } catch (err) {
        if (err instanceof PromptCancelledError) {
          ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} Confirmation cancelled; schedule remains disarmed.\n`);
          return ExitCode.Interrupted;
        }
        throw err;
      }

      if (!confirmed) {
        ctx.stdout.write('Cancelled. Schedule remains disarmed.\n');
        return ExitCode.Ok;
      }

      const runner = options?.cronRunner ?? createSystemCrontabRunner(ctx.env);
      let armedSchedule: Schedule | undefined;
      await guideCrontabInstall({
        schedule: prepared.schedule,
        binding: prepared.binding,
        launcherPath,
        runner,
        uid,
        onBeforeEdit: (block) => {
          ctx.stdout.write(
            `\nOpening crontab -e. Paste these exact two lines without editing unrelated lines:\n${block}\n`,
          );
        },
        onArm: async (afterCrontab) => {
          armedSchedule = await client.call('schedules.arm', {
            binding: prepared.binding,
            revision: prepared.schedule.revision,
            cronTableText: afterCrontab,
            launcherPath,
          });
          if (!options?.skipRuntimeMetadataWrite) {
            const prefixDir = options?.prefixDir ?? resolvePrefixFromLauncher(launcherPath);
            await writeScheduleRuntimeMetadata({
              prefixDir,
              uid,
              installationId: prepared.binding.installationId,
              launcherPath,
              env: ctx.env,
            });
          }
        },
      });

      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify({ schedule: armedSchedule, binding: prepared.binding })}\n`);
      } else {
        ctx.stdout.write(
          `Schedule ${prepared.schedule.id} armed (binding ${prepared.binding.id}).\n`,
        );
      }
      return ExitCode.Ok;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${message}\n`);
      return ExitCode.Error;
    } finally {
      client.close();
    }
  }

  if (cmd.action === 'list') {
    const client = await ctx.connect();
    try {
      const result = await client.call('schedules.list', undefined);
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return ExitCode.Ok;
      }
      ctx.stdout.write(`Host time zone: ${result.hostZone}\n`);
      if (result.items.length === 0) {
        ctx.stdout.write('No schedules configured.\n');
        return ExitCode.Ok;
      }
      for (const item of result.items) {
        const s = item.schedule;
        const nextStr = item.nextExpected ? ` | next: ${item.nextExpected}` : '';
        const modeStr = s.interpretation
          ? ` | model: ${s.interpretation.destination.providerId}/${s.interpretation.destination.modelId}`
          : ' | local (0 model calls)';
        ctx.stdout.write(
          `- ${s.id} [${s.status ?? 'disabled'} / ${item.status.label}] ${describeCadence(s)} | ${s.mountId} (${formatDecimalBytes(s.backupBytes)})${nextStr}${modeStr}\n`,
        );
      }
      return ExitCode.Ok;
    } finally {
      client.close();
    }
  }

  if (cmd.action === 'show') {
    const client = await ctx.connect();
    try {
      const detail = await client.call('schedules.show', { id: cmd.target! });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
        return ExitCode.Ok;
      }
      writeSchedulePreview(ctx, detail.view.schedule, {
        nextExpectedText: detail.view.nextExpected,
      });
      ctx.stdout.write(`Observed state: ${detail.view.status.label}\n`);
      if (detail.occurrences.length > 0) {
        ctx.stdout.write('\nRecent occurrences:\n');
        for (const occ of detail.occurrences.slice(0, 10)) {
          ctx.stdout.write(
            `  - ${occ.intendedDate} [${occ.status}] (${occ.runId})${occ.report ? ` — ${occ.report.summary}` : occ.refusalReason ? ` — ${occ.refusalReason}` : ''}\n`,
          );
        }
      }
      if (detail.attempts.length > 0) {
        ctx.stdout.write('\nRecent attempts:\n');
        for (const att of detail.attempts.slice(0, 10)) {
          ctx.stdout.write(
            `  - ${att.observedAt} [${att.outcome}${att.code ? `:${att.code}` : ''}] ${att.summary}\n`,
          );
        }
      }
      return ExitCode.Ok;
    } finally {
      client.close();
    }
  }

  if (cmd.action === 'pause') {
    const client = await ctx.connect();
    try {
      const shown = await client.call('schedules.show', { id: cmd.target! });
      const paused = await client.call('schedules.pause', {
        id: shown.view.schedule.id,
        expectedRevision: shown.view.schedule.revision,
      });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(paused)}\n`);
      } else {
        ctx.stdout.write(
          `Schedule ${paused.id} paused (revision ${paused.revision}). New cron triggers will be refused while history remains visible.\n`,
        );
      }
      return ExitCode.Ok;
    } finally {
      client.close();
    }
  }

  if (cmd.action === 'remove') {
    if (!hasInteractiveTty(ctx.stdin, ctx.stdout)) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} schedule remove requires an interactive host terminal (TTY).\n`,
      );
      return ExitCode.Error;
    }
    const uid =
      options?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    if (uid === 0) {
      ctx.stderr.write(
        `${ctx.errStyle.accent('tilde:')} Refusing to manage root crontab; run as your normal non-root Linux user.\n`,
      );
      return ExitCode.Error;
    }

    const client = await ctx.connect();
    try {
      const shown = await client.call('schedules.show', { id: cmd.target! });
      const sched = shown.view.schedule;
      const binding = shown.view.activeBinding ?? shown.bindings[0];
      const io = { input: ctx.stdin, output: ctx.stdout, style: ctx.style };
      const confirmed = await confirmInteractiveTty(
        io,
        `Disarm and remove schedule ${sched.id} (history will be retained)?`,
      );
      if (!confirmed) {
        ctx.stdout.write('Cancelled.\n');
        return ExitCode.Ok;
      }

      // Disarm first on the daemon before touching user crontab.
      const removed = await client.call('schedules.remove', {
        id: sched.id,
        expectedRevision: sched.revision,
      });

      const candidateBindings = [
        ...(removed.disarmedBinding ? [removed.disarmedBinding] : []),
        ...shown.bindings,
      ];
      const uniqueBindings = new Map<string, (typeof candidateBindings)[number]>();
      for (const b of candidateBindings) {
        if (!uniqueBindings.has(b.id)) {
          uniqueBindings.set(b.id, b);
        }
      }

      if (uniqueBindings.size > 0) {
        const runner = options?.cronRunner ?? createSystemCrontabRunner(ctx.env);
        const before = await readUserCrontab(runner);
        const matchingBindings = [...uniqueBindings.values()].filter((b) =>
          crontabReferencesBinding(before, b.id),
        );
        if (matchingBindings.length > 0) {
          const blocksToRemove = matchingBindings.map((b) =>
            b.cronLine ? `# tilde schedule ${b.id}\n${b.cronLine}` : `# tilde schedule ${b.id}`,
          );
          ctx.stdout.write(
            `\nOpening crontab -e. Remove ONLY the reviewed Tilde schedule entry/entries:\n${blocksToRemove.join('\n')}\n`,
          );
          const editRes = await runner.edit();
          if (editRes.exitCode !== 0) {
            ctx.stderr.write(
              `${ctx.errStyle.accent('tilde:')} Schedule ${sched.id} is already disarmed, but crontab -e exited with code ${editRes.exitCode}; remove the entry manually.\n`,
            );
            return ExitCode.Error;
          }
          const after = await readUserCrontab(runner);
          verifyCronEntriesRemoved(
            before,
            after,
            matchingBindings.map((b) => ({
              block: b.cronLine ? `# tilde schedule ${b.id}\n${b.cronLine}` : `# tilde schedule ${b.id}`,
              bindingId: b.id,
            })),
          );
        }
      }

      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(removed)}\n`);
      } else {
        ctx.stdout.write(
          `Schedule ${sched.id} disarmed and removed (report history retained).\n`,
        );
      }
      return ExitCode.Ok;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.stderr.write(`${ctx.errStyle.accent('tilde:')} ${message}\n`);
      return ExitCode.Error;
    } finally {
      client.close();
    }
  }

  ctx.stderr.write(
    `${ctx.errStyle.accent('tilde:')} Unknown schedule action "${String(cmd.action)}".\n`,
  );
  return ExitCode.Usage;
}

export interface DisarmForUninstallResult {
  disarmedScheduleIds: string[];
  removedBindingIds: string[];
  remainingCronNote?: string;
}

/**
 * Disarms schedules belonging to `installationId` (or matching `launcherPath`) on the
 * daemon FIRST, then guides verified host removal of ONLY those exact owned crontab
 * entries via `crontab -e`, leaving all unrelated user cron lines intact.
 */
export async function disarmSchedulesForUninstall(
  ctx: CliContext,
  options: {
    installationId: string;
    launcherPath: string;
    cronRunner?: CrontabRunner;
  },
): Promise<DisarmForUninstallResult> {
  const disarmedScheduleIds: string[] = [];
  const removedBindingIds: string[] = [];
  const ownedBindings = new Map<string, { id: string; cronLine?: string }>();

  // 1. If daemon is reachable, disarm all armed/paused schedules owned by this installation first.
  let client;
  try {
    client = await ctx.connect({ autostart: false });
  } catch {
    client = undefined;
  }
  if (client) {
    try {
      const list = await client.call('schedules.list', undefined);
      for (const item of list.items) {
        const b = item.activeBinding;
        const owned =
          b &&
          (b.installationId === options.installationId ||
            b.launcherPath === options.launcherPath);
        if (owned && b) {
          ownedBindings.set(b.id, { id: b.id, cronLine: b.cronLine });
          if (item.schedule.status !== 'removed') {
            const removed = await client.call('schedules.remove', {
              id: item.schedule.id,
              expectedRevision: item.schedule.revision,
            });
            disarmedScheduleIds.push(item.schedule.id);
            if (removed.disarmedBinding) {
              ownedBindings.set(removed.disarmedBinding.id, {
                id: removed.disarmedBinding.id,
                cronLine: removed.disarmedBinding.cronLine,
              });
            }
          }
        }
      }
    } finally {
      client.close();
    }
  }

  // 2. Inspect user crontab; if exact owned Tilde markers remain, guide verified removal via crontab -e.
  const runner = options.cronRunner ?? createSystemCrontabRunner(ctx.env);
  let before: string;
  try {
    before = await readUserCrontab(runner);
  } catch {
    return {
      disarmedScheduleIds,
      removedBindingIds,
      remainingCronNote: 'User crontab unavailable; no crontab entries modified.',
    };
  }

  // Also include any marker whose command line specifically invokes this exact launcher token
  let quotedLauncher: string | undefined;
  try {
    quotedLauncher = quoteCronLauncher(options.launcherPath);
  } catch {
    quotedLauncher = undefined;
  }
  const escapedBare = options.launcherPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bareTokenRe = new RegExp(`(?:^|\\s)${escapedBare}\\s+schedule\\s+run\\s+`);
  const parsed = parseTildeCronMarkers(before);
  for (const m of parsed.markers) {
    if (!ownedBindings.has(m.bindingId) && m.commandLine) {
      const matchesQuoted =
        quotedLauncher !== undefined &&
        m.commandLine.includes(`${quotedLauncher} schedule run `);
      const matchesBare = bareTokenRe.test(m.commandLine);
      if (matchesQuoted || matchesBare) {
        ownedBindings.set(m.bindingId, { id: m.bindingId, cronLine: m.commandLine });
      }
    }
  }

  const matching = [...ownedBindings.values()].filter((b) =>
    crontabReferencesBinding(before, b.id),
  );
  if (matching.length === 0) {
    return { disarmedScheduleIds, removedBindingIds };
  }

  const blocksToRemove = matching.map((b) =>
    b.cronLine ? `# tilde schedule ${b.id}\n${b.cronLine}` : `# tilde schedule ${b.id}`,
  );
  ctx.stdout.write(
    `\nOpening crontab -e before launcher removal. Remove ONLY these Tilde schedule entries:\n${blocksToRemove.join('\n')}\n`,
  );
  const editRes = await runner.edit();
  if (editRes.exitCode !== 0) {
    throw new Error(
      `Schedules were disarmed, but crontab -e exited with code ${editRes.exitCode}. Remove the Tilde schedule entries before removing the launcher.`,
    );
  }

  const after = await readUserCrontab(runner);
  verifyCronEntriesRemoved(
    before,
    after,
    matching.map((b) => ({
      block: b.cronLine ? `# tilde schedule ${b.id}\n${b.cronLine}` : `# tilde schedule ${b.id}`,
      bindingId: b.id,
    })),
  );
  for (const b of matching) {
    removedBindingIds.push(b.id);
  }

  return { disarmedScheduleIds, removedBindingIds };
}
