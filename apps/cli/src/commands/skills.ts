import type { DaemonClient, SkillView } from '@tilde/protocol';
import { SkillReview } from '../skill-review.js';
import { isErrorCode } from '../pages.js';
import { hasInteractiveTty, input, PromptCancelledError } from '../prompts.js';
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
      const interactive = !cmd.json && hasInteractiveTty(ctx.stdin, ctx.stdout);
      if (!interactive && (cmd.save || cmd.consent)) {
        throw new Error('Generating or saving a skill requires an interactive review.');
      }
      const review = await SkillReview.open(client, cmd.target!, cmd.conversationId);
      if (!interactive) {
        ctx.stdout.write(cmd.json
          ? `${JSON.stringify({ draft: review.draft, preview: review.preview }, null, 2)}\n`
          : `${review.render()}\n`);
        return review.preview.valid ? ExitCode.Ok : ExitCode.Error;
      }
      const io = { input: ctx.stdin, output: ctx.stdout, style: ctx.style };
      let saved = false;
      try {
        while (true) {
          ctx.stdout.write(`\n${review.render(true)}\n`);
          ctx.stdout.write('edit N text · insert N text · delete N · validate\n');
          ctx.stdout.write(`${review.canGenerate ? 'generate (one model request) · ' : ''}save (disabled) · enable (save and enable) · discard\n`);
          const answer = await input(io, 'Review > ');
          if (!answer || answer === 'discard') return ExitCode.Ok;
          if (answer === 'generate') {
            await review.generate();
            continue;
          }
          if (answer === 'save' || answer === 'enable') {
            if (!review.preview.valid) continue;
            if (cmd.expectedDigest && cmd.expectedDigest !== review.preview.expectedDigest) {
              throw new Error('The reviewed text does not match --expected-digest.');
            }
            try {
              const result = await review.save(answer === 'enable');
              saved = true;
              ctx.stdout.write(`Saved skill "${result.name}" (${result.state}).\n`);
              return ExitCode.Ok;
            } catch (error) {
              if (!isErrorCode(error, 'REVISION_CONFLICT')) throw error;
              ctx.stderr.write('Skill changed. Review the refreshed diff before saving.\n');
              await review.edit(review.text);
              continue;
            }
          }
          if (answer === 'validate') {
            await review.edit(review.text);
            continue;
          }
          const match = /^(edit|insert|delete) ([1-9]\d*)(?: (.*))?$/.exec(answer);
          const parts = review.text.split('\n');
          if (!match || Number(match[2]) > parts.length) {
            ctx.stderr.write('Choose an action or a valid line number.\n');
            continue;
          }
          parts.splice(Number(match[2]) - 1, match[1] === 'insert' ? 0 : 1,
            ...(match[1] === 'delete' ? [] : [match[3] ?? '']));
          await review.edit(parts.join('\n'));
        }
      } catch (err) {
        if (err instanceof PromptCancelledError) return ExitCode.Interrupted;
        throw err;
      } finally {
        if (!saved) await review.discard();
      }
    }

    return ExitCode.Usage;
  } finally {
    await client.close();
  }
}
