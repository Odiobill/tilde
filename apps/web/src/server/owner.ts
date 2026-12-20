import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function matches(value: string, expected: string): boolean {
  return timingSafeEqual(Buffer.from(digest(value)), Buffer.from(expected));
}

export function newCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(randomBytes(12), byte => alphabet[byte & 31]).join('').match(/.{4}/g)!.join('-');
}

export interface Verifier {
  version: 1;
  salt: string;
  hash: string;
}

// v1 parameters are fixed so persisted input cannot raise the work factor.
let busy = 0;
async function derive(password: string, salt: string): Promise<Buffer> {
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error('Use at least 12 characters and at most 1024 bytes');
  }
  if (busy >= 2) throw new Error('Authentication busy, try again');
  busy++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 ** 2 },
        (error, key) => error ? reject(new Error('Authentication unavailable')) : resolve(key));
    });
  } finally {
    busy--;
  }
}

export async function makeVerifier(password: string): Promise<Verifier> {
  const salt = randomBytes(16).toString('hex');
  return { version: 1, salt, hash: (await derive(password, salt)).toString('hex') };
}

export async function verify(password: string, verifier: Verifier): Promise<boolean> {
  if (verifier.version !== 1) throw new Error('Unsupported password verifier');
  return timingSafeEqual(await derive(password, verifier.salt), Buffer.from(verifier.hash, 'hex'));
}
