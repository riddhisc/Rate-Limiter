export type FailMode = "open" | "closed";
export type DecisionKind = "allow" | "deny" | "challenge";

/**
 * Where a decision came from. Anything other than "api" means the SDK is degraded and should be
 * investigated: see `gatekeeper doctor` and the "latency spike" / "Redis failover" runbooks.
 */
export type DecisionSource = "api" | "fallback" | "fail-open" | "fail-closed";

export interface SubjectInput {
  readonly type: "ip" | "api_key" | "user" | "composite";
  readonly value: string;
  readonly parts?: Readonly<Record<string, string>>;
}

export interface CheckParams {
  readonly subject: SubjectInput;
  readonly route: string;
  readonly method: string;
  readonly plan?: string;
  readonly cost?: number;
  readonly challengeToken?: string;
}

export interface Decision {
  readonly allowed: boolean;
  readonly decision: DecisionKind;
  readonly reason: string;
  readonly limit: number;
  readonly remaining: number;
  readonly resetMs: number;
  readonly retryAfterMs: number;
  readonly source: DecisionSource;
  readonly policy?: string;
  readonly ruleId?: string;
  readonly lease?: string;
  /** Set when the decision is degraded: why the API could not answer. */
  readonly degradedBecause?: string;
}

export interface FallbackRule {
  readonly id: string;
  /** "/api/login", "/api/users/:id", "/api/ai/*". First matching rule wins. */
  readonly routes: readonly string[];
  readonly algorithm: "fixed_window" | "sliding_window_counter" | "token_bucket";
  readonly limit: number;
  readonly windowMs: number;
  readonly burst?: number;
}

export interface GatekeeperOptions {
  readonly apiUrl: string;
  readonly apiKey: string;
  /** Hard per-check budget. Default 100ms. */
  readonly timeoutMs?: number;
  /** What to do when the API cannot answer. "open" (default) lets traffic through, "closed" denies. */
  readonly failMode?: FailMode;
  /** Used only in fail-open mode: coarse in-process limits that keep protecting you during an outage. */
  readonly fallback?: { readonly rules: readonly FallbackRule[]; readonly maxSubjects?: number };
  readonly circuitBreaker?: { readonly failureThreshold?: number; readonly resetMs?: number };
  /** Number of reverse proxies you operate in front of the app. 0 (default) ignores X-Forwarded-For. */
  readonly trustedProxyDepth?: number;
  /** Single-value header set by your platform, e.g. "cf-connecting-ip". Takes precedence over X-Forwarded-For. */
  readonly clientIpHeader?: string;
  readonly fetch?: typeof fetch;
  readonly clock?: () => number;
  /** Called on every degraded decision and on configuration warnings. Never throws into the request path. */
  readonly onError?: (error: GatekeeperError) => void;
}

export type ErrorCode =
  | "timeout"
  | "network"
  | "http_5xx"
  | "http_429"
  | "http_4xx"
  | "bad_response"
  | "circuit_open"
  | "unknown_client_ip";

export class GatekeeperError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GatekeeperError";
  }

  /** Failures that mean "the service is unhealthy" and count toward the circuit breaker. */
  get tripsBreaker(): boolean {
    return (
      this.code === "timeout" ||
      this.code === "network" ||
      this.code === "http_5xx" ||
      this.code === "http_429" ||
      this.code === "bad_response"
    );
  }
}

export class RateLimitError extends Error {
  constructor(readonly decision: Decision) {
    super(decision.reason);
    this.name = "RateLimitError";
  }

  get retryAfterSeconds(): number {
    return Math.max(1, Math.ceil(this.decision.retryAfterMs / 1000));
  }
}
