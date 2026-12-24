import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Models,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  section,
  ToolResultEntry,
  UsageDoc,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Page,
  type Storage,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Type } from 'typebox';

const tempDirs: string[] = [];

async function makeTempDbPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-durable-contracts-'));
  tempDirs.push(dir);
  return path.join(dir, 'state.sqlite');
}

function buildModels(
  providerId: string,
  responder: (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>,
): Models {
  const faux = fauxProvider({
    provider: providerId,
    models: [{ id: `${providerId}-model`, name: `${providerId} Model` }],
  });
  const next = async (ctx: TranscriptContext): Promise<AssistantMessage> => {
    faux.appendResponses([next]);
    return await responder(ctx);
  };
  faux.setResponses([next]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Pi Durable 1.10.0 upstream contracts', () => {
  it('reopens a bounded range and the original request', async () => {
    const dbPath = await makeTempDbPath();
    const renderedConversationIds: ConversationId[] = [];
    const beforeRequestConversationIds: ConversationId[] = [];

    const echoTool = defineTool({
      name: 'contract_echo',
      description: 'Echoes input for split tool pair testing',
      parameters: Type.Object({ value: Type.String() }),
      replay: 'safe',
      async execute(args) {
        return { output: [{ type: 'text', text: `echo:${args.value}` }] };
      },
    });

    const contractExt = defineExtension({
      name: 'contract-ext',
      tools: [echoTool],
      sections: [
        section('contract_ctx', (input) => {
          renderedConversationIds.push(input.conversationId);
          return `conv=${input.conversationId}`;
        }),
      ],
      hooks: [
        hook(GenerationTask, {
          beforeRequest(req, api) {
            beforeRequestConversationIds.push(api.conversationId);
            return { messages: req.messages };
          },
        }),
      ],
    });

    const registry = createRegistry();
    registry.install(contractExt);

    let toolIssued = false;
    const models = buildModels('contract', (ctx) => {
      const hasToolResult = ctx.messages.some((m) => m.role === 'toolResult');
      const lastMsg = ctx.messages[ctx.messages.length - 1];
      const lastText =
        lastMsg?.role === 'user' && typeof lastMsg.content === 'string'
          ? lastMsg.content
          : '';
      if (!hasToolResult && lastText.includes('use-tool') && !toolIssued) {
        toolIssued = true;
        return fauxAssistantMessage([fauxToolCall('contract_echo', { value: 'hello' })], {
          stopReason: 'toolUse',
        });
      }
      return fauxAssistantMessage(`reply:${lastText || 'after-tool'}`);
    });

    const storage1 = await openNodeSqliteStorage(dbPath);
    const harness1 = await Harness.open(
      storage1,
      { models, registry },
      BACKGROUND_CONTEXT,
    );

    let a: ConversationId;
    let b: ConversationId;
    let firstId: EntryId;
    let lastId: EntryId;
    let submitted: { id: number };
    const requestId = 'req-durable-contract-1';

    try {
      const convA = await harness1.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: { model: { provider: 'contract', modelId: 'contract-model' } },
        },
        BACKGROUND_CONTEXT,
      );
      const convB = await harness1.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: { model: { provider: 'contract', modelId: 'contract-model' } },
        },
        BACKGROUND_CONTEXT,
      );
      a = convA.id;
      b = convB.id;

      // Submit concurrently on conversations A (with tool call) and B to prove PromptInput.conversationId isolation.
      const [subA, subB] = await Promise.all([
        convA.submit({ type: 'input', content: 'use-tool turn 1', requestId }, BACKGROUND_CONTEXT),
        convB.submit({ type: 'input', content: 'simple turn B', requestId: 'req-b-1' }, BACKGROUND_CONTEXT),
      ]);
      submitted = subA;

      const [settledA, settledB] = await Promise.all([
        subA.wait(BACKGROUND_CONTEXT),
        subB.wait(BACKGROUND_CONTEXT),
      ]);
      assert.equal(settledA.status, 'done');
      assert.equal(settledB.status, 'done');

      // Add a second turn on convA so we can scan an interior inclusive range [firstId, lastId].
      const subA2 = await convA.submit(
        { type: 'input', content: 'turn 2', requestId: 'req-a-2' },
        BACKGROUND_CONTEXT,
      );
      await subA2.wait(BACKGROUND_CONTEXT);

      // Verify full history entries on convA and split tool pair across page size 1.
      const allEntries: EntryRecord[] = [];
      let cursor = undefined;
      while (true) {
        const page = await convA.entries({ order: 'ascending' }, 1, cursor, BACKGROUND_CONTEXT);
        allEntries.push(...page.items);
        if (!page.next) break;
        cursor = page.next;
      }
      assert.ok(allEntries.length >= 5, `Expected at least 5 entries, got ${allEntries.length}`);

      const assistantToolEntry = allEntries.find(
        (e) =>
          e.kind === AssistantEntry.kind &&
          Array.isArray(e.model) &&
          e.model.some(
            (m) =>
              m.role === 'assistant' &&
              Array.isArray(m.content) &&
              m.content.some((block: { type: string }) => block.type === 'toolCall'),
          ),
      );
      const toolResultEntry = allEntries.find((e) => e.kind === ToolResultEntry.kind);
      assert.ok(assistantToolEntry, 'Expected assistant entry with toolCall');
      assert.ok(toolResultEntry, 'Expected matching toolResult entry');

      // Pick inclusive range spanning exactly [assistantToolEntry.id, toolResultEntry.id].
      firstId = assistantToolEntry.id;
      lastId = toolResultEntry.id;

      // Verify UsageDoc records model token usage.
      const usageA = await harness1.snapshot(UsageDoc, convA.id, BACKGROUND_CONTEXT);
      assert.ok(usageA, 'Expected UsageDoc snapshot');
      assert.ok(Object.keys(usageA.models).length >= 1, 'Expected at least one model usage bucket');
    } finally {
      await harness1.close(BACKGROUND_CONTEXT);
    }

    // Reopen SQLite storage cleanly to prove bounded scan and submissionByRequest survive restart.
    const storage2: Storage = await openNodeSqliteStorage(dbPath);
    const harness2 = await Harness.open(
      storage2,
      { models, registry },
      BACKGROUND_CONTEXT,
    );

    try {
      const reopenedA = await harness2.conversation(a, BACKGROUND_CONTEXT);
      assert.ok(reopenedA, 'Expected reopened conversation A');

      const boundedPage = await reopenedA.entries(
        { minEntryId: firstId, maxEntryId: lastId, order: 'ascending' },
        10,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const rangeIds = boundedPage.items.map((e) => e.id);
      assert.deepEqual(rangeIds, [firstId, lastId]);

      const foundAfterRestart = await storage2.submissionByRequest(a, requestId, BACKGROUND_CONTEXT);
      assert.ok(foundAfterRestart, 'Expected submissionByRequest to locate original submission');
      assert.equal(foundAfterRestart.id, submitted.id);

      // Deduplicate unique rendered conversation IDs across concurrent runs.
      const uniqueRendered = Array.from(new Set(renderedConversationIds));
      assert.deepEqual(uniqueRendered.sort(), [a, b].sort());

      // Verify beforeRequest hook ran for both conversations.
      assert.ok(beforeRequestConversationIds.includes(a));
      assert.ok(beforeRequestConversationIds.includes(b));

      // Verify pre-request hook also runs after reopen on a new submission.
      const beforeCount = beforeRequestConversationIds.length;
      const subA3 = await reopenedA.submit(
        { type: 'input', content: 'after restart', requestId: 'req-a-3' },
        BACKGROUND_CONTEXT,
      );
      await subA3.wait(BACKGROUND_CONTEXT);
      assert.ok(beforeRequestConversationIds.length > beforeCount);

      // Document Pi Durable 1.10.0 removal capability: no destructive conversation/entry deletion API exists.
      assert.equal('deleteConversation' in storage2, false);
      assert.equal('deleteEntries' in storage2, false);
      assert.equal('deleteConversation' in harness2, false);
    } finally {
      await harness2.close(BACKGROUND_CONTEXT);
    }
  });

  it('matches split tool pairs across single-entry pages and invokes beforeRequest on recovery', async () => {
    const dbPath = await makeTempDbPath();
    let beforeRequestCalls = 0;

    const splitTool = defineTool({
      name: 'split_probe',
      description: 'Returns a deterministic probe value',
      parameters: Type.Object({ key: Type.String() }),
      replay: 'safe',
      async execute(args) {
        return { output: [{ type: 'text', text: `probe:${args.key}` }] };
      },
    });

    const ext = defineExtension({
      name: 'recovery-ext',
      tools: [splitTool],
      hooks: [
        hook(GenerationTask, {
          beforeRequest(req) {
            beforeRequestCalls += 1;
            return { messages: req.messages };
          },
        }),
      ],
    });

    const registry = createRegistry();
    registry.install(ext);

    let firstAttempt = true;
    const models = buildModels('recover', (ctx) => {
      const hasToolResult = ctx.messages.some((m) => m.role === 'toolResult');
      if (!hasToolResult && firstAttempt) {
        firstAttempt = false;
        return fauxAssistantMessage([fauxToolCall('split_probe', { key: 'boundary' })], {
          stopReason: 'toolUse',
        });
      }
      return fauxAssistantMessage('recovered-done');
    });

    const storage1 = await openNodeSqliteStorage(dbPath);
    const harness1 = await Harness.open(storage1, { models, registry }, BACKGROUND_CONTEXT);
    let convId: ConversationId;
    try {
      const conv = await harness1.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: { model: { provider: 'recover', modelId: 'recover-model' } },
        },
        BACKGROUND_CONTEXT,
      );
      convId = conv.id;
      const sub = await conv.submit(
        { type: 'input', content: 'run split probe', requestId: 'req-split-1' },
        BACKGROUND_CONTEXT,
      );
      await sub.wait(BACKGROUND_CONTEXT);
    } finally {
      await harness1.close(BACKGROUND_CONTEXT);
    }

    // Reopen and scan descending 1 entry at a time to verify split toolCall/toolResult join by callId.
    const storage2 = await openNodeSqliteStorage(dbPath);
    const harness2 = await Harness.open(storage2, { models, registry }, BACKGROUND_CONTEXT);
    try {
      const reopened = await harness2.conversation(convId, BACKGROUND_CONTEXT);
      assert.ok(reopened);

      const descending: EntryRecord[] = [];
      let cursor: Cursor | undefined;
      while (true) {
        const page: Page<EntryRecord, Cursor> = await reopened.entries(
          { order: 'descending' },
          1,
          cursor,
          BACKGROUND_CONTEXT,
        );
        assert.ok(page.items.length <= 1);
        descending.push(...page.items);
        if (!page.next) break;
        cursor = page.next;
      }

      const callIds = new Set<string>();
      const resultCallIds = new Set<string>();
      for (const entry of descending) {
        if (entry.kind === AssistantEntry.kind && Array.isArray(entry.model)) {
          for (const msg of entry.model) {
            if (msg.role === 'assistant' && Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (block.type === 'toolCall') {
                  callIds.add(block.id);
                }
              }
            }
          }
        }
        if (entry.kind === ToolResultEntry.kind && Array.isArray(entry.model)) {
          for (const msg of entry.model) {
            if (msg.role === 'toolResult') {
              resultCallIds.add(msg.toolCallId);
            }
          }
        }
      }
      assert.equal(callIds.size, 1);
      assert.deepEqual([...resultCallIds], [...callIds]);
      // Initial request + post-tool request both passed through beforeRequest.
      assert.ok(beforeRequestCalls >= 2);
    } finally {
      await harness2.close(BACKGROUND_CONTEXT);
    }
  });
});
