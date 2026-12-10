/**
 * Counts attempts per key inside a fixed window, in memory. Used to slow down password guessing
 * and sign-up abuse. One process only: with several dashboard instances each keeps its own count.
 */
export class AttemptLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly clock: () => number = Date.now,
    private readonly maxKeys = 10_000,
  ) {}

  /** Seconds until the key may try again, or 0 when it may try now. */
  retryAfterSeconds(key: string): number {
    const e = this.entries.get(key);
    const now = this.clock();
    if (e === undefined || e.resetAt <= now || e.count < this.limit) return 0;
    return Math.max(1, Math.ceil((e.resetAt - now) / 1000));
  }

  record(key: string): void {
    const now = this.clock();
    const e = this.entries.get(key);
    if (e === undefined || e.resetAt <= now) {
      if (this.entries.size >= this.maxKeys) this.prune(now);
      if (this.entries.size >= this.maxKeys) return; // full of live entries: do not grow further
      this.entries.set(key, { count: 1, resetAt: now + this.windowMs });
    } else e.count += 1;
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  private prune(now: number): void {
    for (const [k, e] of this.entries) if (e.resetAt <= now) this.entries.delete(k);
  }
}
