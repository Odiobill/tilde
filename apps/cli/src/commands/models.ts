import type { ReasoningEffort } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';

/**
 * Runs `tilde models [list|profiles|save|favorite|unfavorite|check]`.
 */
export async function runModels(
  ctx: CliContext,
  cmd: Extract<CliCommand, { kind: 'models' }>,
): Promise<number> {
  const client = await ctx.connect();
  try {
    if (cmd.action === 'check') {
      const providerId = cmd.providerId!;
      ctx.stdout.write(
        `Checking provider "${providerId}" (metadata/status check only — no prompt sent)...\n`,
      );
      const res = await client.call('auth.checkProvider', { providerId });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify({ providerId, ...res }, null, 2)}\n`);
      } else {
        const icon = res.status === 'verified' ? ctx.style.sage('✓') : ctx.style.accent('!');
        ctx.stdout.write(`${icon} ${providerId}: ${res.status}\n`);
      }
      return res.status === 'failed' ? ExitCode.Error : ExitCode.Ok;
    }

    if (cmd.action === 'favorite' || cmd.action === 'unfavorite') {
      const enabled = cmd.action === 'favorite';
      await client.call('models.favorite', {
        providerId: cmd.providerId!,
        modelId: cmd.modelId!,
        enabled,
      });
      ctx.stdout.write(
        `${ctx.style.sage('✓')} ${enabled ? 'Favorited' : 'Unfavorited'} ${cmd.providerId} / ${cmd.modelId}.\n`,
      );
      return ExitCode.Ok;
    }

    if (cmd.action === 'save') {
      const existing = await client.call('models.profiles', {});
      const match = existing.find((p) => p.id === cmd.profileId);
      const expectedRevision = match?.revision ?? `profile:${cmd.profileId}:0`;
      const effortValue: ReasoningEffort | null | undefined = cmd.clearEffort
        ? null
        : cmd.effort !== undefined
          ? (cmd.effort as ReasoningEffort)
          : match?.effort;
      const memoryDefaultValue: boolean | null | undefined = cmd.clearMemoryDefault
        ? null
        : cmd.memoryDefault !== undefined
          ? cmd.memoryDefault
          : match?.memoryDefault;
      const saved = await client.call('models.saveProfile', {
        expectedRevision,
        profile: {
          id: cmd.profileId!,
          name: cmd.name ?? match?.name ?? cmd.profileId!,
          providerId: cmd.providerId!,
          modelId: cmd.modelId!,
          ...(effortValue !== undefined ? { effort: effortValue } : {}),
          ...(memoryDefaultValue !== undefined ? { memoryDefault: memoryDefaultValue } : {}),
        },
      });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
      } else {
        ctx.stdout.write(
          `${ctx.style.sage('✓')} Saved profile "${saved.name}" (${saved.id}: ${saved.providerId} / ${saved.modelId}). Existing conversations keep their saved destination.\n`,
        );
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'profiles') {
      const profiles = await client.call('models.profiles', {});
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(profiles, null, 2)}\n`);
        return ExitCode.Ok;
      }
      if (profiles.length === 0) {
        ctx.stdout.write(`${ctx.style.muted('No saved model profiles yet.')}\n`);
        return ExitCode.Ok;
      }
      for (const p of profiles) {
        const status = p.unavailable
          ? ` ${ctx.style.accent(`[unavailable: ${p.unavailableReason ?? 'provider unavailable'}]`)}`
          : '';
        const extras: string[] = [];
        if (p.effort) extras.push(`effort:${p.effort}`);
        if (p.memoryDefault !== undefined) extras.push(`memory:${p.memoryDefault ? 'on' : 'off'}`);
        const extraStr = extras.length > 0 ? ` (${extras.join(', ')})` : '';
        ctx.stdout.write(
          `  ${p.name} [${p.id}] · ${p.providerId} / ${p.modelId}${extraStr}${status}\n`,
        );
      }
      return ExitCode.Ok;
    }

    // Default: list
    const [config, providers, profiles, favorites] = await Promise.all([
      client.call('config.get', undefined),
      client.call('auth.listProviders', undefined),
      client.call('models.profiles', {}).catch(() => []),
      client.call('models.favorites', {}).catch(() => []),
    ]);

    if (cmd.json) {
      ctx.stdout.write(
        `${JSON.stringify(
          {
            defaultProvider: config.defaultProvider,
            defaultModel: config.defaultModel,
            profiles,
            favorites,
            providers,
            usage: 'Unavailable',
            cost: 'Unavailable',
          },
          null,
          2,
        )}\n`,
      );
      return ExitCode.Ok;
    }

    const defaultLabel =
      config.defaultProvider && config.defaultModel
        ? `${config.defaultProvider} / ${config.defaultModel}`
        : config.defaultProvider ?? '(not set)';
    ctx.stdout.write(`${ctx.style.bold('Default for new chats:')} ${defaultLabel}\n`);

    if (favorites.length > 0) {
      ctx.stdout.write(`\n${ctx.style.bold('Favorites')}\n`);
      for (const fav of favorites) {
        ctx.stdout.write(`  ★ ${fav.providerId} / ${fav.modelId}\n`);
      }
    }

    ctx.stdout.write(`\n${ctx.style.bold('Profiles')}\n`);
    if (profiles.length === 0) {
      ctx.stdout.write(`  ${ctx.style.muted('(none — save one with tilde models save <id> --provider <p> --model <m>)')}\n`);
    } else {
      for (const p of profiles) {
        const status = p.unavailable
          ? ` ${ctx.style.accent(`[unavailable: ${p.unavailableReason ?? 'check provider'}]`)}`
          : '';
        ctx.stdout.write(`  ${p.name} [${p.id}] · ${p.providerId} / ${p.modelId}${status}\n`);
      }
    }

    ctx.stdout.write(`\n${ctx.style.bold('Configured providers')}\n`);
    const configured = providers.filter((p) => p.configured);
    if (configured.length === 0) {
      ctx.stdout.write(`  ${ctx.style.accent('No providers configured — run: tilde setup')}\n`);
    } else {
      for (const p of configured) {
        const modelCount = p.models?.length ?? 0;
        ctx.stdout.write(`  ${ctx.style.sage('✓')} ${p.name} (${p.providerId}) · ${modelCount} model(s)\n`);
      }
    }

    ctx.stdout.write(`\n${ctx.style.muted('Usage & cost: Unavailable (no fabricated zero costs).')}\n`);
    return ExitCode.Ok;
  } finally {
    client.close();
  }
}
