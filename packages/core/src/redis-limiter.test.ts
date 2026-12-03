import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryLimiter } from "./memory-limiter.js";
import { RedisLimiter } from "./redis-limiter.js";
import { ALGORITHM_KINDS } from "./types.js";
import type { AlgorithmKind, CheckInput, LimitSpec } from "./types.js";
import { connect, startRedis, type RedisHarness } from "./test-support/redis-harness.js";
import type { RespClient } from "./test-support/resp-client.js";
import { mulberry32, pick, randInt } from "./test-support/prng.js";
import { makeKeys, makeSpec, NO_PENALTY } from "./test-support/specs.js";

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

let harness: RedisHarness;
let client: RespClient;
let fakeClock: RedisLimiter;

beforeAll(async () => {
  harness = await startRedis();
  client = await connect(harness);
  fakeClock = new RedisLimiter({ redis: client, clock: "argv" });
  await fakeClock.warm();
});

afterAll(async () => {
  client.close();
  await harness.stop();
});

function randomSpec(r: () => number, algorithm: AlgorithmKind): LimitSpec {
  const windowMs = randInt(r, 100, 2000);
  const withBan = r() < 0.6;
  const challengeAfter = r() < 0.5 ? randInt(r, 1, 3) : 0;
  return {
    algorithm,
    limit: randInt(r, 1, 8),
    windowMs,
    burst: algorithm === "token_bucket" ? randInt(r, 0, 4) : 0,
    leaseTtlMs: randInt(r, 200, 3000),
    penalty: {
      challengeAfter,
      banAfter: withBan ? challengeAfter + randInt(r, 1, 4) : 0,
      decayMs: randInt(r, 500, 6000),
      banLadderMs: withBan
        ? [randInt(r, 100, 800), randInt(r, 801, 3000), randInt(r, 3001, 9000)]
        : [],
    },
  };
}

describe("Lua scripts match the TypeScript reference (property test)", () => {
  for (const algorithm of ALGORITHM_KINDS) {
    for (let seed = 1; seed <= 30; seed++) {
      it(`${algorithm} seed ${String(seed)}`, async () => {
        const r = mulberry32(seed * 7919 + algorithm.length);
        const spec = randomSpec(r, algorithm);
        const keys = makeKeys(`${RUN}-${algorithm}-${String(seed)}`);
        const useQuota = r() < 0.4;
        const mem = new MemoryLimiter();
        let now = 1_700_000_000_000 + randInt(r, 0, 999_999);
        const quota = useQuota
          ? { limit: randInt(r, 3, 40), resetsAtMs: now + spec.windowMs * 60 }
          : undefined;
        const live: string[] = [];
        for (let op = 0; op < 300; op++) {
          now +=
            r() < 0.05
              ? randInt(r, spec.windowMs * 2, spec.windowMs * 5)
              : randInt(r, 0, Math.max(1, Math.floor(spec.windowMs / 4)));
          if (algorithm === "concurrency" && live.length > 0 && r() < 0.3) {
            const id = live.splice(randInt(r, 0, live.length - 1), 1)[0] ?? "";
            await mem.release(keys.state, id);
            await fakeClock.release(keys.state, id);
            continue;
          }
          const leaseId = `lease-${String(op)}`;
          const base = {
            keys,
            spec,
            cost: algorithm === "concurrency" ? 1 : pick(r, [1, 1, 2]),
            leaseId,
            nowMs: now,
          };
          const input: CheckInput = quota ? { ...base, quota } : base;
          const expected = mem.checkSync(input);
          const actual = await fakeClock.check(input);
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new Error(
              `divergence at op ${String(op)} (seed ${String(seed)}, ${algorithm})\nspec=${JSON.stringify(spec)}\nexpected=${JSON.stringify(expected)}\nactual=${JSON.stringify(actual)}`,
            );
          }
          if (expected.decision === "allow" && algorithm === "concurrency") live.push(leaseId);
        }
      });
    }
  }
});

describe("production clock (Redis TIME)", () => {
  it("enforces limits, sets garbage-collection TTLs and recovers from NOSCRIPT", async () => {
    const limiter = new RedisLimiter({ redis: client });
    const keys = makeKeys(`${RUN}-prod`);
    const spec = makeSpec({ limit: 2, windowMs: 3_600_000 });
    const go = () => limiter.check({ keys, spec, cost: 1 });
    expect((await go()).decision).toBe("allow");
    expect((await go()).decision).toBe("allow");
    expect(await go()).toMatchObject({ decision: "deny", reason: "rate_limited", remaining: 0 });
    const ttl = Number(await client.command("PTTL", keys.state));
    expect(ttl).toBeGreaterThan(0);
    await client.command("SCRIPT", "FLUSH");
    expect((await go()).decision).toBe("deny");
  });

  it("bans for real and the ban key expires on its own", async () => {
    const limiter = new RedisLimiter({ redis: client });
    const keys = makeKeys(`${RUN}-ban`);
    const spec = makeSpec({
      limit: 1,
      windowMs: 3_600_000,
      penalty: { challengeAfter: 0, banAfter: 2, decayMs: 5000, banLadderMs: [150] },
    });
    const go = () => limiter.check({ keys, spec, cost: 1 });
    await go();
    expect((await go()).reason).toBe("rate_limited");
    const banned = await go();
    expect(banned.reason).toBe("banned");
    expect(banned.banUntilMs).toBeGreaterThan(0);
    expect((await go()).reason).toBe("banned");
    expect(Number(await client.command("PTTL", keys.ban))).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(Number(await client.command("PTTL", keys.ban))).toBe(-2); // garbage-collected
    // Still over the limit, so the repeat offence escalates straight back to a ban.
    expect(await go()).toMatchObject({ reason: "banned", violations: 3 });
  });
});

describe("no over-admission under concurrency (real Redis, parallel connections)", () => {
  const CLIENTS = 10;
  const ATTEMPTS = 400;
  const cases: { algorithm: AlgorithmKind; limit: number; burst: number }[] = [
    { algorithm: "fixed_window", limit: 50, burst: 0 },
    { algorithm: "sliding_window_counter", limit: 50, burst: 0 },
    { algorithm: "token_bucket", limit: 50, burst: 0 },
    { algorithm: "concurrency", limit: 20, burst: 0 },
  ];

  for (const c of cases) {
    it(`${c.algorithm}: exactly ${String(c.limit)} of ${String(ATTEMPTS)} parallel attempts are admitted`, async () => {
      const clients = await Promise.all(Array.from({ length: CLIENTS }, () => connect(harness)));
      try {
        const limiters = clients.map((cl) => new RedisLimiter({ redis: cl }));
        const keys = makeKeys(`${RUN}-conc-${c.algorithm}`);
        const spec = makeSpec({
          algorithm: c.algorithm,
          limit: c.limit,
          windowMs: 3_600_000,
          leaseTtlMs: 60_000,
        });
        const results = await Promise.all(
          Array.from({ length: ATTEMPTS }, (_, i) =>
            (limiters[i % CLIENTS] as RedisLimiter).check({
              keys,
              spec,
              cost: 1,
              leaseId: `l-${String(i)}`,
            }),
          ),
        );
        expect(results.filter((x) => x.decision === "allow")).toHaveLength(c.limit);
      } finally {
        for (const cl of clients) cl.close();
      }
    });
  }

  it("monthly quota is never exceeded under concurrency", async () => {
    const clients = await Promise.all(Array.from({ length: CLIENTS }, () => connect(harness)));
    try {
      const limiters = clients.map((cl) => new RedisLimiter({ redis: cl }));
      const keys = makeKeys(`${RUN}-quota`);
      const spec = makeSpec({ limit: 1_000_000, windowMs: 3_600_000, penalty: NO_PENALTY });
      const quota = { limit: 30, resetsAtMs: Date.now() + 86_400_000 };
      const results = await Promise.all(
        Array.from({ length: ATTEMPTS }, (_, i) =>
          (limiters[i % CLIENTS] as RedisLimiter).check({ keys, spec, cost: 1, quota }),
        ),
      );
      expect(results.filter((x) => x.decision === "allow")).toHaveLength(30);
      expect(results.filter((x) => x.reason === "quota_exceeded")).toHaveLength(ATTEMPTS - 30);
    } finally {
      for (const cl of clients) cl.close();
    }
  });

  it("released concurrency leases can be re-acquired", async () => {
    const limiter = new RedisLimiter({ redis: client });
    const keys = makeKeys(`${RUN}-release`);
    const spec = makeSpec({ algorithm: "concurrency", limit: 2, leaseTtlMs: 60_000 });
    const acquire = (id: string) => limiter.check({ keys, spec, cost: 1, leaseId: id });
    await acquire("a");
    await acquire("b");
    expect((await acquire("c")).decision).toBe("deny");
    await limiter.release(keys.state, "a");
    expect((await acquire("c")).decision).toBe("allow");
  });
});
