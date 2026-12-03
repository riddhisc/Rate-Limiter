export const ALGORITHM_KINDS = [
  "fixed_window",
  "sliding_window_counter",
  "token_bucket",
  "concurrency",
] as const;
export type AlgorithmKind = (typeof ALGORITHM_KINDS)[number];

export type DecisionKind = "allow" | "deny" | "challenge";
export type DecisionReason =
  | "ok"
  | "rate_limited"
  | "quota_exceeded"
  | "banned"
  | "challenge_required"
  | "denylisted"
  | "allowlisted";

/** Escalation ladder applied to repeat offenders. A value of 0 disables that step. */
export interface PenaltyPolicy {
  /** Violations (inside the decay window) after which the decision becomes `challenge`. */
  readonly challengeAfter: number;
  /** Violations after which the subject is temporarily banned. Must exceed challengeAfter. */
  readonly banAfter: number;
  /** Quiet time after which the violation count resets. */
  readonly decayMs: number;
  /** Ban durations, escalating; the last entry repeats. Required when banAfter > 0. */
  readonly banLadderMs: readonly number[];
}

export interface LimitSpec {
  readonly algorithm: AlgorithmKind;
  /** Requests per window (fixed/sliding), refill per window (token bucket), max in flight (concurrency). */
  readonly limit: number;
  readonly windowMs: number;
  /** Extra token-bucket capacity above `limit`. */
  readonly burst: number;
  /** Concurrency lease lifetime if never released. */
  readonly leaseTtlMs: number;
  readonly penalty: PenaltyPolicy;
}

export interface QuotaSpec {
  readonly limit: number;
  readonly resetsAtMs: number;
}

export interface LimiterKeys {
  readonly state: string;
  readonly ban: string;
  readonly viol: string;
  /** Must include the quota period so the counter resets by key change. */
  readonly quota: string;
}

export interface CheckInput {
  readonly keys: LimiterKeys;
  readonly spec: LimitSpec;
  readonly cost: number;
  readonly quota?: QuotaSpec;
  readonly leaseId?: string;
  /** Only honoured by the test-clock script variant and the in-memory reference. */
  readonly nowMs?: number;
}

export interface CheckResult {
  readonly decision: DecisionKind;
  readonly reason: Exclude<DecisionReason, "denylisted" | "allowlisted">;
  readonly limit: number;
  readonly remaining: number;
  readonly resetMs: number;
  readonly retryAfterMs: number;
  /** Meaningful on deny/challenge only; 0 on allow. */
  readonly violations: number;
  readonly banUntilMs: number;
  readonly quotaUsed: number;
}

export interface Limiter {
  check(input: CheckInput): Promise<CheckResult>;
  release(stateKey: string, leaseId: string): Promise<void>;
}

export const REASON_BY_CODE = [
  "ok",
  "rate_limited",
  "quota_exceeded",
  "banned",
  "challenge_required",
] as const;
export const DECISION_BY_CODE = [undefined, "allow", "deny", "challenge"] as const;

/** Quota keys outlive their period slightly so late checks never see a fresh counter early. */
export const QUOTA_GRACE_MS = 3_600_000;

export class InvalidSpecError extends Error {}

export function assertValidInput(input: CheckInput): void {
  const { spec, cost } = input;
  if (!Number.isInteger(cost) || cost < 1)
    throw new InvalidSpecError("cost must be a positive integer");
  if (!(spec.limit > 0)) throw new InvalidSpecError("limit must be > 0");
  if (!(spec.windowMs > 0)) throw new InvalidSpecError("windowMs must be > 0");
  if (spec.burst < 0) throw new InvalidSpecError("burst must be >= 0");
  const p = spec.penalty;
  if (p.banAfter > 0 && p.banLadderMs.length === 0)
    throw new InvalidSpecError("banLadderMs required when banAfter > 0");
  if (p.banAfter > 0 && p.challengeAfter >= p.banAfter)
    throw new InvalidSpecError("challengeAfter must be < banAfter");
  if (spec.algorithm === "concurrency" && !input.leaseId)
    throw new InvalidSpecError("leaseId required for concurrency");
}
