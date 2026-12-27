import { randomUUID } from "node:crypto";
import type {
  CheckResult,
  Limiter,
  LimiterKeys,
  LimitSpec,
  QuotaSpec,
} from "@riddhisc/gatekeeper-core";
import {
  buildKeys,
  limiterIp,
  monthlyPeriod,
  subjectTag,
  verifyChallengeToken,
} from "@riddhisc/gatekeeper-core";
import type { EventPublisher } from "./events.js";
import { NOOP_EVENTS } from "./events.js";
import { ListMatcher } from "./lists.js";
import type { Metrics } from "./metrics.js";
import { selectRule } from "./route-match.js";
import type { CheckRequest, CheckResponse, ProjectConfig, Rule, Subject } from "./types.js";
import { HttpError } from "./types.js";

export interface CheckServiceOptions {
  readonly limiter: Limiter;
  readonly challengeSecret: string;
  readonly metrics: Metrics;
  readonly events?: EventPublisher;
  readonly clock?: () => number;
  /**
   * One shared budget for the checks of every guest project together (ADR-022), so a crowd of
   * guests cannot use up the shared Redis. Defaults to 600 checks per minute across all guests.
   */
  readonly guestCeiling?: { readonly limit: number; readonly windowMs: number };
}

const DEFAULT_GUEST_CEILING = { limit: 600, windowMs: 60_000 } as const;
const GUEST_CEILING_RULE = "guest-ceiling";

interface CompiledLists {
  readonly allow: ListMatcher;
  readonly deny: ListMatcher;
}

const LEASE_SEPARATOR = "~";

export class CheckService {
  private readonly limiter: Limiter;
  private readonly clock: () => number;
  private readonly events: EventPublisher;
  private readonly compiled = new WeakMap<ProjectConfig, CompiledLists>();

  constructor(private readonly options: CheckServiceOptions) {
    this.limiter = options.limiter;
    this.clock = options.clock ?? Date.now;
    this.events = options.events ?? NOOP_EVENTS;
  }

  async check(project: ProjectConfig, req: CheckRequest): Promise<CheckResponse> {
    const started = performance.now();
    const response = await this.decide(project, req);
    const elapsedMs = performance.now() - started;
    // A rule on trial is counted apart (decision="dry_run_deny", and so on), so the trial's
    // effect can be read from the metrics without touching what callers experience.
    this.options.metrics.checks.inc(
      response.dryRun === undefined
        ? { decision: response.decision, reason: response.reason }
        : {
            decision: `dry_run_${response.dryRun.decision}`,
            reason: response.dryRun.reason,
          },
    );
    this.options.metrics.checkDuration.observe(elapsedMs / 1000);
    const subject = resolveSubject(req.subject);
    this.events.publish({
      ts: this.clock(),
      projectId: project.id,
      ruleId: response.ruleId,
      route: req.route,
      method: req.method,
      subjectType: subject.type,
      subject: subject.value,
      decision: response.decision,
      reason: response.reason,
      latencyMs: Math.round(elapsedMs * 1000) / 1000,
      plan: req.plan ?? "",
    });
    return response;
  }

  async release(project: ProjectConfig, lease: string): Promise<void> {
    const [ruleId, tag, id] = lease.split(LEASE_SEPARATOR);
    if (ruleId === undefined || tag === undefined || id === undefined)
      throw new HttpError(400, "invalid_lease", "malformed lease");
    // A lease is only valid for the project that issued it.
    if (!tag.startsWith(`${project.id}:`))
      throw new HttpError(403, "lease_forbidden", "lease belongs to another project");
    const keys = buildKeys(tag, ruleId, "0");
    await this.limiter.release(keys.state, id);
    await this.limiter.release(`${keys.state}:dry`, id);
  }

  private async decide(project: ProjectConfig, req: CheckRequest): Promise<CheckResponse> {
    const nowMs = this.clock();
    const subject = resolveSubject(req.subject);
    const lists = this.listsFor(project);

    if (lists.deny.matches(subject)) return passthrough(project, "deny", "denylisted", "denylist");
    if (lists.allow.matches(subject))
      return passthrough(project, "allow", "allowlisted", "allowlist");

    const rule = selectRule(project.rules, req.route, req.method);
    if (rule === undefined) return passthrough(project, "allow", "ok", "none");

    // Guest projects share one budget. Spending it first means a flood is refused before it can
    // create per-client counters in Redis.
    if (project.guest === true) {
      const ceiling = this.options.guestCeiling ?? DEFAULT_GUEST_CEILING;
      const spec: LimitSpec = {
        algorithm: "fixed_window",
        limit: ceiling.limit,
        windowMs: ceiling.windowMs,
        burst: 0,
        leaseTtlMs: 0,
        penalty: TRIAL_PENALTY,
      };
      const shared = await this.limiter.check({
        keys: buildKeys("guest-ceiling:all", GUEST_CEILING_RULE, "0"),
        spec,
        cost: 1,
      });
      if (shared.decision !== "allow")
        return {
          decision: "deny",
          reason: "rate_limited",
          ruleId: GUEST_CEILING_RULE,
          ruleVersion: project.version,
          limit: shared.limit,
          remaining: 0,
          resetMs: shared.resetMs,
          retryAfterMs: shared.retryAfterMs,
          policy: `${String(ceiling.limit)};w=${String(Math.max(1, Math.round(ceiling.windowMs / 1000)))}`,
        };
    }

    const planOverride = req.plan === undefined ? undefined : rule.plans?.[req.plan];
    let limit = planOverride?.limit ?? rule.limit;
    const monthlyQuota = planOverride?.monthlyQuota ?? rule.monthlyQuota;
    const tag = subjectTag(project.id, subject.type, subject.value);

    if (req.challengeToken !== undefined && rule.challenge !== undefined) {
      const claims = verifyChallengeToken(this.options.challengeSecret, req.challengeToken, {
        projectId: project.id,
        subject: tag,
        ruleId: rule.id,
        nowMs,
      });
      if (claims !== null)
        limit = Math.floor(limit * Math.min(claims.mult, rule.challenge.multiplier));
    }

    const cost = req.cost ?? 1;
    const capacity = rule.algorithm === "token_bucket" ? limit + rule.burst : limit;
    if (rule.algorithm !== "concurrency" && cost > capacity) {
      throw new HttpError(
        400,
        "cost_exceeds_limit",
        `cost ${String(cost)} exceeds capacity ${String(capacity)}`,
      );
    }

    const dryRun = rule.mode === "dry_run";
    const period = monthlyPeriod(nowMs);
    const enforceKeys = buildKeys(tag, rule.id, period.key);
    // A rule on trial keeps all of its state apart, so it can neither ban a client nor use up a
    // quota that the rule will count once it is enforced.
    const keys = dryRun ? trialKeys(enforceKeys) : enforceKeys;
    const quota: QuotaSpec | undefined =
      monthlyQuota === undefined
        ? undefined
        : { limit: monthlyQuota, resetsAtMs: period.resetsAtMs };
    const leaseId = rule.algorithm === "concurrency" ? randomUUID() : undefined;
    const spec = dryRun ? { ...toSpec(rule, limit), penalty: TRIAL_PENALTY } : toSpec(rule, limit);

    const result = await this.limiter.check({
      keys,
      spec,
      cost,
      ...(quota === undefined ? {} : { quota }),
      ...(leaseId === undefined ? {} : { leaseId }),
    });
    const response = toResponse(
      project,
      rule,
      spec,
      result,
      quota,
      leaseId === undefined
        ? undefined
        : `${rule.id}${LEASE_SEPARATOR}${tag}${LEASE_SEPARATOR}${leaseId}`,
    );
    return dryRun ? asDryRun(response) : response;
  }

  private listsFor(project: ProjectConfig): CompiledLists {
    let c = this.compiled.get(project);
    if (c === undefined) {
      c = {
        allow: new ListMatcher(project.allowlist),
        deny: new ListMatcher(project.denylist, { groupIpv6: true }),
      };
      this.compiled.set(project, c);
    }
    return c;
  }
}

/** Canonical composite subject value; groups parts.ip by IPv6 /64 without mutating parts. */
export function compositeValue(parts: Readonly<Record<string, string>>): string {
  return Object.keys(parts)
    .sort()
    .map((k) => {
      const v = parts[k] ?? "";
      return `${k}=${k === "ip" ? limiterIp(v) : v}`;
    })
    .join("|");
}

function resolveSubject(subject: Subject): Subject {
  if (subject.type !== "composite") return subject;
  const parts = subject.parts;
  if (parts === undefined || Object.keys(parts).length === 0) {
    throw new HttpError(400, "invalid_subject", "composite subject requires parts");
  }
  return { type: "composite", value: compositeValue(parts), parts };
}

/** Penalties are off while a rule is on trial: no challenge, no ban, and violations forgotten after a second. */
const TRIAL_PENALTY = { challengeAfter: 0, banAfter: 0, decayMs: 1000, banLadderMs: [] } as const;

function trialKeys(keys: LimiterKeys): LimiterKeys {
  return {
    state: `${keys.state}:dry`,
    ban: `${keys.ban}:dry`,
    viol: `${keys.viol}:dry`,
    quota: `${keys.quota}:dry`,
  };
}

/** The caller is always let through; what the rule would have said travels in `dryRun`. */
function asDryRun(r: CheckResponse): CheckResponse {
  return {
    ...r,
    decision: "allow",
    reason: "ok",
    retryAfterMs: 0,
    dryRun: { decision: r.decision, reason: r.reason },
  };
}

function toSpec(rule: Rule, limit: number): LimitSpec {
  return {
    algorithm: rule.algorithm,
    limit,
    windowMs: rule.windowMs,
    burst: rule.burst,
    leaseTtlMs: rule.leaseTtlMs,
    penalty: rule.penalty,
  };
}

function passthrough(
  project: ProjectConfig,
  decision: "allow" | "deny",
  reason: "denylisted" | "allowlisted" | "ok",
  ruleId: string,
): CheckResponse {
  return {
    decision,
    reason,
    ruleId,
    ruleVersion: project.version,
    limit: 0,
    remaining: 0,
    resetMs: 0,
    retryAfterMs: 0,
  };
}

function toResponse(
  project: ProjectConfig,
  rule: Rule,
  spec: LimitSpec,
  r: CheckResult,
  quota: QuotaSpec | undefined,
  lease: string | undefined,
): CheckResponse {
  return {
    decision: r.decision,
    reason: r.reason,
    ruleId: rule.id,
    ruleVersion: project.version,
    limit: r.limit,
    remaining: r.remaining,
    resetMs: r.resetMs,
    retryAfterMs: r.retryAfterMs,
    policy: `${String(spec.limit)};w=${String(Math.max(1, Math.round(spec.windowMs / 1000)))}`,
    ...(r.banUntilMs > 0 ? { banUntil: new Date(r.banUntilMs).toISOString() } : {}),
    ...(lease !== undefined && r.decision === "allow" ? { lease } : {}),
    ...(quota === undefined
      ? {}
      : {
          quota: {
            used: r.quotaUsed,
            limit: quota.limit,
            resetsAt: new Date(quota.resetsAtMs).toISOString(),
          },
        }),
  };
}
