import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DiskObservation } from '@tilde/protocol';
import { formatDecimalBytes, renderReport } from './reports.js';

describe('reports (M4B.2)', () => {
  it('rounds human-readable byte units half-up while keeping exact decimal bytes (Minor #8)', () => {
    // 2,400,000,000 / 1024^3 = 2.235174... -> rounds half-up to 2.24 GiB (not truncated 2.23 GiB)
    assert.equal(formatDecimalBytes('2400000000'), '2.24 GiB (2400000000 bytes)');
    // 1535 / 1024 = 1.499023... -> rounds half-up to 1.50 KiB
    assert.equal(formatDecimalBytes('1535'), '1.50 KiB (1535 bytes)');
    // 1024 * 1024 - 1 = 1048575 -> 1023.999... KiB rounds up cleanly to 1.00 MiB (not 1024.00 KiB)
    assert.equal(formatDecimalBytes('1048575'), '1.00 MiB (1048575 bytes)');
  });
  it('renders deterministic shortfall and headroom reports without model or shell calls', () => {
    const shortfallObs: DiskObservation = {
      kind: 'disk_headroom',
      mountId: '/mnt/backup',
      fsType: 'ext4',
      totalBytes: '50000000000',
      availableBytes: '7600000000',
      expectedBackupBytes: '10000000000',
      fits: false,
      shortfallBytes: '2400000000',
      checkedAt: '2026-12-21T07:00:00.000Z',
    };
    const report = renderReport(shortfallObs);
    assert.equal(report.status, 'insufficient_space');
    assert.equal(report.observation.shortfallBytes, '2400000000');
    assert.match(report.summary, /\/mnt\/backup/);
    assert.match(report.markdown, /2400000000/);
    assert.match(report.markdown, /2026-12-21T07:00:00\.000Z/);
    assert.equal(report.interpretation, undefined);

    const okObs: DiskObservation = {
      ...shortfallObs,
      availableBytes: '15000000000',
      fits: true,
      shortfallBytes: '0',
    };
    const okReport = renderReport(okObs);
    assert.equal(okReport.status, 'ok');
    assert.equal(okReport.observation.shortfallBytes, '0');
    assert.match(okReport.summary, /sufficient|fits|room/i);
  });
});
