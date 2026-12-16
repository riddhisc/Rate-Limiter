import { describe, expect, it } from "vitest";
import type { AuthStore } from "./auth-store.js";

let counter = 0;
const unique = (): string => `${String(Date.now())}-${String(counter++)}`;

/**
 * What every AuthStore must do for second-factor data. Run against the in-memory store and, when a
 * database is available, the Postgres store, so both behave the same.
 */
export function describeMfaStore(name: string, make: () => AuthStore | Promise<AuthStore>): void {
  describe(`${name}: second factor storage`, () => {
    const newUser = async (): Promise<{ store: AuthStore; id: string }> => {
      const store = await make();
      const id = `u-${unique()}`;
      await store.createUser({
        id,
        email: `${id}@example.com`,
        passwordHash: "hash",
        createdAt: 1_700_000_000_000,
        emailVerifiedAt: null,
      });
      return { store, id };
    };
    const pending = (id: string, secret = "ciphertext-1") => ({
      userId: id,
      secretCiphertext: secret,
      keyVersion: 1,
      createdAt: 1_700_000_000_000,
    });

    it("ends the other sessions of an account and keeps the named one", async () => {
      const { store, id } = await newUser();
      const other = await newUser();
      const session = (hash: string, userId: string) => ({
        tokenHash: hash,
        userId,
        createdAt: 1_700_000_000_000,
        expiresAt: 4_000_000_000_000,
      });
      const tag = unique();
      await store.createSession(session(`keep-${tag}`, id));
      await store.createSession(session(`drop1-${tag}`, id));
      await store.createSession(session(`drop2-${tag}`, id));
      await other.store.createSession(session(`theirs-${tag}`, other.id));
      expect(await store.deleteOtherSessions(id, `keep-${tag}`)).toBe(2);
      expect((await store.findSession(`keep-${tag}`))?.userId).toBe(id);
      expect(await store.findSession(`drop1-${tag}`)).toBeNull();
      expect(await store.findSession(`drop2-${tag}`)).toBeNull();
      expect((await other.store.findSession(`theirs-${tag}`))?.userId).toBe(other.id);
    });

    it("keeps a pending secret until it is enabled, and a new set-up replaces a pending one", async () => {
      const { store, id } = await newUser();
      expect(await store.getMfa(id)).toBeNull();
      expect(await store.savePendingMfa(pending(id, "first"))).toBe(true);
      expect(await store.savePendingMfa(pending(id, "second"))).toBe(true);
      const record = await store.getMfa(id);
      expect(record).toMatchObject({
        userId: id,
        secretCiphertext: "second",
        keyVersion: 1,
        enabledAt: null,
        lastUsedStep: null,
      });
    });

    it("enables once, recording the step, and never lets set-up replace an enabled secret", async () => {
      const { store, id } = await newUser();
      await store.savePendingMfa(pending(id, "keep me"));
      expect(await store.enableMfa(id, 1_700_000_100_000, 55)).toBe(true);
      expect(await store.enableMfa(id, 1_700_000_200_000, 56)).toBe(false);
      expect(await store.savePendingMfa(pending(id, "attacker secret"))).toBe(false);
      expect(await store.getMfa(id)).toMatchObject({
        secretCiphertext: "keep me",
        enabledAt: 1_700_000_100_000,
        lastUsedStep: 55,
      });
    });

    it("cannot enable what was never set up", async () => {
      const { store, id } = await newUser();
      expect(await store.enableMfa(id, 1, 1)).toBe(false);
    });

    it("accepts a time step only once, and only a newer one", async () => {
      const { store, id } = await newUser();
      await store.savePendingMfa(pending(id));
      await store.enableMfa(id, 1_700_000_100_000, 100);
      expect(await store.advanceMfaStep(id, 100)).toBe(false); // the step that enabled it
      expect(await store.advanceMfaStep(id, 99)).toBe(false);
      expect(await store.advanceMfaStep(id, 101)).toBe(true);
      expect(await store.advanceMfaStep(id, 101)).toBe(false);
      expect((await store.getMfa(id))?.lastUsedStep).toBe(101);
    });

    it("lets only one of two simultaneous requests use the same step", async () => {
      const { store, id } = await newUser();
      await store.savePendingMfa(pending(id));
      await store.enableMfa(id, 1_700_000_100_000, 10);
      const results = await Promise.all([
        store.advanceMfaStep(id, 11),
        store.advanceMfaStep(id, 11),
        store.advanceMfaStep(id, 11),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("does not advance a step for a pending or missing secret", async () => {
      const { store, id } = await newUser();
      expect(await store.advanceMfaStep(id, 5)).toBe(false);
      await store.savePendingMfa(pending(id));
      expect(await store.advanceMfaStep(id, 5)).toBe(false);
    });

    it("re-seals a secret only while it is still the ciphertext that was read", async () => {
      const { store, id } = await newUser();
      await store.savePendingMfa(pending(id, "old"));
      await store.enableMfa(id, 1, 1);
      expect(await store.resealMfa(id, "something else", "new", 2)).toBe(false);
      expect(await store.resealMfa(id, "old", "new", 2)).toBe(true);
      expect(await store.resealMfa(id, "old", "newer", 3)).toBe(false);
      expect(await store.getMfa(id)).toMatchObject({ secretCiphertext: "new", keyVersion: 2 });
    });

    it("stores recovery codes, uses each once, and replaces them all on request", async () => {
      const { store, id } = await newUser();
      await store.replaceRecoveryCodes(id, ["h1", "h2", "h3"]);
      expect(await store.countRecoveryCodes(id)).toBe(3);
      expect(await store.consumeRecoveryCode(id, "h2", 1)).toBe(true);
      expect(await store.consumeRecoveryCode(id, "h2", 2)).toBe(false);
      expect(await store.consumeRecoveryCode(id, "unknown", 3)).toBe(false);
      expect(await store.countRecoveryCodes(id)).toBe(2);
      await store.replaceRecoveryCodes(id, ["n1", "n2"]);
      expect(await store.consumeRecoveryCode(id, "h1", 4)).toBe(false); // old codes are gone
      expect(await store.consumeRecoveryCode(id, "n1", 5)).toBe(true);
      expect(await store.countRecoveryCodes(id)).toBe(1);
    });

    it("lets only one of two simultaneous requests use the same recovery code", async () => {
      const { store, id } = await newUser();
      await store.replaceRecoveryCodes(id, ["only"]);
      const results = await Promise.all([
        store.consumeRecoveryCode(id, "only", 1),
        store.consumeRecoveryCode(id, "only", 1),
        store.consumeRecoveryCode(id, "only", 1),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("keeps one user's codes and secret away from another's", async () => {
      const a = await newUser();
      const b = await newUser();
      await a.store.replaceRecoveryCodes(a.id, ["shared-hash"]);
      expect(await a.store.consumeRecoveryCode(b.id, "shared-hash", 1)).toBe(false);
      expect(await a.store.countRecoveryCodes(b.id)).toBe(0);
      expect(await a.store.getMfa(b.id)).toBeNull();
    });

    it("removes the secret and every code when MFA is deleted, and only for that user", async () => {
      const a = await newUser();
      const b = await newUser();
      for (const u of [a, b]) {
        await u.store.savePendingMfa(pending(u.id));
        await u.store.enableMfa(u.id, 1, 1);
        await u.store.replaceRecoveryCodes(u.id, ["x", "y"]);
      }
      await a.store.deleteMfa(a.id);
      expect(await a.store.getMfa(a.id)).toBeNull();
      expect(await a.store.countRecoveryCodes(a.id)).toBe(0);
      expect(await b.store.getMfa(b.id)).not.toBeNull();
      expect(await b.store.countRecoveryCodes(b.id)).toBe(2);
    });
  });
}
