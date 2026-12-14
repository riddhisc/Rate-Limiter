import { describe, expect, it } from "vitest";
import type { RedisClient } from "@riddhisc/gatekeeper-core";
import { hashApiKey, MemoryLimiter, writeKeyProjection } from "@riddhisc/gatekeeper-core";
import { AuthFailureGuard } from "./auth-guard.js";
import { KeyAuthenticator } from "./auth.js";
import { MockChallengeVerifier } from "./challenge.js";
import { CheckService } from "./check-service.js";
import { Metrics } from "./metrics.js";
import { buildServer, type ServerDeps } from "./server.js";
import { makeProject, makeRule } from "./test-support.js";

/**
 * The wiring in server.ts, exercised through Fastify's inject(): which routes exist, what the
 * auth throttle answers, and who may read /metrics and the /readyz detail. No network, no Redis.
 */
process.env.LOG_LEVEL = "silent";

const PEPPER = "pepper";
const SECRET = "challenge-secret";
const KEY = "gk_test_serv0001_" + "s".repeat(32);
const BAD_KEY = "gk_test_serv0002_" + "b".repeat(32);

/** Just enough of a Redis for key lookups and the readiness ping. */
function fakeRedis(pingOk = true): RedisClient {
  const data = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(data.get(key) ?? null),
    set: (key: string, value: string) => {
      data.set(key, value);
      return Promise.resolve();
    },
    del: (key: string) => {
      data.delete(key);
      return Promise.resolve();
    },
    ping: () => (pingOk ? Promise.resolve() : Promise.reject(new Error("down"))),
    publish: () => Promise.resolve(),
  } as unknown as RedisClient;
}

const project = makeProject({
  id: "serv",
  rules: [makeRule({ id: "login", routes: ["/login"], limit: 5, challenge: { multiplier: 3 } })],
});

async function build(over: Partial<ServerDeps> = {}, pingOk = true) {
  const redis = fakeRedis(pingOk);
  await writeKeyProjection(redis, hashApiKey(KEY, PEPPER), {
    keyId: "k",
    projectId: "serv",
    scopes: ["check"],
    status: "active",
  });
  const metrics = new Metrics();
  return buildServer({
    redis,
    metrics,
    auth: new KeyAuthenticator({ redis, pepper: PEPPER }),
    projects: { get: () => project },
    service: new CheckService({ limiter: new MemoryLimiter(), challengeSecret: SECRET, metrics }),
    configLoaded: () => true,
    ...over,
  });
}

const checkBody = {
  subject: { type: "ip", value: "5.6.7.8" },
  route: "/login",
  method: "POST",
};

describe("challenge route", () => {
  it("does not exist without a challenge provider", async () => {
    const app = await build();
    const res = await app.inject({
      method: "POST",
      url: "/v1/challenge/verify",
      headers: { authorization: `Bearer ${KEY}` },
      payload: { ...checkBody, turnstileToken: "ok-token" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("is served when a provider is configured, validates the body and issues a token", async () => {
    const redis = fakeRedis();
    const auth = new KeyAuthenticator({ redis, pepper: PEPPER });
    await writeKeyProjection(redis, hashApiKey(KEY, PEPPER), {
      keyId: "k",
      projectId: "serv",
      scopes: ["check"],
      status: "active",
    });
    const metrics = new Metrics();
    const app = await build({
      redis,
      auth,
      metrics,
      challenge: {
        auth,
        projects: { get: () => project },
        verifier: new MockChallengeVerifier(),
        challengeSecret: SECRET,
        metrics,
      },
    });
    const headers = { authorization: `Bearer ${KEY}` };
    const bad = await app.inject({
      method: "POST",
      url: "/v1/challenge/verify",
      headers,
      payload: { route: "/login" },
    });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({
      method: "POST",
      url: "/v1/challenge/verify",
      headers,
      payload: { ...checkBody, turnstileToken: "ok-token" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ token: string }>().token.startsWith("v1.")).toBe(true);
    await app.close();
  });
});

describe("failed-authentication throttle", () => {
  it("answers 429 with Retry-After once an address keeps sending wrong keys, and only for that address", async () => {
    const app = await build({
      authGuard: {
        guard: new AuthFailureGuard({ limit: 2, windowMs: 60_000 }),
        client: { header: "x-real-ip", proxyDepth: 0 },
      },
    });
    const send = (ip: string, key: string) =>
      app.inject({
        method: "POST",
        url: "/v1/check",
        headers: { authorization: `Bearer ${key}`, "x-real-ip": ip },
        payload: checkBody,
      });
    expect((await send("9.9.9.9", BAD_KEY)).statusCode).toBe(401);
    expect((await send("9.9.9.9", BAD_KEY)).statusCode).toBe(401);
    const blocked = await send("9.9.9.9", BAD_KEY);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.json<{ code: string }>().code).toBe("too_many_auth_failures");
    // Even a correct key waits while the address is blocked, and other addresses are untouched.
    expect((await send("9.9.9.9", KEY)).statusCode).toBe(429);
    expect((await send("8.8.8.8", KEY)).statusCode).toBe(200);
    await app.close();
  });

  it("stays off when the real client address cannot be found behind a proxy", async () => {
    const app = await build({
      authGuard: {
        guard: new AuthFailureGuard({ limit: 1, windowMs: 60_000 }),
        client: { proxyDepth: 1 },
      },
    });
    for (let i = 0; i < 4; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/check",
        headers: { authorization: `Bearer ${BAD_KEY}` },
        payload: checkBody,
      });
      expect(res.statusCode).toBe(401);
    }
    await app.close();
  });
});

describe("ops endpoints", () => {
  it("stay open when no ops token is configured", async () => {
    const app = await build();
    expect((await app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: "/readyz" })).json<Record<string, unknown>>(),
    ).toMatchObject({
      ready: true,
      redis: "ok",
    });
    await app.close();
  });

  it("need the token for /metrics and for the /readyz detail, but not for the status code", async () => {
    const app = await build({ opsToken: "ops-token-value" });
    const noToken = await app.inject({ method: "GET", url: "/metrics" });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.headers["www-authenticate"]).toBe("Bearer");
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/metrics",
          headers: { authorization: "Bearer wrong" },
        })
      ).statusCode,
    ).toBe(401);
    const good = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer ops-token-value" },
    });
    expect(good.statusCode).toBe(200);
    expect(good.body).toContain("gatekeeper_");

    const bare = await app.inject({ method: "GET", url: "/readyz" });
    expect(bare.statusCode).toBe(200);
    expect(bare.json<Record<string, unknown>>()).toEqual({ ready: true });
    const detailed = await app.inject({
      method: "GET",
      url: "/readyz",
      headers: { authorization: "Bearer ops-token-value" },
    });
    expect(detailed.json<Record<string, unknown>>()).toMatchObject({
      ready: true,
      redis: "ok",
      config: "loaded",
    });
    await app.close();
  });

  it("fail closed in production when no ops token is set", async () => {
    const app = await build({ opsTokenRequired: true });
    for (const authorization of [undefined, "Bearer anything", "Bearer "]) {
      const res = await app.inject({
        method: "GET",
        url: "/metrics",
        ...(authorization === undefined ? {} : { headers: { authorization } }),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
    // The status code still works for load balancers; the detail is hidden from everyone.
    const ready = await app.inject({
      method: "GET",
      url: "/readyz",
      headers: { authorization: "Bearer anything" },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json<Record<string, unknown>>()).toEqual({ ready: true });
    await app.close();
    const down = await build({ opsTokenRequired: true }, false);
    const res = await down.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json<Record<string, unknown>>()).toEqual({ ready: false });
    await down.close();
  });

  it("still work with the token in production", async () => {
    const app = await build({ opsToken: "ops-token-value", opsTokenRequired: true });
    const headers = { authorization: "Bearer ops-token-value" };
    expect((await app.inject({ method: "GET", url: "/metrics", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/readyz", headers })).json<
        Record<string, unknown>
      >(),
    ).toMatchObject({ ready: true, redis: "ok" });
    await app.close();
  });

  it("report not-ready with a 503 even when the detail is hidden", async () => {
    const app = await build({ opsToken: "ops-token-value" }, false);
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json<Record<string, unknown>>()).toEqual({ ready: false });
    await app.close();
  });
});
