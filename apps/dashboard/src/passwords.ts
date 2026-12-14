import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Cost of a new hash. OWASP's first choice is N=2^17, r=8, p=1 (128 MiB, about 370 ms measured on a
 * 2-core server). This uses N=2^16 (64 MiB, about 240 ms) because Node runs up to four hashes at
 * once and the free Render plan has 512 MiB in total: four at 2^17 would not fit. A stronger cost
 * can be set here later; accounts are upgraded the next time their owner signs in.
 */
export const SCRYPT_COST = { N: 65_536, r: 8, p: 1 } as const;
const { N, r: R, p: P } = SCRYPT_COST;
const KEY_LENGTH = 64;
/** Largest N a stored hash may name, so a bad row cannot make the server allocate gigabytes. */
const MAX_N = 1 << 17;

function derive(
  password: string,
  salt: Buffer,
  length: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, length, options, (error, key) => {
      if (error === null) resolve(key);
      else reject(error);
    });
  });
}

const maxmem = (n: number, r: number): number => 256 * n * r;

/** `scrypt$N$r$p$salt$hash`, with the parameters stored so they can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, KEY_LENGTH, {
    N,
    r: R,
    p: P,
    maxmem: maxmem(N, R),
  });
  return `scrypt$${String(N)}$${String(R)}$${String(P)}$${salt.toString("base64")}$${key.toString("base64")}`;
}

interface Parsed {
  readonly n: number;
  readonly r: number;
  readonly p: number;
  readonly parts: readonly string[];
}

function parse(stored: string): Parsed | null {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![n, r, p].every(Number.isInteger) || n < 2 || n > MAX_N || r < 1 || r > 16 || p < 1 || p > 4)
    return null;
  return { n, r, p, parts };
}

/** True when a valid stored hash was made with weaker settings than a new one would use. */
export function needsRehash(stored: string): boolean {
  const parsed = parse(stored);
  return parsed !== null && (parsed.n < N || parsed.r < R || parsed.p < P);
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (parsed === null) return false;
  const { n, r, p, parts } = parsed;
  const salt = Buffer.from(parts[4] ?? "", "base64");
  const expected = Buffer.from(parts[5] ?? "", "base64");
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = await derive(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: maxmem(n, r),
  });
  return timingSafeEqual(actual, expected);
}
