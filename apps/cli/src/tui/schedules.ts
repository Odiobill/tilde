import { describeCadence, formatDecimalBytes } from '@tilde/core';
import type { SchedulesListResult, SchedulesShowResult } from '@tilde/protocol';

/**
 * Formats a concise, NO_COLOR-safe terminal summary of scheduled reports for TUI notices/overlays.
 */
export function formatSchedulesSummary(list: SchedulesListResult): string {
  if (list.items.length === 0) {
    return `Schedules (host zone: ${list.hostZone}): none configured. Use 'tilde schedule create' to propose one.`;
  }
  const lines: string[] = [`Schedules (host zone: ${list.hostZone}):`];
  for (const item of list.items) {
    const s = item.schedule;
    const nextPart = item.nextExpected ? ` · next ${item.nextExpected}` : '';
    const modePart = s.interpretation
      ? ` · model ${s.interpretation.destination.providerId}/${s.interpretation.destination.modelId}`
      : ' · local (0 model calls)';
    lines.push(
      `  ${s.id} [${s.status ?? 'disabled'} / ${item.status.label}] ${describeCadence(s)} · ${s.mountId} (${formatDecimalBytes(s.backupBytes)})${nextPart}${modePart}`,
    );
  }
  lines.push("Use '/schedule show <id>' or '/schedule pause <id>'. Arm/remove via 'tilde schedule install|remove <id>' in host TTY.");
  return lines.join('\n');
}

export function formatScheduleDetail(detail: SchedulesShowResult): string {
  const { view, occurrences, attempts } = detail;
  const s = view.schedule;
  const lines: string[] = [
    `Schedule ${s.id} (${s.status ?? 'disabled'} · ${view.status.label})`,
    `  Cadence:  ${describeCadence(s)} (${s.zone})`,
    `  Next:     ${view.nextExpected ?? 'not armed'}`,
    `  Target:   ${s.mountId} · expected ${formatDecimalBytes(s.backupBytes)}`,
    `  Mode:     ${s.interpretation ? `Opt-in model (${s.interpretation.destination.providerId}/${s.interpretation.destination.modelId})` : 'Deterministic local report (0 model calls)'}`,
  ];
  if (occurrences.length > 0) {
    const latest = occurrences[0]!;
    lines.push(`  Latest:   ${latest.intendedDate} · ${latest.status} (${latest.runId})`);
    if (latest.report?.summary) {
      lines.push(`  Report:   ${latest.report.summary}`);
    } else if (latest.refusalReason) {
      lines.push(`  Evidence: ${latest.refusalReason}`);
    }
  } else if (attempts.length > 0) {
    const att = attempts[0]!;
    lines.push(`  Attempt:  ${att.observedAt} · ${att.outcome} (${att.summary})`);
  } else {
    lines.push('  Latest:   No runs recorded');
  }
  return lines.join('\n');
}
