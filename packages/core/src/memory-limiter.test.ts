import { describe, expect, it } from "vitest";
import { MemoryLimiter } from "./memory-limiter.js";
import { InvalidSpecError } from "./types.js";
import { makeKeys, makeSpec, NO_PENALTY } from "./test-support/specs.js";

const keys = makeKeys("unit");
const T0 = 1_700_000_000_000;
const at = (offset: number): number => T0 + offset;

describe("fixed window", () => {
  it("admits exactly `limit` per window and resets on the boundary", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({ limit: 3, windowMs: 1000 });
    const base = Math.floor(T0 / 1000) * 1000;
    const run = (t: number) => m.checkSync({ keys, spec, cost: 1, nowMs: base + t });
    expect([run(0), run(1), run(2)].map((r) => r.decision)).toEqual(["allow", "allow", "allow"]);
    const denied = run(999);
    expect(denied.decision).toBe("deny");
    expect(denied.retryAfterMs).toBe(1);
    expect(run(1000).decision).toBe("allow");
  });

  it("reports remaining and does not consume on denial", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({ limit: 2, windowMs: 1000 });
    const base = Math.floor(T0 / 1000) * 1000;
    expect(m.checkSync({ keys, spec, cost: 1, nowMs: base }).remaining).toBe(1);
    expect(m.checkSync({ keys, spec, cost: 1, nowMs: base }).remaining).toBe(0);
    expect(m.checkSync({ keys, spec, cost: 1, nowMs: base }).remaining).toBe(0);
    expect(m.checkSync({ keys, spec, cost: 2, nowMs: base + 1000 }).decision).toBe("allow");
  });
});

describe("sliding window counter", () => {
  it("blocks the boundary burst a fixed window would allow", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({ algorithm: "sliding_window_counter", limit: 10, windowMs: 1000 });
    const base = Math.floor(T0 / 1000) * 1000;
    for (let i = 0; i < 10; i++)
      expect(m.checkSync({ keys, spec, cost: 1, nowMs: base + 900 }).decision).toBe("allow");
    // Right after the boundary the previous window still weighs ~100%.
    expect(m.checkSync({ keys, spec, cost: 1, nowMs: base + 1000 }).decision).toBe("deny");
    // Half way through the next window half of the previous count has aged out.
    const allowed: string[] = [];
    for (let i = 0; i < 6; i++)
      allowed.push(m.checkSync({ keys, spec, cost: 1, nowMs: base + 1500 }).decision);
    expect(allowed.filter((d) => d === "allow")).toHaveLength(5);
  });
});

describe("token bucket", () => {
  it("allows burst capacity, then refills at limit/window", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({ algorithm: "token_bucket", limit: 10, windowMs: 1000, burst: 5 });
    for (let i = 0; i < 15; i++)
      expect(m.checkSync({ keys, spec, cost: 1, nowMs: at(0) }).decision).toBe("allow");
    const denied = m.checkSync({ keys, spec, cost: 1, nowMs: at(0) });
    expect(denied.decision).toBe("deny");
    expect(denied.retryAfterMs).toBe(100);
    expect(m.checkSync({ keys, spec, cost: 1, nowMs: at(100) }).decision).toBe("allow");
    expect(m.checkSync({ keys, spec, cost: 1, nowMs: at(100) }).decision).toBe("deny");
  });

  it("never exceeds capacity after a long idle", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({ algorithm: "token_bucket", limit: 5, windowMs: 1000, burst: 0 });
    m.checkSync({ keys, spec, cost: 1, nowMs: at(0) });
    const results = Array.from({ length: 7 }, () =>
      m.checkSync({ keys, spec, cost: 1, nowMs: at(3_600_000) }),
    );
    expect(results.filter((r) => r.decision === "allow")).toHaveLength(5);
  });
});

describe("concurrency", () => {
  it("caps in-flight leases, frees on release and on expiry", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({ algorithm: "concurrency", limit: 2, leaseTtlMs: 1000 });
    const go = (id: string, t: number) =>
      m.checkSync({ keys, spec, cost: 1, leaseId: id, nowMs: at(t) });
    expect(go("a", 0).decision).toBe("allow");
    expect(go("b", 0).decision).toBe("allow");
    expect(go("c", 0).decision).toBe("deny");
    void m.release(keys.state, "a");
    expect(go("c", 1).decision).toBe("allow");
    expect(go("d", 2).decision).toBe("deny");
    expect(go("e", 1001).decision).toBe("allow");
  });
});

describe("penalty ladder", () => {
  const penalty = { challengeAfter: 2, banAfter: 4, decayMs: 5000, banLadderMs: [1000, 5000] };
  const spec = makeSpec({ limit: 1, windowMs: 1000, penalty });
  const base = Math.floor(T0 / 1000) * 1000;

  it("deny -> challenge -> ban, escalates, and decays after a quiet period", () => {
    const m = new MemoryLimiter();
    const go = (t: number) => m.checkSync({ keys, spec, cost: 1, nowMs: base + t });
    expect(go(0).decision).toBe("allow");
    expect(go(1)).toMatchObject({ decision: "deny", reason: "rate_limited", violations: 1 });
    expect(go(2)).toMatchObject({
      decision: "challenge",
      reason: "challenge_required",
      violations: 2,
    });
    expect(go(3).decision).toBe("challenge");
    const ban = go(4);
    expect(ban).toMatchObject({
      decision: "deny",
      reason: "banned",
      retryAfterMs: 1000,
      violations: 4,
    });
    expect(go(500)).toMatchObject({ reason: "banned", retryAfterMs: 504 });
    expect(go(1004).decision).toBe("allow");
    expect(go(1005)).toMatchObject({ reason: "banned", retryAfterMs: 5000 }); // second offence: next rung
    expect(go(11_000).decision).toBe("allow");
    expect(go(12_000).decision).toBe("allow");
    expect(go(12_001)).toMatchObject({ reason: "rate_limited", violations: 1 }); // decayed
  });
});

describe("monthly quota", () => {
  it("denies with quota_exceeded without counting a violation", () => {
    const m = new MemoryLimiter();
    const spec = makeSpec({
      limit: 100,
      windowMs: 1000,
      penalty: { ...NO_PENALTY, banAfter: 1, banLadderMs: [1000] },
    });
    const quota = { limit: 3, resetsAtMs: at(10_000) };
    const go = (t: number) => m.checkSync({ keys, spec, cost: 1, quota, nowMs: at(t) });
    expect([go(0), go(1), go(2)].map((r) => r.quotaUsed)).toEqual([1, 2, 3]);
    expect(go(3)).toMatchObject({ reason: "quota_exceeded", retryAfterMs: 9997, violations: 0 });
    expect(go(4).reason).toBe("quota_exceeded");
  });
});

describe("input validation", () => {
  it("rejects nonsense", async () => {
    const m = new MemoryLimiter();
    await expect(m.check({ keys, spec: makeSpec({ limit: 0 }), cost: 1 })).rejects.toThrow(
      InvalidSpecError,
    );
    await expect(m.check({ keys, spec: makeSpec(), cost: 0 })).rejects.toThrow(InvalidSpecError);
    await expect(
      m.check({ keys, spec: makeSpec({ penalty: { ...NO_PENALTY, banAfter: 3 } }), cost: 1 }),
    ).rejects.toThrow(InvalidSpecError);
  });
});
