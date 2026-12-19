// Child process for the SQLite restart regression test.
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createMemoryStore } from '@tilde/linux';
import { createTildeEngine, createAuthManager, createConfigStore } from './index.js';
const { paths, profile, code } = JSON.parse(process.argv[2]!);
const config = createConfigStore(paths);
const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model', name: 'Test' }] });
faux.setResponses([fauxAssistantMessage(fauxToolCall('codemode', {
  code,
}), { stopReason: 'toolUse' })]);
const models = createModels();
models.setProvider(faux.provider);
const engine = await createTildeEngine({
  paths, config, auth: createAuthManager({ paths, config, env: {} }),
  memory: createMemoryStore(paths.memoryPath), profile,
  modelsFactory: async () => models,
});
await engine.start();
const conversation = await engine.createConversation();
await engine.sendMessage(conversation.id, 'inspect');
setInterval(() => {}, 1000);
