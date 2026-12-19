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
  it('bootstrap code is single-use, expires after ttlMs, and yields a verifiable session cookie', () => {
    let now = 1_000_000;
    const store = new WebAuthStore({ now: () => now });

    const { code, expiresAt } = store.mintBootstrapCode(5_000);
    assert.equal(expiresAt, now + 5_000);
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);

    const token = store.exchangeBootstrapCode(code);
    assert.ok(token);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);

    // Replay must fail.
    assert.equal(store.exchangeBootstrapCode(code), undefined);

    // Cookie verification and revocation.
    const cookieHeader = `foo=bar; tilde_session=${token}; theme=dark`;
    assert.equal(store.verifySessionCookie(cookieHeader), true);
    assert.equal(store.verifySessionCookie(`tilde_session=${token}x`), false);
    assert.equal(store.verifySessionCookie('other=value'), false);
    assert.equal(store.verifySessionCookie(undefined), false);

    store.revokeSessionCookie(cookieHeader);
    assert.equal(store.verifySessionCookie(cookieHeader), false);

    // Expiry check.
    const expiring = store.mintBootstrapCode(2_000);
    now += 2_000;
    assert.equal(store.exchangeBootstrapCode(expiring.code), undefined);
  });

  it('bounds active bootstrap codes to 16 and active sessions to 32', () => {
    let now = 1_000;
    const store = new WebAuthStore({ now: () => now });

    const codes: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      codes.push(store.mintBootstrapCode(60_000).code);
      now += 1;
    }
    // Oldest two bootstrap codes should have been evicted.
    assert.equal(store.exchangeBootstrapCode(codes[0]!), undefined);
    assert.equal(store.exchangeBootstrapCode(codes[1]!), undefined);
    assert.ok(store.exchangeBootstrapCode(codes[2]!));

    const tokens: string[] = [];
    for (let i = 0; i < 34; i += 1) {
      const { code } = store.mintBootstrapCode(60_000);
      const token = store.exchangeBootstrapCode(code);
      assert.ok(token);
      tokens.push(token);
    }
    // First token (from codes[2]) plus tokens[0] and tokens[1] were evicted so cap stays at 32.
    assert.equal(store.verifySessionCookie(`tilde_session=${tokens[0]!}`), false);
    assert.equal(store.verifySessionCookie(`tilde_session=${tokens[1]!}`), false);
    assert.equal(store.verifySessionCookie(`tilde_session=${tokens[2]!}`), true);
    assert.equal(store.verifySessionCookie(`tilde_session=${tokens[33]!}`), true);
  });

  it('verifies Bearer adminSecret in constant time and rejects malformed headers', () => {
    const store = new WebAuthStore();
    assert.equal(store.verifyAdminAuth(`Bearer ${store.adminSecret}`), true);
    assert.equal(store.verifyAdminAuth(`bearer ${store.adminSecret}`), false);
    assert.equal(store.verifyAdminAuth(`Bearer ${store.adminSecret} extra`), false);
    assert.equal(store.verifyAdminAuth(`Basic ${store.adminSecret}`), false);
    assert.equal(store.verifyAdminAuth('Bearer wrong-secret'), false);
    assert.equal(store.verifyAdminAuth(undefined), false);
  });

  it('redact strips adminSecret, bootstrap codes, session tokens, and extra secrets from error text', () => {
    const store = new WebAuthStore();
    const { code: bootstrapCode } = store.mintBootstrapCode();
    const { code: secondCode } = store.mintBootstrapCode();
    const sessionToken = store.exchangeBootstrapCode(secondCode);
    assert.ok(sessionToken);

    const apiKey = 'sk-test-super-secret+key/123=';
    const oauthCode = 'oauth-one-time-code-xyz';
    const text = [
      `admin=${store.adminSecret}`,
      `boot=${bootstrapCode}`,
      `sess=${sessionToken}`,
      `api=${apiKey}`,
      `apiEnc=${encodeURIComponent(apiKey)}`,
      `oauth=${oauthCode}`,
    ].join(' ');

    const redacted = store.redact(text, [apiKey, oauthCode]);
    assert.equal(redacted.includes(store.adminSecret), false);
    assert.equal(redacted.includes(bootstrapCode), false);
    assert.equal(redacted.includes(sessionToken), false);
    assert.equal(redacted.includes(apiKey), false);
    assert.equal(redacted.includes(encodeURIComponent(apiKey)), false);
    assert.equal(redacted.includes(oauthCode), false);
    assert.match(redacted, /\[REDACTED\]/);
  });
});
