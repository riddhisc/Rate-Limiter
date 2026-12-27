import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CheckInput, CheckResult, Limiter } from "@riddhisc/gatekeeper-core";
import {
  hashApiKey,
  MemoryLimiter,
  RedisLimiter,
  signChallengeToken,
  StoreUnavailableError,
  subjectTag,
  writeKeyProjection,
} from "@riddhisc/gatekeeper-core";
import {
  connect,
  startRedis,
  type RedisHarness,
  type RespClient,
} from "@riddhisc/gatekeeper-core/testing";
import { KeyAuthenticator } from "./auth.js";
import { handleVerifyChallenge } from "./challenge.js";
import { CheckService } from "./check-service.js";
import { handleCheck, handleRelease, type HandlerDeps } from "./handlers.js";
import { Metrics } from "./metrics.js";
import { StreamEventPublisher } from "./events.js";
import { makeProject, makeRule } from "./test-support.js";
import type { CheckRequest, ProjectConfig } from "./types.js";

const SECRET = "challenge-secret";
const PEPPER = "pepper";
const API_KEY = "gk_test_abcd1234_" + "z".repeat(32);

let harness: RedisHarness;
let redis: RespClient;
const RUN = Date.now().toString(36);

beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
  await writeKeyProjection(redis, hashApiKey(API_KEY, PEPPER), {
    keyId: "k1",
    projectId: "ignored",
    scopes: ["check"],
    status: "active",
  });
});
afterAll(async () => {
  redis.close();
  await harness.stop();
});

function setup(project: ProjectConfig, limiter: Limiter) {
  const metrics = new Metrics();
  const service = new CheckService({ limiter, challengeSecret: SECRET, metrics });
  return { metrics, service, project };
}

const req = (over: Partial<CheckRequest> = {}): CheckRequest => ({
  subject: { type: "ip", value: "198.51.100.1" },
  route: "/api/login",
  method: "POST",
  ...over,
});

describe("CheckService decisions", () => {
  it("denylist beats allowlist, allowlist bypasses limits, unmatched routes pass", async () => {
    const project = makeProject({
      allowlist: [
        { type: "ip", value: "10.0.0.0/8" },
        { type: "ip", value: "9.9.9.9" },
      ],
      denylist: [{ type: "ip", value: "9.9.9.9" }],
      rules: [makeRule({ limit: 1 })],
    });
    const { service } = setup(project, new MemoryLimiter());
    expect(
      await service.check(project, req({ subject: { type: "ip", value: "9.9.9.9" } })),
    ).toMatchObject({ decision: "deny", reason: "denylisted" });
    for (let i = 0; i < 3; i++) {
      expect(
        await service.check(project, req({ subject: { type: "ip", value: "10.1.2.3" } })),
      ).toMatchObject({ decision: "allow", reason: "allowlisted" });
    }
    expect(await service.check(project, req({ route: "/public" }))).toMatchObject({
      decision: "allow",
      ruleId: "none",
    });
  });

  it("applies per-plan limits and rejects a cost that can never fit", async () => {
    const project = makeProject({ rules: [makeRule({ limit: 2, plans: { pro: { limit: 4 } } })] });
    const { service } = setup(project, new MemoryLimiter());
    const free = [1, 2, 3].map(() =>
      service.check(project, req({ subject: { type: "user", value: "free" } })),
    );
    expect((await Promise.all(free)).map((r) => r.decision)).toEqual(["allow", "allow", "deny"]);
    const pro = await service.check(
      project,
      req({ subject: { type: "user", value: "pro" }, plan: "pro" }),
    );
    expect(pro.limit).toBe(4);
    await expect(service.check(project, req({ cost: 99 }))).rejects.toThrow("exceeds capacity");
  });

  it("a valid challenge token raises the limit; a forged one does not", async () => {
    const project = makeProject({ rules: [makeRule({ limit: 2, challenge: { multiplier: 3 } })] });
    const { service } = setup(project, new MemoryLimiter());
    const subject = { type: "ip", value: "5.5.5.5" } as const;
    const tag = subjectTag(project.id, subject.type, subject.value);
    const good = signChallengeToken(SECRET, {
      sub: tag,
      pid: project.id,
      rid: "default",
      jti: "t1",
      exp: Math.floor(Date.now() / 1000) + 600,
      mult: 3,
    });
    const forged = signChallengeToken("wrong", {
      sub: tag,
      pid: project.id,
      rid: "default",
      jti: "t1",
      exp: Math.floor(Date.now() / 1000) + 600,
      mult: 3,
    });
    expect((await service.check(project, req({ subject, challengeToken: good }))).limit).toBe(6);
    expect((await service.check(project, req({ subject, challengeToken: forged }))).limit).toBe(2);
  });

  it("a challenge token only raises the limit of the rule it was solved for", async () => {
    const project = makeProject({
      rules: [
        makeRule({ id: "login", routes: ["/login"], limit: 2, challenge: { multiplier: 3 } }),
        makeRule({ id: "reset", routes: ["/reset"], limit: 2, challenge: { multiplier: 3 } }),
      ],
    });
    const { service } = setup(project, new MemoryLimiter());
    const subject = { type: "ip", value: "6.6.6.6" } as const;
    const token = signChallengeToken(SECRET, {
      sub: subjectTag(project.id, subject.type, subject.value),
      pid: project.id,
      rid: "login",
      jti: "t2",
      exp: Math.floor(Date.now() / 1000) + 600,
      mult: 3,
    });
    const on = (route: string) =>
      service.check(project, req({ subject, route, challengeToken: token }));
    expect((await on("/login")).limit).toBe(6);
    expect((await on("/reset")).limit).toBe(2);
  });

  it("a rule in dry_run mode never blocks, reports what it would have done, and leaves no trace", async () => {
    const penalty = { challengeAfter: 2, banAfter: 3, decayMs: 600_000, banLadderMs: [60_000] };
    const trial = makeProject({
      rules: [makeRule({ id: "r", limit: 2, mode: "dry_run", penalty, monthlyQuota: 3 })],
    });
    const limiter = new MemoryLimiter();
    const { service, metrics } = setup(trial, limiter);
    const subject = { type: "ip", value: "7.7.7.7" } as const;
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await service.check(trial, req({ subject })));
    // Every call is let through, with no retry hint and no ban, however far past the limit it goes.
    for (const r of results)
      expect(r).toMatchObject({ decision: "allow", reason: "ok", retryAfterMs: 0 });
    expect(results[0]?.dryRun).toEqual({ decision: "allow", reason: "ok" });
    expect(results[2]?.dryRun).toEqual({ decision: "deny", reason: "rate_limited" });
    expect(results[7]?.dryRun).toEqual({ decision: "deny", reason: "rate_limited" });
    expect(results.some((r) => r.banUntil !== undefined)).toBe(false);
    expect(metrics.render()).toContain('decision="dry_run_deny"');
    expect(metrics.render()).toContain('decision="dry_run_allow"');

    // The same rule enforced starts clean: no challenge, no ban and no used-up quota carried over.
    const live = makeProject({
      rules: [makeRule({ id: "r", limit: 2, penalty, monthlyQuota: 3 })],
    });
    const { service: enforcing } = setup(live, limiter);
    const first = await enforcing.check(live, req({ subject }));
    expect(first).toMatchObject({ decision: "allow", reason: "ok" });
    expect(first.dryRun).toBeUndefined();
    expect(first.quota?.used).toBe(1);
    await enforcing.check(live, req({ subject }));
    expect(await enforcing.check(live, req({ subject }))).toMatchObject({
      decision: "deny",
      reason: "rate_limited",
    });
  });

  it("a rule in enforce mode is unchanged and carries no dryRun field", async () => {
    const project = makeProject({ rules: [makeRule({ limit: 1, mode: "enforce" })] });
    const { service } = setup(project, new MemoryLimiter());
    await service.check(project, req());
    const denied = await service.check(project, req());
    expect(denied).toMatchObject({ decision: "deny", reason: "rate_limited" });
    expect(denied.dryRun).toBeUndefined();
  });

  it("composite subjects are order-independent", async () => {
    const project = makeProject({ rules: [makeRule({ limit: 1 })] });
    const { service } = setup(project, new MemoryLimiter());
    const a = { type: "composite", value: "", parts: { ip: "1.1.1.1", user: "u" } } as const;
    const b = { type: "composite", value: "", parts: { user: "u", ip: "1.1.1.1" } } as const;
    expect((await service.check(project, req({ subject: a }))).decision).toBe("allow");
    expect((await service.check(project, req({ subject: b }))).decision).toBe("deny");
    await expect(
      service.check(project, req({ subject: { type: "composite", value: "" } })),
    ).rejects.toThrow("parts");
  });

  it("a lease can only be released by the project that owns it", async () => {
    const project = makeProject({ rules: [makeRule({ algorithm: "concurrency", limit: 1 })] });
    const { service } = setup(project, new MemoryLimiter());
    const first = await service.check(project, req());
    expect(first.lease).toBeTruthy();
    expect((await service.check(project, req())).decision).toBe("deny");
    await expect(service.release(makeProject({ id: "other" }), first.lease ?? "")).rejects.toThrow(
      "another project",
    );
    await service.release(project, first.lease ?? "");
    expect((await service.check(project, req())).decision).toBe("allow");
  });

  it("releases dry-run concurrency leases from trial state", async () => {
    const project = makeProject({
      rules: [makeRule({ algorithm: "concurrency", limit: 1, mode: "dry_run" })],
    });
    const { service } = setup(project, new MemoryLimiter());
    const first = await service.check(project, req());
    expect(first.lease).toBeTruthy();
    expect(first.dryRun?.decision).toBe("allow");
    expect((await service.check(project, req())).dryRun?.decision).toBe("deny");
    await service.release(project, first.lease ?? "");
    expect((await service.check(project, req())).dryRun?.decision).toBe("allow");
  });

  it("groups composite subjects by IPv6 /64 while keeping original parts for lists", async () => {
    const project = makeProject({
      allowlist: [{ type: "ip", value: "2001:db8:1:2::1" }],
      rules: [makeRule({ limit: 1 })],
    });
    const { service } = setup(project, new MemoryLimiter());
    const a = {
      type: "composite",
      value: "",
      parts: { ip: "2001:db8:1:2::2", user: "u" },
    } as const;
    const b = {
      type: "composite",
      value: "",
      parts: { ip: "2001:db8:1:2:aaaa:bbbb:cccc:dddd", user: "u" },
    } as const;
    const allowed = {
      type: "composite",
      value: "",
      parts: { ip: "2001:db8:1:2::1", user: "u" },
    } as const;
    expect((await service.check(project, req({ subject: allowed }))).reason).toBe("allowlisted");
    expect((await service.check(project, req({ subject: a }))).decision).toBe("allow");
    expect((await service.check(project, req({ subject: b }))).decision).toBe("deny");
  });

  it("matches challenge tokens for composite subjects across the same IPv6 /64", async () => {
    const project = makeProject({
      rules: [
        makeRule({ id: "login", routes: ["/login"], limit: 2, challenge: { multiplier: 3 } }),
      ],
    });
    const { service, metrics } = setup(project, new MemoryLimiter());
    const solved = await handleVerifyChallenge(
      {
        auth: new KeyAuthenticator({ redis, pepper: PEPPER }),
        projects: { get: () => project },
        verifier: { verify: () => Promise.resolve({ success: true, errorCodes: [] }) },
        challengeSecret: SECRET,
        metrics,
      },
      {
        authorization: `Bearer ${API_KEY}`,
        body: {
          route: "/login",
          method: "POST",
          turnstileToken: "turnstile-ok",
          subject: { type: "composite", value: "", parts: { ip: "2001:db8:1:2::1", user: "u" } },
        },
      },
    );
    expect(solved.status).toBe(200);
    const challengeToken = (solved.body as { token: string }).token;
    const res = await service.check(
      project,
      req({
        route: "/login",
        challengeToken,
        subject: {
          type: "composite",
          value: "",
          parts: { ip: "2001:db8:1:2:ffff::9", user: "u" },
        },
      }),
    );
    expect(res.limit).toBe(6);
  });
});

describe("HTTP handlers against real Redis", () => {
  function deps(project: ProjectConfig, limiter: Limiter): HandlerDeps {
    const { metrics, service } = setup(project, limiter);
    // The seeded key projection points at "ignored"; map that project id to our config.
    return {
      auth: new KeyAuthenticator({ redis, pepper: PEPPER }),
      projects: { get: () => project },
      service,
      metrics,
    };
  }
  const authorization = `Bearer ${API_KEY}`;

  it("brute-force login: allow x5, then 429-style denials, challenge, then a ban, with headers", async () => {
    const project = makeProject({
      id: `p-${RUN}-brute`,
      rules: [
        makeRule({
          id: "login",
          routes: ["/api/login"],
          limit: 5,
          penalty: {
            challengeAfter: 2,
            banAfter: 4,
            decayMs: 60_000,
            banLadderMs: [60_000, 600_000],
          },
        }),
      ],
    });
    const d = deps(project, new RedisLimiter({ redis }));
    const outcomes: string[] = [];
    let last = await handleCheck(d, { authorization, body: req() });
    outcomes.push(
      `${(last.body as { decision: string }).decision}/${(last.body as { reason: string }).reason}`,
    );
    expect(last.headers["RateLimit-Limit"]).toBe("5");
    expect(last.headers["RateLimit-Remaining"]).toBe("4");
    expect(last.headers["Retry-After"]).toBeUndefined();
    for (let i = 0; i < 9; i++) {
      last = await handleCheck(d, { authorization, body: req() });
      outcomes.push(
        `${(last.body as { decision: string }).decision}/${(last.body as { reason: string }).reason}`,
      );
    }
    expect(outcomes).toEqual([
      "allow/ok",
      "allow/ok",
      "allow/ok",
      "allow/ok",
      "allow/ok",
      "deny/rate_limited",
      "challenge/challenge_required",
      "challenge/challenge_required",
      "deny/banned",
      "deny/banned",
    ]);
    expect(last.headers["Retry-After"]).toBeTruthy();
    expect(Number(last.headers["Retry-After"])).toBeGreaterThan(0);
    expect((last.body as { banUntil?: string }).banUntil).toBeTruthy();
    expect(d.metrics.render()).toContain(
      'gatekeeper_checks_total{decision="deny",reason="banned"} 2',
    );
  });

  it("returns 401 for bad keys without touching the limiter", async () => {
    const project = makeProject();
    const d = deps(project, {
      check: () => Promise.reject(new Error("must not be called")),
      release: () => Promise.resolve(),
    });
    const bad = await handleCheck(d, {
      authorization: "Bearer gk_test_abcd1234_" + "q".repeat(32),
      body: req(),
    });
    expect(bad.status).toBe(401);
    expect(await handleCheck(d, { authorization: undefined, body: req() })).toMatchObject({
      status: 401,
    });
  });

  it("returns 503 store_unavailable when Redis fails mid-check", async () => {
    const project = makeProject();
    const broken: Limiter = {
      check: (_: CheckInput): Promise<CheckResult> =>
        Promise.reject(new StoreUnavailableError(new Error("ECONNREFUSED"))),
      release: () => Promise.resolve(),
    };
    const d = deps(project, broken);
    const r = await handleCheck(d, { authorization, body: req() });
    expect(r).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
    expect(d.metrics.render()).toContain("gatekeeper_store_errors_total 1");
  });

  it("maps validation errors to 400 problem+json and release to 204", async () => {
    const project = makeProject({
      rules: [makeRule({ algorithm: "concurrency", limit: 1, id: "conc" })],
    });
    const d = deps(project, new RedisLimiter({ redis }));
    const ok = await handleCheck(d, {
      authorization,
      body: req({ subject: { type: "ip", value: `lease-${RUN}` } }),
    });
    const lease = (ok.body as { lease: string }).lease;
    expect((await handleRelease(d, { authorization, lease })).status).toBe(204);
    expect((await handleRelease(d, { authorization, lease: "garbage" })).status).toBe(400);
    const tooBig = await handleCheck(deps(makeProject(), new MemoryLimiter()), {
      authorization,
      body: req({ cost: 1000 }),
    });
    expect(tooBig).toMatchObject({ status: 400, body: { code: "cost_exceeds_limit" } });
  });
});

describe("StreamEventPublisher", () => {
  it("writes events to the stream and drops (never blocks) when saturated", async () => {
    const metrics = new Metrics();
    const stream = `gk:events:${RUN}`;
    const pub = new StreamEventPublisher(redis, metrics, {
      stream,
      maxLen: 100,
      maxInFlight: 1000,
    });
    const event = {
      ts: 1,
      projectId: "p",
      ruleId: "r",
      route: "/x",
      method: "GET",
      subjectType: "ip",
      subject: "1.1.1.1",
      decision: "allow",
      reason: "ok",
      latencyMs: 0.2,
      plan: "",
    };
    pub.publish(event);
    await new Promise((r) => setTimeout(r, 50));
    expect(Number(await redis.command("XLEN", stream))).toBe(1);

    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      xadd: () => stalled,
    } as unknown as ConstructorParameters<typeof StreamEventPublisher>[0];
    const dropper = new StreamEventPublisher(slow, metrics, { stream, maxLen: 1, maxInFlight: 2 });
    for (let i = 0; i < 5; i++) dropper.publish(event);
    expect(metrics.render()).toContain("gatekeeper_events_dropped_total 3");
    release();
  });
});
