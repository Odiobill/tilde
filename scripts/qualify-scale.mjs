import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createSession, UserEntry, AssistantEntry, ToolResultEntry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { buildFixtureEnv, buildSyntheticModels, SAMPLE_PROFILE } from './upgrade-fixture.mjs';

// Seed through the public Pi transaction API with the engine shut down. Each
// run has a new home, no live model, no SQL writes to upstream-owned tables.
async function seedTranscript(file, id) {
  const session = createSession(await openNodeSqliteStorage(file));
  const timestamp = Date.UTC(2026, 0, 1);
  try {
    for (let start = 0; start < 100000; start += 500) {
      await session.commit(async tx => {
        for (let i = start; i < start + 500; i++) {
          if (i === 50000) {
            const tool = fauxToolCall('memory_read', {});
            await tx.appendEntry(AssistantEntry, id, { model: [
              fauxAssistantMessage(tool, {stopReason: 'toolUse'}),
            ] });
            await tx.appendEntry(ToolResultEntry, id, { model: [{
              role: 'toolResult', toolCallId: tool.id, toolName: tool.name, isError: false,
              content: [{type: 'text', text: 'z'.repeat(17 * 1024 * 1024)}], timestamp,
            }] });
            await tx.appendEntry(AssistantEntry, id, { model: [fauxAssistantMessage(String(i))] });
          } else {
            await tx.appendEntry(UserEntry, id, {model: [{role: 'user', content: String(i), timestamp}]});
          }
        }
      }, BACKGROUND_CONTEXT);
    }
  } finally { await session.close(BACKGROUND_CONTEXT); }
}

// Separate processes keep the baseline heap out of the candidate's peak RSS.
export function measureScale(root, appDir, baseline) {
  const json = execFileSync(process.execPath, [
    fileURLToPath(import.meta.url), root, appDir, baseline ? 'baseline' : 'candidate',
  ], { encoding: 'utf8', timeout: 600_000 });
  return JSON.parse(json);
}

async function measureExport(engine, conversationId) {
  let cursor, exportPages = 0, exportBytes = 0, maxChunkBytes = 0, exportMessages = 0;
  let remainder = '';
  const start = performance.now();
  do {
    const page = await engine.exportConversationPage({
      conversationId, cursor, format: 'json', includeTools: false,
    });
    const size = Buffer.byteLength(page.text);
    assert.ok(size > 0 && size <= 65536);
    maxChunkBytes = Math.max(size, maxChunkBytes);
    exportPages++;
    exportBytes += size;
    // The fixture uses only decimal message bodies. Check order even across
    // chunk boundaries without storing the whole document for JSON.parse.
    const text = remainder + page.text;
    let end = 0;
    for (const match of text.matchAll(/"content":"([0-9]+)"/g)) {
      assert.equal(match[1], String(exportMessages++));
      end = match.index + match[0].length;
    }
    remainder = text.slice(Math.max(end, text.length - 32));
    cursor = page.next;
  } while (cursor);
  assert.equal(exportMessages, 100000);
  return { exportPages, exportBytes, exportMessages, maxChunkBytes, exportMs: performance.now() - start };
}

async function runMeasurement(root, appDir, baseline) {
  const load = pkg => import(pathToFileURL(path.join(appDir, 'packages', pkg, 'dist/index.js')).href);
  const {createConfigStore, createAuthManager, createTildeEngine} = await load('core');
  const {createMemoryStore} = await load('linux');
  const {resolveRuntimePaths} = await load('protocol');
  const paths = resolveRuntimePaths(buildFixtureEnv(await fs.mkdtemp(path.join(root, 'scale-'))));
  const config = createConfigStore(paths);
  await config.update({defaultProvider:'synthetic-legacy', defaultModel:'synthetic-legacy-model'});
  const auth = createAuthManager({paths, config});
  const memory = createMemoryStore(paths.memoryPath);
  let providerCalls = 0;
  const models = buildSyntheticModels(() => { providerCalls++; });
  const create = () => createTildeEngine({paths, config, auth, memory, profile:SAMPLE_PROFILE,
    modelsFactory: async () => models});
  const writer = await create();
  let conversationId;
  try {
    await writer.start();
    for (let index = 0; index < 1000; index++) {
      const row = await writer.createConversation({ title: 'Scale ' + index });
      conversationId ??= row.id;
    }
  } finally { await writer.close(); }
  await seedTranscript(paths.stateDbPath, Number(conversationId));
  const engine = await create();
  const start = performance.now();
  try {
    await engine.start();
    const coldStartMs = performance.now() - start;
    const startupRssBytes = process.memoryUsage().rss;
    const read = () => baseline ? engine.getConversation(conversationId)
      : engine.pageMessages({conversationId});
    const first = performance.now();
    await read();
    const firstReadMs = performance.now() - first;
    const samples = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      await read();
      samples.push(performance.now() - t0);
    }
    let count = 0, maxPageBytes = 0, oversized = false;
    if (baseline) {
      const {messages} = await read();
      messages.forEach((m, i) => assert.equal(m.content, String(i)));
      count = messages.length;
      oversized = messages[50000].activities[0].output.length > 16 * 1024 * 1024;
    } else {
      let cursor;
      do {
        const page = await engine.pageMessages({conversationId, cursor, limit: 100});
        maxPageBytes = Math.max(maxPageBytes, Buffer.byteLength(JSON.stringify(page)));
        assert.ok(maxPageBytes <= 524288);
        for (const msg of page.items.reverse()) {
          assert.equal(msg.content, String(99999 - count++));
          if (msg.content === '50000') oversized = Boolean(msg.activities?.[0]?.outputRef);
        }
        cursor = page.earlier;
      } while (cursor);
    }
    assert.equal(count, 100000);
    assert.ok(oversized);
    const stream = baseline ? {} : await measureExport(engine, conversationId);
    assert.equal(providerCalls, 0);
    return {chats:1000, messages:count, oversizedToolResult:oversized, providerCalls, coldStartMs,
      warmSamples:samples.length, warmThreadReadP95Ms:samples.sort((a,b) => a-b)[28],
      firstReadMs, startupRssBytes, peakRssBytes: process.resourceUsage().maxRSS * 1024,
      rssBytes: process.memoryUsage().rss, ...(!baseline && {maxPageBytes, ...stream})};
  } finally { await engine.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , root, appDir, mode] = process.argv;
  assert.ok((await fs.lstat(path.join(root, '.tilde-fixture'))).isFile());
  assert.ok(mode === 'baseline' || mode === 'candidate');
  process.stdout.write(JSON.stringify(await runMeasurement(root, appDir, mode === 'baseline')));
}
