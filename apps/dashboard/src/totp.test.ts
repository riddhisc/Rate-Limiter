import { describe, expect, it } from "vitest";
import {
  RECOVERY_ALPHABET,
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  hotp,
  normaliseCode,
  normaliseRecoveryCode,
  otpauthUri,
  stepAt,
  verifyTotp,
} from "./totp.js";

/** RFC 6238 appendix B: the SHA-1 secret is the ASCII text 12345678901234567890. */
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");
const RFC_BASE32 = base32Encode(RFC_SECRET);
const VECTORS: readonly [seconds: number, eightDigits: string][] = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];

describe("TOTP against the RFC 6238 test vectors", () => {
  it("produces the published 8 digit codes", () => {
    for (const [seconds, expected] of VECTORS)
      expect(hotp(RFC_SECRET, Math.floor(seconds / 30), 8)).toBe(expected);
  });

  it("accepts the 6 digit form of each (the last six digits) at that time", () => {
    for (const [seconds, expected] of VECTORS)
      expect(verifyTotp(RFC_BASE32, expected.slice(2), seconds * 1000, null)).toEqual({
        ok: true,
        step: Math.floor(seconds / 30),
      });
  });

  it("matches the RFC 4226 counter vectors too", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314"];
    expected.forEach((code, counter) => {
      expect(hotp(RFC_SECRET, counter)).toBe(code);
    });
  });
});

describe("verifying a code", () => {
  const at = 1_700_000_000_000;
  const step = stepAt(at);
  const code = (s: number): string => hotp(base32Decode(RFC_BASE32), s);

  it("accepts the current step and one step of drift either way, and reports the step", () => {
    expect(verifyTotp(RFC_BASE32, code(step), at, null)).toEqual({ ok: true, step });
    expect(verifyTotp(RFC_BASE32, code(step - 1), at, null)).toEqual({ ok: true, step: step - 1 });
    expect(verifyTotp(RFC_BASE32, code(step + 1), at, null)).toEqual({ ok: true, step: step + 1 });
  });

  it("refuses two or more steps of drift", () => {
    expect(verifyTotp(RFC_BASE32, code(step - 2), at, null)).toEqual({ ok: false });
    expect(verifyTotp(RFC_BASE32, code(step + 2), at, null)).toEqual({ ok: false });
    expect(verifyTotp(RFC_BASE32, code(step - 20), at, null)).toEqual({ ok: false });
  });

  it("refuses a wrong code", () => {
    const right = code(step);
    const wrong = right === "000000" ? "000001" : "000000";
    expect(verifyTotp(RFC_BASE32, wrong, at, null)).toEqual({ ok: false });
  });

  it("refuses a code that was already used, and anything older than the last used step", () => {
    expect(verifyTotp(RFC_BASE32, code(step), at, step)).toEqual({ ok: false }); // replay
    expect(verifyTotp(RFC_BASE32, code(step - 1), at, step)).toEqual({ ok: false }); // older
    expect(verifyTotp(RFC_BASE32, code(step + 1), at, step)).toEqual({ ok: true, step: step + 1 });
    expect(verifyTotp(RFC_BASE32, code(step), at, step - 1)).toEqual({ ok: true, step });
  });

  it("refuses input of the wrong length or with anything but digits", () => {
    const right = code(step);
    for (const bad of [
      "",
      right.slice(0, 5),
      `${right}0`,
      `${right.slice(0, 5)}x`,
      "12 34 5",
      "abcdef",
      "١٢٣٤٥٦", // Arabic-Indic digits
      "12345\u0000",
      "+12345",
      "1e5000",
    ])
      expect(verifyTotp(RFC_BASE32, bad, at, null)).toEqual({ ok: false });
  });

  it("tolerates the spaces and dashes people type between groups", () => {
    const right = code(step);
    expect(normaliseCode(`${right.slice(0, 3)} ${right.slice(3)}`)).toBe(right);
    expect(normaliseCode(` ${right.slice(0, 3)}-${right.slice(3)} `)).toBe(right);
    expect(verifyTotp(RFC_BASE32, `${right.slice(0, 3)} ${right.slice(3)}`, at, null)).toEqual({
      ok: true,
      step,
    });
  });
});

describe("secrets and links", () => {
  it("makes a 20 byte secret as 32 base32 characters, different every time", () => {
    const a = generateTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(a)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(a);
  });

  it("round-trips base32 and refuses other characters", () => {
    const bytes = Buffer.from([0, 1, 2, 253, 254, 255, 128]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI"); // RFC 4648 vector
    expect(() => base32Decode("not-base32!")).toThrow();
  });

  it("builds the otpauth link with the issuer and the account", () => {
    const uri = otpauthUri("JBSWY3DPEHPK3PXP", "ada+test@example.com");
    expect(uri.startsWith("otpauth://totp/Gatekeeper:ada%2Btest%40example.com?")).toBe(true);
    const query = new URL(uri).searchParams;
    expect(query.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(query.get("issuer")).toBe("Gatekeeper");
    expect(query.get("algorithm")).toBe("SHA1");
    expect(query.get("digits")).toBe("6");
    expect(query.get("period")).toBe("30");
  });
});

describe("recovery codes", () => {
  it("makes ten different codes of ten unambiguous characters, shown in two groups of five", () => {
    const { display, hashes } = generateRecoveryCodes();
    expect(display).toHaveLength(10);
    expect(new Set(display).size).toBe(10);
    expect(new Set(hashes).size).toBe(10);
    for (const shown of display) {
      expect(shown).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
      for (const ch of shown.replace("-", "")) expect(RECOVERY_ALPHABET.includes(ch)).toBe(true);
      expect(shown).not.toMatch(/[01ILO]/);
    }
  });

  it("stores only hashes, which match what the user types in any case and spacing", () => {
    const { display, hashes } = generateRecoveryCodes();
    const first = display[0] ?? "";
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(hashes)).not.toContain(first.replace("-", ""));
    for (const typed of [
      first,
      first.toLowerCase(),
      first.replace("-", " "),
      first.replace("-", ""),
    ]) {
      const normalised = normaliseRecoveryCode(typed);
      expect(normalised).not.toBeNull();
      expect(hashRecoveryCode(normalised ?? "")).toBe(hashes[0]);
    }
  });

  it("refuses anything that cannot be a code", () => {
    for (const bad of [
      "",
      "ABCDE",
      "ABCDE-FGHJK-M",
      "ABCDE-FGHJ0",
      "ABCDE-FGHJ1",
      "ABCDE-FGHJ!",
      "ÅBCDE-FGHJK",
    ])
      expect(normaliseRecoveryCode(bad)).toBeNull();
  });

  it("draws from the whole alphabet and nothing else", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++)
      for (const shown of generateRecoveryCodes().display)
        for (const ch of shown.replace("-", "")) seen.add(ch);
    expect([...seen].sort().join("")).toBe(Array.from(RECOVERY_ALPHABET).sort().join(""));
  });
});
