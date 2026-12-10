import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "./passwords.js";

describe("passwords", () => {
  it("accepts the right password and rejects others", async () => {
    const stored = await hashPassword("correct horse battery");
    expect(stored.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct horse battery", stored)).toBe(true);
    expect(await verifyPassword("correct horse batterz", stored)).toBe(false);
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("salts every hash and never stores the password", async () => {
    const a = await hashPassword("same password here");
    const b = await hashPassword("same password here");
    expect(a).not.toBe(b);
    expect(a).not.toContain("same password here");
  });

  it("treats equivalent unicode spellings as the same password", async () => {
    const stored = await hashPassword("café-password");
    expect(await verifyPassword("café-password", stored)).toBe(true);
  });

  it("refuses malformed or dangerous stored values instead of throwing", async () => {
    for (const bad of [
      "",
      "plain",
      "bcrypt$1$2$3$4$5",
      "scrypt$1$8$1$c2FsdA==$aGFzaA==",
      "scrypt$99999999$8$1$c2FsdA==$aGFzaA==",
      "scrypt$16384$8$1$$",
    ])
      expect(await verifyPassword("anything", bad)).toBe(false);
  });
});
