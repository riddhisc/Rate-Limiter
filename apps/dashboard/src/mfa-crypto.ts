import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** The key is missing, malformed or unknown. Messages never contain a key or a secret. */
export class MfaKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MfaKeyError";
  }
}

export interface SealedSecret {
  readonly ciphertext: string;
  readonly keyVersion: number;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Exactly 32 bytes in standard base64, or an error that names the variable but not the value. */
export function parseKey(name: string, value: string): Buffer {
  const trimmed = value.trim();
  const key = Buffer.from(trimmed, "base64");
  if (key.length !== KEY_BYTES || key.toString("base64") !== trimmed)
    throw new MfaKeyError(`${name} must be 32 random bytes encoded as base64 (44 characters)`);
  return key;
}

function parseVersion(name: string, value: string | undefined, fallback: number | null): number {
  if (value === undefined || value.trim() === "") {
    if (fallback === null) throw new MfaKeyError(`${name} is required`);
    return fallback;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000)
    throw new MfaKeyError(`${name} must be a positive whole number`);
  return n;
}

/**
 * Encrypts second-factor secrets with AES-256-GCM. Each secret is bound to its owner (the user id
 * is authenticated data), so a stolen ciphertext cannot be moved to another account, and to the key
 * version that made it. Several keys can be held so that a new key can be introduced while secrets
 * sealed with the old one still open.
 */
export class SecretBox {
  constructor(
    private readonly keys: ReadonlyMap<number, Buffer>,
    readonly currentVersion: number,
  ) {
    if (!keys.has(currentVersion)) throw new MfaKeyError("the current key version has no key");
    for (const key of keys.values())
      if (key.length !== KEY_BYTES) throw new MfaKeyError("keys must be 32 bytes");
  }

  private static aad(userId: string, keyVersion: number): Buffer {
    return Buffer.from(`gatekeeper-mfa:${userId}:${String(keyVersion)}`, "utf8");
  }

  seal(plaintext: string, userId: string): SealedSecret {
    const key = this.keys.get(this.currentVersion);
    if (key === undefined) throw new MfaKeyError("the current key version has no key");
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(SecretBox.aad(userId, this.currentVersion));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext: [iv, tag, body].map((b) => b.toString("base64url")).join("."),
      keyVersion: this.currentVersion,
    };
  }

  /** Throws MfaKeyError for an unknown key version, and when the value was changed or is not this user's. */
  open(sealed: SealedSecret, userId: string): string {
    const key = this.keys.get(sealed.keyVersion);
    if (key === undefined)
      throw new MfaKeyError(`key version ${String(sealed.keyVersion)} is not available`);
    const parts = sealed.ciphertext.split(".");
    const [iv, tag, body] = parts.map((p) => Buffer.from(p, "base64url"));
    if (
      parts.length !== 3 ||
      iv === undefined ||
      tag === undefined ||
      body === undefined ||
      iv.length !== IV_BYTES ||
      tag.length !== TAG_BYTES
    )
      throw new MfaKeyError("the stored secret cannot be read");
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(SecretBox.aad(userId, sealed.keyVersion));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      throw new MfaKeyError("the stored secret cannot be read");
    }
  }

  /** True when this secret was sealed with an older key than the current one. */
  isStale(sealed: SealedSecret): boolean {
    return sealed.keyVersion !== this.currentVersion;
  }
}

export interface LoadedKeys {
  readonly box: SecretBox;
  /** Set when a development key is in use; the caller should log it once. */
  readonly warning?: string;
}

/** A fixed key for local development only. It is public, so it protects nothing. */
const DEVELOPMENT_KEY = createHash("sha256").update("gatekeeper-development-only-mfa-key").digest();

/**
 * Reads the keys from the environment.
 *   MFA_ENCRYPTION_KEY            32 bytes, base64. Required in production.
 *   MFA_KEY_VERSION               its version, default 1.
 *   MFA_ENCRYPTION_KEY_PREVIOUS   an older key that existing secrets may still be sealed with.
 *   MFA_KEY_VERSION_PREVIOUS      its version (required with the previous key).
 * In production a missing or malformed key stops start-up. Outside production a missing key
 * gives the fixed development key and a warning; a malformed key is still an error.
 */
export function loadSecretBox(
  env: Readonly<Record<string, string | undefined>>,
  production: boolean,
): LoadedKeys {
  const raw = env.MFA_ENCRYPTION_KEY;
  if (raw === undefined || raw.trim() === "") {
    if (production)
      throw new MfaKeyError(
        "MFA_ENCRYPTION_KEY is required in production (32 random bytes, base64; see docs/runbooks/deploy-dashboard.md)",
      );
    return {
      box: new SecretBox(new Map([[1, DEVELOPMENT_KEY]]), 1),
      warning:
        "MFA_ENCRYPTION_KEY is not set: using a fixed development key. Never do this with real accounts.",
    };
  }
  const current = parseVersion("MFA_KEY_VERSION", env.MFA_KEY_VERSION, 1);
  const keys = new Map<number, Buffer>([[current, parseKey("MFA_ENCRYPTION_KEY", raw)]]);
  const previous = env.MFA_ENCRYPTION_KEY_PREVIOUS;
  if (previous !== undefined && previous.trim() !== "") {
    const version = parseVersion("MFA_KEY_VERSION_PREVIOUS", env.MFA_KEY_VERSION_PREVIOUS, null);
    if (version === current)
      throw new MfaKeyError("MFA_KEY_VERSION_PREVIOUS must differ from MFA_KEY_VERSION");
    keys.set(version, parseKey("MFA_ENCRYPTION_KEY_PREVIOUS", previous));
  }
  return { box: new SecretBox(keys, current) };
}
