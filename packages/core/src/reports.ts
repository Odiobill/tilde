import type { DiskObservation, ReportResult } from '@tilde/protocol';

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'] as const;

export function formatDecimalBytes(decimalBytes: string): string {
  if (!/^\d+$/.test(decimalBytes)) {
    return `${decimalBytes} B`;
  }
  const value = BigInt(decimalBytes);
  if (value < 1024n) {
    return `${value.toString(10)} B`;
  }
  let unitIndex = 0;
  let divisor = 1n;
  while (value >= divisor * 1024n && unitIndex < UNITS.length - 1) {
    divisor *= 1024n;
    unitIndex += 1;
  }
  // Exact half-up rounding to 2 decimal places in BigInt math.
  let scaled = (value * 100n + divisor / 2n) / divisor;
  if (scaled >= 1024n * 100n && unitIndex < UNITS.length - 1) {
    divisor *= 1024n;
    unitIndex += 1;
    scaled = (value * 100n + divisor / 2n) / divisor;
  }
  const whole = scaled / 100n;
  const frac = (scaled % 100n).toString(10).padStart(2, '0');
  return `${whole.toString(10)}.${frac} ${UNITS[unitIndex]} (${decimalBytes} bytes)`;
}

/**
 * Renders a deterministic local disk headroom report from bounded `DiskObservation`
 * data only. Performs zero model calls, zero shell commands, and reads no assistant context.
 */
export function renderReport(data: DiskObservation, interpretation?: string): ReportResult {
  const status = data.fits ? 'ok' : 'insufficient_space';
  const summary = data.fits
    ? `Sufficient space on ${data.mountId}: ${formatDecimalBytes(data.availableBytes)} available for ${formatDecimalBytes(data.expectedBackupBytes)} expected backup.`
    : `Insufficient space on ${data.mountId}: short by ${formatDecimalBytes(data.shortfallBytes)}.`;

  const lines = [
    `# Disk headroom report: ${data.mountId}`,
    '',
    `- **Result:** ${data.fits ? 'Sufficient space' : 'Insufficient space'}`,
    `- **Mount:** \`${data.mountId}\` (${data.fsType})`,
    `- **Checked at:** ${data.checkedAt}`,
    `- **Total capacity:** ${formatDecimalBytes(data.totalBytes)}`,
    `- **Available space:** ${formatDecimalBytes(data.availableBytes)}`,
    `- **Expected backup size:** ${formatDecimalBytes(data.expectedBackupBytes)}`,
    `- **Shortfall:** ${data.fits ? '0 bytes' : formatDecimalBytes(data.shortfallBytes)}`,
  ];

  if (interpretation && interpretation.trim().length > 0) {
    lines.push('', '## Interpretation', '', interpretation.trim());
  }

  return {
    kind: 'disk_headroom',
    status,
    summary,
    markdown: lines.join('\n'),
    observation: {
      kind: 'disk_headroom',
      mountId: data.mountId,
      fsType: data.fsType,
      totalBytes: data.totalBytes,
      availableBytes: data.availableBytes,
      expectedBackupBytes: data.expectedBackupBytes,
      fits: data.fits,
      shortfallBytes: data.shortfallBytes,
      checkedAt: data.checkedAt,
    },
    ...(interpretation && interpretation.trim().length > 0
      ? { interpretation: interpretation.trim() }
      : {}),
  };
}
