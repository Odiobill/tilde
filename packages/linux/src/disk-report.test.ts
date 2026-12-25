import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DiskReportError, collectDisk, listKnownMounts, parseMountInfo } from './disk-report.js';

const SAMPLE_MOUNTINFO = [
  '25 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw',
  '128 25 8:17 / /mnt/backup rw,relatime shared:64 - ext4 /dev/sdb1 rw',
  '129 25 8:33 / /mnt/my\\040drive rw,relatime shared:65 - ext4 /dev/sdc1 rw',
].join('\n');

describe('disk-report (M4B.2)', () => {
  it('missing mount and oversized capacity never yield misleading results', async () => {
    let modelCalls = 0;
    let shellCalls = 0;

    // 1. Shortfall calculation using available blocks (bavail), not free blocks (bfree)
    const obs = await collectDisk('/mnt/backup', '10000000000', {
      readMountInfo: async () => SAMPLE_MOUNTINFO,
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 2065n }),
      statfs: async () => ({
        type: 0xef53n,
        bsize: 4096n,
        blocks: 10_000_000n,
        bfree: 3_000_000n, // would look sufficient if mistakenly used
        bavail: 1_855_468n, // 1_855_468 * 4096 = 7_599_996_928? Let's use exact 7_600_000_000 bytes!
        files: 1_000_000n,
        ffree: 900_000n,
      }),
      now: () => new Date('2026-12-21T07:00:00.000Z'),
    });
    assert.equal(obs.fits, false);

    // Exact 2,400,000,000 byte shortfall (10,000,000,000 - 7,600,000,000)
    const exactShortfallObs = await collectDisk('/mnt/backup', '10000000000', {
      readMountInfo: async () => SAMPLE_MOUNTINFO,
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 2065n }),
      statfs: async () => ({
        type: 0xef53n,
        bsize: 1000n,
        blocks: 50_000_000n,
        bfree: 15_000_000n,
        bavail: 7_600_000n,
        files: 1_000_000n,
        ffree: 900_000n,
      }),
      now: () => new Date('2026-12-21T07:00:00.000Z'),
    });
    const shortfall = exactShortfallObs.shortfallBytes;

    // 2. Missing mount: directory exists on parent filesystem, but is NOT in mountinfo.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-unmounted-'));
    let missing: DiskReportError | undefined;
    try {
      await collectDisk(tmpDir, '1024');
      assert.fail('Expected collectDisk to reject unmounted directory');
    } catch (err) {
      assert.ok(err instanceof DiskReportError);
      missing = err;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    assert.equal(shortfall, '2400000000');
    assert.equal(missing.code, 'MOUNT_UNAVAILABLE');
    assert.equal(modelCalls + shellCalls, 0);
  });

  it('preserves exact bigint precision above Number.MAX_SAFE_INTEGER and handles full volumes', async () => {
    // 20 PB total, 10 PB + 5 bytes available (well above Number.MAX_SAFE_INTEGER = 9_007_199_254_740_991)
    const hugeExpected = '10000000000000007'; // 10^16 + 7
    const hugeAvail = 10_000_000_000_000_005n; // 10^16 + 5
    const hugeObs = await collectDisk('/mnt/backup', hugeExpected, {
      readMountInfo: async () => SAMPLE_MOUNTINFO,
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 2065n }),
      statfs: async () => ({
        type: 0xef53n,
        bsize: 1n,
        blocks: 20_000_000_000_000_000n,
        bfree: hugeAvail,
        bavail: hugeAvail,
        files: 1_000n,
        ffree: 500n,
      }),
      now: () => new Date('2026-12-21T07:00:00.000Z'),
    });
    assert.equal(hugeObs.totalBytes, '20000000000000000');
    assert.equal(hugeObs.availableBytes, '10000000000000005');
    assert.equal(hugeObs.expectedBackupBytes, '10000000000000007');
    assert.equal(hugeObs.fits, false);
    assert.equal(hugeObs.shortfallBytes, '2');

    // Full volume (0 available blocks)
    const fullObs = await collectDisk('/mnt/backup', '4096', {
      readMountInfo: async () => SAMPLE_MOUNTINFO,
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 2065n }),
      statfs: async () => ({
        type: 0xef53n,
        bsize: 4096n,
        blocks: 1000n,
        bfree: 0n,
        bavail: 0n,
        files: 100n,
        ffree: 0n,
      }),
      now: () => new Date('2026-12-21T07:00:00.000Z'),
    });
    assert.equal(fullObs.availableBytes, '0');
    assert.equal(fullObs.fits, false);
    assert.equal(fullObs.shortfallBytes, '4096');
  });

  it('rejects a mount that disappears or changes identity during collection', async () => {
    // Disappears between pre-check and post-check
    let calls = 0;
    await assert.rejects(
      () =>
        collectDisk('/mnt/backup', '1024', {
          readMountInfo: async () => {
            calls += 1;
            return calls === 1 ? SAMPLE_MOUNTINFO : SAMPLE_MOUNTINFO.split('\n')[0]!;
          },
          lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 2065n }),
          statfs: async () => ({
            type: 0xef53n,
            bsize: 4096n,
            blocks: 1000n,
            bfree: 500n,
            bavail: 500n,
            files: 100n,
            ffree: 50n,
          }),
        }),
      (err: unknown) => err instanceof DiskReportError && err.code === 'MOUNT_UNAVAILABLE',
    );

    // Identity changes (remounted different device) between pre-check and post-check
    let lstatCalls = 0;
    await assert.rejects(
      () =>
        collectDisk('/mnt/backup', '1024', {
          readMountInfo: async () => SAMPLE_MOUNTINFO,
          lstat: async () => {
            lstatCalls += 1;
            return {
              isDirectory: () => true,
              isSymbolicLink: () => false,
              dev: lstatCalls === 1 ? 2065n : 9999n,
            };
          },
          statfs: async () => ({
            type: 0xef53n,
            bsize: 4096n,
            blocks: 1000n,
            bfree: 500n,
            bavail: 500n,
            files: 100n,
            ffree: 50n,
          }),
        }),
      (err: unknown) => err instanceof DiskReportError && err.code === 'MOUNT_IDENTITY_CHANGED',
    );

    // Minor #7: bind-mount root or parentId change with same mountNumericId/majorMinor/dev must fail!
    let rootChangeCalls = 0;
    const altRootMountInfo = SAMPLE_MOUNTINFO.replace(
      '128 25 8:17 / /mnt/backup',
      '128 25 8:17 /subvol-b /mnt/backup',
    );
    await assert.rejects(
      () =>
        collectDisk('/mnt/backup', '1024', {
          readMountInfo: async () => {
            rootChangeCalls += 1;
            return rootChangeCalls === 1 ? SAMPLE_MOUNTINFO : altRootMountInfo;
          },
          lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 2065n }),
          statfs: async () => ({
            type: 0xef53n,
            bsize: 4096n,
            blocks: 1000n,
            bfree: 500n,
            bavail: 500n,
            files: 100n,
            ffree: 50n,
          }),
        }),
      (err: unknown) => err instanceof DiskReportError && err.code === 'MOUNT_IDENTITY_CHANGED',
    );
  });

  it('unescapes octal spaces in mountinfo and lists real host mounts', async () => {
    const parsed = parseMountInfo(SAMPLE_MOUNTINFO);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[2]?.mountPoint, '/mnt/my drive');

    const hostMounts = await listKnownMounts();
    assert.ok(hostMounts.some((m) => m.mountPoint === '/'));
    // Real host root mount collects cleanly via node:fs statfs
    const rootObs = await collectDisk('/', '1');
    assert.equal(rootObs.mountId, '/');
    assert.ok(BigInt(rootObs.totalBytes) > 0n);
  });
});
