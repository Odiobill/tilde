import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createFakeDocument, FakeEvent, type FakeElement } from './fake-dom.js';
import { renderLogin } from '../client/views/login.js';

it('warns before HTTP sign-in and keeps failed attempts out of navigation', async () => {
  for (const mode of ['direct', 'proxy'] as const) {
    const doc = createFakeDocument();
    const login = renderLogin(doc.asDocument(), mode, 'login', 'test', async () => {
      throw Error('secret');
    }, () => {}) as unknown as FakeElement;
    assert.equal(login.textContent.includes('This connection is unencrypted.'), mode === 'direct');
    assert.equal(login.textContent.includes('Remember this device'), mode === 'proxy');
    login.querySelector('input')!.value = 'synthetic';
    const submit = new FakeEvent('submit', { cancelable: true });
    login.querySelector('form')!.dispatchEvent(submit);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(submit.defaultPrevented);
    assert.match(login.textContent, /try again/i);
    assert.doesNotMatch(login.textContent, /secret/);
  }
});

it('identifies this device, revokes another and signs out', async () => {
  const { renderDevices } = await import('../client/views/devices.js');
  const doc = createFakeDocument();
  const calls: string[] = [];
  let signedOut = false;
  const view = renderDevices(doc.asDocument(), 'direct', {
    async sessionAction(action) { calls.push(action); },
    async devices() {
      const device = { created: 1, lastUsed: 2, expires: 3 };
      return { currentId: '1', devices: [
        { ...device, id: '1', label: 'Mobile' }, { ...device, id: '2', label: 'Laptop' },
      ] };
    },
  }, () => { signedOut = true; }) as unknown as FakeElement;
  await new Promise(resolve => setImmediate(resolve));
  assert.match(view.textContent, /Mobile · This device/);
  for (const text of ['Revoke Laptop', 'Revoke all other devices', 'Sign out']) {
    view.querySelectorAll('button').find(btn => btn.textContent === text)!.dispatchEvent(new FakeEvent('click'));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(calls, ['revoke', 'revoke-others', 'logout']);
  assert.ok(signedOut);
});

it('requires confirmation before creating the web password and clears secrets', async () => {
  const doc = createFakeDocument();
  let created = false;
  const login = renderLogin(doc.asDocument(), 'direct', 'create', 'test', async (action) => {
    assert.equal(action, 'create');
    created = true;
  }, () => {}) as unknown as FakeElement;
  const inputs = login.querySelectorAll('input');
  assert.equal(inputs[0]!.getAttribute('autocomplete'), 'new-password');
  inputs[0]!.value = 'synthetic-password';
  inputs[1]!.value = 'different';
  const form = login.querySelector('form')!;
  form.dispatchEvent(new FakeEvent('submit'));
  assert.match(form.textContent, /do not match/);
  assert.equal(created, false);
  inputs[1]!.value = inputs[0]!.value;
  form.dispatchEvent(new FakeEvent('submit'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created, true);
  assert.ok(inputs.every(input => !input.value));
});

it('offers a retry instead of opening the workspace when the gateway is down', async () => {
  const { mountTildeWebApp } = await import('../client/main.js');
  const { createWebSocketTransport } = await import('../client/transport.js');
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  root.setAttribute('id', 'app');
  doc.body.appendChild(root);
  const transport = createWebSocketTransport({ fetch: async () => { throw Error('private'); } });
  const app = mountTildeWebApp({ doc: doc.asDocument(), transport });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(root.textContent, /unreachable.*Try again/);
  assert.doesNotMatch(root.textContent, /private/);
  assert.equal(root.querySelector('.workspace'), null);
  app.destroy();
});

it('distinguishes replacing an initial claim code from resuming password recovery', () => {
  for (const step of ['claim', 'create'] as const) {
    const view = renderLogin(createFakeDocument().asDocument(), 'proxy', step, 'test', async () => {}, () => {});
    const help = view.querySelector('details')!.textContent!;
    assert.match(help, /initial.*tilde web setup-code/i);
    assert.match(help, /recovery.*tilde web reset-password/i);
  }
});

it('renders draft conflict choices (Keep mine, Use saved, Copy both) without auto-merging or submitting', async () => {
  const { renderDraftConflictBanner } = await import('../client/views/draft-conflict.js');
  const doc = createFakeDocument();
  const chosen: string[] = [];
  const banner = renderDraftConflictBanner(
    doc.asDocument(),
    {
      conversationId: '1',
      localText: 'edited in browser',
      saved: {
        conversationId: '1',
        text: 'edited in ssh',
        revision: 'draft:1:3',
        contextRevision: 'ctx:1',
        editedAt: '2026-12-20T01:05:00Z',
      },
    },
    {
      onResolve: (choice) => chosen.push(choice),
    },
  ) as unknown as FakeElement;

  assert.match(banner.textContent, /edited in browser/);
  assert.match(banner.textContent, /edited in ssh/);
  for (const choice of ['mine', 'saved', 'copy']) {
    const btn = banner.querySelector(`[data-choice="${choice}"]`);
    assert.ok(btn, `Expected button for choice ${choice}`);
    btn.dispatchEvent(new FakeEvent('click'));
  }
  assert.deepEqual(chosen, ['mine', 'saved', 'copy']);
});
