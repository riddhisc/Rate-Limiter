import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashApiKey, writeKeyProjection } from "@riddhisc/gatekeeper-core";
import {
  connect,
  startRedis,
  type RedisHarness,
  type RespClient,
} from "@riddhisc/gatekeeper-core/testing";
import { KeyAuthenticator } from "./auth.js";
import {
  DecisionsService,
  deriveMaskKey,
  maskSubject,
  resolveClientIp,
  type RawRedis,
} from "./decisions.js";
import { handleCheck, type HandlerDeps } from "./handlers.js";
import { Metrics } from "./metrics.js";
import { CheckService } from "./check-service.js";
import { MemoryLimiter } from "@riddhisc/gatekeeper-core";
import { makeProject } from "./test-support.js";

const PEPPER = "pepper-for-tests";
const READ_KEY = "gk_test_readkey1_" + "r".repeat(32);
const CHECK_KEY = "gk_test_checkkey_" + "c".repeat(32);
const OTHER_TENANT_KEY = "gk_test_otherkey_" + "o".repeat(32);
const RUN = Date.now().toString(36);

let harness: RedisHarness;
let redis: RespClient;

beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
  const project = (key: string, projectId: string, scopes: string[]): Promise<void> =>
    writeKeyProjection(redis, hashApiKey(key, PEPPER), {
      keyId: key.slice(0, 16),
      projectId,
      scopes,
      status: "active",
    });
  await project(READ_KEY, "demo", ["decisions:read"]);
  await project(CHECK_KEY, "demo", ["check"]);
  await project(OTHER_TENANT_KEY, "acme", ["decisions:read"]);
});
afterAll(async () => {
  redis.close();
  await harness.stop();
});

let streamCounter = 0;
const newStream = (): string => `gk:test:events:${RUN}:${String(streamCounter++)}`;

async function addEvent(stream: string, fields: Record<string, string | number>): Promise<void> {
  const flat = Object.entries({
    method: "POST",
    route: "/api/login",
    decision: "allow",
    reason: "ok",
    ruleId: "login",
    plan: "",
    latencyMs: 0.1,
    ...fields,
  }).flat();
  await redis.command("XADD", stream, "*", ...flat.map(String));
}

interface Setup {
  svc: DecisionsService;
  now: { t: number };
  reads: { count: number };
}

function setup(
  stream: string,
  overrides: Partial<ConstructorParameters<typeof DecisionsService>[0]> = {},
  redisOverride?: RawRedis,
): Setup {
  const now = { t: 1_800_000_000_000 };
  const reads = { count: 0 };
  const raw: RawRedis = redisOverride ?? {
    command: (...args) => {
      if (args[0] === "XREVRANGE") reads.count += 1;
      return redis.command(...args);
    },
  };
  const svc = new DecisionsService({
    redis: raw,
    auth: new KeyAuthenticator({ redis, pepper: PEPPER }),
    metrics: new Metrics(),
    pepper: PEPPER,
    publicProject: "demo",
    client: { proxyDepth: 1 },
    stream,
    clock: () => now.t,
    ...overrides,
  });
  return { svc, now, reads };
}

const call = (
  s: Setup,
  key: string | undefined,
  query: unknown = {},
  clientIp = "198.51.100.1",
): ReturnType<DecisionsService["recent"]> =>
  s.svc.recent({ authorization: key === undefined ? undefined : `Bearer ${key}`, query, clientIp });

interface Body {
  count: number;
  scanned: number;
  decisions: { client: string; route: string }[];
}

describe("GET /v1/decisions/recent: access control", () => {
  it("rejects missing, malformed and unknown keys with 401", async () => {
    const s = setup(newStream());
    expect((await call(s, undefined)).status).toBe(401);
    expect((await call(s, "not-a-key")).status).toBe(401);
    expect((await call(s, "gk_test_unknown1_" + "u".repeat(32))).status).toBe(401);
  });

  it("the check key cannot read decisions (no decisions:read scope)", async () => {
    const res = await call(setup(newStream()), CHECK_KEY);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "insufficient_scope" });
  });

  it("the read key cannot call /v1/check", async () => {
    const metrics = new Metrics();
    const project = makeProject({ id: "demo" });
    const deps: HandlerDeps = {
      auth: new KeyAuthenticator({ redis, pepper: PEPPER }),
      projects: { get: () => project },
      service: new CheckService({ limiter: new MemoryLimiter(), challengeSecret: "s", metrics }),
      metrics,
    };
    const res = await handleCheck(deps, {
      authorization: `Bearer ${READ_KEY}`,
      body: { subject: { type: "ip", value: "1.2.3.4" }, route: "/api/x", method: "GET" },
    });
    expect(res.status).toBe(403);
    const ok = await handleCheck(deps, {
      authorization: `Bearer ${CHECK_KEY}`,
      body: { subject: { type: "ip", value: "1.2.3.4" }, route: "/api/x", method: "GET" },
    });
    expect(ok.status).toBe(200);
  });

  it("a read key for another tenant gets 403 and sees no demo data", async () => {
    const stream = newStream();
    await addEvent(stream, { ts: 1, projectId: "demo", subjectType: "ip", subject: "203.0.113.9" });
    const res = await call(setup(stream), OTHER_TENANT_KEY);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain("203.0.113");
  });
});

describe("GET /v1/decisions/recent: tenant isolation and masking", () => {
  it("never returns another tenant's events, even when they share the stream", async () => {
    const stream = newStream();
    await addEvent(stream, {
      ts: 1000,
      projectId: "demo",
      subjectType: "ip",
      subject: "203.0.113.9",
      route: "/api/login",
    });
    await addEvent(stream, {
      ts: 2000,
      projectId: "acme",
      subjectType: "ip",
      subject: "192.0.2.77",
      route: "/secret/acme",
    });
    await addEvent(stream, {
      ts: 3000,
      projectId: "acme",
      subjectType: "api_key",
      subject: "gk_live_acme1234_" + "x".repeat(32),
    });
    const res = await call(setup(stream), READ_KEY);
    const body = res.body as Body;
    expect(res.status).toBe(200);
    expect(body.count).toBe(1);
    expect(body.scanned).toBe(3);
    const text = JSON.stringify(res.body);
    for (const leak of ["acme", "192.0.2", "/secret", "gk_live"]) expect(text).not.toContain(leak);
  });

  it("masks IPv4 to /24, IPv6 to /48 and hashes everything else; no raw identifier is returned", async () => {
    const stream = newStream();
    const apiKey = "gk_live_zzzz9999_" + "k".repeat(32);
    await addEvent(stream, { ts: 1, projectId: "demo", subjectType: "ip", subject: "203.0.113.9" });
    await addEvent(stream, {
      ts: 2,
      projectId: "demo",
      subjectType: "ip",
      subject: "2001:db8:abcd:12::1",
    });
    await addEvent(stream, { ts: 3, projectId: "demo", subjectType: "api_key", subject: apiKey });
    await addEvent(stream, {
      ts: 4,
      projectId: "demo",
      subjectType: "user",
      subject: "alice@example.com",
    });
    const res = await call(setup(stream), READ_KEY);
    const clients = (res.body as Body).decisions.map((d) => d.client);
    expect(clients[0]).toMatch(/^user:[0-9a-f]{8}$/);
    expect(clients[1]).toMatch(/^api_key:[0-9a-f]{8}$/);
    expect(clients.slice(2)).toEqual(["2001:0db8:abcd::/48", "203.0.113.0/24"]);
    const text = JSON.stringify(res.body);
    for (const raw of [
      "203.0.113.9",
      "2001:db8:abcd:12::1",
      apiKey,
      "alice@example.com",
      "k".repeat(32),
    ])
      expect(text).not.toContain(raw);
  });

  it("masking is deterministic, depends on the pepper, and uses a derived key rather than the pepper", () => {
    const k1 = deriveMaskKey("pepper-a");
    expect(maskSubject("user", "bob", k1)).toBe(maskSubject("user", "bob", k1));
    expect(maskSubject("user", "bob", k1)).not.toBe(
      maskSubject("user", "bob", deriveMaskKey("pepper-b")),
    );
    expect(maskSubject("user", "bob", k1)).not.toBe(
      maskSubject("user", "bob", Buffer.from("pepper-a")),
    );
    expect(maskSubject("ip", "::ffff:198.51.100.200", k1)).toBe("198.51.100.0/24");
    expect(maskSubject("ip", "not-an-ip", k1)).toMatch(/^ip:[0-9a-f]{8}$/);
  });

  it("strips query strings and control characters from caller-chosen route strings", async () => {
    const stream = newStream();
    await addEvent(stream, {
      ts: 1,
      projectId: "demo",
      subjectType: "user",
      subject: "u",
      route: "/api/x?token=secret\u0007",
    });
    const res = await call(setup(stream), READ_KEY);
    expect((res.body as Body).decisions[0]?.route).toBe("/api/x");
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });
});

describe("GET /v1/decisions/recent: bounded work", () => {
  it("caps a request at 500 events and rejects larger limits", async () => {
    const stream = newStream();
    for (let i = 0; i < 620; i++)
      await addEvent(stream, {
        ts: 1000 + i,
        projectId: "demo",
        subjectType: "user",
        subject: `u${String(i)}`,
      });
    const s = setup(stream);
    const res = await call(s, READ_KEY, { limit: "500" });
    expect((res.body as Body).count).toBe(500);
    expect((res.body as Body).scanned).toBe(500);
    expect((await call(s, READ_KEY, { limit: "501" })).status).toBe(400);
    expect((await call(s, READ_KEY, { limit: "0" })).status).toBe(400);
    expect((await call(s, READ_KEY, { limit: "abc" })).status).toBe(400);
    expect((await call(s, READ_KEY, { limit: "25" })).body).toMatchObject({ count: 25 });
  });

  it("returns what it found when a busy tenant fills the window; it does not scan further", async () => {
    const stream = newStream();
    for (let i = 0; i < 100; i++)
      await addEvent(stream, {
        ts: 1000 + i,
        projectId: "demo",
        subjectType: "user",
        subject: `d${String(i)}`,
      });
    for (let i = 0; i < 450; i++)
      await addEvent(stream, {
        ts: 5000 + i,
        projectId: "acme",
        subjectType: "user",
        subject: `a${String(i)}`,
      });
    const s = setup(stream);
    const body = (await call(s, READ_KEY, { limit: "200" })).body as Body;
    expect(body.scanned).toBe(500);
    expect(body.count).toBe(50);
    expect(s.reads.count).toBe(1);
  });

  it("serves many callers from one Redis read per cache window", async () => {
    const stream = newStream();
    await addEvent(stream, { ts: 1, projectId: "demo", subjectType: "user", subject: "u" });
    const s = setup(stream, { perClientPerMinute: 1000, globalPerMinute: 1000 });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => call(s, READ_KEY, {}, `198.51.100.${String(i + 1)}`)),
    );
    expect(s.reads.count).toBe(1);
    s.now.t += 2500;
    await call(s, READ_KEY);
    expect(s.reads.count).toBe(2);
  });

  it("answers 503 quickly when Redis hangs, instead of waiting", async () => {
    const hang: RawRedis = { command: () => new Promise(() => undefined) };
    const started = Date.now();
    const res = await call(setup(newStream(), {}, hang), READ_KEY);
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("is read-only: the service only ever issues XREVRANGE on the stream and GET for key lookups", async () => {
    const stream = newStream();
    for (let i = 0; i < 5; i++)
      await addEvent(stream, {
        ts: 10 + i,
        projectId: "demo",
        subjectType: "user",
        subject: `u${String(i)}`,
      });
    const streamCommands: string[] = [];
    const authCalls: string[] = [];
    const streamSpy: RawRedis = {
      command: (...args) => {
        streamCommands.push(String(args[0]));
        return redis.command(...args);
      },
    };
    const authSpy = new Proxy(redis, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          authCalls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const s = setup(
      stream,
      {
        perClientPerMinute: 1000,
        globalPerMinute: 1000,
        auth: new KeyAuthenticator({ redis: authSpy, pepper: PEPPER }),
      },
      streamSpy,
    );
    const lengthBefore = await redis.command("XLEN", stream);
    for (let i = 0; i < 5; i++) {
      s.now.t += 3000;
      await call(s, READ_KEY);
      await call(s, CHECK_KEY);
    }
    expect(new Set(streamCommands)).toEqual(new Set(["XREVRANGE"]));
    expect(streamCommands.length).toBeGreaterThan(0);
    expect(new Set(authCalls)).toEqual(new Set(["get"]));
    expect(await redis.command("XLEN", stream)).toEqual(lengthBefore);
  });
});

describe("GET /v1/decisions/recent: rate limiting and client IP", () => {
  it("limits per client, not globally: one noisy visitor does not lock out another", async () => {
    const s = setup(newStream(), { perClientPerMinute: 3, globalPerMinute: 1000 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await call(s, READ_KEY, {}, "198.51.100.1")).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect((await call(s, READ_KEY, {}, "198.51.100.2")).status).toBe(200);
    const limited = await call(s, READ_KEY, {}, "198.51.100.1");
    expect(Number(limited.headers["Retry-After"])).toBeGreaterThan(0);
    s.now.t += 61_000;
    expect((await call(s, READ_KEY, {}, "198.51.100.1")).status).toBe(200);
  });

  it("has a global ceiling so many distinct clients cannot load Redis either", async () => {
    const s = setup(newStream(), { perClientPerMinute: 100, globalPerMinute: 4 });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await call(s, READ_KEY, {}, `198.51.100.${String(i + 1)}`)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
  });

  it("rejects before touching Redis when rate limited", async () => {
    const s = setup(newStream(), { perClientPerMinute: 1 });
    await call(s, READ_KEY);
    const reads = s.reads.count;
    expect((await call(s, READ_KEY)).status).toBe(429);
    expect(s.reads.count).toBe(reads);
  });

  it("behind a proxy, each visitor gets their own bucket (not the proxy's address)", async () => {
    const s = setup(newStream(), { perClientPerMinute: 1, globalPerMinute: 1000 });
    const fromProxy = (xff: string): string =>
      s.svc.clientIp({ "x-forwarded-for": xff }, "10.0.0.5");
    expect((await call(s, READ_KEY, {}, fromProxy("203.0.113.1"))).status).toBe(200);
    expect((await call(s, READ_KEY, {}, fromProxy("203.0.113.2"))).status).toBe(200);
    expect((await call(s, READ_KEY, {}, fromProxy("203.0.113.1"))).status).toBe(429);
  });

  it("a spoofed left-hand X-Forwarded-For entry does not buy a fresh bucket", () => {
    const opts = { proxyDepth: 1 };
    const a = resolveClientIp({ "x-forwarded-for": "1.1.1.1, 203.0.113.1" }, "10.0.0.5", opts);
    const b = resolveClientIp({ "x-forwarded-for": "2.2.2.2, 203.0.113.1" }, "10.0.0.5", opts);
    expect(a).toBe("203.0.113.1");
    expect(b).toBe("203.0.113.1");
  });

  it("resolves the client from a platform header, falls back to the socket, and ignores XFF at depth 0", () => {
    expect(
      resolveClientIp(
        { "true-client-ip": "198.51.100.9", "x-forwarded-for": "1.1.1.1" },
        "10.0.0.5",
        { header: "True-Client-IP", proxyDepth: 1 },
      ),
    ).toBe("198.51.100.9");
    expect(
      resolveClientIp({ "true-client-ip": "garbage" }, "10.0.0.5", {
        header: "true-client-ip",
        proxyDepth: 0,
      }),
    ).toBe("10.0.0.5");
    expect(resolveClientIp({ "x-forwarded-for": "1.1.1.1" }, "10.0.0.5", { proxyDepth: 0 })).toBe(
      "10.0.0.5",
    );
    expect(resolveClientIp({}, undefined, { proxyDepth: 1 })).toBe("unknown");
  });
});
