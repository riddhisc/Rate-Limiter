import type { RedisClient } from "./redis-client.js";
import { StoreUnavailableError } from "./redis-client.js";
import type { ClockMode } from "./lua.js";
import { buildScript, RELEASE_SCRIPT, sha1 } from "./lua.js";
import type { AlgorithmKind, CheckInput, CheckResult, Limiter } from "./types.js";
import { ALGORITHM_KINDS, assertValidInput, DECISION_BY_CODE, REASON_BY_CODE } from "./types.js";

export interface RedisLimiterOptions {
  readonly redis: RedisClient;
  /** "redis" (production) reads Redis TIME. "argv" takes input.nowMs and exists only for tests. */
  readonly clock?: ClockMode;
}

export class RedisLimiter implements Limiter {
  private readonly redis: RedisClient;
  private readonly clock: ClockMode;
  private readonly scripts = new Map<string, { source: string; sha: string }>();

  constructor(options: RedisLimiterOptions) {
    this.redis = options.redis;
    this.clock = options.clock ?? "redis";
    for (const kind of ALGORITHM_KINDS) this.register(kind, buildScript(kind, this.clock));
    this.scripts.set("release", { source: RELEASE_SCRIPT, sha: sha1(RELEASE_SCRIPT) });
  }

  /** Loads all scripts up front so the first request does not pay for it. */
  async warm(): Promise<void> {
    try {
      for (const { source } of this.scripts.values()) await this.redis.scriptLoad(source);
    } catch (error) {
      throw new StoreUnavailableError(error);
    }
  }

  async check(input: CheckInput): Promise<CheckResult> {
    assertValidInput(input);
    if (this.clock === "argv" && input.nowMs === undefined)
      throw new Error("nowMs required with test clock");
    const { spec, keys, quota } = input;
    const keyList = [keys.state, keys.ban, keys.viol, keys.quota];
    const args = [
      input.cost,
      spec.limit,
      spec.windowMs,
      spec.burst,
      quota?.limit ?? 0,
      quota?.resetsAtMs ?? 0,
      spec.penalty.challengeAfter,
      spec.penalty.banAfter,
      spec.penalty.decayMs,
      spec.penalty.banLadderMs.join(","),
      input.leaseId ?? "",
      spec.leaseTtlMs,
      input.nowMs ?? 0,
    ].map(String);
    const raw = await this.run(spec.algorithm, keyList, args);
    return parseReply(raw, spec.limit);
  }

  async release(stateKey: string, leaseId: string): Promise<void> {
    await this.run("release", [stateKey], [leaseId]);
  }

  private register(kind: AlgorithmKind, source: string): void {
    this.scripts.set(kind, { source, sha: sha1(source) });
  }

  private async run(
    name: string,
    keys: readonly string[],
    args: readonly string[],
  ): Promise<unknown> {
    const script = this.scripts.get(name);
    if (script === undefined) throw new Error(`unknown script ${name}`);
    try {
      return await this.redis.evalsha(script.sha, keys, args);
    } catch (error) {
      if (isNoScript(error)) {
        try {
          await this.redis.scriptLoad(script.source);
          return await this.redis.evalsha(script.sha, keys, args);
        } catch (retryError) {
          throw new StoreUnavailableError(retryError);
        }
      }
      throw new StoreUnavailableError(error);
    }
  }
}

function isNoScript(error: unknown): boolean {
  return error instanceof Error && error.message.includes("NOSCRIPT");
}

function parseReply(raw: unknown, limit: number): CheckResult {
  if (
    !Array.isArray(raw) ||
    raw.length !== 9 ||
    !raw.every((v): v is number => typeof v === "number")
  ) {
    throw new Error(`unexpected script reply: ${JSON.stringify(raw)}`);
  }
  const [
    decisionCode,
    reasonCode,
    lim,
    remaining,
    resetMs,
    retryAfterMs,
    violations,
    banUntilMs,
    quotaUsed,
  ] = raw as [number, number, number, number, number, number, number, number, number];
  const decision = DECISION_BY_CODE[decisionCode];
  const reason = REASON_BY_CODE[reasonCode];
  if (decision === undefined || reason === undefined)
    throw new Error(`bad decision codes in ${JSON.stringify(raw)}`);
  return {
    decision,
    reason,
    limit: lim || limit,
    remaining,
    resetMs,
    retryAfterMs,
    violations,
    banUntilMs,
    quotaUsed,
  };
}
