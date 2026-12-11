import type { RedisClient } from "@riddhisc/gatekeeper-core";
import type { Metrics } from "./metrics.js";

export interface DecisionEvent {
  readonly ts: number;
  readonly projectId: string;
  readonly ruleId: string;
  readonly route: string;
  readonly method: string;
  readonly subjectType: string;
  readonly subject: string;
  readonly decision: string;
  readonly reason: string;
  readonly latencyMs: number;
  readonly plan: string;
}

export interface EventPublisher {
  publish(event: DecisionEvent): void;
}

export const NOOP_EVENTS: EventPublisher = { publish: () => undefined };

/**
 * Fire-and-forget XADD with a bound on in-flight writes. If Redis is slow we drop events and count
 * them: analytics must never add latency to, or fail, a decision.
 */
export class StreamEventPublisher implements EventPublisher {
  private inFlight = 0;

  constructor(
    private readonly redis: RedisClient,
    private readonly metrics: Metrics,
    private readonly options: { stream: string; maxLen: number; maxInFlight: number } = {
      stream: "gk:events",
      maxLen: 100_000,
      maxInFlight: 1000,
    },
  ) {}

  publish(event: DecisionEvent): void {
    if (this.inFlight >= this.options.maxInFlight) {
      this.metrics.eventsDropped.inc();
      return;
    }
    this.inFlight += 1;
    const fields = Object.fromEntries(Object.entries(event).map(([k, v]) => [k, String(v)]));
    this.redis
      .xadd(this.options.stream, this.options.maxLen, fields)
      .catch(() => {
        this.metrics.eventsDropped.inc();
      })
      .finally(() => {
        this.inFlight -= 1;
      });
  }
}
