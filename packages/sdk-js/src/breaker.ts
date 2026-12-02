export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerOptions {
  readonly failureThreshold?: number;
  readonly resetMs?: number;
  readonly clock?: () => number;
}

/**
 * After `failureThreshold` consecutive failures the breaker opens and callers skip the network
 * entirely (no timeout paid per request). After `resetMs` it lets exactly one probe through.
 */
export class CircuitBreaker {
  private current: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  private readonly threshold: number;
  private readonly resetMs: number;
  private readonly clock: () => number;

  constructor(options: BreakerOptions = {}) {
    this.threshold = options.failureThreshold ?? 5;
    this.resetMs = options.resetMs ?? 10_000;
    this.clock = options.clock ?? Date.now;
  }

  get state(): BreakerState {
    return this.current;
  }

  canAttempt(): boolean {
    if (this.current === "closed") return true;
    if (this.current === "open" && this.clock() - this.openedAt >= this.resetMs) {
      this.current = "half_open";
      return true; // this caller is the probe
    }
    return false;
  }

  recordSuccess(): void {
    this.current = "closed";
    this.failures = 0;
  }

  recordFailure(): void {
    if (this.current === "half_open") {
      this.trip();
      return;
    }
    this.failures += 1;
    if (this.failures >= this.threshold) this.trip();
  }

  private trip(): void {
    this.current = "open";
    this.openedAt = this.clock();
  }
}
