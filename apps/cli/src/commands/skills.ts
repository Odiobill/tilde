import type { DaemonClient, SkillView } from '@tilde/protocol';
import type { CliCommand } from '../args.js';
import { ExitCode, type CliContext } from '../context.js';

export type SkillsCommand = Extract<CliCommand, { kind: 'skills' }>;

async function fetchAllSkills(client: DaemonClient): Promise<SkillView[]> {
  const all: SkillView[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.call('skills.list', {
      ...(cursor ? { cursor } : {}),
      limit: 100,
    });
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

async function resolveSkillTarget(
  client: DaemonClient,
  target: string,
): Promise<SkillView> {
  const skills = await fetchAllSkills(client);
  const byId = skills.find((s) => s.id === target);
  if (byId) {
    return byId;
  }
  const byName = skills.filter((s) => s.name === target);
  if (byName.length === 1) {
    return byName[0]!;
  }
  if (byName.length > 1) {
    throw new Error(
      `Multiple skills named "${target}" exist; use an opaque skill id from 'tilde skills list'.`,
    );
  }
  throw new Error(`Skill "${target}" not found.`);
}

function formatStateLabel(state: SkillView['state']): string {
  switch (state) {
    case 'enabled':
      return 'enabled';
    case 'disabled':
      return 'disabled';
    case 'review-required':
      return 'review-required';
    case 'invalid':
      return 'invalid';
    case 'conflict':
      return 'conflict';
    case 'missing':
      return 'missing';
  }
}

export async function runSkills(ctx: CliContext, cmd: SkillsCommand): Promise<number> {
  const client = await ctx.connect();
  try {
    if (cmd.action === 'list') {
      const items = await fetchAllSkills(client);
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify({ items }, null, 2)}\n`);
        return ExitCode.Ok;
      }
      if (items.length === 0) {
        ctx.stdout.write(`${ctx.style.muted('No local skills discovered.')}\n`);
        return ExitCode.Ok;
      }
      for (const item of items) {
        const stateText = formatStateLabel(item.state);
        const stateStyled =
          item.state === 'enabled'
            ? ctx.style.sage(stateText)
            : item.state === 'invalid' || item.state === 'conflict' || item.state === 'missing'
              ? ctx.style.accent(stateText)
              : ctx.style.muted(stateText);
        const shortDigest = item.digest.slice(0, 19);
        ctx.stdout.write(
          `${ctx.style.bold(item.name)}  ${stateStyled}  ${ctx.style.muted(item.source)}  ${ctx.style.muted(shortDigest)}\n`,
        );
        if (item.description) {
          ctx.stdout.write(`  ${item.description}\n`);
        }
        for (const err of item.errors) {
          ctx.stdout.write(`  ${ctx.style.accent('error:')} ${err.message}\n`);
        }
        for (const warn of item.warnings) {
          ctx.stdout.write(`  ${ctx.style.muted('warning:')} ${warn.message}\n`);
        }
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'show') {
      const view = await resolveSkillTarget(client, cmd.target!);
      const detail = await client.call('skills.show', { id: view.id });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
        return ExitCode.Ok;
      }
      ctx.stdout.write(`${ctx.style.bold(detail.view.name)} (${detail.view.state})\n`);
      ctx.stdout.write(`Source: ${detail.view.source}\n`);
      ctx.stdout.write(`ID: ${detail.view.id}\n`);
      ctx.stdout.write(`Digest: ${detail.view.digest}\n`);
      ctx.stdout.write(`Revision: ${detail.view.revision}\n`);
      if (detail.view.warnings.length > 0) {
        ctx.stdout.write('Warnings:\n');
        for (const warn of detail.view.warnings) {
          ctx.stdout.write(`  - [${warn.code}] ${warn.message}\n`);
        }
      }
      if (detail.view.errors.length > 0) {
        ctx.stdout.write('Errors:\n');
        for (const err of detail.view.errors) {
          ctx.stdout.write(`  - [${err.code}] ${err.message}\n`);
        }
      }
      if (detail.instructions) {
        ctx.stdout.write(`\n--- SKILL.md ---\n${detail.instructions}\n`);
      }
      if (detail.references.length > 0) {
        ctx.stdout.write('\nReferences:\n');
        for (const ref of detail.references) {
          ctx.stdout.write(`  - ${ref.path} (${ref.bytes} bytes, ${ref.digest.slice(0, 19)})\n`);
        }
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'validate') {
      const targetId = cmd.target
        ? (await resolveSkillTarget(client, cmd.target)).id
        : undefined;
      const result = await client.call('skills.validate', targetId ? { id: targetId } : {});
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout.write(
          `Validated ${result.items.length} skill(s): ${result.validCount} valid, ${result.invalidCount} invalid, ${result.conflictCount} conflict, ${result.reviewRequiredCount} review-required.\n`,
        );
        for (const item of result.items) {
          for (const err of item.errors) {
            ctx.stdout.write(`  ${item.name}: ${ctx.style.accent(err.message)}\n`);
          }
          for (const warn of item.warnings) {
            ctx.stdout.write(`  ${item.name}: ${ctx.style.muted(warn.message)}\n`);
          }
        }
      }
      return result.invalidCount > 0 || result.conflictCount > 0 ? ExitCode.Error : ExitCode.Ok;
    }

    if (cmd.action === 'enable' || cmd.action === 'disable') {
      const enabled = cmd.action === 'enable';
      const view = await resolveSkillTarget(client, cmd.target!);
      const updated = await client.call('skills.setEnabled', {
        ref: { id: view.id, digest: view.digest },
        enabled,
        expectedRevision: view.revision,
      });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
      } else {
        ctx.stdout.write(
          `${updated.name}: ${updated.state} (${updated.digest.slice(0, 19)})\n`,
        );
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'add-root') {
      const added = await client.call('skills.addRoot', { path: cmd.target! });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(added, null, 2)}\n`);
      } else {
        ctx.stdout.write(`Registered external read-only skill root: ${added.label}\n`);
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'offers') {
      const result = await client.call('skills.offers', undefined);
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return ExitCode.Ok;
      }
      ctx.stdout.write(
        `Skill suggestions: ${result.suggestionsEnabled ? 'on' : 'off'}\n`,
      );
      if (result.offers.length === 0) {
        ctx.stdout.write(`${ctx.style.muted('No pending skill suggestions.')}\n`);
        return ExitCode.Ok;
      }
      for (const offer of result.offers) {
        ctx.stdout.write(
          `${ctx.style.bold(offer.sourceTitle)} (${offer.submissionId})\n  ${offer.reason}\n`,
        );
        if (offer.matchingSkill) {
          ctx.stdout.write(
            `  ${ctx.style.muted(`Existing skill match: ${offer.matchingSkill.name} (${offer.matchingSkill.state})`)}\n`,
          );
        }
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'dismiss') {
      const result = await client.call('skills.dismiss', { submissionId: cmd.target! });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout.write(`Dismissed skill suggestion for submission ${cmd.target}.\n`);
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'suggestions') {
      const result = await client.call('skills.setSuggestions', { enabled: Boolean(cmd.enabled) });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout.write(
          `Skill suggestions turned ${result.suggestionsEnabled ? 'on' : 'off'}.\n`,
        );
      }
      return ExitCode.Ok;
    }

    if (cmd.action === 'draft') {
      const offersRes = await client.call('skills.offers', undefined);
      const offer = offersRes.offers.find((o) => o.submissionId === cmd.target);
      if (!offer) {
        throw new Error(`No eligible skill offer found for submission "${cmd.target}".`);
      }
      const ctxView = await client.call('context.get', { conversationId: offer.conversationId });
      const draft = await client.call('skills.draft', {
        submissionId: offer.submissionId,
        evidenceIds: offer.evidenceIds,
        contextRevision: ctxView.revision,
        ...(cmd.consent ? { consent: true } : {}),
      });
      const preview = await client.call('skills.previewSave', {
        reviewId: draft.reviewId,
        text: draft.text,
      });

      if (!cmd.save) {
        if (cmd.json) {
          ctx.stdout.write(`${JSON.stringify({ draft, preview }, null, 2)}\n`);
        } else {
          ctx.stdout.write(`${ctx.style.bold(draft.name)} (${preview.valid ? 'valid' : 'invalid'})\n`);
          ctx.stdout.write(`Source: conversation #${draft.provenance.sourceConversationId} · ${draft.provenance.sourceSubmissionId}\n`);
          ctx.stdout.write(`Usage: ${draft.usageNotice}\n`);
          ctx.stdout.write(`Digest: ${preview.expectedDigest}\n`);
          if (preview.diff) {
            ctx.stdout.write(`\n--- Replacement diff ---\n${preview.diff}\n`);
          }
          ctx.stdout.write(`\n--- Draft SKILL.md ---\n${draft.text}\n`);
          ctx.stdout.write(
            `\nRe-run with --save to save disabled, or --save --enable to save and enable.\n`,
          );
        }
        return preview.valid ? ExitCode.Ok : ExitCode.Error;
      }

      if (!preview.valid) {
        for (const err of preview.errors) {
          ctx.stderr.write(`${ctx.errStyle.accent('error:')} [${err.code}] ${err.message}\n`);
        }
        return ExitCode.Error;
      }

      if (preview.isReplacement && cmd.expectedDigest !== preview.expectedDigest) {
        if (preview.diff) {
          ctx.stderr.write(`--- Replacement diff ---\n${preview.diff}\n`);
        }
        ctx.stderr.write(
          `${ctx.errStyle.accent('tilde:')} Replacing existing skill "${preview.name}" requires reviewing the diff and passing --expected-digest ${preview.expectedDigest}\n`,
        );
        return ExitCode.Error;
      }

      const saved = await client.call('skills.save', {
        reviewId: draft.reviewId,
        expectedDigest: preview.expectedDigest,
        text: draft.text,
        enable: Boolean(cmd.enable),
      });
      if (cmd.json) {
        ctx.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
      } else {
        ctx.stdout.write(
          `Saved skill "${saved.name}" (${saved.state}, ${saved.digest.slice(0, 19)}).\n`,
        );
      }
      return ExitCode.Ok;
    }

    return ExitCode.Usage;
  } finally {
    await client.close();
  }
}
