import { MemoryLimiter } from "@riddhisc/gatekeeper-core/local";
import type { CheckParams, Decision, FallbackRule } from "./types.js";

const NO_PENALTY = { challengeAfter: 0, banAfter: 0, decayMs: 1000, banLadderMs: [] } as const;

function matches(pattern: string, route: string): boolean {
  const p = pattern.split("/").filter(Boolean);
  const r = (route.split("?")[0] ?? "").split("/").filter(Boolean);
  for (let i = 0; i < p.length; i++) {
    const seg = p[i] as string;
    if (seg === "*" && i === p.length - 1) return true;
    const actual = r[i];
    if (actual === undefined) return false;
    if (!seg.startsWith(":") && seg !== actual) return false;
  }
  return p.length === r.length;
}

function subjectKey(subject: CheckParams["subject"]): string {
  if (subject.type === "composite" && subject.parts && Object.keys(subject.parts).length > 0) {
    const sorted = Object.entries(subject.parts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify(sorted);
  }
  return subject.value;
}

/**
 * Coarse in-process limiter used when the API is unreachable (fail-open mode). It is per-process and
 * forgets on restart, so it is a safety net, not a replacement. Subject count is capped so an
 * attack with many source IPs cannot exhaust memory; at the cap, state is reset.
 */
export class LocalFallback {
  private limiter = new MemoryLimiter();
  private subjects = new Set<string>();
  private readonly maxSubjects: number;

  constructor(
    private readonly rules: readonly FallbackRule[],
    options: { maxSubjects?: number } = {},
  ) {
    this.maxSubjects = options.maxSubjects ?? 10_000;
  }

  evaluate(params: CheckParams): Decision | null {
    const rule = this.rules.find((r) => r.routes.some((pattern) => matches(pattern, params.route)));
    if (rule === undefined) return null;

    const id = `${rule.id}:${params.subject.type}:${subjectKey(params.subject)}`;
    if (!this.subjects.has(id)) {
      if (this.subjects.size >= this.maxSubjects) {
        this.limiter = new MemoryLimiter();
        this.subjects = new Set();
      }
      this.subjects.add(id);
    }
    const r = this.limiter.checkSync({
      keys: {
        state: `fb:${id}`,
        ban: `fb:ban:${id}`,
        viol: `fb:viol:${id}`,
        quota: `fb:quota:${id}`,
      },
      spec: {
        algorithm: rule.algorithm,
        limit: rule.limit,
        windowMs: rule.windowMs,
        burst: rule.burst ?? 0,
        leaseTtlMs: 30_000,
        penalty: NO_PENALTY,
      },
      cost: params.cost ?? 1,
    });
    return {
      allowed: r.decision === "allow",
      decision: r.decision,
      reason: r.reason,
      limit: r.limit,
      remaining: r.remaining,
      resetMs: r.resetMs,
      retryAfterMs: r.retryAfterMs,
      source: "fallback",
      ruleId: rule.id,
    };
  }
}
