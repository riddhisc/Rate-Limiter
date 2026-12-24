/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane, GUEST_LIMITS, MemoryControlStore } from "@gatekeeper/control-plane";
import type { DataPlanePublisher } from "@riddhisc/gatekeeper-core";
import { AttemptLimiter } from "./attempts.js";
import { createApp, COOKIE, SECURE_COOKIE } from "./app.js";
import { SAMPLE_RULES } from "./guest.js";
import { MemoryAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";

const RULE = {
  id: "login",
  routes: ["/api/login"],
  algorithm: "fixed_window",
  limit: 5,
  windowMs: 60_000,
};
const PASSWORD = "a long enough password";
const ORG_ID = "11111111-2222-4333-8444-555555555555";
const PROJECT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const publisher: DataPlanePublisher = {
  publishSnapshot: () => Promise.resolve(),
  setKeyProjection: () => Promise.resolve(),
  revokeKey: () => Promise.resolve(),
};

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => {
            resolve();
          });
        }),
    ),
  );
});

interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

async function start(
  options: {
    secureCookies?: boolean;
    origin?: string;
    origins?: readonly string[];
    legacyHosts?: readonly string[];
    logLine?: (line: string) => void;
    demo?: { maxGuests?: number; startsPerHour?: number };
    depth?: number;
    guessLimitPerAccount?: number;
    guessDelayMs?: number;
    guessQueueMax?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  const clock = { now: 1_700_000_000_000 };
  const sleeps: number[] = [];
  const cp = new ControlPlane({
    store: new MemoryControlStore(),
    publisher,
    pepper: "pepper",
    clock: () => clock.now,
  });
  const auth = new AuthService({ store: new MemoryAuthStore(), clock: () => clock.now });
  const server = createApp({
    cp,
    auth,
    secureCookies: options.secureCookies ?? false,
    requireVerifiedEmail: false, // email.test.ts covers the verification rules
    clock: () => clock.now,
    log: () => undefined,
    sleep: (ms) => {
      sleeps.push(ms);
      return options.sleep === undefined ? Promise.resolve() : options.sleep(ms);
    },
    ...(options.guessDelayMs === undefined ? {} : { guessDelayMs: options.guessDelayMs }),
    ...(options.guessQueueMax === undefined ? {} : { guessQueueMax: options.guessQueueMax }),
    ...(options.guessLimitPerAccount === undefined
      ? {}
      : { guessLimitPerAccount: options.guessLimitPerAccount }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.origins === undefined ? {} : { origins: options.origins }),
    ...(options.legacyHosts === undefined ? {} : { legacyHosts: options.legacyHosts }),
    ...(options.logLine === undefined ? {} : { logLine: options.logLine }),
    ...(options.demo === undefined ? {} : { demo: options.demo }),
    ...(options.depth === undefined ? {} : { trustedProxyDepth: options.depth }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  const call = async (
    method: string,
    path: string,
    init: {
      body?: unknown;
      cookie?: string;
      headers?: Record<string, string>;
      /** Send no Sec-Fetch-Site, as a script or old client would. */
      bare?: boolean;
    } = {},
  ): Promise<Reply> => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        // What a browser page sends with a same-site write.
        ...(init.cookie === undefined || init.bare === true
          ? {}
          : { "sec-fetch-site": "same-origin" }),
        ...init.headers,
      },
      ...(init.body === undefined
        ? {}
        : { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? null : JSON.parse(text),
      headers: res.headers,
    };
  };

  /** Registers, then signs in, and returns the session cookie (sign-up itself opens no session). */
  const signUp = async (email: string): Promise<string> => {
    const r = await call("POST", "/api/auth/signup", { body: { email, password: PASSWORD } });
    expect(r.status).toBe(202);
    const login = await call("POST", "/api/auth/login", { body: { email, password: PASSWORD } });
    expect(login.status).toBe(200);
    return (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  };
  return { clock, call, signUp, base, sleeps };
}

/** Names of the files an entry script imports from ./app/, followed through the imports of those files. */
async function moduleNames(base: string): Promise<string[]> {
  const seen = new Set<string>();
  const queue = [`${base}/app.js`];
  while (queue.length > 0) {
    const text = await (await fetch(queue.pop() ?? "")).text();
    for (const m of text.matchAll(/from "\.\/(?:app\/)?([a-z-]+\.js)"/g)) {
      const name = m[1];
      if (name !== undefined && !seen.has(name)) {
        seen.add(name);
        queue.push(`${base}/app/${name}`);
      }
    }
  }
  return [...seen].sort();
}

/** The dashboard's whole script: the entry file and every module it imports, as one string. */
async function fetchScripts(base: string): Promise<string> {
  const parts = [await (await fetch(`${base}/app.js`)).text()];
  for (const name of await moduleNames(base))
    parts.push(await (await fetch(`${base}/app/${name}`)).text());
  return parts.join("\n");
}

describe("sign-in", () => {
  it("login sets an HttpOnly session cookie and /api/me recognises it", async () => {
    const { call } = await start();
    const r = await call("POST", "/api/auth/signup", {
      body: { email: "  Ada@Example.com ", password: PASSWORD },
    });
    expect(r.status).toBe(202);
    expect(r.headers.get("set-cookie")).toBeNull(); // sign-up opens no session
    const login = await call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie") ?? "";
    for (const flag of ["HttpOnly", "SameSite=Lax", "Path=/", `${COOKIE}=`])
      expect(setCookie).toContain(flag);
    expect(setCookie).not.toContain("Secure");
    const cookie = setCookie.split(";")[0] ?? "";
    const me = await call("GET", "/api/me", { cookie });
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ user: login.body.user, orgs: [], mfaEnabled: false });
    expect((await call("GET", "/api/me")).status).toBe(401);
    expect((await call("GET", "/api/me", { cookie: `${COOKIE}=forged` })).status).toBe(401);
  });

  it("over https the session cookie is __Host- prefixed: Secure, Path=/, no Domain", async () => {
    const { call } = await start({ secureCookies: true });
    await call("POST", "/api/auth/signup", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    const login = await call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie.startsWith(`${SECURE_COOKIE}=`)).toBe(true);
    expect(SECURE_COOKIE).toBe("__Host-gk_session");
    for (const flag of ["Secure", "Path=/", "HttpOnly", "SameSite=Lax"])
      expect(setCookie).toContain(flag);
    expect(setCookie).not.toMatch(/domain=/i);
    const value = (setCookie.split(";")[0] ?? "").split("=")[1] ?? "";
    expect((await call("GET", "/api/me", { cookie: `${SECURE_COOKIE}=${value}` })).status).toBe(
      200,
    );
    // The plain name is not a session when the prefixed one is in use.
    expect((await call("GET", "/api/me", { cookie: `${COOKIE}=${value}` })).status).toBe(401);
    const out = await call("POST", "/api/auth/logout", { cookie: `${SECURE_COOKIE}=${value}` });
    expect(out.headers.get("set-cookie")).toContain(`${SECURE_COOKIE}=; `);
  });

  it("rejects weak input, and answers a taken address exactly like a new one", async () => {
    const { call, signUp } = await start();
    const weak = await call("POST", "/api/auth/signup", {
      body: { email: "not-an-email", password: "short" },
    });
    expect(weak.status).toBe(400);
    expect(weak.body.error.issues.map((i: { path: string }) => i.path).sort()).toEqual([
      "email",
      "password",
    ]);
    const fresh = await call("POST", "/api/auth/signup", {
      body: { email: "new@example.com", password: PASSWORD },
    });
    await signUp("ada@example.com");
    const dup = await call("POST", "/api/auth/signup", {
      body: { email: "ADA@example.com", password: PASSWORD },
    });
    expect(dup.status).toBe(202);
    expect(dup.status).toBe(fresh.status);
    expect(dup.body).toEqual(fresh.body);
    expect(dup.headers.get("set-cookie")).toBeNull();
    expect(fresh.headers.get("set-cookie")).toBeNull();
  });

  it("login is the same failure for a wrong password and an unknown account", async () => {
    const { call, signUp } = await start();
    await signUp("ada@example.com");
    const wrong = await call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: "wrong password!!" },
    });
    const unknown = await call("POST", "/api/auth/login", {
      body: { email: "nobody@example.com", password: PASSWORD },
    });
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.body).toEqual(unknown.body);
    const ok = await call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(ok.status).toBe(200);
  });

  it("logout ends the session on the server, and sessions expire", async () => {
    const { call, signUp, clock } = await start();
    const cookie = await signUp("ada@example.com");
    const out = await call("POST", "/api/auth/logout", { cookie });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await call("GET", "/api/me", { cookie })).status).toBe(401);

    const second = await signUp("bob@example.com");
    expect((await call("GET", "/api/me", { cookie: second })).status).toBe(200);
    clock.now += 15 * 86_400_000;
    expect((await call("GET", "/api/me", { cookie: second })).status).toBe(401);
  });

  it("slows down password guessing per account, even with the right password afterwards", async () => {
    const { call, signUp } = await start();
    await signUp("ada@example.com");
    for (let i = 0; i < 10; i++)
      expect(
        (
          await call("POST", "/api/auth/login", {
            body: { email: "ada@example.com", password: `guess number ${String(i)} xx` },
          })
        ).status,
      ).toBe(401);
    const blocked = await call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("abuse controls", () => {
  const signupAttempt = (call: Awaited<ReturnType<typeof start>>["call"], forwardedFor: string) =>
    call("POST", "/api/auth/signup", { body: {}, headers: { "x-forwarded-for": forwardedFor } });

  it("groups IPv6 clients by /64, so rotating addresses inside one network does not help", async () => {
    const { call } = await start({ depth: 1 });
    for (let i = 0; i < 15; i++) await signupAttempt(call, "2001:db8:1:2::1");
    for (let i = 0; i < 15; i++) await signupAttempt(call, "2001:db8:1:2:ffff:eeee:dddd:cccc");
    // A third address in the same /64 shares the counter ...
    expect((await signupAttempt(call, "2001:db8:1:2:1:1:1:1")).status).toBe(429);
    // ... and a different network does not.
    expect((await signupAttempt(call, "2001:db8:1:3::1")).status).toBe(400);
  });

  it("treats an IPv4-mapped IPv6 address as the IPv4 address", async () => {
    const { call } = await start({ depth: 1 });
    for (let i = 0; i < 15; i++) await signupAttempt(call, "::ffff:203.0.113.9");
    for (let i = 0; i < 15; i++) await signupAttempt(call, "203.0.113.9");
    expect((await signupAttempt(call, "203.0.113.9")).status).toBe(429);
  });

  it("a stranger's failed logins do not lock the real owner out", async () => {
    const { call, signUp } = await start({ depth: 1 });
    await signUp("ada@example.com");
    const login = (ip: string, password: string) =>
      call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password },
        headers: { "x-forwarded-for": ip },
      });
    for (let i = 0; i < 9; i++)
      expect((await login("203.0.113.1", "wrong password!!")).status).toBe(401);
    // The owner, from another address, gets in. That clears only their own counter ...
    expect((await login("203.0.113.2", PASSWORD)).status).toBe(200);
    // ... so the attacker's address still reaches its limit after one more failure.
    expect((await login("203.0.113.1", "wrong password!!")).status).toBe(401);
    const blocked = await login("203.0.113.1", PASSWORD);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await login("203.0.113.2", PASSWORD)).status).toBe(200);
  });

  it("many failures from many addresses only make logins to that account slow, never refused", async () => {
    const { call, signUp, sleeps } = await start({ depth: 1, guessLimitPerAccount: 3 });
    await signUp("ada@example.com");
    const login = (ip: string, password: string) =>
      call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password },
        headers: { "x-forwarded-for": ip },
      });
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"])
      expect((await login(ip, "wrong password!!")).status).toBe(401);
    expect(sleeps).toEqual([]);
    expect((await login("198.51.100.4", "wrong password!!")).status).toBe(401);
    expect(sleeps).toEqual([2000]);
    const owner = await login("198.51.100.5", PASSWORD);
    expect(owner.status).toBe(200);
    expect(sleeps).toEqual([2000, 2000]);
  });

  describe("guessing one account from many addresses", () => {
    /** A sleep that takes no real time but moves a virtual clock, so total waiting can be read off. */
    function virtualTime() {
      const timers: { at: number; wake: () => void }[] = [];
      const time = { now: 0 };
      return {
        time,
        sleep: (ms: number) =>
          new Promise<void>((resolve) => {
            timers.push({ at: time.now + ms, wake: resolve });
          }),
        /** Waits for the requests, waking the earliest sleeper whenever nothing else is moving. */
        async drive(pending: Promise<unknown>) {
          const state = { finished: false };
          void pending.then(() => {
            state.finished = true;
          });
          let lastCount = -1;
          while (!state.finished) {
            await new Promise((r) => setTimeout(r, 10));
            if (timers.length > 0 && timers.length === lastCount) {
              timers.sort((a, b) => a.at - b.at);
              const next = timers.shift();
              if (next !== undefined) {
                time.now = Math.max(time.now, next.at);
                next.wake();
              }
              lastCount = -1;
            } else lastCount = timers.length;
          }
        },
      };
    }

    const overCap = async (options: Parameters<typeof start>[0]) => {
      const vt = virtualTime();
      const ctx = await start({
        depth: 1,
        guessLimitPerAccount: 3,
        guessDelayMs: 2000,
        ...options,
        sleep: vt.sleep,
      });
      await ctx.signUp("ada@example.com");
      const login = (ip: string, password: string) =>
        ctx.call("POST", "/api/auth/login", {
          body: { email: "ada@example.com", password },
          headers: { "x-forwarded-for": ip },
        });
      // Three failures from three addresses put the account over its cap.
      for (const n of [1, 2, 3]) await login(`198.51.100.${String(n)}`, "wrong password!!");
      vt.time.now = 0;
      return { ...ctx, vt, login };
    };

    it("takes about N x the delay for N parallel guesses, not 1 x", async () => {
      const { vt, login } = await overCap({});
      const guesses = [10, 11, 12, 13].map((n) =>
        login(`203.0.113.${String(n)}`, "wrong password!!"),
      );
      await vt.drive(Promise.all(guesses));
      const replies = await Promise.all(guesses);
      expect(replies.map((r) => r.status)).toEqual([401, 401, 401, 401]);
      expect(vt.time.now).toBe(4 * 2000);
    });

    it("lets the owner in, only later, even from an address with no failures", async () => {
      const { vt, login } = await overCap({});
      const guesses = [10, 11].map((n) => login(`203.0.113.${String(n)}`, "wrong password!!"));
      const owner = login("192.0.2.77", PASSWORD);
      await vt.drive(Promise.all([...guesses, owner]));
      expect((await owner).status).toBe(200);
      expect(vt.time.now).toBe(3 * 2000);
    });

    it("answers 429 with Retry-After once the queue is full, and never locks the account", async () => {
      const { vt, login } = await overCap({ guessQueueMax: 2 });
      // One running, two waiting, the rest refused.
      const guesses = [10, 11, 12, 13, 14].map((n) =>
        login(`203.0.113.${String(n)}`, "wrong password!!"),
      );
      await vt.drive(Promise.all(guesses));
      const replies = await Promise.all(guesses);
      const statuses = replies.map((r) => r.status).sort();
      expect(statuses).toEqual([401, 401, 401, 429, 429]);
      const refused = replies.find((r) => r.status === 429);
      expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);
      // Nothing is locked: the owner signs in as soon as the queue has drained.
      const owner = login("192.0.2.77", PASSWORD);
      await vt.drive(owner);
      expect((await owner).status).toBe(200);
    });

    it("does not slow or queue an account that is under its cap", async () => {
      const vt = virtualTime();
      const { call, signUp } = await start({ depth: 1, guessLimitPerAccount: 50, sleep: vt.sleep });
      await signUp("ada@example.com");
      const logins = [1, 2, 3, 4].map((n) =>
        call("POST", "/api/auth/login", {
          body: { email: "ada@example.com", password: "wrong password!!" },
          headers: { "x-forwarded-for": `203.0.113.${String(n)}` },
        }),
      );
      expect((await Promise.all(logins)).map((r) => r.status)).toEqual([401, 401, 401, 401]);
      expect(vt.time.now).toBe(0);
    });
  });

  it("signs the caller in before reading a body, and keeps bodies small where no session is needed", async () => {
    const { call, signUp } = await start();
    const huge = JSON.stringify({ name: "x".repeat(300_000), slug: "xx" });
    expect((await call("POST", "/api/orgs", { body: huge })).status).toBe(401); // was 413
    const cookie = await signUp("ada@example.com");
    expect((await call("POST", "/api/orgs", { cookie, body: huge })).status).toBe(413);
    const nine = (path: string) =>
      call("POST", path, { body: { email: "a@b.co", password: "x".repeat(9_000) } });
    expect((await nine("/api/auth/login")).status).toBe(413);
    expect((await nine("/api/auth/signup")).status).toBe(413);
    const seven = await call("POST", "/api/auth/login", {
      body: { email: "nobody@example.com", password: "x".repeat(7_000) },
    });
    expect(seven.status).toBe(401);
  });
});

describe("request safety", () => {
  it("refuses cross-site writes and accepts same-site ones", async () => {
    const { call, signUp, base } = await start();
    const cookie = await signUp("ada@example.com");
    const evil = await call("POST", "/api/orgs", {
      cookie,
      body: { name: "X", slug: "xx" },
      headers: { origin: "https://evil.example" },
    });
    expect(evil.status).toBe(403);
    const fetchSite = await call("POST", "/api/orgs", {
      cookie,
      body: { name: "X", slug: "xx" },
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(fetchSite.status).toBe(403);
    const same = await call("POST", "/api/orgs", {
      cookie,
      body: { name: "X", slug: "xx" },
      headers: { origin: base },
    });
    expect(same.status).toBe(201);
  });

  it("refuses a write that has a session cookie but neither Origin nor Sec-Fetch-Site", async () => {
    const { call, signUp, base } = await start();
    const cookie = await signUp("ada@example.com");
    const body = { name: "X", slug: "xx" };
    const bare = await call("POST", "/api/orgs", { cookie, body, bare: true });
    expect(bare.status).toBe(403);
    expect(bare.body.error.code).toBe("request_not_verified");
    // Either header is enough to show it came from a browser page.
    expect(
      (await call("POST", "/api/orgs", { cookie, body, bare: true, headers: { origin: base } }))
        .status,
    ).toBe(201);
    const other = { name: "Y", slug: "yy" };
    expect(
      (
        await call("POST", "/api/orgs", {
          cookie,
          body: other,
          bare: true,
          headers: { "sec-fetch-site": "same-site" },
        })
      ).status,
    ).toBe(201);
    // Without a cookie nothing can be abused, so scripts and tools may still call open routes.
    const login = await call("POST", "/api/auth/login", {
      body: { email: "nobody@example.com", password: PASSWORD },
    });
    expect(login.status).toBe(401);
  });

  it("with a configured origin, only that origin may write", async () => {
    const { call, signUp } = await start({ origin: "https://dash.example.com" });
    const cookie = await signUp("ada@example.com");
    const wrong = await call("POST", "/api/orgs", {
      cookie,
      body: { name: "X", slug: "xx" },
      headers: { origin: "https://other.example.com" },
    });
    expect(wrong.status).toBe(403);
    const right = await call("POST", "/api/orgs", {
      cookie,
      body: { name: "X", slug: "xx" },
      headers: { origin: "https://dash.example.com" },
    });
    expect(right.status).toBe(201);
  });

  it("with two configured origins, either may write and nothing else may", async () => {
    const newest = "https://gatekeeper-app.riddhichavan.com";
    const oldest = "https://gatekeeper-dashboard.onrender.com";
    const { call, signUp } = await start({ origins: [newest, oldest] });
    const cookie = await signUp("ada@example.com");
    const post = (origin: string, slug: string) =>
      call("POST", "/api/orgs", { cookie, body: { name: "X", slug }, headers: { origin } });
    expect((await post(newest, "aa")).status).toBe(201);
    expect((await post(oldest, "bb")).status).toBe(201);
    for (const wrong of [
      `${newest}.evil.example`,
      "https://riddhichavan.com",
      "https://riddhisc.github.io",
      newest.replace("https", "http"),
      `${oldest}:8443`,
    ])
      expect([wrong, (await post(wrong, "cc")).status]).toEqual([wrong, 403]);
  });

  it("answers bad requests with clear errors", async () => {
    const { call, signUp } = await start();
    const cookie = await signUp("ada@example.com");
    expect((await call("POST", "/api/orgs", { cookie, body: "{nope" })).status).toBe(400);
    const text = await fetch(`${(await start()).base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(text.status).toBe(415);
    expect((await call("GET", "/api/nothing", { cookie })).status).toBe(404);
    expect((await call("DELETE", "/api/me", { cookie })).status).toBe(405);
    expect((await call("GET", "/api/orgs/not-a-uuid/members", { cookie })).status).toBe(404);
    expect((await call("POST", "/api/orgs", { cookie, body: [] })).status).toBe(400);
    const big = await call("POST", "/api/orgs", {
      cookie,
      body: JSON.stringify({ name: "x".repeat(300_000), slug: "xx" }),
    });
    expect(big.status).toBe(413);
    expect((await call("GET", "/healthz")).body).toEqual({ status: "ok" });
  });
});

describe("the control plane over HTTP", () => {
  it("runs a project from empty to a protected rule with versioning", async () => {
    const { call, signUp } = await start();
    const cookie = await signUp("ada@example.com");
    const org = (await call("POST", "/api/orgs", { cookie, body: { name: "Acme", slug: "acme" } }))
      .body.org;
    const base = `/api/orgs/${String(org.id)}`;
    expect((await call("GET", "/api/me", { cookie })).body.orgs).toEqual([org]);

    const created = await call("POST", `${base}/projects`, {
      cookie,
      body: { slug: "shop", name: "Shop", failMode: "closed", trustedProxyDepth: 1 },
    });
    expect(created.status).toBe(201);
    const pid = created.body.project.id as string;
    expect(created.body.project).toMatchObject({ failMode: "closed", trustedProxyDepth: 1 });
    expect(
      (await call("PATCH", `${base}/projects/${pid}`, { cookie, body: { name: "Shop 2" } })).body
        .project.name,
    ).toBe("Shop 2");

    const key = await call("POST", `${base}/projects/${pid}/keys`, {
      cookie,
      body: { label: "prod", scopes: ["check"] },
    });
    expect(key.status).toBe(201);
    expect(key.headers.get("cache-control")).toBe("no-store");
    expect(key.body.key).toMatch(/^gk_live_/);
    const listed = JSON.stringify(await call("GET", `${base}/projects/${pid}/keys`, { cookie }));
    expect(listed).not.toContain(key.body.key);
    const rotated = await call(
      "POST",
      `${base}/projects/${pid}/keys/${String(key.body.apiKey.id)}/rotate`,
      { cookie },
    );
    expect(rotated.status).toBe(200);
    expect(rotated.body.key).not.toBe(key.body.key);

    const rule = await call("POST", `${base}/projects/${pid}/rules`, { cookie, body: RULE });
    expect(rule.status).toBe(201);
    expect(rule.headers.get("etag")).toBe('"1"');
    const noMatch = await call("PUT", `${base}/projects/${pid}/rules/login`, {
      cookie,
      body: { ...RULE, limit: 9 },
    });
    expect(noMatch.status).toBe(428);
    const updated = await call("PUT", `${base}/projects/${pid}/rules/login`, {
      cookie,
      body: { ...RULE, limit: 9 },
      headers: { "if-match": '"1"' },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).toBe('"2"');
    const stale = await call("PUT", `${base}/projects/${pid}/rules/login`, {
      cookie,
      body: { ...RULE, limit: 7 },
      headers: { "if-match": "1" },
    });
    expect(stale.status).toBe(412);
    expect(stale.body.error.currentVersion).toBe(2);
    const invalid = await call("POST", `${base}/projects/${pid}/rules`, {
      cookie,
      body: { ...RULE, id: "bad", limit: -1 },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.issues.length).toBeGreaterThan(0);
    const versions = await call("GET", `${base}/projects/${pid}/rules/login/versions`, { cookie });
    expect(versions.body.versions.map((v: { spec: { limit: number } }) => v.spec.limit)).toEqual([
      5, 9,
    ]);

    const sim = await call("POST", `${base}/projects/${pid}/simulate`, {
      cookie,
      body: { rule: RULE, pattern: "attack", subjects: 3, ratePerSecond: 0.05 },
    });
    expect(sim.body.summary.blocked).toBeGreaterThan(0);

    const put = await call("PUT", `${base}/projects/${pid}/lists`, {
      cookie,
      body: { allowlist: [{ type: "ip", value: "10.0.0.0/8" }], denylist: [] },
    });
    expect(put.status).toBe(200);
    expect((await call("GET", `${base}/projects/${pid}/lists`, { cookie })).body.allowlist).toEqual(
      [{ type: "ip", value: "10.0.0.0/8" }],
    );

    const audit = await call("GET", `${base}/audit?limit=5`, { cookie });
    expect(audit.body.entries.length).toBe(5);
    expect(audit.body.entries[0].actorId).toBe(
      (await call("GET", "/api/me", { cookie })).body.user.id,
    );
    const del = await call("DELETE", `${base}/projects/${pid}`, { cookie });
    expect(del.status).toBe(200);
    expect((await call("GET", `${base}/projects/${pid}`, { cookie })).status).toBe(404);
  });

  it("keeps organizations apart and enforces roles", async () => {
    const { call, signUp } = await start();
    const ada = await signUp("ada@example.com");
    const bob = await signUp("bob@example.com");
    const org = (
      await call("POST", "/api/orgs", { cookie: ada, body: { name: "Acme", slug: "acme" } })
    ).body.org;
    const base = `/api/orgs/${String(org.id)}`;
    const project = (
      await call("POST", `${base}/projects`, { cookie: ada, body: { slug: "shop", name: "Shop" } })
    ).body.project;

    // a stranger is not a member
    for (const path of ["/members", "/projects", `/projects/${String(project.id)}`, "/audit"])
      expect((await call("GET", base + path, { cookie: bob })).status).toBe(403);
    // naming the project through his own org finds nothing
    const bobOrg = (
      await call("POST", "/api/orgs", { cookie: bob, body: { name: "Bob", slug: "bobs" } })
    ).body.org;
    expect(
      (
        await call("GET", `/api/orgs/${String(bobOrg.id)}/projects/${String(project.id)}`, {
          cookie: bob,
        })
      ).status,
    ).toBe(404);

    // a viewer can read but not write
    const bobId = (await call("GET", "/api/me", { cookie: bob })).body.user.id as string;
    const add = await call("PUT", `${base}/members/${bobId}`, {
      cookie: ada,
      body: { role: "viewer" },
    });
    expect(add.status).toBe(200);
    expect((await call("GET", `${base}/projects`, { cookie: bob })).status).toBe(200);
    expect(
      (await call("POST", `${base}/projects`, { cookie: bob, body: { slug: "x1", name: "X" } }))
        .status,
    ).toBe(403);
    expect(
      (await call("PUT", `${base}/members/${bobId}`, { cookie: ada, body: { role: "king" } }))
        .status,
    ).toBe(400);
  });
});

describe("helpers", () => {
  it("limits attempts per window and forgets them afterwards", () => {
    let now = 0;
    const limiter = new AttemptLimiter(2, 1000, () => now);
    limiter.record("k");
    expect(limiter.retryAfterSeconds("k")).toBe(0);
    limiter.record("k");
    expect(limiter.retryAfterSeconds("k")).toBe(1);
    expect(limiter.retryAfterSeconds("other")).toBe(0);
    now = 1001;
    expect(limiter.retryAfterSeconds("k")).toBe(0);
    limiter.record("k");
    limiter.reset("k");
    expect(limiter.retryAfterSeconds("k")).toBe(0);
  });

  it("never grows past its key limit", () => {
    const limiter = new AttemptLimiter(1, 60_000, () => 0, 3);
    for (const k of ["a", "b", "c", "d", "e"]) limiter.record(k);
    expect(limiter.retryAfterSeconds("a")).toBeGreaterThan(0);
    expect(limiter.retryAfterSeconds("e")).toBe(0); // dropped, not tracked
  });
});

describe("the screens", () => {
  it("serves the page, script and styles with a strict content security policy", async () => {
    const { base } = await start();
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(await page.text()).toContain('src="/app.js"');
    const script = await fetch(`${base}/app.js`);
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await script.text()).not.toContain("innerHTML");
    expect((await fetch(`${base}/style.css`)).status).toBe(200);
  });

  it("serves the screens' modules from /app/ with the same strict headers, and nothing else under it", async () => {
    const { base } = await start();
    const entry = await (await fetch(`${base}/app.js`)).text();
    const first = /from "\.\/app\/([a-z-]+\.js)"/.exec(entry);
    expect(first).not.toBeNull();
    const module = await fetch(`${base}/app/${first?.[1] ?? ""}`);
    expect(module.status).toBe(200);
    expect(module.headers.get("content-type")).toContain("javascript");
    expect(module.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(module.headers.get("x-content-type-options")).toBe("nosniff");
    for (const path of [
      "/app/",
      "/app/nothing.js",
      "/app/../package.json",
      "/app/%2e%2e/package.json",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect([404, 400]).toContain(res.status);
    }
    // Every module: no markup-parsing sink, and none grows past a size a reader can hold in their head.
    const all = await fetchScripts(base);
    expect(all).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    for (const name of await moduleNames(base)) {
      const text = await (await fetch(`${base}/app/${name}`)).text();
      expect(text.split("\n").length).toBeLessThan(350);
    }
  });

  it("lets browsers revalidate: an ETag, a 304 with no body when unchanged, and the strict headers on both", async () => {
    const { base } = await start();
    const first = await fetch(`${base}/app.js`);
    const etag = first.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    const same = await fetch(`${base}/app.js`, { headers: { "if-none-match": etag } });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect(same.headers.get("content-security-policy")).toContain("script-src 'self'");
    const other = await fetch(`${base}/app.js`, { headers: { "if-none-match": '"stale"' } });
    expect(other.status).toBe(200);
    // Each file has its own tag.
    expect((await fetch(`${base}/style.css`)).headers.get("etag")).not.toBe(etag);
  });

  it("preloads every module the page imports, and each preloaded address exists", async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/`)).text();
    const hrefs = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]);
    for (const name of await moduleNames(base)) expect(hrefs).toContain(`/app/${name}`);
    for (const href of hrefs) expect((await fetch(`${base}${href ?? ""}`)).status).toBe(200);
  });

  it("carries the site's brand: title, icon, theme script served from its own origin, no inline code", async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain("<title>Gatekeeper</title>");
    expect(html).toContain('<meta name="robots" content="noindex"');
    expect(html).toContain('rel="icon"');
    expect(html).toContain('src="/theme-init.js"');
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(html).not.toMatch(/\sstyle=|\sonclick=/);
    const init = await fetch(`${base}/theme-init.js`);
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toContain("javascript");
    expect(init.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  it("serves the Preact bundle at a fixed exact path with strict headers, ETag/304, and clean output", async () => {
    const outDir = new URL("../dist/web/preact/", import.meta.url);
    expect(readdirSync(outDir).sort()).toEqual(["preact.js"]);

    const { base } = await start();
    const res = await fetch(`${base}/preact.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const etag = res.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    const same = await fetch(`${base}/preact.js`, { headers: { "if-none-match": etag } });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect((await fetch(`${base}/preact/preact.js`)).status).toBe(404);

    // Our Preact source must stay free of markup-parsing sinks and dangerous APIs.
    const srcDir = new URL("../web/preact/src/", import.meta.url);
    const sources: string[] = [];
    const walk = (dir: URL): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const next = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
        if (entry.isDirectory()) walk(next);
        else if (/\.(?:ts|tsx)$/.test(entry.name)) {
          const text = readFileSync(next, "utf8");
          expect(text.split("\n").length, entry.name).toBeLessThan(350);
          sources.push(text);
        }
      }
    };
    walk(srcDir);
    const preactSource = sources.join("\n");
    for (const sink of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "dangerouslySetInnerHTML",
      "eval(",
      "new Function",
      "javascript:",
      "srcdoc",
    ]) {
      expect(preactSource).not.toContain(sink);
    }
    expect(preactSource).not.toMatch(/setAttribute\(\s*["']on/);

    // Preact's own runtime references innerHTML and dangerouslySetInnerHTML, so only check the
    // built bundle for dynamic code execution, document.write, and unexpected external URLs.
    const bundle = await res.text();
    for (const sink of ["eval(", "new Function", "document.write"]) {
      expect(bundle).not.toContain(sink);
    }
    const urls = [...bundle.matchAll(/https?:\/\/[^\s"'`)<>]+/g)].map((m) => m[0]);
    for (const url of urls) {
      expect(url.startsWith("http://www.w3.org/")).toBe(true);
    }

    // Shared modules (/app/* and /paths.js) must stay external so state, ApiError and router are singletons.
    for (const spec of [
      "/app/api.js",
      "/app/config.js",
      "/app/dom.js",
      "/app/router.js",
      "/app/rules.js",
      "/app/state.js",
      "/app/layout.js",
    ]) {
      expect(bundle).toContain(`"${spec}"`);
    }
    // Never leave filesystem/source paths external (e.g. /app/node_modules/... when built in Docker WORKDIR /app).
    expect(bundle).not.toContain("/app/node_modules");
    expect(bundle).not.toMatch(/from\s*["']\.\/[^"']+\.tsx["']/);
    for (const marker of [
      "request_not_verified",
      "the page has no #app element",
      "Skip to content",
      "This page does not exist",
      "Could not send",
    ]) {
      expect(bundle).not.toContain(marker);
    }
  });

  it("has the two-step screens, built without any markup-parsing sink", async () => {
    const { base } = await start();
    const script = await fetchScripts(base);
    const preact = await (await fetch(`${base}/preact.js`)).text();
    for (const path of [
      "/api/auth/login/mfa",
      "/api/auth/login",
      "/api/auth/signup",
      "/api/auth/forgot",
      "/api/auth/reset",
      "/api/auth/verify",
      "/api/orgs",
      "/projects",
      "/members",
      "/audit?limit=25",
      "/keys",
      "/rotate",
      "/revoke",
      "Save settings",
      "Delete project",
      "/rules",
      "/simulate",
      "/lists",
      "Save lists",
    ])
      expect(preact).toContain(path);
    for (const path of [
      "/api/mfa/setup",
      "/api/mfa/enable",
      "/api/mfa/disable",
      "/api/mfa/recovery-codes",
      "/account/security",
    ])
      expect(script).toContain(path);
    // The strict CSP forbids inline script; these are the ways script or markup sneaks in anyway.
    for (const sink of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "eval(",
      "new Function",
      "javascript:",
      "srcdoc",
    ])
      expect(script).not.toContain(sink);
    expect(script).not.toMatch(/setAttribute\(\s*["']on/);
  });

  it("serves the one page, with the same headers, at every screen path and not at others", async () => {
    const { base } = await start();
    const home = await fetch(`${base}/`);
    const homeHtml = await home.text();
    const screens = [
      "/sign-in",
      "/sign-up",
      "/forgot-password",
      "/reset-password",
      "/verify-email",
      "/demo",
      "/dashboard",
      "/orgs",
      "/account/security",
      `/orgs/${ORG_ID}`,
      `/orgs/${ORG_ID}/members`,
      `/orgs/${ORG_ID}/audit`,
      `/orgs/${ORG_ID}/projects/${PROJECT_ID}`,
      `/orgs/${ORG_ID}/projects/${PROJECT_ID}/rules`,
      `/orgs/${ORG_ID}/projects/${PROJECT_ID}/keys`,
      `/orgs/${ORG_ID}/projects/${PROJECT_ID}/lists`,
    ];
    for (const path of screens) {
      const res = await fetch(`${base}${path}`);
      expect([path, res.status]).toEqual([path, 200]);
      expect(res.headers.get("content-type")).toContain("text/html");
      for (const name of [
        "content-security-policy",
        "referrer-policy",
        "x-content-type-options",
        "cache-control",
      ])
        expect([path, name, res.headers.get(name)]).toEqual([path, name, home.headers.get(name)]);
      expect(await res.text()).toBe(homeHtml);
    }
    const head = await fetch(`${base}/sign-in`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("answers an unknown path with a small styled 404 page and a link home", async () => {
    const { base } = await start();
    for (const path of ["/nope", "/sign-in/", "/orgs/not-a-uuid", "/index.html", "/src/app.ts"]) {
      const res = await fetch(`${base}${path}`);
      expect([path, res.status]).toEqual([path, 404]);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      const html = await res.text();
      expect(html).toContain('href="/"');
      expect(html).toContain('href="/style.css"');
    }
    expect(await (await fetch(`${base}/nope`, { method: "HEAD" })).text()).toBe("");
  });

  it("never falls back for /api or for writes: those keep the real JSON answers", async () => {
    const { base, call } = await start();
    for (const path of ["/api", "/api/nothing", "/api/orgs/x/y/z", "/api/sign-in"]) {
      const res = await fetch(`${base}${path}`);
      expect([path, res.status]).toEqual([path, 404]);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect((JSON.parse(await res.text()) as any).error.code).toBe("not_found");
    }
    // A screen path is not an API route: a write to it is a JSON 404, not the page.
    const post = await call("POST", "/sign-in", { body: {} });
    expect(post.status).toBe(404);
    expect(post.body.error.code).toBe("not_found");
    expect((await call("GET", "/api/me")).status).toBe(401); // the API, not the page
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
  });

  it("serves the shared path rules to the browser from its own origin", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/paths.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
  });

  it("routes by path: no hash links, and the one-time token is read from the fragment and removed", async () => {
    const { base } = await start();
    const script = await fetchScripts(base);
    expect(script).not.toMatch(/location\.hash\s*=/);
    expect(script).not.toMatch(/href:\s*["'`]#\//);
    expect(script).not.toMatch(/link\(\s*["'`]#\//);
    expect(script).toContain('from "/paths.js"');
    expect(script).toContain("tokenFromHash(location.hash)");
    // The fragment is removed right after it is read, so it is not left in the address bar or history.
    expect(script).toMatch(
      /history\.replaceState\(null, "", location\.pathname \+ location\.search\)/,
    );
    // A token is never added to a path or a query when the page builds an address.
    expect(script).not.toMatch(/\?token=|&token=|\/\$\{token\}/);
  });

  it("builds the overview only from endpoints that exist, and never contains a real key", async () => {
    const { base } = await start();
    const script = await fetchScripts(base);
    const preact = await (await fetch(`${base}/preact.js`)).text();
    for (const text of ["Send a request to see activity", "YOUR_API_KEY", "Sample data"])
      expect(preact).toContain(text);
    // No request counts exist for a project, so nothing may read or invent them.
    for (const text of [script, preact]) {
      expect(text).not.toMatch(/decisions|allow_count|deny_count|allowCount|denyCount/);
      expect(text).not.toMatch(/gk_(?:live|test)_[A-Za-z0-9]{8}_/);
    }
  });

  it("serves nothing else from disk", async () => {
    const { base } = await start();
    for (const path of [
      "/package.json",
      "/../package.json",
      "/%2e%2e/package.json",
      "/src/app.ts",
      "/index.html",
    ])
      expect([404, 405]).toContain((await fetch(`${base}${path}`)).status);
  });
});

describe("a refused write", () => {
  const refuse = (call: Awaited<ReturnType<typeof start>>["call"], origin: string) =>
    call("POST", "/api/auth/login", {
      body: { email: "a@example.com", password: PASSWORD },
      headers: { origin, cookie: "gk_session=SECRET-COOKIE" },
    });

  it("is answered in plain words that reveal no configuration", async () => {
    const { call } = await start({ origin: "https://app.example.com" });
    const res = await refuse(call, "https://evil.example");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("request_not_verified");
    expect(res.body.error.message).toBe("this request could not be verified");
    expect(JSON.stringify(res.body)).not.toContain("app.example.com");
    expect(JSON.stringify(res.body)).not.toContain("cross-site");
  });

  it("is logged at most once a minute for each distinct value, with no cookie in the line", async () => {
    const lines: string[] = [];
    const { call, clock } = await start({
      origin: "https://app.example.com",
      logLine: (line) => lines.push(line),
    });
    for (let i = 0; i < 5; i += 1) await refuse(call, "https://evil.example");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("https://evil.example");
    await refuse(call, "https://other.example");
    expect(lines).toHaveLength(2);
    clock.now += 61_000;
    await refuse(call, "https://evil.example");
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toContain("SECRET-COOKIE");
      expect(line).not.toContain("a@example.com");
    }
    // An allowed origin is never logged.
    const ok = await call("POST", "/api/auth/login", {
      body: { email: "a@example.com", password: PASSWORD },
      headers: { origin: "https://app.example.com" },
    });
    expect(ok.status).not.toBe(403);
    expect(lines).toHaveLength(3);
  });
});

describe("the demo description the /demo screen shows", () => {
  it("is derived from the guest limits and exposes nothing else", async () => {
    const off = await start();
    const a = await off.call("GET", "/api/demo");
    expect(a.status).toBe(200);
    expect(a.body.enabled).toBe(false);
    const on = await start({ demo: { startsPerHour: 7 } });
    const b = await on.call("GET", "/api/demo");
    expect(b.body.enabled).toBe(true);
    expect(b.body.limits).toEqual({
      projects: GUEST_LIMITS.projects,
      rules: GUEST_LIMITS.rules,
      keys: GUEST_LIMITS.keys,
      listEntries: GUEST_LIMITS.listEntries,
      minutes: GUEST_LIMITS.sessionMs / 60_000,
      maxWindowMinutes: GUEST_LIMITS.maxWindowMs / 60_000,
      startsPerHour: 7,
      sampleRules: SAMPLE_RULES.length,
    });
    expect(Object.keys(b.body as object).sort()).toEqual(["enabled", "limits"]);
  });
});

describe("what the overview reads", () => {
  it("rules, keys, lists and the audit log answer with the shapes the screen counts", async () => {
    const { call, signUp } = await start();
    const cookie = await signUp("ada@example.com");
    const org = (await call("POST", "/api/orgs", { cookie, body: { name: "Acme", slug: "acme" } }))
      .body.org;
    const base = `/api/orgs/${String(org.id)}`;
    const pid = (
      await call("POST", `${base}/projects`, { cookie, body: { slug: "shop", name: "Shop" } })
    ).body.project.id as string;
    await call("POST", `${base}/projects/${pid}/rules`, { cookie, body: RULE });
    await call("POST", `${base}/projects/${pid}/keys`, {
      cookie,
      body: { label: "prod", scopes: ["check"] },
    });
    const rules = (await call("GET", `${base}/projects/${pid}/rules`, { cookie })).body.rules;
    const keys = (await call("GET", `${base}/projects/${pid}/keys`, { cookie })).body.keys;
    const lists = (await call("GET", `${base}/projects/${pid}/lists`, { cookie })).body;
    const audit = (await call("GET", `${base}/audit?limit=5`, { cookie })).body.entries;
    expect(rules).toHaveLength(1);
    expect(rules[0].spec.algorithm).toBe("fixed_window");
    expect(keys).toHaveLength(1);
    expect([keys[0].status, typeof keys[0].prefix]).toEqual(["active", "string"]);
    expect([Array.isArray(lists.allowlist), Array.isArray(lists.denylist)]).toEqual([true, true]);
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(keys)).not.toContain("gk_live_");
  });
});

describe("legacy hosts", () => {
  const get = (
    base: string,
    path: string,
    host: string,
    method = "GET",
  ): Promise<{ status: number; location: string | undefined; body: string }> =>
    new Promise((resolve, reject) => {
      const url = new URL(base);
      const req = httpRequest(
        { host: url.hostname, port: url.port, path, method, headers: { host } },
        (res) => {
          let body = "";
          res.on("data", (c: Buffer) => (body += c.toString()));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, location: res.headers.location, body }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  const options = {
    origins: ["https://new.example.com", "https://old.example.com"],
    legacyHosts: ["old.example.com"],
  };

  it("sends page requests on a listed host to the same path on the first origin", async () => {
    const { base } = await start(options);
    for (const path of ["/", "/sign-in", "/demo?x=1", `/orgs/${ORG_ID}`, "/app.js", "/nope"]) {
      const r = await get(base, path, "old.example.com");
      expect([path, r.status]).toEqual([path, 308]);
      expect(r.location).toBe(`https://new.example.com${path}`);
    }
    const head = await get(base, "/sign-in", "OLD.example.com:443", "HEAD");
    expect([head.status, head.location]).toEqual([308, "https://new.example.com/sign-in"]);
  });

  it("leaves the fragment to the browser: the Location carries none", async () => {
    const { base } = await start(options);
    const r = await get(base, "/reset-password", "old.example.com");
    expect(r.location).toBe("https://new.example.com/reset-password");
    expect(r.location).not.toContain("#");
  });

  it("never redirects /api, /healthz, writes, the canonical host or hosts that are not listed", async () => {
    const { base } = await start(options);
    expect((await get(base, "/healthz", "old.example.com")).status).toBe(200);
    expect((await get(base, "/api/me", "old.example.com")).status).toBe(401);
    expect((await get(base, "/api/nothing", "old.example.com")).status).toBe(404);
    expect((await get(base, "/sign-in", "new.example.com")).status).toBe(200);
    expect((await get(base, "/sign-in", "another.example.org")).status).toBe(200);
    expect((await get(base, "/sign-in", "")).status).toBe(200);
    // A write on the old host still reaches the API (here it answers 400 for its empty body), unchanged.
    const write = await get(base, "/api/auth/login", "old.example.com", "POST");
    expect([write.status, write.location]).toEqual([400, undefined]);
  });

  it("cannot be steered to another host by a crafted path", async () => {
    const { base } = await start(options);
    for (const path of ["//evil.com/x", "/\\evil.com", "///evil.com", "/%2f%2fevil.com"]) {
      const r = await get(base, path, "old.example.com");
      expect(r.status).toBe(308);
      expect(new URL(r.location ?? "").origin).toBe("https://new.example.com");
    }
  });

  it("does nothing when no legacy host is set (the default)", async () => {
    const { base } = await start({ origins: options.origins });
    expect((await get(base, "/sign-in", "old.example.com")).status).toBe(200);
  });
});
