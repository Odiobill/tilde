import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Models,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { createMemoryStore, PlanStore } from '@tilde/linux';
import { resolveRuntimePaths, type MachineProfile } from '@tilde/protocol';
import { createAuthManager } from './auth.js';
import { createConfigStore } from './config.js';
import { createTildeEngine } from './engine.js';
import { ExportSnapshotInvalidatedError } from './export.js';

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'tilde-export-box',
  distro: { id: 'debian', name: 'Debian', version: '12', prettyName: 'Debian 12' },
  kernel: '6.12.0',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: false,
  packageManagers: ['apt'],
  session: { sessionType: 'headless', desktop: '' },
  shell: '/bin/sh',
  user: 'tester',
  homeDir: '/home/tester',
  cpuModel: 'Test CPU',
  cpuCores: 4,
  memoryGb: 8,
  collectedAt: '2026-12-20T00:00:00.000Z',
};

describe('M2.8 ordered transcript export', () => {
  const tempDirs: string[] = [];

  after(async () => {
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeHarness(
    responder: (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>,
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-export-test-'));
    tempDirs.push(dir);
    const paths = resolveRuntimePaths({
      HOME: path.join(dir, 'home'),
      XDG_DATA_HOME: path.join(dir, 'data'),
      XDG_CONFIG_HOME: path.join(dir, 'config'),
      XDG_RUNTIME_DIR: path.join(dir, 'runtime'),
    });
    const providerId = `faux-export-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const faux = fauxProvider({
      provider: providerId,
      models: [{ id: 'faux-1', name: 'Faux Export' }],
    });
    const next = async (ctx: TranscriptContext): Promise<AssistantMessage> => {
      faux.appendResponses([next]);
      return await responder(ctx);
    };
    faux.setResponses([next]);
    const models = createModels();
    models.setProvider(faux.provider);
    const config = createConfigStore(paths);
    await config.update({ defaultProvider: providerId, defaultModel: 'faux-1' });
    const auth = createAuthManager({ paths, config });
    const memory = createMemoryStore(paths.memoryPath);
    const planStore = new PlanStore(paths.runsDir);
    const engine = await createTildeEngine({
      paths,
      config,
      auth,
      memory,
      profile: SAMPLE_PROFILE,
      modelsFactory: async () => models,
    });
    await engine.start();
    return { dir, paths, config, faux, planStore, engine };
  }

  it('export joins into valid JSON and omits private drafts and raw output', async () => {
    const rawToolSentinel = `RAW_TOOL_OUTPUT_SENTINEL_${'X'.repeat(6000)}`;
    const draftSentinel = 'PRIVATE_UNSENT_DRAFT_SENTINEL_NEVER_EXPORT';
    let callNum = 0;

    const { paths, engine } = await makeHarness(() => {
      callNum += 1;
      if (callNum === 1) {
        return fauxAssistantMessage(
          fauxToolCall('shell_run', { command: `printf '%s' '${rawToolSentinel}'` }),
          { stopReason: 'toolUse' },
        );
      }
      if (callNum === 2) {
        return fauxAssistantMessage(
          'Here is a reply with "quotes", \\backslashes\\, ```triple backticks```, and emoji 🚀.',
        );
      }
      return fauxAssistantMessage('Second assistant answer');
    });

    try {
      const conv = await engine.createConversation({ title: 'Export "quoted" & <special> chat' });

      // Write private memory note — exports must never leak memory file contents.
      const memorySentinel = 'PRIVATE_MEMORY_NOTE_SENTINEL_NEVER_EXPORT';
      await fs.mkdir(path.dirname(paths.memoryPath), { recursive: true });
      await fs.writeFile(paths.memoryPath, `# Machine notes\n- ${memorySentinel}\n`, 'utf8');

      // Save a private draft on this conversation that must never appear in exports.
      const g0 = await engine.getDraft(conv.id);
      await engine.saveDraft({
        conversationId: conv.id,
        expectedRevision: g0.revision,
        text: draftSentinel,
        contextRevision: conv.contextRevision ?? 'ctx:1',
      });

      const waitDone = (convId: string) =>
        new Promise<void>((resolve, reject) => {
          const unsub = engine.subscribe((ev) => {
            if (ev.type === 'run_completed' && ev.conversationId === convId) {
              unsub();
              resolve();
            } else if (ev.type === 'run_failed' && ev.conversationId === convId) {
              unsub();
              reject(new Error(ev.error));
            }
          });
        });

      const done1 = waitDone(conv.id);
      await engine.sendMessage(conv.id, 'First prompt with `code` and unicode café');
      await done1;

      const done2 = waitDone(conv.id);
      await engine.sendMessage(conv.id, 'Second user message');
      await done2;

      const history = await engine.getConversation(conv.id);
      const orderedIds = history.messages.map((m) => m.id);

      // Export JSON with default includeTools: false across multiple small chunks.
      const defaultChunks: string[] = [];
      let cursor: string | undefined;
      let rev: string | undefined;
      while (true) {
        const page = await engine.exportConversationPage(
          {
            conversationId: conv.id,
            format: 'json',
            includeTools: false,
            ...(cursor ? { cursor } : {}),
          },
          { maxChunkBytes: 256 },
        );
        defaultChunks.push(page.text);
        rev = page.revision;
        if (!page.next) break;
        cursor = page.next;
      }
      assert.ok(defaultChunks.length > 1, 'Expected export to span multiple bounded pages');
      const joined = defaultChunks.join('');
      const parsed = JSON.parse(joined) as {
        schemaVersion: number;
        warning: string;
        omissions: string[];
        messages: Array<{ id: string }>;
      };
      const exportedIds = parsed.messages.map((m) => m.id);
      const defaultContainsRaw = joined.includes(rawToolSentinel);
      const defaultContainsDraft = joined.includes(draftSentinel);

      assert.equal(parsed.schemaVersion, 1);
      assert.deepEqual(exportedIds, orderedIds);
      assert.equal(defaultContainsRaw, false);
      assert.equal(defaultContainsDraft, false);
      assert.equal(joined.includes(memorySentinel), false);
      assert.ok(parsed.warning.length > 0);
      assert.ok(parsed.omissions.length > 0);
      assert.ok(rev && rev.length > 0);

      // Export JSON with includeTools: true MUST include the raw tool output across pages.
      const fullChunks: string[] = [];
      cursor = undefined;
      while (true) {
        const page = await engine.exportConversationPage(
          {
            conversationId: conv.id,
            format: 'json',
            includeTools: true,
            ...(cursor ? { cursor } : {}),
          },
          { maxChunkBytes: 1024 },
        );
        fullChunks.push(page.text);
        if (!page.next) break;
        cursor = page.next;
      }
      const fullJoined = fullChunks.join('');
      const fullParsed = JSON.parse(fullJoined) as { schemaVersion: number };
      assert.equal(fullParsed.schemaVersion, 1);
      assert.equal(fullJoined.includes(rawToolSentinel), true);
      assert.equal(fullJoined.includes(draftSentinel), false);

      // Export Markdown format: includes warning, omits raw tool output & draft by default.
      const mdChunks: string[] = [];
      cursor = undefined;
      while (true) {
        const page = await engine.exportConversationPage(
          {
            conversationId: conv.id,
            format: 'markdown',
            includeTools: false,
            ...(cursor ? { cursor } : {}),
          },
          { maxChunkBytes: 256 },
        );
        mdChunks.push(page.text);
        if (!page.next) break;
        cursor = page.next;
      }
      const md = mdChunks.join('');
      assert.match(md, /sensitive/i);
      assert.equal(md.includes(rawToolSentinel), false);
      assert.equal(md.includes(draftSentinel), false);
      assert.ok(md.includes('Second assistant answer'));
    } finally {
      await engine.close();
    }
  });

  it('pins export snapshot across pages and fails explicitly when conversation changes mid-export', async () => {
    const { engine } = await makeHarness(() => fauxAssistantMessage('A'.repeat(2000)));
    try {
      const conv = await engine.createConversation({ title: 'Pinned export' });
      const done1 = new Promise<void>((resolve) => {
        const unsub = engine.subscribe((ev) => {
          if (ev.type === 'run_completed' && ev.conversationId === conv.id) {
            unsub();
            resolve();
          }
        });
      });
      await engine.sendMessage(conv.id, 'Generate big reply');
      await done1;

      const page1 = await engine.exportConversationPage(
        { conversationId: conv.id, format: 'json', includeTools: false },
        { maxChunkBytes: 256 },
      );
      assert.ok(page1.next, 'Expected multi-page export with small chunk limit');

      // Mutate the conversation between page 1 and page 2 (rename changes snapshot revision).
      await engine.updateConversation({
        conversationId: conv.id,
        expectedRevision: conv.revision ?? `pref:${conv.id}:0`,
        patch: { title: 'Renamed mid-export' },
      });

      await assert.rejects(
        () =>
          engine.exportConversationPage(
            { conversationId: conv.id, format: 'json', includeTools: false, cursor: page1.next },
            { maxChunkBytes: 256 },
          ),
        (err: unknown) => err instanceof ExportSnapshotInvalidatedError,
      );
    } finally {
      await engine.close();
    }
  });

  it('supports archiving and exporting one chat while another task streams', async () => {
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    let callCount = 0;
    const { engine } = await makeHarness(async () => {
      callCount += 1;
      if (callCount === 1) {
        return fauxAssistantMessage('Chat A done');
      }
      await gateB;
      return fauxAssistantMessage('Chat B done');
    });

    try {
      const chatA = await engine.createConversation({ title: 'Idle exportable chat' });
      const chatB = await engine.createConversation({ title: 'Streaming chat' });

      const doneA = new Promise<void>((resolve) => {
        const unsub = engine.subscribe((ev) => {
          if (ev.type === 'run_completed' && ev.conversationId === chatA.id) {
            unsub();
            resolve();
          }
        });
      });
      await engine.sendMessage(chatA.id, 'Finish chat A');
      await doneA;

      const doneB = new Promise<void>((resolve) => {
        const unsub = engine.subscribe((ev) => {
          if (ev.type === 'run_completed' && ev.conversationId === chatB.id) {
            unsub();
            resolve();
          }
        });
      });
      await engine.sendMessage(chatB.id, 'Run chat B');

      // While chat B is actively running, archive chat A and export chat A cleanly.
      const archivedA = await engine.updateConversation({
        conversationId: chatA.id,
        expectedRevision: chatA.revision ?? `pref:${chatA.id}:0`,
        patch: { archived: true },
      });
      assert.ok(archivedA.archivedAt);

      const page = await engine.exportConversationPage({
        conversationId: chatA.id,
        format: 'json',
        includeTools: false,
      });
      const exported = JSON.parse(page.text) as {
        schemaVersion: number;
        conversation: { id: string; archivedAt?: string };
      };
      assert.equal(exported.schemaVersion, 1);
      assert.equal(exported.conversation.id, chatA.id);
      assert.ok(exported.conversation.archivedAt);

      releaseB();
      await doneB;
    } finally {
      await engine.close();
    }
  });

  it('exports multi-megabyte Unicode content in 64 KiB windows without splitting characters', async () => {
    const { createExportPager } = await import('./export.js');
    const pager = createExportPager();
    const text = '🦊'.repeat(540000);
    const summary = { id: '1', title: 'Chat', status: 'idle' as const, createdAt: 't', updatedAt: 't' };
    let reads = 0;
    const source = { summary, revision: 'r1', messages: (async function* () {
      yield { id: 'm', conversationId: '1', role: 'user' as const,
        get content() { reads++; return text; }, createdAt: 't' };
    })(), plans: [] };
    let cursor: string | undefined;
    let json = '';
    do {
      const page = await pager.page({ conversationId:'1', includeTools:false, format:'json', cursor }, source);
      assert.ok(Buffer.byteLength(page.text) <= 65536);
      json += page.text;
      cursor = page.next;
    } while (cursor);
    assert.equal(JSON.parse(json).messages[0].content, text);
    assert.ok(reads < 5, 'The same message should not be read again per chunk');
  });

  it('invalidates export snapshot revision on same-length content changes', async () => {
    const { computeExportRevision } = await import('./export.js');
    const baseSummary = {
      id: '1',
      title: 'Chat',
      status: 'idle' as const,
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-20T00:00:01Z',
    };
    const rev1 = computeExportRevision({
      summary: baseSummary,
      messages: [
        {
          id: 'm1',
          conversationId: '1',
          role: 'assistant',
          content: 'AAAA',
          createdAt: '2026-12-20T00:00:01Z',
        },
      ],
      plans: [],
    });
    const rev2 = computeExportRevision({
      summary: baseSummary,
      messages: [
        {
          id: 'm1',
          conversationId: '1',
          role: 'assistant',
          content: 'BBBB',
          createdAt: '2026-12-20T00:00:01Z',
        },
      ],
      plans: [],
    });
    assert.notEqual(rev1, rev2);
  });
});
