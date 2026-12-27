import { describe, expect, it } from "vitest";
import { Gatekeeper } from "./client.js";
import type { GatekeeperError } from "./types.js";

const OK = {
  decision: "allow",
  reason: "ok",
  ruleId: "r",
  limit: 5,
  remaining: 4,
  resetMs: 1000,
  retryAfterMs: 0,
  policy: "5;w=60",
};
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const params = {
  subject: { type: "ip", value: "1.1.1.1" },
  route: "/api/login",
  method: "POST",
} as const;
const FALLBACK = {
  rules: [
    { id: "fb", routes: ["/api/*"], algorithm: "fixed_window", limit: 2, windowMs: 3_600_000 },
  ],
} as const;

function make(
  fetchImpl: typeof fetch,
  extra: Partial<ConstructorParameters<typeof Gatekeeper>[0]> = {},
) {
  const errors: GatekeeperError[] = [];
  const gk = new Gatekeeper({
    apiUrl: "http://gk.test/",
    apiKey: "gk_test_x",
    timeoutMs: 40,
    fetch: fetchImpl,
    onError: (e) => errors.push(e),
    ...extra,
  });
  return { gk, errors };
}

describe("Gatekeeper.check", () => {
  it("returns the API decision and sends auth and body", async () => {
    let seen: { url: string; auth: string | null; body: unknown } | undefined;
    const { gk } = make((url, init) => {
      seen = {
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      };
      return Promise.resolve(json(OK));
    });
    const d = await gk.check(params);
    expect(d).toMatchObject({ allowed: true, source: "api", limit: 5, remaining: 4, ruleId: "r" });
    expect(seen?.url).toBe("http://gk.test/v1/check");
    expect(seen?.auth).toBe("Bearer gk_test_x");
    expect(seen?.body).toEqual(params);
  });

  it("maps deny and challenge decisions", async () => {
    const { gk } = make(() =>
      Promise.resolve(
        json({ ...OK, decision: "challenge", reason: "challenge_required", retryAfterMs: 2500 }),
      ),
    );
    expect(await gk.check(params)).toMatchObject({
      allowed: false,
      decision: "challenge",
      retryAfterMs: 2500,
    });
  });

  it("times out hard even if fetch ignores the abort signal, then fails open", async () => {
    const { gk, errors } = make(() => new Promise<Response>(() => undefined));
    const started = Date.now();
    const d = await gk.check(params);
    expect(Date.now() - started).toBeLessThan(400);
    expect(d).toMatchObject({ allowed: true, source: "fail-open", degradedBecause: "timeout" });
    expect(errors[0]?.code).toBe("timeout");
  });

  it("fail-closed denies when the API is down", async () => {
    const { gk } = make(() => Promise.reject(new Error("ECONNREFUSED")), { failMode: "closed" });
    expect(await gk.check(params)).toMatchObject({
      allowed: false,
      source: "fail-closed",
      degradedBecause: "network",
    });
  });

  it("fail-open uses the local fallback limiter when a rule matches", async () => {
    const { gk } = make(() => Promise.reject(new Error("down")), { fallback: FALLBACK });
    const results = [await gk.check(params), await gk.check(params), await gk.check(params)];
    expect(results.map((r) => [r.allowed, r.source])).toEqual([
      [true, "fallback"],
      [true, "fallback"],
      [false, "fallback"],
    ]);
    expect(results[2]).toMatchObject({ reason: "rate_limited", degradedBecause: "network" });
    expect(await gk.check({ ...params, route: "/other" })).toMatchObject({
      allowed: true,
      source: "fail-open",
    });
  });

  it("fail-closed ignores the fallback: deny means deny", async () => {
    const { gk } = make(() => Promise.reject(new Error("down")), {
      failMode: "closed",
      fallback: FALLBACK,
    });
    expect((await gk.check(params)).source).toBe("fail-closed");
  });

  it("opens the breaker after repeated failures and stops calling the API; recovers via a probe", async () => {
    let calls = 0;
    let healthy = false;
    let now = 0;
    const { gk } = make(
      () => {
        calls += 1;
        return healthy ? Promise.resolve(json(OK)) : Promise.resolve(json({}, 503));
      },
      { circuitBreaker: { failureThreshold: 3, resetMs: 5000 }, clock: () => now },
    );
    for (let i = 0; i < 3; i++) await gk.check(params);
    expect(calls).toBe(3);
    expect(gk.breaker.state).toBe("open");
    const skipped = await gk.check(params);
    expect(calls).toBe(3); // no network call while open
    expect(skipped.degradedBecause).toBe("circuit_open");
    healthy = true;
    now = 5000;
    expect(await gk.check(params)).toMatchObject({ source: "api" });
    expect(gk.breaker.state).toBe("closed");
  });

  it("a 401 applies the fail mode loudly but does not trip the breaker", async () => {
    const { gk, errors } = make(() => Promise.resolve(json({}, 401)), {
      circuitBreaker: { failureThreshold: 1 },
    });
    const d = await gk.check(params);
    expect(d).toMatchObject({ allowed: true, source: "fail-open", degradedBecause: "http_4xx" });
    expect(errors[0]?.status).toBe(401);
    expect(gk.breaker.state).toBe("closed");
  });

  it("rejects malformed responses", async () => {
    const { gk, errors } = make(() => Promise.resolve(json({ decision: "maybe" })));
    expect((await gk.check(params)).source).toBe("fail-open");
    expect(errors[0]?.code).toBe("bad_response");
  });

  it("a throwing onError never breaks the request path", async () => {
    const gk = new Gatekeeper({
      apiUrl: "http://x",
      apiKey: "k",
      fetch: () => Promise.reject(new Error("x")),
      onError: () => {
        throw new Error("logger broke");
      },
    });
    expect((await gk.check(params)).allowed).toBe(true);
  });

  it("requires url and key", () => {
    expect(() => new Gatekeeper({ apiUrl: "", apiKey: "k" })).toThrow("required");
  });
});

describe("fallback memory bound", () => {
  it("resets state at maxSubjects instead of growing without limit", async () => {
    const { gk } = make(() => Promise.reject(new Error("down")), {
      fallback: { ...FALLBACK, maxSubjects: 3 },
    });
    const call = (ip: string) => gk.check({ ...params, subject: { type: "ip", value: ip } });
    await call("a");
    await call("a");
    expect((await call("a")).allowed).toBe(false);
    await call("b");
    await call("c");
    await call("d"); // exceeds the cap: state is reset
    expect((await call("a")).allowed).toBe(true);
  });
});

describe("fallback composite subjects", () => {
  it("isolates buckets by composite parts regardless of value or key order", async () => {
    const { gk } = make(() => Promise.reject(new Error("down")), { fallback: FALLBACK });
    const check = (parts: Record<string, string>) =>
      gk.check({ ...params, subject: { type: "composite", value: "", parts } });

    expect((await check({ ip: "1.1.1.1", user: "alice" })).allowed).toBe(true);
    expect((await check({ ip: "1.1.1.1", user: "alice" })).allowed).toBe(true);
    expect((await check({ ip: "1.1.1.1", user: "alice" })).allowed).toBe(false);

    const bob1 = await check({ ip: "1.1.1.1", user: "bob" });
    expect(bob1.allowed).toBe(true);
    expect(bob1.source).toBe("fallback");
    expect(bob1.remaining).toBe(1);

    const bob2 = await check({ user: "bob", ip: "1.1.1.1" });
    expect(bob2.allowed).toBe(true);
    expect(bob2.remaining).toBe(0);

    expect((await check({ ip: "1.1.1.1", user: "bob" })).allowed).toBe(false);
  });
});
