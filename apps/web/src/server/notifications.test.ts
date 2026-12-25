import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { TildeEvent } from '@tilde/protocol';
import { createDesktopNotifier } from './notifications.js';

interface SpawnCall {
  command: string;
  args: readonly string[];
}

function makeFakeSpawn(options?: { errorCode?: string; throwOnSpawn?: Error }) {
  const calls: SpawnCall[] = [];
  let unrefCount = 0;

  const spawnFn = (command: string, args: readonly string[]) => {
    calls.push({ command, args });
    if (options?.throwOnSpawn) {
      throw options.throwOnSpawn;
    }
    const emitter = new EventEmitter();
    const child = {
      on: emitter.on.bind(emitter),
      unref: () => {
        unrefCount += 1;
      },
    };
    if (options?.errorCode) {
      const err = Object.assign(new Error(`spawn ${command} ${options.errorCode}`), {
        code: options.errorCode,
      });
      queueMicrotask(() => emitter.emit('error', err));
    }
    return child;
  };

  return {
    spawnFn,
    calls,
    getUnrefCount: () => unrefCount,
  };
}

function planPendingEvent(planId: string, summary = 'Install nginx'): TildeEvent {
  return {
    type: 'plan_pending',
    conversationId: 'conv-1',
    timestamp: '2026-12-19T00:00:00.000Z',
    plan: {
      planId,
      conversationId: 'conv-1',
      summary,
      requiresRoot: true,
      steps: [{ kind: 'shell', command: 'apt install -y nginx' }],
      status: 'pending',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    },
  };
}

describe('createDesktopNotifier', () => {
  it('sends notify-send for plan_pending, run_completed, and run_failed when visibleClientCount is 0 on desktop session', () => {
    const fake = makeFakeSpawn();
    const notifier = createDesktopNotifier({
      env: { DISPLAY: ':0' },
      spawnFn: fake.spawnFn,
    });

    notifier.handleEvent(planPendingEvent('plan-1', '--urgent install nginx'));
    // Duplicate plan_pending must be deduped.
    notifier.handleEvent(planPendingEvent('plan-1', '--urgent install nginx'));

    notifier.handleEvent({
      type: 'run_completed',
      conversationId: 'conv-1',
      submissionId: 'sub-1',
      timestamp: '2026-12-19T00:01:00.000Z',
      message: {
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        content: 'Done configuring service.',
        createdAt: '2026-12-19T00:01:00.000Z',
      },
    });

    notifier.handleEvent({
      type: 'run_failed',
      conversationId: 'conv-1',
      submissionId: 'sub-2',
      error: 'Permission denied',
      timestamp: '2026-12-19T00:02:00.000Z',
    });

    // Non-notifiable events are ignored.
    notifier.handleEvent({
      type: 'text_delta',
      conversationId: 'conv-1',
      delta: 'hello',
      timestamp: '2026-12-19T00:02:01.000Z',
    });

    assert.equal(fake.calls.length, 3);
    assert.equal(fake.getUnrefCount(), 3);
    for (const call of fake.calls) {
      assert.equal(call.command, 'notify-send');
      assert.ok(call.args.includes('--'));
    }
    // Generic privacy-safe notices by default: never leak prompt/command/model output onto lock screens
    assert.equal(fake.calls[0]!.args.some((arg) => arg.includes('install nginx')), false);
    assert.equal(fake.calls[1]!.args.some((arg) => arg.includes('Done configuring service.')), false);
    assert.equal(fake.calls[2]!.args.some((arg) => arg.includes('Permission denied')), false);
    assert.ok(fake.calls[0]!.args.some((arg) => /review|approval/i.test(arg)));
    assert.ok(fake.calls[1]!.args.some((arg) => /finished|completed/i.test(arg)));
    assert.ok(fake.calls[2]!.args.some((arg) => /failed|attention/i.test(arg)));

    notifier.close();
    notifier.handleEvent(planPendingEvent('plan-after-close'));
    assert.equal(fake.calls.length, 3);
  });

  it('skips notifications when visibleClientCount > 0, SSH_CONNECTION is set, DISPLAY/WAYLAND_DISPLAY are absent, or notify-send is missing', async () => {
    // visibleClientCount > 0
    const visibleFake = makeFakeSpawn();
    const visibleNotifier = createDesktopNotifier({
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      spawnFn: visibleFake.spawnFn,
    });
    visibleNotifier.setVisibleClientCount(1);
    visibleNotifier.handleEvent(planPendingEvent('plan-v1'));
    assert.equal(visibleFake.calls.length, 0);
    visibleNotifier.setVisibleClientCount(0);
    visibleNotifier.handleEvent(planPendingEvent('plan-v2'));
    assert.equal(visibleFake.calls.length, 1);

    // SSH_CONNECTION set
    const sshFake = makeFakeSpawn();
    const sshNotifier = createDesktopNotifier({
      env: { DISPLAY: ':0', SSH_CONNECTION: '10.0.0.1 2222 10.0.0.2 22' },
      spawnFn: sshFake.spawnFn,
    });
    sshNotifier.handleEvent(planPendingEvent('plan-ssh'));
    assert.equal(sshFake.calls.length, 0);

    // Neither DISPLAY nor WAYLAND_DISPLAY set
    const headlessFake = makeFakeSpawn();
    const headlessNotifier = createDesktopNotifier({
      env: {},
      spawnFn: headlessFake.spawnFn,
    });
    headlessNotifier.handleEvent(planPendingEvent('plan-headless'));
    assert.equal(headlessFake.calls.length, 0);

    // Disabled explicitly
    const disabledFake = makeFakeSpawn();
    const disabledNotifier = createDesktopNotifier({
      env: { DISPLAY: ':0' },
      enabled: false,
      spawnFn: disabledFake.spawnFn,
    });
    disabledNotifier.handleEvent(planPendingEvent('plan-disabled'));
    assert.equal(disabledFake.calls.length, 0);

    // notify-send missing (ENOENT error event latches off subsequent spawns)
    const missingFake = makeFakeSpawn({ errorCode: 'ENOENT' });
    const missingNotifier = createDesktopNotifier({
      env: { DISPLAY: ':0' },
      spawnFn: missingFake.spawnFn,
    });
    missingNotifier.handleEvent(planPendingEvent('plan-m1'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    missingNotifier.handleEvent(planPendingEvent('plan-m2'));
    assert.equal(missingFake.calls.length, 1);
  });
});
