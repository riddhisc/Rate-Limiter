import type { Rule } from "./config.js";
import { buildKeys, monthlyPeriod, subjectTag } from "./keys.js";
import { MemoryLimiter } from "./memory-limiter.js";
import type { CheckResult } from "./types.js";

export interface TrafficEvent {
  readonly atMs: number;
  readonly subject: string;
  readonly cost?: number;
  readonly plan?: string;
}

export interface SimulatedDecision {
  readonly atMs: number;
  readonly subject: string;
  readonly decision: CheckResult["decision"];
  readonly reason: CheckResult["reason"];
  readonly remaining: number;
  readonly retryAfterMs: number;
}

export interface SimulationSummary {
  readonly total: number;
  readonly allowed: number;
  readonly blocked: number;
  readonly challenged: number;
  readonly byReason: Readonly<Record<string, number>>;
  readonly firstBlockAtMs: number | null;
  readonly perSubject: Readonly<Record<string, { allowed: number; blocked: number }>>;
}

/**
 * Replays traffic against a rule on a virtual clock using the same reference implementation the Lua
 * scripts are property-tested against, so "test this rule" predicts production behaviour.
 * Concurrency leases are never released in a simulation (they expire after leaseTtlMs).
 */
export function simulateRule(
  rule: Rule,
  traffic: readonly TrafficEvent[],
): { decisions: SimulatedDecision[]; summary: SimulationSummary } {
  const limiter = new MemoryLimiter();
  const decisions: SimulatedDecision[] = [];
  const byReason: Record<string, number> = {};
  const perSubject: Record<string, { allowed: number; blocked: number }> = {};
  let allowed = 0;
  let challenged = 0;
  let firstBlockAtMs: number | null = null;
  const ordered = [...traffic].sort((a, b) => a.atMs - b.atMs);

  ordered.forEach((e, i) => {
    const planOverride = e.plan === undefined ? undefined : rule.plans?.[e.plan];
    const limit = planOverride?.limit ?? rule.limit;
    const monthlyQuota = planOverride?.monthlyQuota ?? rule.monthlyQuota;
    const period = monthlyPeriod(e.atMs);
    const keys = buildKeys(subjectTag("sim", "user", e.subject), rule.id, period.key);
    const r = limiter.checkSync({
      keys,
      spec: {
        algorithm: rule.algorithm,
        limit,
        windowMs: rule.windowMs,
        burst: rule.burst,
        leaseTtlMs: rule.leaseTtlMs,
        penalty: rule.penalty,
      },
      cost: e.cost ?? 1,
      leaseId: `sim-${String(i)}`,
      nowMs: e.atMs,
      ...(monthlyQuota === undefined
        ? {}
        : { quota: { limit: monthlyQuota, resetsAtMs: period.resetsAtMs } }),
    });
    decisions.push({
      atMs: e.atMs,
      subject: e.subject,
      decision: r.decision,
      reason: r.reason,
      remaining: r.remaining,
      retryAfterMs: r.retryAfterMs,
    });
    byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
    const s = (perSubject[e.subject] ??= { allowed: 0, blocked: 0 });
    if (r.decision === "allow") {
      allowed += 1;
      s.allowed += 1;
    } else {
      s.blocked += 1;
      firstBlockAtMs ??= e.atMs;
    }
    if (r.decision === "challenge") challenged += 1;
  });

  return {
    decisions,
    summary: {
      total: ordered.length,
      allowed,
      blocked: ordered.length - allowed,
      challenged,
      byReason,
      firstBlockAtMs,
      perSubject,
    },
  };
}

export type TrafficPattern = "steady" | "burst" | "attack";

/** Deterministic traffic generators for the simulator UI and CLI. */
export function syntheticTraffic(
  pattern: TrafficPattern,
  options: {
    startMs?: number;
    durationMs?: number;
    subjects?: number;
    ratePerSecond?: number;
  } = {},
): TrafficEvent[] {
  const start = options.startMs ?? Date.UTC(2026, 0, 15, 12, 0, 0);
  const duration = options.durationMs ?? 60_000;
  const subjects = Math.max(1, options.subjects ?? 1);
  const rate = Math.max(0.01, options.ratePerSecond ?? 1);
  const out: TrafficEvent[] = [];
  if (pattern === "burst") {
    // everything arrives in the first 5% of the window, then silence
    const n = Math.round((rate * duration) / 1000);
    for (let s = 0; s < subjects; s++)
      for (let i = 0; i < n; i++)
        out.push({
          atMs: start + Math.floor((i * duration * 0.05) / n),
          subject: `user-${String(s)}`,
        });
    return out;
  }
  const gap = 1000 / rate;
  for (let s = 0; s < subjects; s++) {
    // "attack" = one hammering client (subject 0) at 10x, the rest behave normally
    const g = pattern === "attack" && s === 0 ? gap / 10 : gap;
    for (let t = 0; t < duration; t += g)
      out.push({
        atMs: start + Math.floor(t + (s * gap) / subjects),
        subject: `user-${String(s)}`,
      });
  }
  return out;
}
