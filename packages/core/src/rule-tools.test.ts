import { describe, expect, it } from "vitest";
import { validateRule } from "./rule-validation.js";
import { simulateRule, syntheticTraffic } from "./simulate.js";

const GOOD = {
  id: "login",
  routes: ["/api/login"],
  algorithm: "fixed_window",
  limit: 5,
  windowMs: 60_000,
};

describe("validateRule", () => {
  it("accepts a minimal rule and fills defaults", () => {
    const r = validateRule(GOOD);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.value).toMatchObject({
        burst: 0,
        leaseTtlMs: 30_000,
        penalty: { challengeAfter: 0, banAfter: 0, decayMs: 600_000 },
      });
  });

  it("accepts mode dry_run, treats enforce as the default and rejects anything else", () => {
    const dry = validateRule({ ...GOOD, mode: "dry_run" });
    expect(dry.ok && dry.value.mode).toBe("dry_run");
    const enforce = validateRule({ ...GOOD, mode: "enforce" });
    expect(enforce.ok && "mode" in enforce.value).toBe(false);
    const bad = validateRule({ ...GOOD, mode: "shadow" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.some((e) => e.path === "mode")).toBe(true);
  });

  it("reports every problem with a path, including typos in field names", () => {
    const r = validateRule({
      id: "bad id",
      routes: ["api"],
      algorithm: "leaky",
      limt: 5,
      limit: 0,
      windowMs: 5,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const paths = r.errors.map((e) => e.path);
      for (const p of ["id", "routes[0]", "algorithm", "limt", "limit", "windowMs"])
        expect(paths).toContain(p);
    }
  });

  it("enforces penalty consistency and escalating ladders", () => {
    const base = { ...GOOD, penalty: { challengeAfter: 3, banAfter: 3, banLadderMs: [60_000] } };
    const r = validateRule(base);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.path)).toContain("penalty.challengeAfter");
    expect(validateRule({ ...GOOD, penalty: { banAfter: 4 } }).ok).toBe(false); // ladder required
    expect(
      validateRule({ ...GOOD, penalty: { banAfter: 4, banLadderMs: [600_000, 60_000] } }).ok,
    ).toBe(false); // must not shrink
    expect(
      validateRule({
        ...GOOD,
        penalty: { challengeAfter: 2, banAfter: 4, banLadderMs: [60_000, 600_000] },
        challenge: { multiplier: 2 },
      }).ok,
    ).toBe(true);
  });

  it("rejects combinations that make no sense", () => {
    expect(validateRule({ ...GOOD, burst: 5 }).ok).toBe(false); // burst only for token bucket
    expect(validateRule({ ...GOOD, algorithm: "concurrency", monthlyQuota: 10 }).ok).toBe(false);
    expect(validateRule({ ...GOOD, challenge: { multiplier: 2 } }).ok).toBe(false); // no challengeAfter
    expect(validateRule({ ...GOOD, routes: ["/a/*/b"] }).ok).toBe(false);
    expect(validateRule("nope").ok).toBe(false);
    expect(validateRule({ ...GOOD, limit: 1.5 }).ok).toBe(false);
    expect(validateRule({ ...GOOD, methods: ["FETCH"] }).ok).toBe(false);
  });
});

describe("simulateRule", () => {
  const rule = (extra: object) => {
    const v = validateRule({ ...GOOD, ...extra });
    if (!v.ok) throw new Error(JSON.stringify(v.errors));
    return v.value;
  };

  it("a client at 1 req/s against 5/min is allowed ~5 per window and blocked the rest", () => {
    const { summary } = simulateRule(
      rule({}),
      syntheticTraffic("steady", { durationMs: 60_000, ratePerSecond: 1 }),
    );
    expect(summary.total).toBe(60);
    expect(summary.allowed).toBeLessThanOrEqual(10); // at most 5 per fixed window, window boundary may split the minute
    expect(summary.allowed).toBeGreaterThanOrEqual(5);
    expect(summary.byReason.rate_limited).toBeGreaterThan(40);
  });

  it("isolates subjects: an attacker is blocked while well-behaved users are not", () => {
    const { summary } = simulateRule(
      rule({ limit: 30 }),
      syntheticTraffic("attack", { subjects: 3, durationMs: 60_000, ratePerSecond: 0.2 }),
    );
    expect(summary.perSubject["user-0"]?.blocked).toBeGreaterThan(0);
    expect(summary.perSubject["user-1"]?.blocked).toBe(0);
    expect(summary.perSubject["user-2"]?.blocked).toBe(0);
  });

  it("shows the penalty ladder: challenge then ban, with the first block time", () => {
    const r = rule({
      limit: 2,
      penalty: { challengeAfter: 2, banAfter: 4, banLadderMs: [60_000] },
    });
    const { summary } = simulateRule(
      r,
      syntheticTraffic("burst", { durationMs: 10_000, ratePerSecond: 2 }),
    );
    expect(summary.challenged).toBeGreaterThan(0);
    expect(summary.byReason.banned).toBeGreaterThan(0);
    expect(summary.firstBlockAtMs).not.toBeNull();
  });

  it("applies plan overrides and monthly quota", () => {
    const r = rule({ limit: 1000, monthlyQuota: 5, plans: { pro: { monthlyQuota: 8 } } });
    const free = simulateRule(
      r,
      syntheticTraffic("steady", { durationMs: 20_000, ratePerSecond: 1 }),
    );
    expect(free.summary.allowed).toBe(5);
    expect(free.summary.byReason.quota_exceeded).toBe(15);
    const pro = simulateRule(
      r,
      syntheticTraffic("steady", { durationMs: 20_000, ratePerSecond: 1 }).map((e) => ({
        ...e,
        plan: "pro",
      })),
    );
    expect(pro.summary.allowed).toBe(8);
  });

  it("is deterministic and handles empty traffic", () => {
    const t = syntheticTraffic("burst", { subjects: 2 });
    expect(simulateRule(rule({}), t)).toEqual(simulateRule(rule({}), t));
    expect(simulateRule(rule({}), []).summary.total).toBe(0);
  });
});
