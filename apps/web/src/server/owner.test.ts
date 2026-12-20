import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { resolveRuntimePaths } from '@tilde/protocol';
import { resolveWebPolicy } from './access-policy.js';
import { openAccessStore } from './access-store.js';

const proxy = resolveWebPolicy({ port: 8787, publicUrl: 'https://example.test' });
const direct = resolveWebPolicy({ port: 8787, bind: '192.0.2.1', allowInsecureHttp: true });
const password = 'Synthetic-password!';
async function fixture(t: TestContext) {
  const HOME = mkdtempSync('/tmp/tilde-owner-');
  t.after(() => rmSync(HOME, { recursive: true }));
  const paths = resolveRuntimePaths({ HOME });
  let now = 0;
  async function open() {
    const store = await openAccessStore(paths, () => now);
    t.after(() => store.close());
    return store;
  }
  const a = await open();
  assert.equal(a.policy.mode, 'local');
  a.setPolicy(proxy);
  return { a, b: await open(), paths, open, advance(ms: number) { now += ms; } };
}

test('one exchange wins, grants expire and replacement invalidates pending work', async t => {
  const { a, b, advance } = await fixture(t);
  const old = a.issueCode('claim');
  advance(900000);
  assert.throws(() => b.exchangeCode(old));
  const code = a.issueCode('claim');
  assert.match(code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/);
  const results = await Promise.allSettled([a, b].map(async s => s.exchangeCode(code)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const grant = (results[0] as PromiseFulfilledResult<string>).value;
  advance(300000);
  await assert.rejects(a.createOwner(grant, password));
  const next = b.exchangeCode(a.issueCode('claim'));
  const hashing = a.createOwner(next, password);
  b.issueCode('claim');
  await assert.rejects(hashing);
  await assert.rejects(a.createOwner(next, password));
  assert.equal(a.claimed, false);
});

test('owner changes serialize, reset survives restart and disk contains no plaintext', async t => {
  const { a, b, open, paths, advance } = await fixture(t);
  const code = a.issueCode('claim');
  const grant = a.exchangeCode(code);
  const outcomes = await Promise.allSettled([a, b].map(s => s.createOwner(grant, password)));
  assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
  assert.throws(() => a.issueCode('claim'));
  await assert.rejects(a.changePassword(password + '?', password));
  const rev = await a.changePassword(password, password + '2');
  assert.equal(await b.verifyOwner(password + '2'), rev);
  const stale = a.verifyOwner(password + '2');
  const recovery = b.issueCode('reset');
  await assert.rejects(stale);
  a.close();
  b.close();
  const c = await open();
  assert.ok(c.recovering);
  assert.throws(() => c.issueCode('claim'));
  await assert.rejects(c.verifyOwner(password + '2'));
  advance(900000);
  assert.throws(() => c.exchangeCode(recovery));
  await c.createOwner(c.exchangeCode(c.issueCode('reset')), password + '3');
  for (const secret of [code, grant, password, recovery]) {
    assert.ok(!readFileSync(paths.webAccessPath).includes(secret));
  }
});

test('rate limits span handles and recover after a minute', async t => {
  const { a, b, advance } = await fixture(t);
  const code = a.issueCode('claim');
  for (let i = 0; i < 5; i++) assert.throws(() => b.exchangeCode('wrong'));
  assert.throws(() => a.exchangeCode(code));
  advance(60000);
  await a.createOwner(a.exchangeCode(code), password);
  for (let i = 0; i < 5; i++) await assert.rejects(b.verifyOwner(password + 'wrong'));
  await assert.rejects(a.verifyOwner(password));
  advance(60000);
  assert.equal(await a.verifyOwner(password), a.revision);
});

test('HTTP boundary survives local transitions and forbids password reuse', async t => {
  const { a, b } = await fixture(t);
  await a.createOwner(a.exchangeCode(a.issueCode('claim')), password);
  a.setPolicy(resolveWebPolicy({}));
  b.setPolicy(direct);
  assert.equal(a.claimed, false);
  await assert.rejects(a.verifyOwner(password));
  const grant = b.exchangeCode(a.issueCode('claim'));
  await assert.rejects(a.createOwner(grant, password), /different/);
  await b.createOwner(grant, password + '2');
  const recovery = a.exchangeCode(b.issueCode('reset'));
  await assert.rejects(a.createOwner(recovery, password), /different/);
  a.setPolicy(proxy);
  assert.equal(b.claimed, false);
  await assert.rejects(a.createOwner(recovery, password + '3'));
  await assert.rejects(b.createOwner(a.exchangeCode(b.issueCode('claim')), password + '2'), /different/);
});

for (const damage of ['mode', 'side', 'missing', 'marker', 'corrupt']) {
  test('refuses unsafe state: ' + damage, async t => {
    const { a, b, paths, open } = await fixture(t);
    a.close();
    b.close();
    const file = paths.webAccessPath;
    if (damage === 'mode') chmodSync(file, 0o644);
    if (damage === 'side') symlinkSync(file, file + '-wal');
    if (damage === 'missing') rmSync(file);
    if (damage === 'marker') rmSync(paths.webAccessMarkerPath);
    if (damage === 'corrupt') writeFileSync(file, 'invalid');
    await assert.rejects(open());
  });
}
