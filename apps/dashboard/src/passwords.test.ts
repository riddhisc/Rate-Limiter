import { randomBytes, scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ValidationFailedError } from "@gatekeeper/control-plane";
import { MemoryAuthStore } from "./auth-store.js";
import { AuthService, InvalidCredentialsError } from "./auth.js";
import { COMMON_PASSWORD_COUNT, isCommonPassword } from "./common-passwords.js";
import { SCRYPT_COST, hashPassword, needsRehash, verifyPassword } from "./passwords.js";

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

/** A hash made the way the first version did, with a weaker cost. */
function legacyHash(password: string, n = 32_768): string {
  const salt = randomBytes(16);
  const key = scryptSync(password.normalize("NFKC"), salt, 64, {
    N: n,
    r: 8,
    p: 1,
    maxmem: 256 * n * 8,
  });
  return `scrypt$${String(n)}$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
}

const PASSWORD = "an uncommon pass phrase";
const newUser = (hash: string, email = "ada@example.com") => ({
  id: "u1",
  email,
  passwordHash: hash,
  createdAt: 1,
  emailVerifiedAt: null,
});

describe("password cost", () => {
  it("new hashes use the current cost, which is stronger than the first version's", async () => {
    const stored = await hashPassword(PASSWORD);
    const [, n, r, p] = stored.split("$");
    expect([Number(n), Number(r), Number(p)]).toEqual([
      SCRYPT_COST.N,
      SCRYPT_COST.r,
      SCRYPT_COST.p,
    ]);
    expect(SCRYPT_COST.N).toBeGreaterThan(32_768);
    expect(needsRehash(stored)).toBe(false);
  });

  it("recognises weaker stored hashes, and ignores values it cannot read", () => {
    expect(needsRehash(legacyHash(PASSWORD))).toBe(true);
    expect(needsRehash(legacyHash(PASSWORD, 65_536))).toBe(false);
    expect(needsRehash(legacyHash(PASSWORD, 131_072))).toBe(false); // stronger is left alone
    for (const bad of ["", "plain", "scrypt$99999999$8$1$c2FsdA==$aGFzaA=="])
      expect(needsRehash(bad)).toBe(false);
  });

  it("still verifies a hash made with the old cost", async () => {
    const old = legacyHash(PASSWORD);
    expect(await verifyPassword(PASSWORD, old)).toBe(true);
    expect(await verifyPassword("not the password", old)).toBe(false);
  });

  it("still refuses a stored cost above the guard", async () => {
    expect(await verifyPassword("x", "scrypt$262144$8$1$c2FsdA==$aGFzaA==")).toBe(false);
  });
});

describe("upgrading old hashes on login", () => {
  it("rehashes with the current cost after a correct login, and the password keeps working", async () => {
    const store = new MemoryAuthStore();
    const auth = new AuthService({ store });
    const old = legacyHash(PASSWORD);
    await store.createUser(newUser(old));
    expect((await auth.login("ada@example.com", PASSWORD)).user.email).toBe("ada@example.com");
    const after = (await store.findUserByEmail("ada@example.com"))?.passwordHash ?? "";
    expect(after).not.toBe(old);
    expect(needsRehash(after)).toBe(false);
    await auth.login("ada@example.com", PASSWORD);
    expect((await store.findUserByEmail("ada@example.com"))?.passwordHash).toBe(after); // not again
  });

  it("does not rehash after a wrong password", async () => {
    const store = new MemoryAuthStore();
    const auth = new AuthService({ store });
    const old = legacyHash(PASSWORD);
    await store.createUser(newUser(old));
    await expect(auth.login("ada@example.com", "wrong password here")).rejects.toThrow(
      InvalidCredentialsError,
    );
    expect((await store.findUserByEmail("ada@example.com"))?.passwordHash).toBe(old);
  });

  it("a failed upgrade is logged and never fails the login", async () => {
    const store = new MemoryAuthStore();
    const logged: string[] = [];
    const auth = new AuthService({
      store,
      log: (message) => logged.push(message),
    });
    const old = legacyHash(PASSWORD);
    await store.createUser(newUser(old));
    store.upgradePasswordHash = () => Promise.reject(new Error("database busy"));
    expect((await auth.login("ada@example.com", PASSWORD)).token).not.toBe("");
    expect(logged).toEqual(["password upgrade failed"]);
    expect((await store.findUserByEmail("ada@example.com"))?.passwordHash).toBe(old);
  });

  it("never overwrites a password that changed in the meantime", async () => {
    const store = new MemoryAuthStore();
    await store.createUser(newUser(legacyHash(PASSWORD)));
    const changed = await hashPassword("a brand new passphrase");
    await store.setPassword("u1", changed);
    expect(await store.upgradePasswordHash("u1", legacyHash(PASSWORD), "forged")).toBe(false);
    expect((await store.findUserByEmail("ada@example.com"))?.passwordHash).toBe(changed);
  });

  it("the stand-in hash for unknown accounts has the current cost, so timing still matches", async () => {
    const auth = new AuthService({ store: new MemoryAuthStore() });
    const dummy = await (auth as unknown as { dummy(): Promise<string> }).dummy();
    expect(dummy.split("$").slice(1, 4)).toEqual([
      String(SCRYPT_COST.N),
      String(SCRYPT_COST.r),
      String(SCRYPT_COST.p),
    ]);
    await expect(auth.login("nobody@example.com", PASSWORD)).rejects.toThrow(
      InvalidCredentialsError,
    );
  });
});

describe("common passwords", () => {
  const register = (email: string, password: string) =>
    new AuthService({ store: new MemoryAuthStore() }).register(email, password);
  const issuesOf = async (email: string, password: string) => {
    const error = await register(email, password).catch((e: unknown) => e);
    return error instanceof ValidationFailedError ? error.issues : [];
  };

  it("bundles a real list, loaded once, with nothing too short to matter", () => {
    expect(COMMON_PASSWORD_COUNT).toBeGreaterThan(9_000);
    expect(isCommonPassword("1234567890")).toBe(true);
    expect(isCommonPassword("a very unusual phrase 7391")).toBe(false);
  });

  it("refuses a common password, in any case, with the usual issue shape", async () => {
    for (const weak of ["1234567890", "qwertyuiop", "QWERTYUIOP", "1Q2W3E4R5T"])
      expect(await issuesOf("ada@example.com", weak)).toEqual([
        { path: "password", message: "is too common, choose one that is harder to guess" },
      ]);
  });

  it("refuses the address or the part before the @ as a password", async () => {
    const owner = "averylongmailbox@example.com";
    expect(await issuesOf(owner, "averylongmailbox")).toEqual([
      { path: "password", message: "must not be your email address" },
    ]);
    expect(await issuesOf(owner, "AVeryLongMailbox@Example.com")).toHaveLength(1);
    expect(await issuesOf(owner, "a different long phrase")).toEqual([]);
  });

  it("still gives the length message first for a short password", async () => {
    expect(await issuesOf("ada@example.com", "password")).toEqual([
      { path: "password", message: "must be 10-128 characters" },
    ]);
  });
});
