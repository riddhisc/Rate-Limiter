import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hashApiKey,
  MemoryLimiter,
  seenKey,
  verifyChallengeToken,
  writeKeyProjection,
} from "@riddhisc/gatekeeper-core";
import {
  connect,
  startRedis,
  type RedisHarness,
  type RespClient,
} from "@riddhisc/gatekeeper-core/testing";
import { KeyAuthenticator } from "./auth.js";
import { CheckService } from "./check-service.js";
import { handleCheck, handleConnectionTest, type HandlerDeps } from "./handlers.js";
import {
  ChallengeUnavailableError,
  handleVerifyChallenge,
  MockChallengeVerifier,
  TurnstileVerifier,
  type ChallengeDeps,
  type ChallengeVerifier,
} from "./challenge.js";
import { FirstCheckTracker, readFirstCheck } from "./first-check.js";
import { Metrics } from "./metrics.js";
import { makeProject, makeRule } from "./test-support.js";

const PEPPER = "p";
const KEY = "gk_test_chal0001_" + "c".repeat(32);
const READ_ONLY_KEY = "gk_test_chal0002_" + "d".repeat(32);
const SECRET = "challenge-secret";
let harness: RedisHarness;
let redis!: RespClient;

beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
  auth = new KeyAuthenticator({ redis, pepper: PEPPER });
  handlerDeps = { auth, projects, service, metrics };
  await writeKeyProjection(redis, hashApiKey(KEY, PEPPER), {
    keyId: "k",
    projectId: "chal",
    scopes: ["check"],
    status: "active",
  });
  await writeKeyProjection(redis, hashApiKey(READ_ONLY_KEY, PEPPER), {
    keyId: "k2",
    projectId: "chal",
    scopes: ["decisions:read"],
    status: "active",
  });
});
afterAll(async () => {
  redis.close();
  await harness.stop();
});

const project = makeProject({
  id: "chal",
  rules: [
    makeRule({
      id: "login",
      routes: ["/login"],
      limit: 2,
      penalty: { challengeAfter: 2, banAfter: 0, decayMs: 600_000, banLadderMs: [] },
      challenge: { multiplier: 3 },
    }),
    makeRule({ id: "plain", routes: ["/plain"], limit: 2 }),
  ],
});
const metrics = new Metrics();
let auth!: KeyAuthenticator;
const projects = { get: () => project };
const service = new CheckService({
  limiter: new MemoryLimiter(),
  challengeSecret: SECRET,
  metrics,
});
let handlerDeps!: HandlerDeps;
const authorization = `Bearer ${KEY}`;
const FIXED = 1_700_000_000_000;
const deps = (
  verifier: ChallengeVerifier = new MockChallengeVerifier(),
  clock: () => number = Date.now,
): ChallengeDeps => ({ auth, projects, verifier, challengeSecret: SECRET, metrics, clock });
const subject = { type: "ip", value: "5.6.7.8" } as const;

describe("challenge flow end to end", () => {
  it("violations -> challenge -> solve -> signed token -> raised limit", async () => {
    const check = (challengeToken?: string) =>
      handleCheck(handlerDeps, {
        authorization,
        body: {
          subject,
          route: "/login",
          method: "POST",
          ...(challengeToken === undefined ? {} : { challengeToken }),
        },
      });
    const statuses: string[] = [];
    for (let i = 0; i < 4; i++)
      statuses.push(((await check()).body as { decision: string }).decision);
    expect(statuses).toEqual(["allow", "allow", "deny", "challenge"]);

    const solved = await handleVerifyChallenge(deps(), {
      authorization,
      body: { subject, route: "/login", method: "POST", turnstileToken: "ok-token" },
    });
    expect(solved.status).toBe(200);
    const { token, multiplier } = solved.body as { token: string; multiplier: number };
    expect(multiplier).toBe(3);

    const after = await check(token);
    expect((after.body as { limit: number }).limit).toBe(6); // 2 x 3
    expect((after.body as { decision: string }).decision).toBe("allow");
    // a different client cannot reuse the token
    const other = await handleCheck(handlerDeps, {
      authorization,
      body: {
        subject: { type: "ip", value: "9.9.9.9" },
        route: "/login",
        method: "POST",
        challengeToken: token,
      },
    });
    expect((other.body as { limit: number }).limit).toBe(2);
  });

  it("issues a different token on every solve", async () => {
    const solve = async () =>
      (
        (
          await handleVerifyChallenge(deps(), {
            authorization,
            body: { subject, route: "/login", method: "POST", turnstileToken: "ok-token" },
          })
        ).body as { token: string }
      ).token;
    expect(await solve()).not.toBe(await solve());
  });

  it("refuses a key that lacks the check scope", async () => {
    expect(
      await handleVerifyChallenge(deps(), {
        authorization: `Bearer ${READ_ONLY_KEY}`,
        body: { subject, route: "/login", method: "POST", turnstileToken: "ok-token" },
      }),
    ).toMatchObject({ status: 403, body: { code: "insufficient_scope" } });
  });

  it("passes the visitor address to the provider when asked to", async () => {
    let seen: string | undefined;
    const verifier = {
      verify: (_token: string, remoteIp?: string) => {
        seen = remoteIp;
        return Promise.resolve({ success: true, errorCodes: [] });
      },
    };
    await handleVerifyChallenge(deps(verifier), {
      authorization,
      body: { subject, route: "/login", method: "POST", turnstileToken: "ok-token" },
      remoteIp: "5.6.7.8",
    });
    expect(seen).toBe("5.6.7.8");
  });

  it("rejects an unsolved challenge, unconfigured routes and bad keys", async () => {
    const body = { subject, route: "/login", method: "POST", turnstileToken: "nope" };
    expect(await handleVerifyChallenge(deps(), { authorization, body })).toMatchObject({
      status: 422,
      body: { code: "challenge_failed" },
    });
    expect(
      await handleVerifyChallenge(deps(), {
        authorization,
        body: { ...body, route: "/plain", turnstileToken: "ok-token" },
      }),
    ).toMatchObject({ status: 422, body: { code: "challenge_not_configured" } });
    expect((await handleVerifyChallenge(deps(), { authorization: undefined, body })).status).toBe(
      401,
    );
  });

  it("reports 503 when the provider is down, and verifies the issued token's claims and expiry", async () => {
    const down = { verify: () => Promise.reject(new ChallengeUnavailableError("down")) };
    expect(
      await handleVerifyChallenge(deps(down), {
        authorization,
        body: { subject, route: "/login", method: "POST", turnstileToken: "ok-token" },
      }),
    ).toMatchObject({ status: 503 });
    const ok = await handleVerifyChallenge(
      deps(undefined, () => FIXED),
      {
        authorization,
        body: { subject, route: "/login", method: "POST", turnstileToken: "ok-token" },
      },
    );
    const { token, expiresAt } = ok.body as { token: string; expiresAt: string };
    expect(expiresAt).toBe(new Date(1_700_000_000_000 + 300_000).toISOString());
    expect(
      verifyChallengeToken(SECRET, token, {
        projectId: "chal",
        subject: (
          JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
            sub: string;
          }
        ).sub,
        ruleId: "login",
        nowMs: 1_700_000_000_000 + 299_000,
      }),
    ).not.toBeNull();
    expect(
      verifyChallengeToken(SECRET, token, {
        projectId: "chal",
        subject: "x",
        ruleId: "login",
        nowMs: 1_700_000_000_000 + 301_000,
      }),
    ).toBeNull();
  });
});

describe("TurnstileVerifier", () => {
  const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status });
  it("posts secret, response and ip as a form and parses the verdict", async () => {
    let sent: URLSearchParams | undefined;
    let url = "";
    const v = new TurnstileVerifier({
      secret: "s3cret",
      fetch: (u, init) => {
        url = String(u);
        sent = new URLSearchParams(String(init?.body));
        return Promise.resolve(json({ success: true }));
      },
    });
    expect(await v.verify("tok", "1.2.3.4")).toEqual({ success: true, errorCodes: [] });
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(Object.fromEntries(sent ?? [])).toEqual({
      secret: "s3cret",
      response: "tok",
      remoteip: "1.2.3.4",
    });
    expect(
      await new TurnstileVerifier({
        secret: "s",
        fetch: () =>
          Promise.resolve(json({ success: false, "error-codes": ["timeout-or-duplicate"] })),
      }).verify("t"),
    ).toEqual({ success: false, errorCodes: ["timeout-or-duplicate"] });
  });
  it("treats network errors and non-200s as provider unavailable, not as a failed challenge", async () => {
    await expect(
      new TurnstileVerifier({ secret: "s", fetch: () => Promise.reject(new Error("boom")) }).verify(
        "t",
      ),
    ).rejects.toThrow(ChallengeUnavailableError);
    await expect(
      new TurnstileVerifier({ secret: "s", fetch: () => Promise.resolve(json({}, 500)) }).verify(
        "t",
      ),
    ).rejects.toThrow(ChallengeUnavailableError);
  });
});

describe("onboarding connection test", () => {
  it("records the first successful call so the wizard can show 'connected'", async () => {
    const tracker = new FirstCheckTracker(redis, () => 42);
    const d = { ...handlerDeps, tracker };
    await redis.del(seenKey("chal"));
    expect(await readFirstCheck(redis, "chal")).toBeNull();
    const r = await handleConnectionTest(d, { authorization, redisOk: true });
    expect(r).toMatchObject({ status: 200, body: { projectId: "chal", redis: "ok" } });
    await new Promise((res) => setTimeout(res, 50));
    expect(await readFirstCheck(redis, "chal")).toBe(42);
    expect(
      (await handleConnectionTest(d, { authorization: undefined, redisOk: true })).status,
    ).toBe(401);
  });
});
