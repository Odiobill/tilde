import { isIPv4 } from 'node:net';

export interface WebOptions {
  port?: number;
  bind?: string;
  publicUrl?: string;
  allowInsecureHttp?: boolean;
  local?: boolean;
}

export type WebPolicy =
  | { mode: 'local'; bind: '127.0.0.1'; port: number; origin: string | undefined }
  | { mode: 'proxy'; bind: '127.0.0.1'; port: number; origin: string }
  | { mode: 'direct'; bind: string; port: number; origin: string };

const LOOPBACK = '127.0.0.1';

function proxyOrigin(value: string): string {
  // Check raw syntax before URL normalization can hide empty queries, paths,
  // credentials, escaped separators or other ambiguous inputs.
  if (!/^https:\/\/[^\s/@?#\\%*\[\]]+\/?$/i.test(value)) {
    throw new Error('Public URL must be an HTTPS site-root URL');
  }
  const url = new URL(value);
  if (!url.hostname || url.port === '0') {
    throw new Error('Public URL must have a valid HTTPS authority');
  }
  return url.origin;
}

export function resolveWebPolicy(input: WebOptions): WebPolicy {
  const { port = 0, bind = LOOPBACK, publicUrl, allowInsecureHttp = false, local = false } = input;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Web port must be an integer from 0 to 65535');
  }
  if (typeof bind !== 'string' || typeof allowInsecureHttp !== 'boolean' || typeof local !== 'boolean') {
    throw new Error('Invalid web access options');
  }
  if (publicUrl !== undefined) {
    if (typeof publicUrl !== 'string' || bind !== LOOPBACK || allowInsecureHttp || local || port === 0) {
      throw new Error('HTTPS proxy mode requires a fixed loopback port and no conflicting flags');
    }
    return { mode: 'proxy', bind: LOOPBACK, port, origin: proxyOrigin(publicUrl) };
  }
  if (bind === LOOPBACK && !allowInsecureHttp) {
    return { mode: 'local', bind: LOOPBACK, port, origin: port === 0 ? undefined : new URL(`http://${LOOPBACK}:${port}`).origin };
  }
  const firstOctet = Number(bind.split('.')[0]);
  if (local || !allowInsecureHttp || port === 0 || !isIPv4(bind) || firstOctet === 0 || firstOctet === 127 || firstOctet >= 224) {
    throw new Error('Direct HTTP requires a specific non-loopback unicast IPv4 address, a fixed port and explicit insecure HTTP opt-in');
  }
  return { mode: 'direct', bind, port, origin: new URL(`http://${bind}:${port}`).origin };
}

/** Validate persisted policy by resolving its options again and comparing the canonical result. */
export function validateWebPolicy(value: unknown): WebPolicy {
  if (!value || typeof value !== 'object') throw new Error('Invalid saved web policy');
  const saved = value as Partial<WebPolicy>;
  if (typeof saved.port !== 'number' || typeof saved.bind !== 'string') {
    throw new Error('Invalid saved web policy');
  }
  const policy = resolveWebPolicy({
    bind: saved.bind,
    port: saved.port,
    publicUrl: saved.mode === 'proxy' ? saved.origin : undefined,
    allowInsecureHttp: saved.mode === 'direct',
    local: saved.mode === 'local',
  });
  if (policy.mode !== saved.mode || policy.origin !== saved.origin) {
    throw new Error('Invalid saved web policy');
  }
  return policy;
}
