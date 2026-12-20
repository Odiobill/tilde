import type { IncomingMessage } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_BYTE_LENGTH = 32;
const BEARER_HEADER_RE = /^Bearer (\S+)$/;

export interface WebAuthStoreOptions {
  adminSecret?: string;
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
export function buildSecurityHeaders(origin: number | string, contentType?: string): Record<string, string> {
  const endpoint = typeof origin === 'number' ? `ws://127.0.0.1:${origin}` : origin.replace(/^http/, 'ws');
  const headers: Record<string, string> = {
    'Content-Security-Policy':
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ${endpoint}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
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
 * In-memory store for the web bridge's admin secret and secret redaction.
 */
export class WebAuthStore {
  readonly adminSecret: string;

  constructor(options: WebAuthStoreOptions = {}) {
    if (options.adminSecret !== undefined && options.adminSecret.length === 0) {
      throw new RangeError('adminSecret must be a non-empty string');
    }
    this.adminSecret = options.adminSecret ?? generateToken();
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

// Use distinct headers so Node's normal merging/discarding cannot hide duplicates.
// Forwarded headers are never a source of authority, even from a loopback proxy.
export function validBrowserRequest(req: IncomingMessage, origin: string, requireOrigin: boolean): boolean {
  const headers = req.headersDistinct;
  for (const name of ['origin', 'sec-fetch-site', 'cookie', 'authorization', 'content-type', 'x-tilde-request',
    'upgrade', 'sec-websocket-key', 'sec-websocket-version']) {
    if ((headers[name]?.length ?? 0) > 1) return false;
  }
  return (req.headers.origin === origin || (!requireOrigin && req.headers.origin === undefined)) &&
    validateFetchSite(headers['sec-fetch-site']?.[0]);
}
