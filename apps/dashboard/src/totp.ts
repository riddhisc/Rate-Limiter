import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** RFC 6238 time-based one-time passwords with HMAC-SHA1, 30 second steps and 6 digits. */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** A code from one step before or after the current one is accepted, for clock drift. */
export const TOTP_DRIFT_STEPS = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32.charAt((value << (5 - bits)) & 31);
  return out;
}

/** Decodes base32 (any case, no padding needed). Throws on a character outside the alphabet. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const index = BASE32.indexOf(ch);
    if (index < 0) throw new Error("not base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random 20 byte secret (the size RFC 4226 recommends), as base32 text. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The link authenticator apps understand. Shown as text; no QR code is generated. */
export function otpauthUri(secret: string, account: string, issuer = "Gatekeeper"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/** RFC 4226 HOTP for one counter value. Exported so the RFC test vectors can check it. */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(message).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    (((mac[offset + 1] ?? 0) & 0xff) << 16) |
    (((mac[offset + 2] ?? 0) & 0xff) << 8) |
    ((mac[offset + 3] ?? 0) & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export const stepAt = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

/** Digits only, with the spaces people type between groups removed. Null when it cannot be a code. */
export function normaliseCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, "");
  return /^[0-9]{6}$/.test(code) ? code : null;
}

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
};

export type TotpResult = { readonly ok: true; readonly step: number } | { readonly ok: false };

/**
 * Checks a code against the secret. Every step in the drift window is always computed and
 * compared in constant time, so the time taken does not show which step matched. A match is
 * refused unless its step is newer than `lastUsedStep`, so a code (and anything older) cannot be
 * used twice. On success the caller must store the returned step, atomically.
 */
export function verifyTotp(
  secretBase32: string,
  input: string,
  nowMs: number,
  lastUsedStep: number | null,
): TotpResult {
  const code = normaliseCode(input);
  if (code === null) return { ok: false };
  const secret = base32Decode(secretBase32);
  const current = stepAt(nowMs);
  let best = -1;
  for (let step = current - TOTP_DRIFT_STEPS; step <= current + TOTP_DRIFT_STEPS; step++) {
    const matches = same(hotp(secret, step), code);
    const fresh = lastUsedStep === null || step > lastUsedStep;
    if (matches && fresh && step > best) best = step;
  }
  return best < 0 ? { ok: false } : { ok: true, step: best };
}

// ---- recovery codes ------------------------------------------------------------------------

/** No 0/O, 1/I/L: letters and digits that cannot be mistaken for each other when written down. */
export const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const RECOVERY_CODE_LENGTH = 10;
export const RECOVERY_CODE_COUNT = 10;

function randomFrom(alphabet: string, length: number): string {
  // Reject bytes that would make some characters likelier than others.
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < limit && out.length < length) out += alphabet.charAt(byte % alphabet.length);
    }
  }
  return out;
}

/** The form that is hashed: upper case, no spaces or dashes. Null when it cannot be a code. */
export function normaliseRecoveryCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, "").toUpperCase();
  if (code.length !== RECOVERY_CODE_LENGTH) return null;
  for (const ch of code) if (!RECOVERY_ALPHABET.includes(ch)) return null;
  return code;
}

export const hashRecoveryCode = (normalised: string): string =>
  createHash("sha256").update(normalised).digest("hex");

export interface NewRecoveryCodes {
  /** Shown to the user once, in groups of five. */
  readonly display: readonly string[];
  /** What is stored. */
  readonly hashes: readonly string[];
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): NewRecoveryCodes {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(randomFrom(RECOVERY_ALPHABET, RECOVERY_CODE_LENGTH));
  const list = [...codes];
  return {
    display: list.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`),
    hashes: list.map(hashRecoveryCode),
  };
}
