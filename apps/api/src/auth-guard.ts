/**
 * Slows down guessing of API keys. Every request with a wrong key still costs a hash and, for a
 * key never seen before, a Redis lookup. This counts failures per client address and, once an
 * address has failed too often within a window, answers 429 before doing any of that work.
 *
 * It lives in process memory on purpose: it must write nothing to Redis, and with a single API
 * instance (or per-instance limits behind a load balancer) that is enough to cap the cost.
 * A shared egress address with a misconfigured key can lock itself out until the window ends.
 */
export interface AuthGuardOptions {
  /** Failed attempts allowed per address and window. 0 turns the guard off. */
  readonly limit: number;
  readonly windowMs: number;
  readonly clock?: () => number;
  /** Cap on tracked addresses, so the guard cannot itself be used to exhaust memory. */
  readonly maxKeys?: number;
}

interface Bucket {
  windowStart: number;
  failures: number;
}

export class AuthFailureGuard {
  private readonly buckets = new Map<string, Bucket>();
  private readonly clock: () => number;
  private readonly maxKeys: number;

  constructor(private readonly options: AuthGuardOptions) {
    this.clock = options.clock ?? Date.now;
    this.maxKeys = options.maxKeys ?? 10_000;
  }

  /** Milliseconds this address must wait, or 0 when it may proceed. */
  blockedFor(ip: string): number {
    if (this.options.limit <= 0) return 0;
    const bucket = this.buckets.get(ip);
    if (bucket === undefined) return 0;
    const left = bucket.windowStart + this.options.windowMs - this.clock();
    if (left <= 0) {
      this.buckets.delete(ip);
      return 0;
    }
    return bucket.failures >= this.options.limit ? left : 0;
  }

  recordFailure(ip: string): void {
    if (this.options.limit <= 0) return;
    const now = this.clock();
    let bucket = this.buckets.get(ip);
    if (bucket === undefined || now - bucket.windowStart >= this.options.windowMs) {
      bucket = { windowStart: now, failures: 0 };
      this.buckets.delete(ip);
      this.buckets.set(ip, bucket);
      if (this.buckets.size > this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
    }
    bucket.failures += 1;
  }
}
