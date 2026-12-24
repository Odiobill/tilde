import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_MAX_LINE_BYTES, MAX_PAGE_ENVELOPE_BYTES, type TildeEvent } from '@tilde/protocol';
import { createEventBroker } from './events.js';

describe('EventBroker live content bounding', () => {
  it('bounds oversized plan.steps fields and JSON-escaped text deltas well below transport limits', () => {
    const broker = createEventBroker({ epoch: 'epoch-bound-test' });
    const received: TildeEvent[] = [];
    broker.subscribe({
      conversationId: '2',
      onEvent: (ev) => received.push(ev),
    });

    // 1. Oversized 18 MiB write_file step inside plan_pending (exceeds 16 MiB line limit if unbounded).
    const giantStepContent = 'A'.repeat(18 * 1024 * 1024);
    broker.publish({
      type: 'plan_pending',
      conversationId: '2',
      timestamp: '2026-12-20T00:00:00.000Z',
      plan: {
        planId: 'plan-giant-1',
        conversationId: '2',
        summary: 'Write giant file',
        requiresRoot: false,
        status: 'pending',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
        steps: [
          { kind: 'write_file', path: '/tmp/giant.txt', content: giantStepContent },
        ],
      },
    });

    // 2. JSON-escaped expansion: 16 KiB of quotes/newlines doubles in JSON representation.
    const quoteHeavy = '"\n'.repeat(12_000);
    broker.publish({
      type: 'text_delta',
      conversationId: '2',
      delta: quoteHeavy,
      timestamp: '2026-12-20T00:00:01.000Z',
    });

    assert.equal(received.length, 2);
    for (const ev of received) {
      const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
      assert.ok(
        bytes < MAX_PAGE_ENVELOPE_BYTES && bytes < DEFAULT_MAX_LINE_BYTES,
        `Live event ${ev.type} serialized to ${bytes} bytes`,
      );
    }
    const planEv = received[0]!;
    assert.equal(planEv.type, 'plan_pending');
    if (planEv.type === 'plan_pending') {
      const step = planEv.plan.steps[0];
      assert.ok(step && step.kind === 'write_file');
      assert.ok(step.content.length < 32 * 1024, `Expected bounded step content, got ${step.content.length}`);
    }
  });
});
