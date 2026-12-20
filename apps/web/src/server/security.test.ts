import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  WebAuthStore,
  buildSecurityHeaders,
  validateFetchSite,
  validateLoopbackHost,
  validateLoopbackOrigin,
} from './security.js';

describe('validateLoopbackHost', () => {
  it('accepts exact 127.0.0.1:<port> and rejects localhost, evil.com, wrong port, and missing Host', () => {
    assert.equal(validateLoopbackHost('127.0.0.1:4321', 4321), true);
    assert.equal(validateLoopbackHost('localhost:4321', 4321), false);
    assert.equal(validateLoopbackHost('evil.com:4321', 4321), false);
    assert.equal(validateLoopbackHost('127.0.0.1:9999', 4321), false);
    assert.equal(validateLoopbackHost('127.0.0.1', 4321), false);
    assert.equal(validateLoopbackHost('127.0.0.1:4321 ', 4321), false);
    assert.equal(validateLoopbackHost('[::1]:4321', 4321), false);
    assert.equal(validateLoopbackHost('0.0.0.0:4321', 4321), false);
    assert.equal(validateLoopbackHost(undefined, 4321), false);
    assert.equal(validateLoopbackHost('', 4321), false);
  });
});

describe('validateLoopbackOrigin', () => {
  it('accepts exact http://127.0.0.1:<port> and rejects https, evil origin, localhost, and missing Origin', () => {
    assert.equal(validateLoopbackOrigin('http://127.0.0.1:4321', 4321), true);
    assert.equal(validateLoopbackOrigin('https://127.0.0.1:4321', 4321), false);
    assert.equal(validateLoopbackOrigin('http://evil.com:4321', 4321), false);
    assert.equal(validateLoopbackOrigin('http://evil.com', 4321), false);
    assert.equal(validateLoopbackOrigin('http://localhost:4321', 4321), false);
    assert.equal(validateLoopbackOrigin('http://127.0.0.1:4322', 4321), false);
    assert.equal(validateLoopbackOrigin('http://127.0.0.1:4321/', 4321), false);
    assert.equal(validateLoopbackOrigin('null', 4321), false);
    assert.equal(validateLoopbackOrigin(undefined, 4321), false);
    assert.equal(validateLoopbackOrigin('', 4321), false);
  });
});

describe('validateFetchSite', () => {
  it('allows undefined or same-origin and rejects cross-site, same-site, and none', () => {
    assert.equal(validateFetchSite(undefined), true);
    assert.equal(validateFetchSite('same-origin'), true);
    assert.equal(validateFetchSite('cross-site'), false);
    assert.equal(validateFetchSite('same-site'), false);
    assert.equal(validateFetchSite('none'), false);
    assert.equal(validateFetchSite(''), false);
  });
});

describe('buildSecurityHeaders', () => {
  it('includes strict CSP, nosniff, DENY, no-referrer, and no-store', () => {
    const headers = buildSecurityHeaders(5123, 'text/html; charset=utf-8');
    assert.equal(
      headers['Content-Security-Policy'],
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:5123; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(headers['X-Frame-Options'], 'DENY');
    assert.equal(headers['Referrer-Policy'], 'no-referrer');
    assert.equal(headers['Cache-Control'], 'no-store');
    assert.equal(headers['Content-Type'], 'text/html; charset=utf-8');
  });
});

describe('WebAuthStore', () => {
  it('verifies Bearer adminSecret in constant time and rejects malformed headers', () => {
    const store = new WebAuthStore();
    assert.equal(store.verifyAdminAuth(`Bearer ${store.adminSecret}`), true);
    assert.equal(store.verifyAdminAuth(`bearer ${store.adminSecret}`), false);
    assert.equal(store.verifyAdminAuth(`Bearer ${store.adminSecret} extra`), false);
    assert.equal(store.verifyAdminAuth(`Basic ${store.adminSecret}`), false);
    assert.equal(store.verifyAdminAuth('Bearer wrong-secret'), false);
    assert.equal(store.verifyAdminAuth(undefined), false);
  });

  it('redact strips adminSecret and extra secrets (including URL-encoded variants) from error text', () => {
    const store = new WebAuthStore();
    const apiKey = 'sk-test-super-secret+key/123=';
    const oauthCode = 'oauth-one-time-code-xyz';
    const text = [
      `admin=${store.adminSecret}`,
      `api=${apiKey}`,
      `apiEnc=${encodeURIComponent(apiKey)}`,
      `oauth=${oauthCode}`,
    ].join(' ');

    const redacted = store.redact(text, [apiKey, oauthCode]);
    assert.equal(redacted.includes(store.adminSecret), false);
    assert.equal(redacted.includes(apiKey), false);
    assert.equal(redacted.includes(encodeURIComponent(apiKey)), false);
    assert.equal(redacted.includes(oauthCode), false);
    assert.match(redacted, /\[REDACTED\]/);
  });
});

it('uses the public authority and transport for WebSocket CSP', () => {
  for (const origin of ['https://example.test', 'http://192.0.2.1:8080']) {
    assert.ok(buildSecurityHeaders(origin)['Content-Security-Policy']?.includes("connect-src 'self' " + origin.replace(/^http/, 'ws') + ';'));
  }
});
