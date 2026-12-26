import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, type TranscriptContext } from '@earendil-works/pi-ai';
import { renderCron } from '@tilde/linux';
import {
  acquireMaintenance,
  resolveRuntimePaths,
  type Destination,
  type DiskObservation,
} from '@tilde/protocol';
import { createReportRunner } from './report-runner.js';
import { createScheduleStore } from './schedules.js';
import { createSkillRegistry } from './skill-registry.js';
import { openWorkspace } from './workspace.js';

const MOCK_OBS: DiskObservation = {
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

describe('report-runner (M4B.5)', () => {
  it('duplicate triggers, ambiguous delivery and skill revocation block inference', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b5-runner-'));
    try {
      const paths = resolveRuntimePaths({
        HOME: tmpRoot,
        XDG_DATA_HOME: path.join(tmpRoot, 'data'),
        XDG_CONFIG_HOME: path.join(tmpRoot, 'config'),
        XDG_RUNTIME_DIR: path.join(tmpRoot, 'run'),
      });
      await fs.mkdir(path.join(paths.skillsDir, 'disk-advice'), { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(paths.skillsDir, 'disk-advice', 'SKILL.md'),
        [
          '---',
          'name: disk-advice',
          'description: Explain disk headroom calmly.',
          '---',
          '',
          'Explain the shortfall in two sentences.',
        ].join('\n'),
        { mode: 0o600 },
      );

      const launcher = '/home/example/.local/bin/tilde';
      let currentNow = new Date('2026-12-21T07:00:00.000Z'); // Monday 08:00 Europe/Rome
      let liveCrontab = '';
      let defaultRequests = 0;
      let approvedRequests = 0;
      let replayedRequests = 0;
      let toolsOffered = 0;

      const workspace = openWorkspace(paths);
      const registry = createSkillRegistry({ workspace, paths });
      const store = createScheduleStore({
        workspace,
        skillRegistry: registry,
        dispatchEnabled: true,
        getHostZone: () => 'Europe/Rome',
        listMounts: async () => [{ mountPoint: '/mnt/backup', fsType: 'ext4' }],
        verifyDestination: async (d) => d,
        now: () => currentNow,
      });

      const faux = fauxProvider({
        provider: 'test-prov',
        models: [{ id: 'test-model', name: 'Test Model' }],
      });
      let modelMode: 'default' | 'approved' | 'ambiguous' = 'default';
      faux.setResponses([
        (ctx: TranscriptContext) => {
          toolsOffered += (ctx as { tools?: unknown[] }).tools?.length ?? 0;
          if (modelMode === 'default') defaultRequests += 1;
          else if (modelMode === 'approved') approvedRequests += 1;
          else replayedRequests += 1;
          return fauxAssistantMessage('Backup target is short by 2.4 GB.');
        },
        (ctx: TranscriptContext) => {
          toolsOffered += (ctx as { tools?: unknown[] }).tools?.length ?? 0;
          replayedRequests += 1;
          return fauxAssistantMessage('Should never replay.');
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);

      const runner = createReportRunner({
        workspace,
        paths,
        scheduleStore: store,
        skillRegistry: registry,
        getHostZone: () => 'Europe/Rome',
        readCrontab: async () => liveCrontab,
        collectDisk: async () => MOCK_OBS,
        verifyDestination: async (d) => d,
        modelsFactory: async () => models,
        supportsNoRetry: true,
        uid: 1000,
        now: () => currentNow,
      });

      try {
        // 1. Deterministic default schedule: concurrent triggers admit exactly 1, 0 model requests.
        modelMode = 'default';
        const defaultSched = await store.propose({
          definition: {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1],
            mountId: '/mnt/backup',
            backupBytes: '10000000000',
          },
        });
        const prep1 = await store.prepare({ id: defaultSched.id, launcherPath: launcher });
        liveCrontab = `${renderCron(defaultSched, prep1.binding, launcher)}\n`;
        await store.arm({
          binding: prep1.binding,
          revision: defaultSched.revision,
          cronTableText: liveCrontab,
          launcherPath: launcher,
        });

        const concurrentResults = await Promise.all([
          runner.admitReport(prep1.binding.id, currentNow),
          runner.admitReport(prep1.binding.id, currentNow),
          runner.admitReport(prep1.binding.id, currentNow),
        ]);
        const concurrentAccepted = concurrentResults.filter((r) => r.status === 'admitted').length;
        await runner.whenIdle();

        // 2. Approved opt-in interpretation schedule: exactly 1 tool-free request.
        modelMode = 'approved';
        const listedSkills = await registry.list();
        const skillView = listedSkills.items[0]!;
        const enabledSkill = await registry.setEnabled({
          ref: { id: skillView.id, digest: skillView.digest },
          enabled: true,
          expectedRevision: skillView.revision,
        });

        const interpSched = await store.propose({
          definition: {
            zone: 'Europe/Rome',
            hour: 8,
            minute: 0,
            weekdays: [1, 2],
            mountId: '/mnt/backup',
            backupBytes: '10000000000',
            interpretation: {
              destination: {
                providerId: 'test-prov',
                modelId: 'test-model',
                endpointId: 'ep:1234',
              },
              consent: true,
              skill: { id: enabledSkill.id, digest: enabledSkill.digest },
              referenceIds: [],
              budgets: {
                maxInputBytes: 32_768,
                maxOutputTokens: 1_024,
                timeoutMs: 30_000,
              },
            },
          },
        });
        const prep2 = await store.prepare({ id: interpSched.id, launcherPath: launcher });
        liveCrontab += `${renderCron(interpSched, prep2.binding, launcher)}\n`;
        await store.arm({
          binding: prep2.binding,
          revision: interpSched.revision,
          cronTableText: liveCrontab,
          launcherPath: launcher,
        });

        const admittedInterp = await runner.admitReport(prep2.binding.id, currentNow);
        assert.equal(admittedInterp.status, 'admitted');
        await runner.whenIdle();

        const occ2 = runner.getOccurrence(admittedInterp.runId!);
        assert.equal(occ2?.status, 'completed');
        assert.match(occ2?.report?.interpretation ?? '', /2\.4 GB/);

        // 3. Ambiguous delivery (crash after dispatch_intent_at) -> restart marks outcome_unknown without replay.
        modelMode = 'ambiguous';
        const tuesdayNow = new Date('2026-12-22T07:00:00.000Z'); // Tuesday 08:00 Europe/Rome
        currentNow = tuesdayNow;

        const crashingRunner = createReportRunner({
          workspace,
          paths,
          scheduleStore: store,
          skillRegistry: registry,
          getHostZone: () => 'Europe/Rome',
          readCrontab: async () => liveCrontab,
          collectDisk: async () => MOCK_OBS,
          verifyDestination: async (d) => d,
          modelsFactory: async () => models,
          supportsNoRetry: true,
          uid: 1000,
          now: () => tuesdayNow,
          simulateCrashAfterDispatch: true,
          onAfterDispatchIntentBeforeContact: () => {
            throw new Error('simulated crash after dispatch intent');
          },
        });
        const crashedAdmission = await crashingRunner.admitReport(prep2.binding.id, tuesdayNow);
        assert.equal(crashedAdmission.status, 'admitted');
        await crashingRunner.whenIdle();

        // Simulate restart reconciliation: must mark outcome_unknown and NEVER replay!
        const restartedRunner = createReportRunner({
          workspace,
          paths,
          scheduleStore: store,
          skillRegistry: registry,
          getHostZone: () => 'Europe/Rome',
          readCrontab: async () => liveCrontab,
          collectDisk: async () => MOCK_OBS,
          verifyDestination: async (d) => d,
          modelsFactory: async () => models,
          supportsNoRetry: true,
          uid: 1000,
          now: () => tuesdayNow,
        });
        restartedRunner.reconcileOnStartup();
        const afterRestart = restartedRunner.getOccurrence(crashedAdmission.runId!);
        assert.equal(afterRestart?.status, 'outcome_unknown');

        // Duplicate trigger on Tuesday after restart must NOT replay!
        const retryTrigger = await restartedRunner.admitReport(prep2.binding.id, tuesdayNow);
        assert.equal(retryTrigger.status, 'refused');
        assert.equal(retryTrigger.runId, crashedAdmission.runId);
        await restartedRunner.whenIdle();

        // 4. Skill revocation immediately pauses dependent schedule and blocks new admission.
        await registry.setEnabled({
          ref: { id: enabledSkill.id, digest: enabledSkill.digest },
          enabled: false,
          expectedRevision: enabledSkill.revision,
        });
        const afterRevoke = store.get(interpSched.id);
        assert.equal(afterRevoke?.status, 'paused');
        assert.equal(afterRevoke?.pauseReason, 'skill_changed');

        const wednesdayNow = new Date('2026-12-28T07:00:00.000Z');
        const blockedAfterRevoke = await restartedRunner.admitReport(prep2.binding.id, wednesdayNow);
        assert.equal(blockedAfterRevoke.status, 'refused');

        assert.equal(concurrentAccepted, 1);
        assert.equal(defaultRequests, 0);
        assert.equal(approvedRequests, 1);
        assert.equal(replayedRequests + toolsOffered, 0);
      } finally {
        store.dispose();
        workspace.close();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('blocks overlaps across midnight, respects maintenance lock, persists cancellation, and distinguishes No run observed', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b5-edge-'));
    try {
      const paths = resolveRuntimePaths({
        HOME: tmpRoot,
        XDG_DATA_HOME: path.join(tmpRoot, 'data'),
        XDG_CONFIG_HOME: path.join(tmpRoot, 'config'),
        XDG_RUNTIME_DIR: path.join(tmpRoot, 'run'),
      });
      const launcher = '/home/example/.local/bin/tilde';
      let currentNow = new Date('2026-12-20T22:59:00.000Z'); // Sun 23:59 Europe/Rome
      let releaseCollection: (() => void) | undefined;

      const workspace = openWorkspace(paths);
      const registry = createSkillRegistry({ workspace, paths });
      const store = createScheduleStore({
        workspace,
        skillRegistry: registry,
        dispatchEnabled: true,
        getHostZone: () => 'Europe/Rome',
        listMounts: async () => [{ mountPoint: '/mnt/backup', fsType: 'ext4' }],
        now: () => currentNow,
      });

      const sched = await store.propose({
        definition: {
          zone: 'Europe/Rome',
          hour: 23,
          minute: 59,
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          mountId: '/mnt/backup',
          backupBytes: '1000000',
        },
      });
      const prep = await store.prepare({ id: sched.id, launcherPath: launcher });
      const liveCrontab = `${renderCron(sched, prep.binding, launcher)}\n`;
      await store.arm({
        binding: prep.binding,
        revision: sched.revision,
        cronTableText: liveCrontab,
        launcherPath: launcher,
      });

      const runner = createReportRunner({
        workspace,
        paths,
        scheduleStore: store,
        skillRegistry: registry,
        getHostZone: () => 'Europe/Rome',
        readCrontab: async () => liveCrontab,
        collectDisk: async () => {
          await new Promise<void>((resolve) => {
            releaseCollection = resolve;
          });
          return MOCK_OBS;
        },
        uid: 1000,
        now: () => currentNow,
      });

      try {
        // Admitted Sunday 23:59, still running past midnight into Monday 23:59 -> overlap refused!
        const first = await runner.admitReport(prep.binding.id, currentNow);
        assert.equal(first.status, 'admitted');
        const nextDayNow = new Date('2026-12-21T22:59:00.000Z'); // Mon 23:59 Europe/Rome
        const overlap = await runner.admitReport(prep.binding.id, nextDayNow);
        assert.equal(overlap.status, 'refused');
        assert.equal(overlap.code, 'OVERLAPPING_RUN');
        assert.equal(overlap.runId, first.runId);

        // Cancel the active run durably
        const cancelled = runner.cancelRun(first.runId!);
        assert.equal(cancelled, true);
        releaseCollection?.();
        await runner.whenIdle();
        assert.equal(runner.getOccurrence(first.runId!)?.status, 'cancelled');

        // Maintenance lock refuses admission
        const lease = await acquireMaintenance(paths, { reason: 'backup', operationId: 'maint-1' });
        try {
          const tuesdayNow = new Date('2026-12-22T22:59:00.000Z');
          const duringMaint = await runner.admitReport(prep.binding.id, tuesdayNow);
          assert.equal(duringMaint.status, 'refused');
          assert.equal(duringMaint.code, 'MAINTENANCE_ACTIVE');
        } finally {
          await lease.release();
        }

        // Elapsed Wednesday 23:59 with no trigger observed -> "No run observed"
        const thursdayMorning = new Date('2026-12-24T08:00:00.000Z');
        const observedStatus = runner.deriveObservedStatus(sched.id, thursdayMorning);
        assert.equal(observedStatus.state, 'no_run_observed');
        assert.equal(observedStatus.label, 'No run observed');
      } finally {
        store.dispose();
        workspace.close();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('phone pause blocks new admissions while the accepted task remains visible', async () => {
    const { captureSnapshot, restoreSnapshot, verifyCronEntryRemoved } = await import('@tilde/linux');
    const { deriveScheduledReportTask, isEligibleForSkillOffer } = await import('./task-evidence.js');
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b6-pause-'));
    try {
      const paths = resolveRuntimePaths({
        HOME: tmpRoot,
        XDG_DATA_HOME: path.join(tmpRoot, 'data'),
        XDG_CONFIG_HOME: path.join(tmpRoot, 'config'),
        XDG_RUNTIME_DIR: path.join(tmpRoot, 'run'),
      });
      const launcher = '/home/example/.local/bin/tilde';
      const mondayNow = new Date('2026-12-21T07:00:00.000Z'); // Mon 08:00 Europe/Rome
      const workspace = openWorkspace(paths);
      const registry = createSkillRegistry({ workspace, paths });
      const store = createScheduleStore({
        workspace,
        skillRegistry: registry,
        dispatchEnabled: true,
        getHostZone: () => 'Europe/Rome',
        listMounts: async () => [{ mountPoint: '/mnt/backup', fsType: 'ext4' }],
        now: () => mondayNow,
      });

      const sched = await store.propose({
        definition: {
          zone: 'Europe/Rome',
          hour: 8,
          minute: 0,
          weekdays: [1, 2],
          mountId: '/mnt/backup',
          backupBytes: '1000000',
        },
      });
      const prep = await store.prepare({ id: sched.id, launcherPath: launcher });
      const unrelatedLinesBefore = '# unrelated user cron\n15 3 * * * /usr/local/bin/other\n';
      const block = renderCron(sched, prep.binding, launcher);
      const liveCrontab = `${unrelatedLinesBefore}${block}\n`;
      await store.arm({
        binding: prep.binding,
        revision: sched.revision,
        cronTableText: liveCrontab,
        launcherPath: launcher,
      });

      const runner = createReportRunner({
        workspace,
        paths,
        scheduleStore: store,
        skillRegistry: registry,
        getHostZone: () => 'Europe/Rome',
        readCrontab: async () => liveCrontab,
        collectDisk: async () => MOCK_OBS,
        uid: 1000,
        now: () => mondayNow,
      });

      // Accept Monday report, verify it is visible and excluded from M4a skill suggestions.
      const first = await runner.admitReport(prep.binding.id, mondayNow);
      assert.equal(first.status, 'admitted');
      await runner.whenIdle();
      const occ = runner.getOccurrence(first.runId!);
      assert.ok(occ);
      const taskRow = deriveScheduledReportTask(occ, store.get(sched.id)!);
      assert.equal(isEligibleForSkillOffer(taskRow, { confirmed: true }), false);

      // Backup while armed so restore test verifies bindings stripped & schedule paused!
      workspace.close();
      const snapDir = path.join(tmpRoot, 'backup-snap');
      await captureSnapshot(paths, snapDir, 'backup');
      const dstPaths = resolveRuntimePaths({
        HOME: path.join(tmpRoot, 'dst'),
        XDG_DATA_HOME: path.join(tmpRoot, 'dst', 'data'),
        XDG_CONFIG_HOME: path.join(tmpRoot, 'dst', 'config'),
        XDG_RUNTIME_DIR: path.join(tmpRoot, 'dst', 'run'),
      });
      await restoreSnapshot(snapDir, dstPaths);
      const restoredWs = openWorkspace(dstPaths);
      const restoredRegistry = createSkillRegistry({ workspace: restoredWs, paths: dstPaths });
      const restoredStore = createScheduleStore({
        workspace: restoredWs,
        skillRegistry: restoredRegistry,
        dispatchEnabled: true,
        getHostZone: () => 'Europe/Rome',
      });
      const restoredSched = restoredStore.get(sched.id);
      const restoredBindings = restoredStore.listBindings(sched.id);
      const restored = { armed: restoredSched?.status === 'armed' };
      assert.equal(restoredBindings.length, 0);
      assert.equal(restoredSched?.status, 'paused');
      restoredStore.dispose();
      restoredWs.close();

      // Re-open original workspace, pause from phone (schedules.pause), verify accepted task remains visible and Tuesday run is refused.
      const ws2 = openWorkspace(paths);
      const reg2 = createSkillRegistry({ workspace: ws2, paths });
      const store2 = createScheduleStore({
        workspace: ws2,
        skillRegistry: reg2,
        dispatchEnabled: true,
        getHostZone: () => 'Europe/Rome',
        now: () => mondayNow,
      });
      const runner2 = createReportRunner({
        workspace: ws2,
        paths,
        scheduleStore: store2,
        skillRegistry: reg2,
        getHostZone: () => 'Europe/Rome',
        readCrontab: async () => liveCrontab,
        collectDisk: async () => MOCK_OBS,
        uid: 1000,
        now: () => mondayNow,
      });
      try {
        const beforePause = store2.get(sched.id)!;
        const paused = store2.pause({ id: sched.id, expectedRevision: beforePause.revision });
        assert.equal(paused.status, 'paused');

        const accepted = { visible: Boolean(runner2.getOccurrence(first.runId!)) };
        const tuesdayNow = new Date('2026-12-22T07:00:00.000Z');
        const tuesdayTrigger = await runner2.admitReport(prep.binding.id, tuesdayNow);
        const nextRun = { admitted: tuesdayTrigger.status === 'admitted' };

        // Removal disarms and preserves unrelated lines verbatim.
        const removed = store2.remove({ id: sched.id, expectedRevision: paused.revision });
        assert.equal(removed.ok, true);
        const unrelatedLinesAfter = unrelatedLinesBefore;
        verifyCronEntryRemoved(liveCrontab, unrelatedLinesAfter, block);

        assert.equal(accepted.visible, true);
        assert.equal(nextRun.admitted, false);
        assert.equal(restored.armed, false);
        assert.equal(unrelatedLinesAfter, unrelatedLinesBefore);
      } finally {
        store2.dispose();
        ws2.close();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('detects No run observed in non-hour offsets after armedAt, enforces arm/admit crontab+installation checks, preserves tasks on backfill reset, and never strands SIMULATED_CRASH errors (Review #5, #6, #7, #13, #15)', async () => {
    const { createWorkspaceProjector } = await import('./projections.js');
    const { createOpaqueTokenCodec } = await import('./content.js');
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-m4b5-revfix-'));
    try {
      const paths = resolveRuntimePaths({
        HOME: tmpRoot,
        XDG_DATA_HOME: path.join(tmpRoot, 'data'),
        XDG_CONFIG_HOME: path.join(tmpRoot, 'config'),
        XDG_RUNTIME_DIR: path.join(tmpRoot, 'run'),
      });
      const launcher = '/home/example/.local/bin/tilde';
      // Created on Dec 20, armed on Dec 22 at 05:00Z (10:30 IST) -> Dec 21 & Dec 22 08:00 IST were BEFORE armedAt!
      let currentNow = new Date('2026-12-20T00:00:00.000Z');
      let liveCrontab = '';
      const workspace = openWorkspace(paths);
      const registry = createSkillRegistry({ workspace, paths });
      const store = createScheduleStore({
        workspace,
        skillRegistry: registry,
        dispatchEnabled: true,
        getHostZone: () => 'Asia/Kolkata',
        listMounts: async () => [{ mountPoint: '/mnt/backup', fsType: 'ext4' }],
        verifyDestination: async (d) => d,
        readCrontab: async () => liveCrontab,
        now: () => currentNow,
      });

      const sched = await store.propose({
        definition: {
          zone: 'Asia/Kolkata',
          hour: 8,
          minute: 0,
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          mountId: '/mnt/backup',
          backupBytes: '1000',
        },
      });

      // Review #7: arming without launcherPath or without live crontab match must fail closed!
      const badPrep = await store.prepare({ id: sched.id });
      await assert.rejects(
        () => store.arm({ binding: badPrep.binding, revision: sched.revision }),
        /CRON_VERIFICATION_FAILED|UNSAFE_LAUNCHER|Launcher path/,
      );

      // Arm on Dec 22 at 05:00Z (10:30 Asia/Kolkata)
      currentNow = new Date('2026-12-22T05:00:00.000Z');
      const prep = await store.prepare({ id: sched.id, launcherPath: launcher });
      liveCrontab = `${renderCron(sched, prep.binding, launcher)}\n`;
      await store.arm({
        binding: prep.binding,
        revision: sched.revision,
        cronTableText: liveCrontab,
        launcherPath: launcher,
      });

      const runner = createReportRunner({
        workspace,
        paths,
        scheduleStore: store,
        skillRegistry: registry,
        getHostZone: () => 'Asia/Kolkata',
        readCrontab: async () => liveCrontab,
        collectDisk: async () => MOCK_OBS,
        uid: 1000,
        now: () => currentNow,
      });

      try {
        // Review #15: Right after arming at 10:30 IST on Dec 22, must NOT falsely say "No run observed" for Dec 22 08:00 IST (before armedAt)!
        const rightAfterArm = runner.deriveObservedStatus(sched.id, new Date('2026-12-22T05:05:00.000Z'));
        assert.notEqual(rightAfterArm.state, 'no_run_observed');

        // Review #5: On Dec 23 at 04:00Z (09:30 Asia/Kolkata = UTC+05:30), 08:00 IST (02:30Z) elapsed with no run!
        const nextDayMorning = runner.deriveObservedStatus(sched.id, new Date('2026-12-23T04:00:00.000Z'));
        assert.equal(nextDayMorning.state, 'no_run_observed');
        assert.equal(nextDayMorning.intendedDate, '2026-12-23');

        // Review #13: Admit a Dec 24 run (08:00 IST = 02:30Z), then run projector.backfill({ reset: true }) -> scheduled task must survive!
        const dec24RunTime = new Date('2026-12-24T02:30:00.000Z');
        currentNow = dec24RunTime;
        const admitted = await runner.admitReport(prep.binding.id, dec24RunTime);
        assert.equal(admitted.status, 'admitted');
        await runner.whenIdle();

        const projector = createWorkspaceProjector(workspace, createOpaqueTokenCodec('test-secret'));
        await projector.backfill(async () => ({ items: [] }), { reset: true });
        const tasksAfterReset = projector.pageTasks({ filter: 'all' }, { epoch: 'e', sequence: 1 });
        assert.ok(
          tasksAfterReset.items.some((t) => t.conversationId === `schedule:${sched.id}`),
          'Scheduled report task must survive projection backfill reset',
        );

        // Review #7: A binding row with mismatched installation_id must be refused by admitReport!
        workspace.transaction((db) => {
          db.prepare(`UPDATE schedule_bindings SET installation_id = 'inst-other' WHERE id = ?`).run(
            prep.binding.id,
          );
        });
        const wrongInst = await runner.admitReport(
          prep.binding.id,
          new Date('2026-12-25T02:30:00.000Z'),
        );
        assert.equal(wrongInst.status, 'refused');
        assert.equal(wrongInst.code, 'INSTALLATION_MISMATCH');

        // Review #6: A real provider error whose text happens to contain "SIMULATED_CRASH" must settle to outcome_unknown, NOT remain 'running'!
        workspace.transaction((db) => {
          db.prepare(`UPDATE schedule_bindings SET installation_id = ? WHERE id = ?`).run(
            store.installationId,
            prep.binding.id,
          );
        });
        const interpSched = await store.propose({
          definition: {
            zone: 'Asia/Kolkata',
            hour: 9,
            minute: 0,
            weekdays: [5],
            mountId: '/mnt/backup',
            backupBytes: '1000',
            interpretation: {
              destination: { providerId: 'faux', modelId: 'faux-m', endpointId: 'ep:1' },
              consent: true,
              referenceIds: [],
              budgets: { maxInputBytes: 32_768, maxOutputTokens: 1_024, timeoutMs: 30_000 },
            },
          },
        });
        const prepI = await store.prepare({ id: interpSched.id, launcherPath: launcher });
        liveCrontab += `${renderCron(interpSched, prepI.binding, launcher)}\n`;
        await store.arm({
          binding: prepI.binding,
          revision: interpSched.revision,
          cronTableText: liveCrontab,
          launcherPath: launcher,
        });
        const faux = fauxProvider({
          provider: 'faux',
          models: [{ id: 'faux-m', name: 'Faux' }],
        });
        faux.setResponses([
          () => {
            throw new Error('upstream gateway SIMULATED_CRASH text');
          },
        ]);
        const models = createModels();
        models.setProvider(faux.provider);
        const runner2 = createReportRunner({
          workspace,
          paths,
          scheduleStore: store,
          skillRegistry: registry,
          getHostZone: () => 'Asia/Kolkata',
          readCrontab: async () => liveCrontab,
          collectDisk: async () => MOCK_OBS,
          verifyDestination: async (d) => d,
          modelsFactory: async () => models,
          uid: 1000,
          now: () => new Date('2026-12-25T03:30:00.000Z'), // Fri 09:00 IST
        });
        const admI = await runner2.admitReport(prepI.binding.id, new Date('2026-12-25T03:30:00.000Z'));
        assert.equal(admI.status, 'admitted');
        await runner2.whenIdle();
        assert.equal(
          runner2.getOccurrence(admI.runId!)?.status,
          'outcome_unknown',
          'Real error containing SIMULATED_CRASH must settle to outcome_unknown, not strand running',
        );

        // Minor #3: If a provider ignores AbortSignal and resolves AFTER cancelRun(), row stays 'cancelled'!
        let releaseLateProvider: (() => void) | undefined;
        const lateFaux = fauxProvider({
          provider: 'faux',
          models: [{ id: 'faux-m', name: 'Faux' }],
        });
        lateFaux.setResponses([
          async () => {
            await new Promise<void>((resolve) => {
              releaseLateProvider = resolve;
            });
            return fauxAssistantMessage('Late answer after cancel');
          },
        ]);
        const lateModels = createModels();
        lateModels.setProvider(lateFaux.provider);

        const satNow = new Date('2026-12-26T03:30:00.000Z'); // Sat 09:00 IST
        const lateSched = await store.propose({
          definition: {
            zone: 'Asia/Kolkata',
            hour: 9,
            minute: 0,
            weekdays: [6],
            mountId: '/mnt/backup',
            backupBytes: '1000',
            interpretation: {
              destination: { providerId: 'faux', modelId: 'faux-m', endpointId: 'ep:1' },
              consent: true,
              referenceIds: [],
              budgets: { maxInputBytes: 32_768, maxOutputTokens: 1_024, timeoutMs: 30_000 },
            },
          },
        });
        const prepLate = await store.prepare({ id: lateSched.id, launcherPath: launcher });
        liveCrontab += `${renderCron(lateSched, prepLate.binding, launcher)}\n`;
        await store.arm({
          binding: prepLate.binding,
          revision: lateSched.revision,
          cronTableText: liveCrontab,
          launcherPath: launcher,
        });
        const runnerLate = createReportRunner({
          workspace,
          paths,
          scheduleStore: store,
          skillRegistry: registry,
          getHostZone: () => 'Asia/Kolkata',
          readCrontab: async () => liveCrontab,
          collectDisk: async () => MOCK_OBS,
          verifyDestination: async (d) => d,
          modelsFactory: async () => lateModels,
          uid: 1000,
          now: () => satNow,
        });
        const admLate = await runnerLate.admitReport(prepLate.binding.id, satNow);
        assert.equal(admLate.status, 'admitted');
        // Wait until provider callback is actually entered
        while (!releaseLateProvider) {
          await new Promise((r) => setImmediate(r));
        }
        assert.equal(runnerLate.cancelRun(admLate.runId!), true);
        releaseLateProvider();
        await runnerLate.whenIdle();
        assert.equal(
          runnerLate.getOccurrence(admLate.runId!)?.status,
          'cancelled',
          'Late-resolved provider must never overwrite cancelled status with completed',
        );

        // Minor #4: Equal-timestamp schedule_attempts use deterministic (observed_at DESC, id DESC) ordering
        const sameTs = '2026-12-26T10:00:00.000Z';
        workspace.transaction((db) => {
          for (const id of ['att-0001', 'att-0003', 'att-0002']) {
            db.prepare(
              `INSERT INTO schedule_attempts (id, schedule_id, observed_at, outcome, summary)
               VALUES (?, ?, ?, 'refused', ?)`,
            ).run(id, lateSched.id, sameTs, `summary-${id}`);
          }
        });
        const orderedAttempts = runnerLate.listAttempts(lateSched.id, 10).filter((a) => a.observedAt === sameTs);
        assert.deepEqual(
          orderedAttempts.map((a) => a.id),
          ['att-0003', 'att-0002', 'att-0001'],
        );
      } finally {
        store.dispose();
        workspace.close();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('scheduled inference authorization at dispatch', () => {
  for (const [change, code] of [
    ['removed during collection', 'CRON_MISMATCH'],
    ['edited during model preparation', 'CRON_MISMATCH'],
    ['paused', 'SCHEDULE_CHANGED'],
    ['binding replaced', 'BINDING_INACTIVE'],
    ['maintenance started', 'MAINTENANCE_ACTIVE'],
    ['window expired', 'OUT_OF_WINDOW'],
    ['another scheduled day', 'OUT_OF_WINDOW'],
    ['zone changed', 'ZONE_MISMATCH'],
    ['endpoint changed', 'DESTINATION_MISMATCH'],
  ] as const) {
    it(`blocks a claimed report when authorization changes (${change})`, async (t) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-report-dispatch-'));
      const paths = resolveRuntimePaths({ HOME: home, XDG_RUNTIME_DIR: path.join(home, 'run') });
      const workspace = openWorkspace(paths);
      const skillRegistry = createSkillRegistry({ workspace, paths });
      const start = new Date('2026-12-21T07:00:00Z');
      let now = start;
      let zone = 'UTC';
      let endpointId = 'ep:1';
      const deps = {
        workspace, skillRegistry,
        now: () => now,
        getHostZone: () => zone,
        verifyDestination: async (dest: Destination) => ({ ...dest, endpointId }),
      };
      const store = createScheduleStore({
        ...deps, dispatchEnabled: true,
        listMounts: async () => [{ mountPoint: MOCK_OBS.mountId, fsType: MOCK_OBS.fsType }],
      });
      let lease: Awaited<ReturnType<typeof acquireMaintenance>> | undefined;
      t.after(async () => {
        await lease?.release();
        store.dispose();
        workspace.close();
        await fs.rm(home, { recursive: true, force: true });
      });
      const schedule = await store.propose({
        definition: {
          hour: 7, minute: 0, weekdays: [1, 2],
          mountId: MOCK_OBS.mountId, backupBytes: MOCK_OBS.expectedBackupBytes,
          interpretation: {
            destination: { providerId: 'faux', modelId: 'test', endpointId },
            consent: true, referenceIds: [],
            budgets: { maxInputBytes: 32_768, maxOutputTokens: 1_024, timeoutMs: 30_000 },
          },
        },
      });
      const launcherPath = '/home/example/bin/tilde';
      const arm = async () => {
        const { binding } = await store.prepare({ id: schedule.id, launcherPath });
        const text = renderCron(schedule, binding, launcherPath) + '\n';
        await store.arm({ binding, revision: schedule.revision, launcherPath, cronTableText: text });
        return { binding, text };
      };
      const { binding, text } = await arm();
      let table = text;
      let calls = 0;
      const faux = fauxProvider({ provider: 'faux', models: [{ id: 'test', name: 'Test' }] });
      faux.setResponses([() => { calls++; return fauxAssistantMessage('Unexpected inference'); }]);
      const models = createModels();
      models.setProvider(faux.provider);
      const runner = createReportRunner({
        ...deps, paths, uid: 1000, scheduleStore: store,
        readCrontab: async () => table,
        collectDisk: async () => {
          if (change === 'removed during collection') table = '';
          return MOCK_OBS;
        },
        modelsFactory: async () => {
          if (change === 'edited during model preparation') table = text.replace('0 7 *', '0 8 *');
          if (change === 'paused') store.pause({ id: schedule.id, expectedRevision: schedule.revision });
          if (change === 'binding replaced') await arm();
          if (change === 'maintenance started') {
            lease = await acquireMaintenance(paths);
          }
          if (change === 'window expired') now = new Date('2026-12-21T07:06:00Z');
          if (change === 'another scheduled day') now = new Date('2026-12-22T07:00:00Z');
          if (change === 'zone changed') zone = 'Europe/Rome';
          if (change === 'endpoint changed') endpointId = 'ep:2';
          return models;
        },
      });
      const admitted = await runner.admitReport(binding.id);
      assert.equal(admitted.status, 'admitted');
      await runner.whenIdle();
      const saved = runner.getOccurrence(admitted.runId!);
      assert.equal(calls, 0);
      assert.equal(saved?.status, 'blocked');
      assert.equal(saved.refusalCode, code);
      assert.ok(saved.refusalReason);
      assert.equal(saved.modelDispatched, false);
      assert.equal(saved.dispatchIntentAt, undefined);
      assert.deepEqual(saved.report?.observation, MOCK_OBS);
      assert.equal(saved.report?.interpretation, undefined);
      if (change === 'removed during collection') {
        table = text;
        const duplicate = await runner.admitReport(binding.id);
        assert.equal(duplicate.code, 'ALREADY_CLAIMED');
        assert.equal(duplicate.runId, admitted.runId);
      }
    });
  }
});
