import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Hash de contraseñas con scrypt (memory-hard, incluido en Node, sin
 * dependencias nativas). Formato: scrypt$N$r$p$salt_b64$hash_b64
 * N=2^15, r=8, p=1 → ~32 MiB por hash.
 */
const N = 32768;
const R = 8;
const P = 1;
const KEYLEN = 64;
const MAXMEM = 128 * N * R * 2;

function scrypt(pw: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(pw.normalize('NFKC'), salt, keylen, opts, (e, k) => (e ? reject(e) : resolve(k))));
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pw, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, 'base64');
  const nN = Number(n);
  const nR = Number(r);
  const nP = Number(p);
  if (!Number.isInteger(nN) || nN < 1024 || nN > 1 << 20 || !Number.isInteger(nR) || !Number.isInteger(nP)) return false;
  const actual = await scrypt(pw, Buffer.from(saltB64, 'base64'), expected.length, { N: nN, r: nR, p: nP, maxmem: 128 * nN * nR * 2 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Hash ficticio para igualar el tiempo de respuesta cuando el usuario no existe. */
let dummy: string | null = null;
export async function dummyVerify(pw: string): Promise<void> {
  dummy ??= await hashPassword('dogpanel-dummy-password');
  await verifyPassword(pw, dummy);
}

/** Genera una contraseña aleatoria compatible con servicePasswordSchema. */
export function randomServicePassword(len = 24): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.!@#%+=';
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  return out;
}
