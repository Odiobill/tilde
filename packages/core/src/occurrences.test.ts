import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveRuntimePaths, type Schedule } from '@tilde/protocol';
import {
  InvalidScheduleError,
  formatLocalDateTime,
  intendedDate,
  nextExpected,
  occurrenceKey,
  validateScheduleDefinition,
} from './occurrences.js';
import { openWorkspace } from './workspace.js';

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-backup-1',
    revision: 'rev-1',
    zone: 'Europe/Rome',
    hour: 23,
    minute: 59,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    mountId: '/mnt/backup',
    backupBytes: '10000000000',
    ...overrides,
  };
}

describe('occurrences (M4B.1)', () => {
  it('midnight allowance and both autumn hours share one identity', () => {
    // 2026-12-20 is Sunday in Europe/Rome (CET, UTC+01:00).
    // Scheduled 23:59 on Sunday -> 2026-12-20T22:59:00Z.
    // 00:04 CET on Monday 2026-12-21 is 2026-12-20T23:04:00Z (5 minutes after 23:59).
    // 00:05 CET on Monday 2026-12-21 is 2026-12-20T23:05:00Z (6 minutes after 23:59).
    const sundayOnly = makeSchedule({
      zone: 'Europe/Rome',
      hour: 23,
      minute: 59,
      weekdays: [0],
    });
    const at0004For2359 = intendedDate(sundayOnly, new Date('2026-12-20T23:04:30Z'));
    const at0005For2359 = intendedDate(sundayOnly, new Date('2026-12-20T23:05:00Z'));

    // Europe/Rome autumn fall-back: Sunday 2026-10-25, clocks repeat 02:00..02:59.
    // 02:30 CEST (+02:00) = 2026-10-25T00:30:00Z
    // 02:30 CET  (+01:00) = 2026-10-25T01:30:00Z
    const autumnSchedule = makeSchedule({
      zone: 'Europe/Rome',
      hour: 2,
      minute: 30,
      weekdays: [0],
    });
    const firstFold = intendedDate(autumnSchedule, new Date('2026-10-25T00:30:00Z'));
    const secondFold = intendedDate(autumnSchedule, new Date('2026-10-25T01:30:00Z'));

    // Europe/Rome spring forward: Sunday 2026-03-29, 02:00..02:59 does not exist.
    // 01:59 CET (+01:00) = 2026-03-29T00:59:00Z -> next minute is 03:00 CEST (+02:00) = 2026-03-29T01:00:00Z.
    const springGap = intendedDate(autumnSchedule, new Date('2026-03-29T01:00:00Z'));

    assert.equal(at0004For2359, '2026-12-20');
    assert.equal(at0005For2359, undefined);
    assert.equal(firstFold, secondFold);
    assert.equal(firstFold, '2026-10-25');
    assert.equal(springGap, undefined);
  });

  it('rejects cron strings, per-job zones, duplicate weekdays, and invalid times or byte sizes', () => {
    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1, 1],
            mountId: '/mnt/backup',
            backupBytes: '1024',
          },
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'DUPLICATE_WEEKDAYS',
    );

    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'America/New_York',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '1024',
          },
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'ZONE_MISMATCH',
    );

    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'Europe/Rome',
            hour: 24,
            minute: 0,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '1024',
          },
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'INVALID_TIME',
    );

    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 60,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '1024',
          },
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'INVALID_TIME',
    );

    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [],
            mountId: '/mnt/backup',
            backupBytes: '1024',
          },
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'INVALID_WEEKDAYS',
    );

    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '0',
          },
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'INVALID_BACKUP_BYTES',
    );

    assert.throws(
      () =>
        validateScheduleDefinition(
          {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '1024',
            cronExpression: '0 8 * * 1',
          } as unknown as Parameters<typeof validateScheduleDefinition>[0],
          { hostZone: 'Europe/Rome' },
        ),
      (err: unknown) => err instanceof InvalidScheduleError && err.code === 'UNSUPPORTED_FIELD',
    );
  });

  it('handles non-hour offsets, Europe/Rome DST previews, changed host zone, and delayed delivery', () => {
    // Asia/Kathmandu is UTC+05:45 (no DST).
    // 2026-12-20 23:59 +05:45 = 2026-12-20T18:14:00Z.
    // Delayed 4 minutes -> 2026-12-21 00:03 +05:45 = 2026-12-20T18:18:00Z.
    const kathmandu = makeSchedule({
      zone: 'Asia/Kathmandu',
      hour: 23,
      minute: 59,
      weekdays: [0],
    });
    assert.equal(
      intendedDate(kathmandu, new Date('2026-12-20T18:18:00Z'), { hostZone: 'Asia/Kathmandu' }),
      '2026-12-20',
    );
    // Changed host zone invalidates matching immediately.
    assert.equal(
      intendedDate(kathmandu, new Date('2026-12-20T18:18:00Z'), { hostZone: 'Europe/Rome' }),
      undefined,
    );
    assert.equal(
      nextExpected(kathmandu, new Date('2026-12-20T18:00:00Z'), { hostZone: 'Europe/Rome' }),
      undefined,
    );

    // Asia/Kolkata is UTC+05:30.
    const kolkata = makeSchedule({
      zone: 'Asia/Kolkata',
      hour: 8,
      minute: 15,
      weekdays: [1],
    });
    const nextKolkata = nextExpected(kolkata, new Date('2026-12-20T12:00:00Z'), {
      hostZone: 'Asia/Kolkata',
    });
    assert.ok(nextKolkata);
    assert.equal(nextKolkata.toISOString(), '2026-12-21T02:45:00.000Z');
    assert.equal(formatLocalDateTime(nextKolkata, 'Asia/Kolkata'), '2026-12-21 08:15 (Asia/Kolkata)');

    // Europe/Rome spring gap: Sunday 2026-03-29 02:30 does not exist -> skips to Sunday 2026-04-05 02:30 CEST.
    const springSchedule = makeSchedule({
      zone: 'Europe/Rome',
      hour: 2,
      minute: 30,
      weekdays: [0],
    });
    const nextAfterGap = nextExpected(springSchedule, new Date('2026-03-28T12:00:00Z'), {
      hostZone: 'Europe/Rome',
    });
    assert.ok(nextAfterGap);
    assert.equal(nextAfterGap.toISOString(), '2026-04-05T00:30:00.000Z');
    assert.equal(formatLocalDateTime(nextAfterGap, 'Europe/Rome'), '2026-04-05 02:30 (Europe/Rome)');

    // Europe/Rome autumn fold: Sunday 2026-10-25 02:30 previews the first fold (02:30 CEST = 00:30Z).
    const nextAutumn = nextExpected(springSchedule, new Date('2026-10-24T12:00:00Z'), {
      hostZone: 'Europe/Rome',
    });
    assert.ok(nextAutumn);
    assert.equal(nextAutumn.toISOString(), '2026-10-25T00:30:00.000Z');
    // Between first fold and second fold (02:45 CEST = 00:45Z), next new occurrence is next Sunday 2026-11-01 02:30 CET.
    const nextAfterFirstFold = nextExpected(springSchedule, new Date('2026-10-25T00:45:00Z'), {
      hostZone: 'Europe/Rome',
    });
    assert.ok(nextAfterFirstFold);
    assert.equal(nextAfterFirstFold.toISOString(), '2026-11-01T01:30:00.000Z');
  });

  it('keeps one occurrence identity across same-day binding replacement in WorkspaceStore', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b1-'));
    try {
      const env: NodeJS.ProcessEnv = {
        HOME: tmpRoot,
        XDG_DATA_HOME: path.join(tmpRoot, 'data'),
        XDG_CONFIG_HOME: path.join(tmpRoot, 'config'),
        XDG_RUNTIME_DIR: path.join(tmpRoot, 'run'),
      };
      const paths = resolveRuntimePaths(env);
      const workspace = openWorkspace(paths);
      try {
        const schedule = makeSchedule({
          id: 'sched-replace',
          zone: 'Europe/Rome',
          hour: 8,
          minute: 0,
          weekdays: [1],
        });
        const firstDate = intendedDate(schedule, new Date('2026-12-21T07:00:00Z'));
        const replacedDate = intendedDate(
          { ...schedule, revision: 'rev-2' },
          new Date('2026-12-21T07:03:00Z'),
        );
        assert.equal(firstDate, '2026-12-21');
        assert.equal(replacedDate, '2026-12-21');
        assert.equal(occurrenceKey(schedule.id, firstDate!), occurrenceKey(schedule.id, replacedDate!));

        // Unique (schedule_id, intended_date) constraint blocks a second claim on the same local date
        // even with a different binding_id.
        const nowIso = '2026-12-21T07:00:00.000Z';
        workspace.transaction((db) => {
          db.prepare(
            `INSERT INTO schedule_occurrences (
              schedule_id, intended_date, occurrence_key, run_id, request_id, binding_id,
              schedule_revision, zone, status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            schedule.id,
            firstDate!,
            occurrenceKey(schedule.id, firstDate!),
            'run-1',
            'req-1',
            'binding-old',
            'rev-1',
            schedule.zone,
            'admitted',
            nowIso,
          );
        });

        assert.throws(() => {
          workspace.transaction((db) => {
            db.prepare(
              `INSERT INTO schedule_occurrences (
                schedule_id, intended_date, occurrence_key, run_id, request_id, binding_id,
                schedule_revision, zone, status, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              schedule.id,
              replacedDate!,
              occurrenceKey(schedule.id, replacedDate!),
              'run-2',
              'req-2',
              'binding-new',
              'rev-2',
              schedule.zone,
              'admitted',
              '2026-12-21T07:03:00.000Z',
            );
          });
        });
      } finally {
        workspace.close();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
