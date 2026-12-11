import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hashApiKey,
  revokeKeyProjection,
  writeKeyProjection,
  type RedisClient,
} from "@riddhisc/gatekeeper-core";
import {
  connect,
  startRedis,
  type RedisHarness,
  type RespClient,
} from "@riddhisc/gatekeeper-core/testing";
import { KeyAuthenticator } from "./auth.js";

const PEPPER = "test-pepper";
let harness: RedisHarness;
let redis: RespClient;
let n = 0;
const newKey = (): string =>
  `gk_test_${(++n).toString().padStart(8, "0").replaceAll("0", "a")}_${"k".repeat(31)}${String(n)}`;

beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
});
afterAll(async () => {
  redis.close();
  await harness.stop();
});

async function seed(
  raw: string,
  status: "active" | "revoked" = "active",
  scopes = ["check"],
): Promise<string> {
  const hash = hashApiKey(raw, PEPPER);
  await writeKeyProjection(redis, hash, { keyId: "k", projectId: "p1", scopes, status });
  return hash;
}

describe("KeyAuthenticator", () => {
  it("accepts an active key and rejects missing, malformed and unknown ones", async () => {
    const key = newKey();
    await seed(key);
    const auth = new KeyAuthenticator({ redis, pepper: PEPPER });
    expect(await auth.authenticate(`Bearer ${key}`)).toMatchObject({ ok: true });
    expect(await auth.authenticate(undefined)).toEqual({ ok: false, reason: "missing" });
    expect(await auth.authenticate("Bearer nope")).toEqual({ ok: false, reason: "malformed" });
    expect(await auth.authenticate(`Bearer ${newKey()}`)).toEqual({ ok: false, reason: "unknown" });
  });

  it("a revoked key stops working within the cache TTL (amendment b)", async () => {
    const key = newKey();
    const hash = await seed(key);
    let now = 1_000_000;
    const auth = new KeyAuthenticator({ redis, pepper: PEPPER, ttlMs: 30_000, clock: () => now });
    expect(await auth.authenticate(`Bearer ${key}`)).toMatchObject({ ok: true });

    await revokeKeyProjection(redis, hash); // what the control plane does on revoke/rotate
    expect(await auth.authenticate(`Bearer ${key}`)).toMatchObject({ ok: true }); // still cached: bounded by TTL

    now += 29_999;
    expect(await auth.authenticate(`Bearer ${key}`)).toMatchObject({ ok: true });
    now += 2;
    expect(await auth.authenticate(`Bearer ${key}`)).toEqual({ ok: false, reason: "unknown" });
  });

  it("pub/sub invalidation makes revocation immediate", async () => {
    const key = newKey();
    const hash = await seed(key);
    const auth = new KeyAuthenticator({ redis, pepper: PEPPER });
    expect(await auth.authenticate(`Bearer ${key}`)).toMatchObject({ ok: true });
    await revokeKeyProjection(redis, hash);
    auth.invalidate(hash);
    expect(await auth.authenticate(`Bearer ${key}`)).toEqual({ ok: false, reason: "unknown" });
  });

  it("treats a projection marked revoked as revoked", async () => {
    const key = newKey();
    await seed(key, "revoked");
    const auth = new KeyAuthenticator({ redis, pepper: PEPPER });
    expect(await auth.authenticate(`Bearer ${key}`)).toEqual({ ok: false, reason: "revoked" });
  });

  it("a rotated-out key (deleted) and its replacement behave independently", async () => {
    const oldKey = newKey();
    const newer = newKey();
    const oldHash = await seed(oldKey);
    await seed(newer);
    const auth = new KeyAuthenticator({ redis, pepper: PEPPER, ttlMs: 1 });
    await revokeKeyProjection(redis, oldHash);
    await new Promise((r) => setTimeout(r, 5));
    expect((await auth.authenticate(`Bearer ${oldKey}`)).ok).toBe(false);
    expect((await auth.authenticate(`Bearer ${newer}`)).ok).toBe(true);
  });

  it("a flood of junk keys cannot push real keys out of the cache", async () => {
    const real = newKey();
    await seed(real);
    let reads = 0;
    const counting = {
      get: (key: string) => {
        reads += 1;
        return redis.get(key);
      },
    } as unknown as RedisClient;
    const auth = new KeyAuthenticator({
      redis: counting,
      pepper: PEPPER,
      maxEntries: 5,
      maxNegativeEntries: 5,
    });
    expect(await auth.authenticate(`Bearer ${real}`)).toMatchObject({ ok: true });
    for (let i = 0; i < 50; i++) await auth.authenticate(`Bearer ${newKey()}`);
    reads = 0;
    expect(await auth.authenticate(`Bearer ${real}`)).toMatchObject({ ok: true });
    expect(reads).toBe(0); // still served from the cache
  });
});
