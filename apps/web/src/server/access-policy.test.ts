import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveWebPolicy, validateWebPolicy, type WebOptions } from './access-policy.js';

test('local defaults to ephemeral loopback and fixed local ports have an origin', () => {
  assert.deepEqual(resolveWebPolicy({}), { mode: 'local', bind: '127.0.0.1', port: 0, origin: undefined });
  assert.equal(resolveWebPolicy({ local: true, port: 8787 }).origin, 'http://127.0.0.1:8787');
});

test('direct HTTP requires both explicit flags and a fixed port', () => {
  const lan = { bind: '192.168.1.50', port: 8787 };
  assert.throws(() => resolveWebPolicy(lan));
  assert.deepEqual(resolveWebPolicy({ ...lan, allowInsecureHttp: true }), {
    mode: 'direct', ...lan, origin: 'http://192.168.1.50:8787',
  });
  for (const bind of ['0.0.0.0', '127.0.0.2', '127.0.0.1', '::1', 'localhost', '224.0.0.1', '255.255.255.255', '192.168.01.50', '192.168.1.50 ', '240.0.0.1']) {
    assert.throws(() => resolveWebPolicy({ bind, port: 8787, allowInsecureHttp: true }), bind);
  }
  for (const port of [undefined, 0, -1, 65536, 1.5, NaN]) {
    assert.throws(() => resolveWebPolicy({ ...lan, port, allowInsecureHttp: true }));
  }
});

test('proxy requires fixed loopback port and an HTTPS site-root URL', () => {
  assert.deepEqual(resolveWebPolicy({ port: 8787, publicUrl: 'https://TILDE.example.com:443/' }), {
    mode: 'proxy', bind: '127.0.0.1', port: 8787, origin: 'https://tilde.example.com',
  });
  for (const publicUrl of ['http://tilde.example.com', 'https://user@tilde.example.com', 'https://tilde.example.com?', 'https://tilde.example.com#', 'https://tilde.example.com/foo', 'https://tilde.example.com/a/..', 'https://*.example.com', 'https://[::1]', 'https:/tilde.example.com', 'https://tilde.example.com\\', ' https://tilde.example.com']) {
    assert.throws(() => resolveWebPolicy({ port: 8787, publicUrl }), publicUrl);
  }
  assert.throws(() => resolveWebPolicy({ publicUrl: 'https://tilde.example.com' }));
});

test('conflicting and malformed options fail closed', () => {
  const invalid: WebOptions[] = [
    { allowInsecureHttp: true }, { port: 0, publicUrl: 'https://example.com' },
    { local: true, publicUrl: 'https://example.com', port: 80 },
    { bind: '192.168.1.50', port: 80, publicUrl: 'https://example.com' },
    { port: 80, publicUrl: 'https://example.com', allowInsecureHttp: true },
    { local: true, bind: '192.168.1.50', port: 80, allowInsecureHttp: true },
    { port: '80' as unknown as number }, { allowInsecureHttp: 'false' as unknown as boolean },
    { bind: '' }, { publicUrl: '' },
  ];
  for (const options of invalid) assert.throws(() => resolveWebPolicy(options));
});

test('saved policy must exactly match a valid canonical policy', () => {
  const proxy = resolveWebPolicy({ port: 8787, publicUrl: 'https://tilde.example.com' });
  assert.deepEqual(validateWebPolicy(proxy), proxy);
  assert.deepEqual(validateWebPolicy(JSON.parse(JSON.stringify(resolveWebPolicy({})))), resolveWebPolicy({}));
  assert.throws(() => validateWebPolicy({ ...proxy, bind: '0.0.0.0' }));
  assert.throws(() => validateWebPolicy({ ...proxy, origin: 'https://tilde.example.com/' }));
  assert.throws(() => validateWebPolicy({ ...proxy, mode: 'direct' }));
  assert.equal(resolveWebPolicy({ bind: '192.168.1.50', port: 80, allowInsecureHttp: true }).origin, 'http://192.168.1.50');
});
