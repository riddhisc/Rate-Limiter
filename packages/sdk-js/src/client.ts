import { CircuitBreaker } from "./breaker.js";
import { LocalFallback } from "./fallback.js";
import type { CheckParams, Decision, DecisionKind, GatekeeperOptions } from "./types.js";
import { GatekeeperError } from "./types.js";

const DECISIONS: readonly string[] = ["allow", "deny", "challenge"];

interface ApiCheckResponse {
  decision: DecisionKind;
  reason: string;
  ruleId?: string;
  limit: number;
  remaining: number;
  resetMs: number;
  retryAfterMs: number;
  policy?: string;
  lease?: string;
}

function parseApiResponse(value: unknown): ApiCheckResponse {
  const v = value as Record<string, unknown> | null;
  if (
    typeof v !== "object" ||
    v === null ||
    typeof v.decision !== "string" ||
    !DECISIONS.includes(v.decision) ||
    typeof v.reason !== "string" ||
    typeof v.limit !== "number" ||
    typeof v.remaining !== "number" ||
    typeof v.resetMs !== "number" ||
    typeof v.retryAfterMs !== "number"
  ) {
    throw new GatekeeperError("bad_response", "unexpected response shape from Gatekeeper API");
  }
  return v as unknown as ApiCheckResponse;
}

export class Gatekeeper {
  readonly breaker: CircuitBreaker;
  readonly failMode: "open" | "closed";
  readonly trustedProxyDepth: number;
  readonly clientIpHeader: string | undefined;
  private readonly fallback: LocalFallback | null;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly warned = new Set<string>();

  constructor(private readonly options: GatekeeperOptions) {
    if (options.apiUrl === "" || options.apiKey === "")
      throw new Error("Gatekeeper: apiUrl and apiKey are required");
    this.baseUrl = options.apiUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 100;
    this.failMode = options.failMode ?? "open";
    this.trustedProxyDepth = options.trustedProxyDepth ?? 0;
    this.clientIpHeader = options.clientIpHeader;
    this.fetchImpl = options.fetch ?? fetch;
    this.breaker = new CircuitBreaker({
      ...options.circuitBreaker,
      ...(options.clock ? { clock: options.clock } : {}),
    });
    this.fallback =
      options.fallback === undefined
        ? null
        : new LocalFallback(options.fallback.rules, {
            ...(options.fallback.maxSubjects === undefined
              ? {}
              : { maxSubjects: options.fallback.maxSubjects }),
          });
  }

  /** Never throws. If the API cannot answer, the result reflects the configured failure behaviour. */
  async check(params: CheckParams): Promise<Decision> {
    if (!this.breaker.canAttempt()) {
      return this.degrade(
        params,
        new GatekeeperError("circuit_open", "circuit breaker is open; skipping the API"),
        false,
      );
    }
    try {
      const body = await this.post("/v1/check", params);
      this.breaker.recordSuccess();
      const r = parseApiResponse(body);
      return {
        allowed: r.decision === "allow",
        decision: r.decision,
        reason: r.reason,
        limit: r.limit,
        remaining: r.remaining,
        resetMs: r.resetMs,
        retryAfterMs: r.retryAfterMs,
        source: "api",
        ...(r.policy === undefined ? {} : { policy: r.policy }),
        ...(r.ruleId === undefined ? {} : { ruleId: r.ruleId }),
        ...(r.lease === undefined ? {} : { lease: r.lease }),
      };
    } catch (error) {
      const e =
        error instanceof GatekeeperError ? error : new GatekeeperError("network", String(error));
      if (e.tripsBreaker) this.breaker.recordFailure();
      else this.breaker.recordSuccess(); // a 4xx proves the API is reachable
      return this.degrade(params, e, true);
    }
  }

  /** Frees a concurrency lease. Best effort: leases also expire on their own. */
  async release(lease: string): Promise<void> {
    try {
      await this.post("/v1/check/release", { lease });
    } catch {
      /* lease TTL is the backstop */
    }
  }

  warnOnce(code: GatekeeperError["code"], message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.report(new GatekeeperError(code, message));
  }

  private degrade(params: CheckParams, error: GatekeeperError, report: boolean): Decision {
    if (report) this.report(error);
    const degradedBecause = error.code;
    if (this.failMode === "closed") {
      return {
        allowed: false,
        decision: "deny",
        reason: "fail_closed",
        limit: 0,
        remaining: 0,
        resetMs: 1000,
        retryAfterMs: 1000,
        source: "fail-closed",
        degradedBecause,
      };
    }
    const local = this.fallback?.evaluate(params) ?? null;
    if (local !== null) return { ...local, degradedBecause };
    return {
      allowed: true,
      decision: "allow",
      reason: "fail_open",
      limit: 0,
      remaining: 0,
      resetMs: 0,
      retryAfterMs: 0,
      source: "fail-open",
      degradedBecause,
    };
  }

  private report(error: GatekeeperError): void {
    try {
      this.options.onError?.(error);
    } catch {
      /* a broken logger must never break a request */
    }
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GatekeeperError("timeout", `no answer within ${String(this.timeoutMs)}ms`));
      }, this.timeoutMs);
    });
    const work = (async (): Promise<unknown> => {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.options.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        throw new GatekeeperError(
          "network",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (res.status === 204) return null;
      if (!res.ok) {
        const code = res.status >= 500 ? "http_5xx" : res.status === 429 ? "http_429" : "http_4xx";
        throw new GatekeeperError(
          code,
          `Gatekeeper API responded ${String(res.status)}`,
          res.status,
        );
      }
      try {
        return (await res.json()) as unknown;
      } catch {
        throw new GatekeeperError("bad_response", "response was not valid JSON");
      }
    })();
    work.catch(() => undefined); // avoid unhandled rejection if the deadline wins
    try {
      return await Promise.race([work, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
