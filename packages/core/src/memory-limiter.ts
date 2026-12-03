import type { CheckInput, CheckResult, Limiter, LimitSpec } from "./types.js";
import { assertValidInput } from "./types.js";

interface AlgoOutcome {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly resetMs: number;
  readonly retryAfterMs: number;
}

interface WindowState {
  w: number;
  c: number;
  p: number;
}
interface BucketState {
  t: number;
  ts: number;
}

/**
 * Pure TypeScript reference implementation. It is the local-fallback limiter used by the SDK
 * and the oracle that the Lua scripts are property-tested against. Every formula must stay
 * operation-for-operation identical to the Lua in lua.ts.
 */
export class MemoryLimiter implements Limiter {
  private readonly windows = new Map<string, WindowState>();
  private readonly buckets = new Map<string, BucketState>();
  private readonly counters = new Map<string, number>();
  private readonly bans = new Map<string, number>();
  private readonly viols = new Map<string, { n: number; t: number }>();
  private readonly leases = new Map<string, Map<string, number>>();

  constructor(private readonly clock: () => number = Date.now) {}

  check(input: CheckInput): Promise<CheckResult> {
    try {
      return Promise.resolve(this.checkSync(input));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  release(stateKey: string, leaseId: string): Promise<void> {
    this.leases.get(stateKey)?.delete(leaseId);
    return Promise.resolve();
  }

  checkSync(input: CheckInput): CheckResult {
    assertValidInput(input);
    const now = input.nowMs ?? this.clock();
    const { spec, cost, keys } = input;
    const { penalty } = spec;

    const banUntil = this.bans.get(keys.ban) ?? 0;
    if (banUntil > now) {
      const wait = banUntil - now;
      const n = this.viols.get(keys.viol)?.n ?? 0;
      return result(2, "banned", spec.limit, 0, wait, wait, n, banUntil, 0);
    }

    let quotaUsed = 0;
    if (input.quota) {
      quotaUsed = this.counters.get(keys.quota) ?? 0;
      if (quotaUsed + cost > input.quota.limit) {
        const untilReset = Math.max(1, input.quota.resetsAtMs - now);
        const remaining = Math.max(0, input.quota.limit - quotaUsed);
        return result(
          2,
          "quota_exceeded",
          input.quota.limit,
          remaining,
          untilReset,
          untilReset,
          0,
          0,
          quotaUsed,
        );
      }
    }

    const out = this.runAlgorithm(keys.state, spec, cost, now, input.leaseId ?? "");
    if (out.allowed) {
      if (input.quota) {
        quotaUsed += cost;
        this.counters.set(keys.quota, quotaUsed);
      }
      return result(1, "ok", spec.limit, out.remaining, out.resetMs, 0, 0, 0, quotaUsed);
    }

    const prev = this.viols.get(keys.viol);
    let n = prev?.n ?? 0;
    if (n > 0 && prev !== undefined && now - prev.t > penalty.decayMs) n = 0;
    n += 1;
    let lastAt = now;
    let decision: 2 | 3 = 2;
    let reason: CheckResult["reason"] = "rate_limited";
    let banUntilOut = 0;
    let resetMs = out.resetMs;
    let retryAfterMs = out.retryAfterMs;
    if (penalty.banAfter > 0 && n >= penalty.banAfter) {
      const idx = Math.min(n - penalty.banAfter + 1, penalty.banLadderMs.length);
      const banMs = penalty.banLadderMs[idx - 1] ?? 0;
      banUntilOut = now + banMs;
      this.bans.set(keys.ban, banUntilOut);
      lastAt = banUntilOut;
      reason = "banned";
      resetMs = banMs;
      retryAfterMs = banMs;
    } else if (penalty.challengeAfter > 0 && n >= penalty.challengeAfter) {
      decision = 3;
      reason = "challenge_required";
    }
    this.viols.set(keys.viol, { n, t: lastAt });
    return result(
      decision,
      reason,
      spec.limit,
      out.remaining,
      resetMs,
      retryAfterMs,
      n,
      banUntilOut,
      quotaUsed,
    );
  }

  private runAlgorithm(
    key: string,
    spec: LimitSpec,
    cost: number,
    now: number,
    leaseId: string,
  ): AlgoOutcome {
    switch (spec.algorithm) {
      case "fixed_window":
        return this.fixedWindow(key, spec, cost, now);
      case "sliding_window_counter":
        return this.slidingWindow(key, spec, cost, now);
      case "token_bucket":
        return this.tokenBucket(key, spec, cost, now);
      case "concurrency":
        return this.concurrency(key, spec, now, leaseId);
    }
  }

  private fixedWindow(key: string, spec: LimitSpec, cost: number, now: number): AlgoOutcome {
    const { limit, windowMs } = spec;
    const idx = Math.floor(now / windowMs);
    const st = this.windows.get(key);
    let c = st !== undefined && st.w === idx ? st.c : 0;
    const resetMs = (idx + 1) * windowMs - now;
    if (c + cost <= limit) {
      c += cost;
      this.windows.set(key, { w: idx, c, p: 0 });
      return { allowed: true, remaining: limit - c, resetMs, retryAfterMs: 0 };
    }
    return { allowed: false, remaining: Math.max(0, limit - c), resetMs, retryAfterMs: resetMs };
  }

  private slidingWindow(key: string, spec: LimitSpec, cost: number, now: number): AlgoOutcome {
    const { limit, windowMs } = spec;
    const idx = Math.floor(now / windowMs);
    const stored = this.windows.get(key);
    let w = idx;
    let c = 0;
    let p = 0;
    if (stored !== undefined) {
      w = stored.w;
      c = stored.c;
      p = stored.p;
      if (idx === w + 1) {
        p = c;
        c = 0;
        w = idx;
      } else if (idx > w + 1) {
        p = 0;
        c = 0;
        w = idx;
      }
    }
    const elapsed = now - idx * windowMs;
    const weight = 1 - elapsed / windowMs;
    let est = p * weight + c;
    const windowEnd = (idx + 1) * windowMs - now;
    if (est + cost <= limit) {
      c += cost;
      est += cost;
      this.windows.set(key, { w, c, p });
      return {
        allowed: true,
        remaining: Math.floor(limit - est),
        resetMs: windowEnd,
        retryAfterMs: 0,
      };
    }
    let retry = windowEnd;
    if (p > 0) {
      const t = windowMs * (1 - (limit - c - cost) / p) - elapsed;
      retry = Math.min(Math.max(Math.ceil(t), 1), windowEnd);
    }
    return {
      allowed: false,
      remaining: Math.max(0, Math.floor(limit - est)),
      resetMs: windowEnd,
      retryAfterMs: retry,
    };
  }

  private tokenBucket(key: string, spec: LimitSpec, cost: number, now: number): AlgoOutcome {
    const cap = spec.limit + spec.burst;
    const rate = spec.limit / spec.windowMs;
    const st = this.buckets.get(key);
    let tokens = st?.t ?? cap;
    const ts = st?.ts ?? now;
    const elapsed = Math.max(0, now - ts);
    tokens = Math.min(cap, tokens + elapsed * rate);
    if (tokens >= cost) {
      tokens -= cost;
      this.buckets.set(key, { t: tokens, ts: now });
      return {
        allowed: true,
        remaining: Math.floor(tokens),
        resetMs: Math.ceil((cap - tokens) / rate),
        retryAfterMs: 0,
      };
    }
    return {
      allowed: false,
      remaining: Math.floor(tokens),
      resetMs: Math.ceil((cap - tokens) / rate),
      retryAfterMs: Math.ceil((cost - tokens) / rate),
    };
  }

  private concurrency(key: string, spec: LimitSpec, now: number, leaseId: string): AlgoOutcome {
    let set = this.leases.get(key);
    if (set === undefined) {
      set = new Map();
      this.leases.set(key, set);
    }
    for (const [id, expiry] of set) if (expiry <= now) set.delete(id);
    if (set.size < spec.limit) {
      const remaining = spec.limit - set.size - 1;
      set.set(leaseId, now + spec.leaseTtlMs);
      return { allowed: true, remaining, resetMs: spec.leaseTtlMs, retryAfterMs: 0 };
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const expiry of set.values()) earliest = Math.min(earliest, expiry);
    const retry = Math.max(1, earliest - now);
    return { allowed: false, remaining: 0, resetMs: retry, retryAfterMs: retry };
  }
}

function result(
  code: 1 | 2 | 3,
  reason: CheckResult["reason"],
  limit: number,
  remaining: number,
  resetMs: number,
  retryAfterMs: number,
  violations: number,
  banUntilMs: number,
  quotaUsed: number,
): CheckResult {
  const decision = code === 1 ? "allow" : code === 2 ? "deny" : "challenge";
  return {
    decision,
    reason,
    limit,
    remaining,
    resetMs,
    retryAfterMs,
    violations,
    banUntilMs,
    quotaUsed,
  };
}
