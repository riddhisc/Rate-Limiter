import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MfaKeyError, SecretBox, loadSecretBox, parseKey } from "./mfa-crypto.js";

const key = (): string => randomBytes(32).toString("base64");
const failure = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
};

describe("SecretBox", () => {
  const box = new SecretBox(new Map([[1, randomBytes(32)]]), 1);

  it("round-trips a secret and never stores it in the clear", () => {
    const sealed = box.seal("JBSWY3DPEHPK3PXP", "user-1");
    expect(sealed.keyVersion).toBe(1);
    expect(sealed.ciphertext).not.toContain("JBSWY3DPEHPK3PXP");
    expect(box.open(sealed, "user-1")).toBe("JBSWY3DPEHPK3PXP");
  });

  it("uses a fresh random nonce every time", () => {
    const a = box.seal("same secret", "user-1").ciphertext;
    const b = box.seal("same secret", "user-1").ciphertext;
    expect(a).not.toBe(b);
  });

  it("refuses a changed ciphertext", () => {
    const sealed = box.seal("secret value", "user-1");
    const [iv = "", tag = "", body = ""] = sealed.ciphertext.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const tampered = [iv, tag, flipped.toString("base64url")].join(".");
    expect(failure(() => box.open({ ...sealed, ciphertext: tampered }, "user-1"))).toBeInstanceOf(
      MfaKeyError,
    );
    expect(
      failure(() => box.open({ ...sealed, ciphertext: "not.valid" }, "user-1")),
    ).toBeInstanceOf(MfaKeyError);
  });

  it("does not open for another user, so a copied row is useless", () => {
    const sealed = box.seal("secret value", "user-1");
    expect(failure(() => box.open(sealed, "user-2"))).toBeInstanceOf(MfaKeyError);
  });

  it("does not open with a different key", () => {
    const sealed = box.seal("secret value", "user-1");
    const other = new SecretBox(new Map([[1, randomBytes(32)]]), 1);
    expect(failure(() => other.open(sealed, "user-1"))).toBeInstanceOf(MfaKeyError);
  });

  it("opens secrets sealed with an older key during a rotation, and marks them stale", () => {
    const oldKey = randomBytes(32);
    const oldBox = new SecretBox(new Map([[1, oldKey]]), 1);
    const sealedOld = oldBox.seal("secret value", "user-1");
    const rotated = new SecretBox(
      new Map([
        [1, oldKey],
        [2, randomBytes(32)],
      ]),
      2,
    );
    expect(rotated.open(sealedOld, "user-1")).toBe("secret value");
    expect(rotated.isStale(sealedOld)).toBe(true);
    const fresh = rotated.seal("secret value", "user-1");
    expect(fresh.keyVersion).toBe(2);
    expect(rotated.isStale(fresh)).toBe(false);
  });

  it("says a key version is missing without leaking anything else", () => {
    const sealed = box.seal("secret value", "user-1");
    const error = failure(() => box.open({ ...sealed, keyVersion: 7 }, "user-1")) as Error;
    expect(error).toBeInstanceOf(MfaKeyError);
    expect(error.message).toBe("key version 7 is not available");
  });
});

describe("loading the key from the environment", () => {
  it("accepts 32 random bytes in base64", () => {
    const { box, warning } = loadSecretBox({ MFA_ENCRYPTION_KEY: key() }, true);
    expect(warning).toBeUndefined();
    expect(box.currentVersion).toBe(1);
  });

  it("refuses to start in production without a key", () => {
    expect(failure(() => loadSecretBox({}, true))).toBeInstanceOf(MfaKeyError);
    expect(failure(() => loadSecretBox({ MFA_ENCRYPTION_KEY: "  " }, true))).toBeInstanceOf(
      MfaKeyError,
    );
  });

  it("uses a fixed development key, with a warning, outside production", () => {
    const first = loadSecretBox({}, false);
    expect(first.warning).toMatch(/development key/);
    const second = loadSecretBox({}, false);
    // Fixed: a secret sealed by one start-up opens after a restart.
    expect(second.box.open(first.box.seal("abc", "u"), "u")).toBe("abc");
  });

  it("rejects a malformed key everywhere, without printing it", () => {
    const bad = [
      "short",
      randomBytes(16).toString("base64"),
      randomBytes(48).toString("base64"),
      `${key()}!`,
      "%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%",
    ];
    for (const value of bad)
      for (const production of [true, false]) {
        const error = failure(() =>
          loadSecretBox({ MFA_ENCRYPTION_KEY: value }, production),
        ) as Error;
        expect(error).toBeInstanceOf(MfaKeyError);
        expect(error.message).not.toContain(value);
      }
    expect(failure(() => parseKey("X", "not base64!"))).toBeInstanceOf(MfaKeyError);
  });

  it("supports a previous key for rotation, with its own version", () => {
    const oldKey = key();
    const before = loadSecretBox({ MFA_ENCRYPTION_KEY: oldKey }, true).box;
    const sealed = before.seal("secret value", "u");
    const { box } = loadSecretBox(
      {
        MFA_ENCRYPTION_KEY: key(),
        MFA_KEY_VERSION: "2",
        MFA_ENCRYPTION_KEY_PREVIOUS: oldKey,
        MFA_KEY_VERSION_PREVIOUS: "1",
      },
      true,
    );
    expect(box.currentVersion).toBe(2);
    expect(box.open(sealed, "u")).toBe("secret value");
  });

  it("rejects an inconsistent rotation set-up", () => {
    const withPrevious = (extra: Record<string, string>) => () =>
      loadSecretBox(
        { MFA_ENCRYPTION_KEY: key(), MFA_ENCRYPTION_KEY_PREVIOUS: key(), ...extra },
        true,
      );
    expect(failure(withPrevious({}))).toBeInstanceOf(MfaKeyError); // previous version missing
    expect(failure(withPrevious({ MFA_KEY_VERSION_PREVIOUS: "1" }))).toBeInstanceOf(MfaKeyError); // same as current
    expect(
      failure(withPrevious({ MFA_KEY_VERSION: "0", MFA_KEY_VERSION_PREVIOUS: "5" })),
    ).toBeInstanceOf(MfaKeyError);
  });
});
