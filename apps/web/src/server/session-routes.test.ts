import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolveRuntimePaths } from '@tilde/protocol';
import { openAccessStore } from './access-store.js';
import { resolveWebPolicy } from './access-policy.js';
import { createWebBridgeServer } from './server.js';

test('public entry, request boundaries and ownership over a simulated proxy', async t => {
  const HOME = mkdtempSync('/tmp/tilde-routes-');
  const paths = resolveRuntimePaths({ HOME });
  const accessStore = await openAccessStore(paths);
  const Host = 'example.test';
  const Origin = 'https://' + Host;
  const policy = resolveWebPolicy({ port: 8787, publicUrl: Origin });
  accessStore.setPolicy(policy);
  const server = createWebBridgeServer({ paths, policy, accessStore, notifications: false, writeState: false });
  t.after(async () => { await server.stop(); accessStore.close(); rmSync(HOME, { recursive: true }); });
  await server.start();

  function request(path: string, data?: unknown, headers: http.OutgoingHttpHeaders = {}) {
    return new Promise<{status: number; body: string; cookies: string[]}>((resolve, reject) => {
      const post = data !== undefined;
      const req = http.request({
        host: '127.0.0.1', port: server.port, path, method: post ? 'POST' : 'GET',
        headers: { Host, ...(post && { Origin, 'Content-Type': 'application/json', 'X-Tilde-Request': '1' }), ...headers },
      }, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve({ status: res.statusCode!, body, cookies: res.headers['set-cookie'] ?? [] }));
      });
      req.on('error', reject);
      req.end(typeof data === 'string' ? data : JSON.stringify(data));
    });
  }
  const base = '/api/session';
  for (const site of ['none', 'cross-site']) assert.equal((await request('/', undefined, { 'Sec-Fetch-Site': site })).status, 200);
  assert.deepEqual(JSON.parse((await request(base)).body), { mode: 'proxy', stableUrl: true, phase: 'claim' });
  assert.equal((await request(base, undefined, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await request(base, undefined, { Host: 'wrong', 'X-Forwarded-Host': Host })).status, 421);
  assert.equal((await request('/api/health')).status, 404);
  assert.equal((await request('/api/internal/shutdown', {})).status, 404);
  const code = accessStore.issueCode('claim');
  const claim = base + '/claim';
  for (const headers of [{ Origin: 'null' }, { Origin: [Origin, Origin] }, { 'X-Tilde-Request': '' },
    { 'Content-Type': 'text/plain' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await request(claim, { code }, headers)).status, 403);
  }
  assert.equal((await request(claim, '{')).status, 400);
  assert.equal((await request(claim, 'x'.repeat(20000))).status, 413);
  const setup = await request(claim, { code });
  assert.equal(setup.status, 200);
  assert.equal(setup.body, '{"ok":true}');
  const grant = { Cookie: setup.cookies[0]!.split(';')[0]! };
  const password = 'Synthetic-password!';
  assert.equal((await request(base + '/devices', undefined, grant)).status, 401);
  assert.equal((await request(base + '/create', { password })).status, 401);
  const created = await request(base + '/create', { password }, grant);
  assert.equal(created.status, 200);
  assert.match(created.cookies.join(' '), /setup=;.*Max-Age=0/);
  const first = { Cookie: created.cookies[0]!.split(';')[0]! };
  const bad = await request(base + '/login', { password: 'synthetic-wrong-password' });
  assert.equal(bad.status, 401);
  assert.doesNotMatch(bad.body, /synthetic/);
  const login = await request(base + '/login', { password, remember: true });
  assert.ok(/Max-Age=259[12]/.test(login.cookies[0]!));
  const second = { Cookie: login.cookies[0]!.split(';')[0]! };
  const list = JSON.parse((await request(base + '/devices', undefined, first)).body);
  assert.equal(list.devices.length, 2);
  assert.ok(list.devices.some((device: {id:string}) => device.id === list.currentId));
  assert.equal((await request(base + '/revoke-others', {}, first)).status, 200);
  assert.equal((await request(base + '/devices', undefined, second)).status, 401);
  assert.equal((await request(base + '/password', { current: password, next: password + '2' }, first)).status, 200);
  assert.equal((await request(base + '/devices', undefined, first)).status, 401);
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await request(base + '/login', { password: 'bad' })).status, 401);
  }
  assert.equal((await request(base + '/login', { password: 'bad' })).status, 429);
});
