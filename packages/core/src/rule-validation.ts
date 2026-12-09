import type { Rule } from "./config.js";
import { ALGORITHM_KINDS, type AlgorithmKind, type PenaltyPolicy } from "./types.js";

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}
export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly ValidationIssue[] };

export const LIMITS = {
  maxRoutes: 50,
  maxPlans: 20,
  minWindowMs: 100,
  maxWindowMs: 30 * 24 * 3_600_000,
  maxLimit: 1_000_000_000,
} as const;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validates and normalises a rule document (defaults applied). Dependency-free so the dashboard,
 * API, CLI and simulator all enforce exactly the same constraints. Unknown keys are rejected so
 * typos ("limt") fail loudly instead of silently doing nothing.
 */
export function validateRule(input: unknown): ValidationResult<Rule> {
  const errors: ValidationIssue[] = [];
  const err = (path: string, message: string): void => {
    errors.push({ path, message });
  };
  if (!isObj(input))
    return { ok: false, errors: [{ path: "", message: "rule must be an object" }] };

  const known = new Set([
    "id",
    "routes",
    "methods",
    "algorithm",
    "limit",
    "windowMs",
    "burst",
    "leaseTtlMs",
    "penalty",
    "mode",
    "monthlyQuota",
    "plans",
    "challenge",
  ]);
  for (const k of Object.keys(input)) if (!known.has(k)) err(k, "unknown field");

  const int = (path: string, v: unknown, min: number, max: number, def?: number): number => {
    if (v === undefined && def !== undefined) return def;
    if (typeof v !== "number" || !Number.isInteger(v)) {
      err(path, "must be an integer");
      return min;
    }
    if (v < min || v > max) err(path, `must be between ${String(min)} and ${String(max)}`);
    return v;
  };

  const id =
    typeof input.id === "string" && ID.test(input.id)
      ? input.id
      : (err("id", "must match [A-Za-z0-9_-]{1,64}"), "");

  const routes: string[] = [];
  if (!Array.isArray(input.routes) || input.routes.length === 0)
    err("routes", "at least one route is required");
  else {
    if (input.routes.length > LIMITS.maxRoutes)
      err("routes", `at most ${String(LIMITS.maxRoutes)} routes`);
    input.routes.forEach((r: unknown, i) => {
      if (typeof r !== "string" || !r.startsWith("/") || r.length > 512)
        err(`routes[${String(i)}]`, 'must be a path starting with "/"');
      else if (r.includes("*") && !r.endsWith("/*") && r !== "/*")
        err(`routes[${String(i)}]`, '"*" is only allowed as the last segment');
      else routes.push(r);
    });
  }

  let methods: string[] | undefined;
  if (input.methods !== undefined) {
    if (!Array.isArray(input.methods) || input.methods.length === 0)
      err("methods", "must be a non-empty array");
    else {
      methods = [];
      input.methods.forEach((m: unknown, i) => {
        const up = typeof m === "string" ? m.toUpperCase() : "";
        if (!METHODS.includes(up))
          err(`methods[${String(i)}]`, `must be one of ${METHODS.join(", ")}`);
        else methods?.push(up);
      });
    }
  }

  const algorithm = ALGORITHM_KINDS.includes(input.algorithm as AlgorithmKind)
    ? (input.algorithm as AlgorithmKind)
    : (err("algorithm", `must be one of ${ALGORITHM_KINDS.join(", ")}`), "fixed_window" as const);
  const limit = int("limit", input.limit, 1, LIMITS.maxLimit);
  const windowMs = int("windowMs", input.windowMs, LIMITS.minWindowMs, LIMITS.maxWindowMs, 60_000);
  const burst = int("burst", input.burst, 0, LIMITS.maxLimit, 0);
  if (burst > 0 && algorithm !== "token_bucket")
    err("burst", "burst only applies to the token_bucket algorithm");
  const leaseTtlMs = int("leaseTtlMs", input.leaseTtlMs, 1000, 3_600_000, 30_000);

  let penalty: PenaltyPolicy = {
    challengeAfter: 0,
    banAfter: 0,
    decayMs: 600_000,
    banLadderMs: [],
  };
  if (input.penalty !== undefined) {
    if (!isObj(input.penalty)) err("penalty", "must be an object");
    else {
      const p = input.penalty;
      for (const k of Object.keys(p))
        if (!["challengeAfter", "banAfter", "decayMs", "banLadderMs"].includes(k))
          err(`penalty.${k}`, "unknown field");
      const challengeAfter = int("penalty.challengeAfter", p.challengeAfter, 0, 1000, 0);
      const banAfter = int("penalty.banAfter", p.banAfter, 0, 1000, 0);
      const decayMs = int("penalty.decayMs", p.decayMs, 1000, LIMITS.maxWindowMs, 600_000);
      const ladder: number[] = [];
      if (p.banLadderMs !== undefined) {
        if (!Array.isArray(p.banLadderMs)) err("penalty.banLadderMs", "must be an array");
        else
          p.banLadderMs.forEach((v: unknown, i) => {
            ladder.push(int(`penalty.banLadderMs[${String(i)}]`, v, 1000, LIMITS.maxWindowMs));
          });
      }
      if (banAfter > 0 && ladder.length === 0)
        err("penalty.banLadderMs", "required when banAfter > 0");
      if (banAfter > 0 && challengeAfter >= banAfter)
        err("penalty.challengeAfter", "must be lower than banAfter");
      if (ladder.some((v, i) => i > 0 && v < (ladder[i - 1] ?? 0)))
        err("penalty.banLadderMs", "must be non-decreasing (bans escalate)");
      penalty = { challengeAfter, banAfter, decayMs, banLadderMs: ladder };
    }
  }

  let mode: "enforce" | "dry_run" = "enforce";
  if (input.mode !== undefined) {
    if (input.mode === "enforce" || input.mode === "dry_run") mode = input.mode;
    else err("mode", 'must be "enforce" or "dry_run"');
  }

  const monthlyQuota =
    input.monthlyQuota === undefined
      ? undefined
      : int("monthlyQuota", input.monthlyQuota, 1, Number.MAX_SAFE_INTEGER);
  if (algorithm === "concurrency" && monthlyQuota !== undefined)
    err("monthlyQuota", "not supported with the concurrency algorithm");

  let plans: Record<string, { limit?: number; monthlyQuota?: number }> | undefined;
  if (input.plans !== undefined) {
    if (!isObj(input.plans)) err("plans", "must be an object");
    else {
      plans = {};
      const entries = Object.entries(input.plans);
      if (entries.length > LIMITS.maxPlans)
        err("plans", `at most ${String(LIMITS.maxPlans)} plans`);
      for (const [name, v] of entries) {
        if (!ID.test(name)) {
          err(`plans.${name}`, "plan name must match [A-Za-z0-9_-]{1,64}");
          continue;
        }
        if (!isObj(v)) {
          err(`plans.${name}`, "must be an object");
          continue;
        }
        const plan: { limit?: number; monthlyQuota?: number } = {};
        if (v.limit !== undefined)
          plan.limit = int(`plans.${name}.limit`, v.limit, 1, LIMITS.maxLimit);
        if (v.monthlyQuota !== undefined)
          plan.monthlyQuota = int(
            `plans.${name}.monthlyQuota`,
            v.monthlyQuota,
            1,
            Number.MAX_SAFE_INTEGER,
          );
        plans[name] = plan;
      }
    }
  }

  let challenge: { multiplier: number } | undefined;
  if (input.challenge !== undefined) {
    if (
      !isObj(input.challenge) ||
      typeof input.challenge.multiplier !== "number" ||
      input.challenge.multiplier < 1 ||
      input.challenge.multiplier > 100
    )
      err("challenge.multiplier", "must be a number between 1 and 100");
    else challenge = { multiplier: input.challenge.multiplier };
    if (penalty.challengeAfter === 0)
      err("challenge", "has no effect unless penalty.challengeAfter > 0");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      id,
      routes,
      algorithm,
      limit,
      windowMs,
      burst,
      leaseTtlMs,
      penalty,
      ...(mode === "dry_run" ? { mode } : {}),
      ...(methods === undefined ? {} : { methods }),
      ...(monthlyQuota === undefined ? {} : { monthlyQuota }),
      ...(plans === undefined ? {} : { plans }),
      ...(challenge === undefined ? {} : { challenge }),
    },
  };
}
