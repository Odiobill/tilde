import assert from 'node:assert/strict';
import test from 'node:test';

test('Pi ^1.8 stack and Node SQLite storage load cleanly without native addons', async () => {
  const piDurable = await import('@earendil-works/pi-durable');
  assert.equal(typeof piDurable.Harness, 'object');
  assert.equal(typeof piDurable.Harness?.open, 'function');
  assert.equal(typeof piDurable.createRegistry, 'function');
  assert.equal(typeof piDurable.defineTool, 'function');
  assert.equal(typeof piDurable.MemoryStorage, 'function');

  const sqliteNode = await import('@earendil-works/pi-durable/storage/sqlite/node');
  assert.equal(typeof sqliteNode.openNodeSqliteStorage, 'function');

  const codemode = await import('@earendil-works/pi-durable/codemode');
  assert.equal(typeof codemode.createCodemodeExtension, 'function');

  const piAiModels = await import('@earendil-works/pi-ai/models');
  assert.equal(typeof piAiModels.createModels, 'function');
  assert.equal(typeof piAiModels.createProvider, 'function');

  const storage = await sqliteNode.openNodeSqliteStorage(':memory:');
  assert.equal(typeof storage.close, 'function');
  await storage.close();
});
