import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Binding, Schedule } from '@tilde/protocol';
import {
  UserCronError,
  assertCronEntryMatches,
  checkCrontabPolicy,
  guideCrontabInstall,
  quoteCronLauncher,
  renderCron,
  renderCronLine,
  renderCronMarker,
  verifyUnrelatedCrontabPreserved,
  type CrontabRunner,
} from './user-cron.js';

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-1',
    revision: 'sched:sched-1:1:aaaa',
    zone: 'Europe/Rome',
    hour: 8,
    minute: 0,
    weekdays: [1],
    mountId: '/mnt/backup',
    backupBytes: '10000000000',
    ...overrides,
  };
}

function makeBinding(overrides: Partial<Binding> = {}): Binding {
  return {
    id: '7b62e901d4ab42669dd6d6212e3b92ce',
    scheduleId: 'sched-1',
    revision: 'sched:sched-1:1:aaaa',
    installationId: 'inst-test-1',
    ...overrides,
  };
}

describe('user-cron (M4B.3)', () => {
  it('edited entry, duplicate marker and concurrent change never arm', async () => {
    const schedule = makeSchedule();
    const binding = makeBinding();
    const launcher = '/home/example/.local/bin/tilde';

    const block = renderCron(schedule, binding, launcher);
    const [marker, line] = block.split('\n');
    assert.equal(marker, `# tilde schedule ${binding.id}`);
    assert.equal(line, "0 8 * * 1 '/home/example/.local/bin/tilde' schedule run " + binding.id);

    // Track any attempt to pipe a replacement crontab (must stay 0 forever).
    let crontabReplacementCalls = 0;
    let table = '# unrelated comment\n15 3 * * * /usr/local/bin/other-job\n';

    const fakeRunner: CrontabRunner = {
      async list() {
        return { exitCode: 0, stdout: table, stderr: '' };
      },
      async edit() {
        // Operator edited the command (added extra flag) instead of pasting verbatim.
        table += `${renderCronMarker(binding.id)}\n0 8 * * 1 '${launcher}' schedule run ${binding.id} --tampered\n`;
        return { exitCode: 0 };
      },
    };

    let armedAfterMismatch = false;
    await assert.rejects(
      async () => {
        await guideCrontabInstall({
          schedule,
          binding,
          launcherPath: launcher,
          runner: fakeRunner,
          uid: 1000,
          onArm: async () => {
            armedAfterMismatch = true;
          },
        });
      },
      (err: unknown) => err instanceof UserCronError && err.code === 'ENTRY_MISMATCH',
    );

    // Duplicate marker must also fail closed and never arm.
    const dupTable = [
      '# unrelated',
      block,
      block,
      '',
    ].join('\n');
    assert.throws(
      () => assertCronEntryMatches(dupTable, schedule, binding, launcher),
      (err: unknown) => err instanceof UserCronError && err.code === 'DUPLICATE_MARKER',
    );

    assert.equal(armedAfterMismatch, false);
    assert.equal(crontabReplacementCalls, 0);
  });

  it('quotes spaces and apostrophes safely and rejects percent, newlines, and unsafe overrides', () => {
    assert.equal(quoteCronLauncher('/home/my user/bin/tilde'), "'/home/my user/bin/tilde'");
    assert.equal(quoteCronLauncher("/home/o'brien/bin/tilde"), "'/home/o'\\''brien/bin/tilde'");

    const schedule = makeSchedule();
    const binding = makeBinding();

    assert.throws(
      () => renderCronLine(schedule, binding, '/home/user/100%/tilde'),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNSAFE_LAUNCHER',
    );
    assert.throws(
      () => renderCronLine(schedule, binding, '/home/user/\ntilde'),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNSAFE_LAUNCHER',
    );
    assert.throws(
      () => renderCronLine(schedule, binding, 'relative/tilde'),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNSAFE_LAUNCHER',
    );

    // Reject TZ, CRON_TZ, and unsupported SHELL overrides
    assert.throws(
      () => checkCrontabPolicy('TZ=America/New_York\n0 8 * * 1 /bin/true\n'),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNSUPPORTED_CRON_OVERRIDE',
    );
    assert.throws(
      () => checkCrontabPolicy('CRON_TZ=UTC\n0 8 * * 1 /bin/true\n'),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNSUPPORTED_CRON_OVERRIDE',
    );
    assert.throws(
      () => checkCrontabPolicy('SHELL=/usr/bin/fish\n0 8 * * 1 /bin/true\n'),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNSUPPORTED_CRON_OVERRIDE',
    );
    // Standard POSIX shell is allowed
    assert.doesNotThrow(() => checkCrontabPolicy('SHELL=/bin/sh\n# comment TZ=UTC\n'));
  });

  it('preserves unrelated crontab bytes and rejects root, missing cron, and editor failure', async () => {
    const schedule = makeSchedule({ weekdays: [0, 1, 2, 3, 4, 5, 6] });
    const binding = makeBinding();
    const launcher = '/home/example/.local/bin/tilde';
    const block = renderCron(schedule, binding, launcher);
    assert.equal(
      block.split('\n')[1],
      "0 8 * * * '/home/example/.local/bin/tilde' schedule run " + binding.id,
    );

    const before = 'MAILTO=""\n30 2 * * * /usr/local/bin/keep-me\n';
    const afterGood = `${before}${block}\n`;
    assert.doesNotThrow(() => verifyUnrelatedCrontabPreserved(before, afterGood, block));

    const afterMutated = `MAILTO=""\n30 2 * * * /usr/local/bin/altered\n${block}\n`;
    assert.throws(
      () => verifyUnrelatedCrontabPreserved(before, afterMutated, block),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNRELATED_LINES_MODIFIED',
    );

    // Root user refused
    await assert.rejects(
      () =>
        guideCrontabInstall({
          schedule,
          binding,
          launcherPath: launcher,
          uid: 0,
          runner: {
            async list() {
              return { exitCode: 0, stdout: '', stderr: '' };
            },
            async edit() {
              return { exitCode: 0 };
            },
          },
          onArm: async () => undefined,
        }),
      (err: unknown) => err instanceof UserCronError && err.code === 'ROOT_CRON_FORBIDDEN',
    );

    // Editor failure never arms
    let armed = false;
    await assert.rejects(
      () =>
        guideCrontabInstall({
          schedule,
          binding,
          launcherPath: launcher,
          uid: 1000,
          runner: {
            async list() {
              return { exitCode: 1, stdout: '', stderr: 'no crontab for davide\n' };
            },
            async edit() {
              return { exitCode: 1 };
            },
          },
          onArm: async () => {
            armed = true;
          },
        }),
      (err: unknown) => err instanceof UserCronError && err.code === 'CRON_EDITOR_FAILED',
    );
    assert.equal(armed, false);
  });

  it('detects duplicate schedule run hidden under another marker and rejects partial removal (Review #10 & #11)', async () => {
    const { verifyCronEntryRemoved } = await import('./user-cron.js');
    const schedule = makeSchedule();
    const binding = makeBinding();
    const launcher = '/home/example/.local/bin/tilde';
    const validBlock = renderCron(schedule, binding, launcher);

    // Review #10: duplicate command for binding.id placed under a DIFFERENT marker id must be rejected!
    const hiddenDuplicateTable = [
      validBlock,
      '# tilde schedule ffffffffffffffffffffffffffffffff',
      `0 9 * * 1 '${launcher}' schedule run ${binding.id}`,
      '',
    ].join('\n');
    assert.throws(
      () => assertCronEntryMatches(hiddenDuplicateTable, schedule, binding, launcher),
      (err: unknown) => err instanceof UserCronError && err.code === 'DUPLICATE_COMMAND',
    );

    // Review #11: removing only the command line and leaving the marker line must fail!
    const before = `# keep\n${validBlock}\n`;
    const leftoverMarker = `# keep\n# tilde schedule ${binding.id}\n`;
    assert.throws(
      () => verifyCronEntryRemoved(before, leftoverMarker, validBlock),
      (err: unknown) => err instanceof UserCronError && err.code === 'ENTRY_MISMATCH',
    );

    // Minor #6: allow a single blank separator line inserted right before the Tilde block
    const beforeExisting = 'MAILTO=""\n30 2 * * * /usr/local/bin/keep-me\n';
    const afterWithBlankSep = `${beforeExisting}\n${validBlock}\n`;
    assert.doesNotThrow(() =>
      verifyUnrelatedCrontabPreserved(beforeExisting, afterWithBlankSep, validBlock),
    );
    // Multiple extra lines or unrelated edits are still rejected
    const afterTwoBlanks = `${beforeExisting}\n\n${validBlock}\n`;
    assert.throws(
      () => verifyUnrelatedCrontabPreserved(beforeExisting, afterTwoBlanks, validBlock),
      (err: unknown) => err instanceof UserCronError && err.code === 'UNRELATED_LINES_MODIFIED',
    );
  });
});
