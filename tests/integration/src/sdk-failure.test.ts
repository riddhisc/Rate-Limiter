import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashApiKey, RedisLimiter, writeKeyProjection } from "@riddhisc/gatekeeper-core";
import {
  connect,
  startRedis,
  type RedisHarness,
  type RespClient,
} from "@riddhisc/gatekeeper-core/testing";
import { expressMiddleware, Gatekeeper, type GatekeeperOptions } from "@riddhisc/gatekeeper-sdk";
import { KeyAuthenticator } from "../../../apps/api/src/auth.js";
import { CheckService } from "../../../apps/api/src/check-service.js";
import type { HandlerDeps } from "../../../apps/api/src/handlers.js";
import { Metrics } from "../../../apps/api/src/metrics.js";
import { startTestApi, type TestApi } from "../../../apps/api/src/test-server.js";
import { makeProject, makeRule } from "../../../apps/api/src/test-support.js";

const PEPPER = "itest-pepper";
const API_KEY = "gk_test_itest001_" + "i".repeat(32);
const RUN = Date.now().toString(36);

let harness: RedisHarness;
let redis: RespClient;
let deps: HandlerDeps;
const toClose: (() => Promise<void>)[] = [];

beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
  await writeKeyProjection(redis, hashApiKey(API_KEY, PEPPER), {
    keyId: "k",
    projectId: "itest",
    scopes: ["check"],
    status: "active",
  });
  const project = makeProject({
    id: "itest",
    rules: [
      makeRule({
        id: "login",
        routes: ["/api/login"],
        limit: 5,
        penalty: { challengeAfter: 2, banAfter: 4, decayMs: 600_000, banLadderMs: [60_000] },
      }),
      makeRule({ id: "api", routes: ["/api/*"], limit: 1000 }),
    ],
  });
  const metrics = new Metrics();
  deps = {
    auth: new KeyAuthenticator({ redis, pepper: PEPPER }),
    projects: { get: () => project },
    service: new CheckService({
      limiter: new RedisLimiter({ redis }),
      challengeSecret: "s",
      metrics,
    }),
    metrics,
  };
});

afterAll(async () => {
  for (const close of toClose.reverse()) await close();
  redis.close();
  await harness.stop();
});

/** A stand-in "customer app": a plain node:http server protected by the SDK's Express middleware. */
async function startCustomerApp(
  options: Partial<GatekeeperOptions>,
  api: TestApi,
): Promise<{ url: string; gk: Gatekeeper }> {
  const gk = new Gatekeeper({
    apiUrl: api.url,
    apiKey: API_KEY,
    timeoutMs: 80,
    trustedProxyDepth: 1,
    circuitBreaker: { failureThreshold: 3, resetMs: 400 },
    ...options,
  });
  const mw = expressMiddleware(gk);
  const server: Server = createServer((req, res) => {
    mw({ method: req.method, url: req.url, headers: req.headers, socket: req.socket }, res, () => {
      res.statusCode = 200;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  toClose.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => {
          r();
        });
      }),
  );
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, gk };
}

const hit = async (app: { url: string }, ip: string, path = "/api/login") => {
  const started = performance.now();
  const res = await fetch(`${app.url}${path}`, {
    method: "POST",
    headers: { "x-forwarded-for": ip },
  });
  return { status: res.status, ms: performance.now() - started, headers: res.headers };
};

describe("brute force against a real API over HTTP", () => {
  it("returns real 429s with Retry-After and RateLimit-* headers, and isolates other clients", async () => {
    const api = await startTestApi(deps);
    toClose.push(() => api.kill());
    // This test is about the real API's answers, not about timeouts, so give a cold CI runner room.
    // A slow first call must not be served by the local fallback, which sends different headers.
    const app = await startCustomerApp({ timeoutMs: 2000 }, api);
    const ip = `203.0.113.${String(10 + (Date.now() % 100))}`;
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await hit(app, ip));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 429, 429, 429]);
    expect(results[0]?.headers.get("ratelimit-limit")).toBe("5");
    expect(results[0]?.headers.get("ratelimit-remaining")).toBe("4");
    expect(results[5]?.headers.get("retry-after")).toBeTruthy();
    expect(results[6]?.headers.get("x-gatekeeper-challenge")).toBe("required");
    expect(results[0]?.headers.get("x-gatekeeper-source")).toBe("api");
    // a different client is unaffected
    expect((await hit(app, `198.51.100.${String(10 + (Date.now() % 100))}`)).status).toBe(200);
  });
});

describe("API killed mid-run", () => {
  it("fail-open: coarse local fallback keeps protecting, breaker stops paying the timeout, and it recovers", async () => {
    const api = await startTestApi(deps);
    const port = api.port;
    toClose.push(() => api.kill());
    const app = await startCustomerApp(
      {
        failMode: "open",
        fallback: {
          rules: [
            {
              id: "fb",
              routes: ["/api/*"],
              algorithm: "fixed_window",
              limit: 3,
              windowMs: 3_600_000,
            },
          ],
        },
      },
      api,
    );
    const ip = `192.0.2.${String(1 + (Date.now() % 200))}`;

    expect((await hit(app, ip)).headers.get("x-gatekeeper-source")).toBe("api");

    await api.kill(); // process dies
    const during = [];
    for (let i = 0; i < 6; i++) during.push(await hit(app, ip));
    expect(during.map((r) => r.headers.get("x-gatekeeper-source"))).toEqual(
      Array(6).fill("fallback"),
    );
    expect(during.map((r) => r.status)).toEqual([200, 200, 200, 429, 429, 429]); // local limit of 3 enforced
    expect(app.gk.breaker.state).toBe("open");
    // once open, no request pays a network timeout
    expect(Math.max(...during.slice(3).map((r) => r.ms))).toBeLessThan(40);

    const restarted = await startTestApi(deps, port); // same address: the SDK reconnects by itself
    toClose.push(() => restarted.kill());
    await new Promise((r) => setTimeout(r, 450)); // > breaker resetMs
    const after = await hit(app, `192.0.2.${String(1 + ((Date.now() + 7) % 200))}`);
    expect(after.headers.get("x-gatekeeper-source")).toBe("api");
    expect(app.gk.breaker.state).toBe("closed");
  });

  it("fail-closed: denies with 503 + Retry-After while the API is down, then recovers", async () => {
    const api = await startTestApi(deps);
    const port = api.port;
    toClose.push(() => api.kill());
    const app = await startCustomerApp({ failMode: "closed" }, api);
    const ip = `192.0.2.${String(100 + (Date.now() % 100))}`;
    expect((await hit(app, ip)).status).toBe(200);
    await api.kill();
    const down = await hit(app, ip);
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("1");
    expect(down.headers.get("x-gatekeeper-source")).toBe("fail-closed");
    const restarted = await startTestApi(deps, port);
    toClose.push(() => restarted.kill());
    await new Promise((r) => setTimeout(r, 450));
    for (let i = 0; i < 4; i++) await hit(app, ip).catch(() => undefined);
    expect((await hit(app, `192.0.2.${String(50 + (Date.now() % 40))}`)).status).toBe(200);
  });

  it("a slow API is cut off at the timeout instead of stalling customer requests", async () => {
    const api = await startTestApi(deps);
    toClose.push(() => api.kill());
    const app = await startCustomerApp({ timeoutMs: 60 }, api);
    api.setDelayMs(500);
    const r = await hit(app, `192.0.2.${String(30 + (Date.now() % 20))}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-gatekeeper-source")).toBe("fail-open");
    expect(r.ms).toBeLessThan(250);
  });
});
