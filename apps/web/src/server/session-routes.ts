import type { IncomingMessage } from 'node:http';
import type { WebPolicy } from './access-policy.js';
import type { AccessStore } from './access-store.js';
import { clearSessionCookie, clearSetupCookie, readSetupCookie, setupCookie, type Sessions } from './sessions.js';

const MAX_BODY_BYTES = 16 * 1024;

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return 413;
    }
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Don't disclose any part of the submitted credentials in parse errors.
  }
  return 400;
}

function deviceLabel(agent = '') {
  if (/Edg[AiOS]*\//.test(agent)) return 'Edge';
  if (/Firefox|FxiOS/.test(agent)) return 'Firefox';
  if (/Chrome|CriOS/.test(agent)) return 'Chrome';
  if (/Safari/.test(agent)) return 'Safari';
  return 'Browser';
}

interface Response {
  status: number;
  payload: unknown;
  cookies?: string[];
}
function failure(status: number): Response {
  return { status, payload: { error: 'Request denied' } };
}
function success(...cookies: string[]): Response {
  return { status: 200, payload: { ok: true }, cookies };
}

/** Called only after Host, Origin and fetch metadata checks. */
export async function sessionRoute(
  req: IncomingMessage, policy: WebPolicy, store?: AccessStore, sessions?: Sessions,
): Promise<Response> {
  const path = req.url;
  const header = req.headers.cookie;
  if (req.method === 'GET' && path === '/api/session') {
    const phase = policy.mode === 'local' ? 'local'
      : sessions?.resolve(header) ? 'ready' : store?.claimed ? 'login' : 'claim';
    return { status: 200, payload: { mode: policy.mode, stableUrl: policy.port !== 0, phase } };
  }
  if (policy.mode === 'local' || !store || !sessions) return failure(404);
  if (req.method === 'GET' && path === '/api/session/devices') {
    const current = sessions.resolve(header);
    if (!current) return failure(401);
    return { status: 200, payload: { currentId: current.id, devices: sessions.list() } };
  }
  if (req.method !== 'POST') return failure(405);
  if (req.headers['x-tilde-request'] !== '1' ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    return failure(403);
  }
  const body = await readBody(req);
  if (typeof body === 'number') return failure(body);
  if (JSON.stringify(store.policy) !== JSON.stringify(policy)) return failure(403);

  const clear = [clearSessionCookie(policy), clearSetupCookie(policy)];
  try {
    if (path === '/api/session/claim') {
      if (typeof body.code !== 'string') return failure(400);
      return success(setupCookie(policy, store.exchangeCode(body.code)));
    }
    if (path === '/api/session/create' || path === '/api/session/login') {
      const create = path === '/api/session/create';
      const { password, remember = false } = body;
      if (typeof password !== 'string' || typeof remember !== 'boolean' ||
          (remember && (create || policy.mode !== 'proxy'))) return failure(400);
      const grant = readSetupCookie(policy, header);
      if (create && !grant) return failure(401);
      const revision = create ? await store.createOwner(grant!, password) : await store.verifyOwner(password);
      const issued = sessions.issue(revision, remember, deviceLabel(req.headers['user-agent']));
      return success(issued.cookie, clearSetupCookie(policy));
    }

    const current = sessions.resolve(header);
    if (!current) return failure(401);
    switch (path) {
      case '/api/session/logout':
        sessions.revoke(current.id);
        return success(...clear);
      case '/api/session/password':
        if (typeof body.current !== 'string' || typeof body.next !== 'string') return failure(400);
        await store.changePassword(body.current, body.next);
        return success(...clear);
      case '/api/session/revoke':
        if (typeof body.id !== 'string') return failure(400);
        sessions.revoke(body.id);
        return body.id === current.id ? success(...clear) : success();
      case '/api/session/revoke-others':
        sessions.revokeOthers(current.id);
        return success();
      default:
        return failure(404);
    }
  } catch (error) {
    // Only classify known failures. Never include a storage or verifier exception in the response.
    return failure(error instanceof Error && error.message === 'Too many attempts, try again later' ? 429 : 401);
  }
}
