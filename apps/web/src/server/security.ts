import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE_NAME = 'tilde_session';
export const DEFAULT_BOOTSTRAP_TTL_MS = 60_000;
const MAX_BOOTSTRAP_CODES = 16;
const MAX_SESSIONS = 32;
const TOKEN_BYTE_LENGTH = 32;
const BEARER_HEADER_RE = /^Bearer (\S+)$/;

export interface WebAuthStoreOptions {
  adminSecret?: string;
  defaultBootstrapTtlMs?: number;
  now?: () => number;
}

export interface MintedBootstrapCode {
  code: string;
  expiresAt: number;
}

function generateToken(): string {
  return randomBytes(TOKEN_BYTE_LENGTH).toString('base64url');
}

function timingSafeEqualString(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  const aHash = createHash('sha256').update(aBuf).digest();
  const bHash = createHash('sha256').update(bBuf).digest();
  const equal = timingSafeEqual(aHash, bHash);
  return equal && aBuf.length === bBuf.length;
}

function parseSessionCookieValues(cookieHeader: string | undefined): string[] {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return [];
  }
  const values: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }
    const name = part.slice(0, eqIdx).trim();
    if (name !== SESSION_COOKIE_NAME) {
      continue;
    }
    const value = part.slice(eqIdx + 1).trim();
    if (value.length > 0) {
      values.push(value);
    }
  }
  return values;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/**
 * Validates that the HTTP `Host` header strictly matches `127.0.0.1:<expectedPort>`.
 */
export function validateLoopbackHost(hostHeader: string | undefined, expectedPort: number): boolean {
  if (typeof hostHeader !== 'string' || !isValidPort(expectedPort)) {
    return false;
  }
  return hostHeader === `127.0.0.1:${expectedPort}`;
}

/**
 * Validates that the HTTP `Origin` header strictly matches `http://127.0.0.1:<expectedPort>`.
 */
export function validateLoopbackOrigin(originHeader: string | undefined, expectedPort: number): boolean {
  if (typeof originHeader !== 'string' || !isValidPort(expectedPort)) {
    return false;
  }
  return originHeader === `http://127.0.0.1:${expectedPort}`;
}

/**
 * Allows missing `Sec-Fetch-Site` (non-browser clients) or `'same-origin'`.
 * Rejects `'cross-site'`, `'same-site'`, `'none'`, and any other value.
 */
export function validateFetchSite(secFetchSite: string | undefined): boolean {
  return secFetchSite === undefined || secFetchSite === 'same-origin';
}

/**
 * Builds strict security headers for every HTTP response served by the local web bridge.
 */
export function buildSecurityHeaders(port: number, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy':
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:${port}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };
  if (contentType !== undefined) {
    headers['Content-Type'] = contentType;
  }
  return headers;
}

/**
 * In-memory store for the web bridge's admin secret, single-use bootstrap codes,
 * and active browser session tokens.
 */
export class WebAuthStore {
  readonly adminSecret: string;
  private readonly defaultBootstrapTtlMs: number;
  private readonly now: () => number;
  private readonly bootstrapCodes = new Map<string, number>();
  private readonly sessions = new Set<string>();

  constructor(options: WebAuthStoreOptions = {}) {
    if (options.adminSecret !== undefined && options.adminSecret.length === 0) {
      throw new RangeError('adminSecret must be a non-empty string');
    }
    const defaultTtl = options.defaultBootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS;
    if (!Number.isFinite(defaultTtl) || defaultTtl <= 0) {
      throw new RangeError(`defaultBootstrapTtlMs must be a positive finite number, got ${defaultTtl}`);
    }
    this.adminSecret = options.adminSecret ?? generateToken();
    this.defaultBootstrapTtlMs = defaultTtl;
    this.now = options.now ?? Date.now;
  }

  private pruneExpiredBootstrapCodes(now: number): void {
    for (const [code, expiresAt] of this.bootstrapCodes) {
      if (expiresAt <= now) {
        this.bootstrapCodes.delete(code);
      }
    }
  }

  mintBootstrapCode(ttlMs: number = this.defaultBootstrapTtlMs): MintedBootstrapCode {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`ttlMs must be a positive finite number, got ${ttlMs}`);
    }
    const now = this.now();
    this.pruneExpiredBootstrapCodes(now);

    while (this.bootstrapCodes.size >= MAX_BOOTSTRAP_CODES) {
      const oldest = this.bootstrapCodes.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.bootstrapCodes.delete(oldest);
    }

    const code = generateToken();
    const expiresAt = now + ttlMs;
    this.bootstrapCodes.set(code, expiresAt);
    return { code, expiresAt };
  }

  exchangeBootstrapCode(code: string): string | undefined {
    if (typeof code !== 'string' || code.length === 0) {
      return undefined;
    }
    const now = this.now();
    this.pruneExpiredBootstrapCodes(now);

    let matchedCode: string | undefined;
    for (const [storedCode, expiresAt] of this.bootstrapCodes) {
      const isMatch = timingSafeEqualString(storedCode, code);
      if (isMatch && expiresAt > now && matchedCode === undefined) {
        matchedCode = storedCode;
      }
    }

    if (matchedCode === undefined) {
      return undefined;
    }

    this.bootstrapCodes.delete(matchedCode);

    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.sessions.delete(oldest);
    }

    const token = generateToken();
    this.sessions.add(token);
    return token;
  }

  verifySessionCookie(cookieHeader: string | undefined): boolean {
    const candidates = parseSessionCookieValues(cookieHeader);
    if (candidates.length === 0) {
      return false;
    }
    let matched = false;
    for (const storedToken of this.sessions) {
      for (const candidate of candidates) {
        if (timingSafeEqualString(storedToken, candidate)) {
          matched = true;
        }
      }
    }
    return matched;
  }

  revokeSessionCookie(cookieHeader: string | undefined): void {
    const candidates = parseSessionCookieValues(cookieHeader);
    if (candidates.length === 0) {
      return;
    }
    const toDelete: string[] = [];
    for (const storedToken of this.sessions) {
      for (const candidate of candidates) {
        if (timingSafeEqualString(storedToken, candidate)) {
          toDelete.push(storedToken);
        }
      }
    }
    for (const token of toDelete) {
      this.sessions.delete(token);
    }
  }

  verifyAdminAuth(authHeader: string | undefined): boolean {
    if (typeof authHeader !== 'string') {
      return false;
    }
    const match = BEARER_HEADER_RE.exec(authHeader);
    if (!match || !match[1]) {
      return false;
    }
    return timingSafeEqualString(match[1], this.adminSecret);
  }

  redact(text: string, extraSecrets: readonly string[] = []): string {
    if (text.length === 0) {
      return text;
    }
    const secretSet = new Set<string>();
    const addSecret = (value: string): void => {
      if (value.length === 0) {
        return;
      }
      secretSet.add(value);
      if (value.length >= 4) {
        const encoded = encodeURIComponent(value);
        if (encoded !== value) {
          secretSet.add(encoded);
        }
      }
    };

    addSecret(this.adminSecret);
    for (const code of this.bootstrapCodes.keys()) {
      addSecret(code);
    }
    for (const token of this.sessions) {
      addSecret(token);
    }
    for (const extra of extraSecrets) {
      if (typeof extra === 'string') {
        addSecret(extra);
      }
    }

    const ordered = Array.from(secretSet).sort((a, b) => b.length - a.length);
    let result = text;
    for (const secret of ordered) {
      result = result.split(secret).join('[REDACTED]');
    }
    return result;
  }
}
