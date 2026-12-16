/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane, MemoryControlStore } from "@gatekeeper/control-plane";
import type { DataPlanePublisher } from "@riddhisc/gatekeeper-core";
import { createApp, COOKIE } from "./app.js";
import { MemoryAuthStore, type AuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { SecretBox } from "./mfa-crypto.js";
import { base32Decode, hotp, stepAt } from "./totp.js";

const PASSWORD = "a long enough password";
const publisher: DataPlanePublisher = {
  publishSnapshot: () => Promise.resolve(),
  setKeyProjection: () => Promise.resolve(),
  revokeKey: () => Promise.resolve(),
};
const box = (): SecretBox => new SecretBox(new Map([[1, Buffer.alloc(32, 7)]]), 1);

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

export interface Harness {
  readonly clock: { now: number };
  readonly store: AuthStore;
  readonly sleeps: number[];
  call(
    method: string,
    path: string,
    init?: { body?: unknown; cookie?: string; headers?: Record<string, string> },
  ): Promise<Reply>;
  /** Creates an account and signs in. Returns the session cookie. */
  signUp(email: string): Promise<string>;
  /** The code the authenticator app would show at the harness clock, `offset` steps away. */
  codeFor(secret: string, offset?: number): string;
  /** Turns two-step sign-in on for a new account. */
  enrol(email: string): Promise<{ cookie: string; secret: string; recoveryCodes: string[] }>;
}

export async function startMfa(
  makeStore: () => AuthStore | Promise<AuthStore>,
  options: { withKey?: boolean; depth?: number; guessLimitPerAccount?: number } = {},
): Promise<Harness> {
  const clock = { now: 1_700_000_000_000 };
  const sleeps: number[] = [];
  const store = await makeStore();
  const cp = new ControlPlane({
    store: new MemoryControlStore(),
    publisher,
    pepper: "pepper",
    clock: () => clock.now,
  });
  const auth = new AuthService({
    store,
    clock: () => clock.now,
    ...(options.withKey === false ? {} : { mfa: box() }),
  });
  const server = createApp({
    cp,
    auth,
    secureCookies: false,
    requireVerifiedEmail: false,
    clock: () => clock.now,
    log: () => undefined,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...(options.depth === undefined ? {} : { trustedProxyDepth: options.depth }),
    ...(options.guessLimitPerAccount === undefined
      ? {}
      : { guessLimitPerAccount: options.guessLimitPerAccount }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  const call: Harness["call"] = async (method, path, init = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.cookie === undefined
          ? {}
          : { cookie: init.cookie, "sec-fetch-site": "same-origin" }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? null : JSON.parse(text),
      headers: res.headers,
    };
  };
  const cookieOf = (r: Reply): string => (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const signUp = async (email: string): Promise<string> => {
    await call("POST", "/api/auth/signup", { body: { email, password: PASSWORD } });
    const login = await call("POST", "/api/auth/login", { body: { email, password: PASSWORD } });
    expect(login.status).toBe(200);
    return cookieOf(login);
  };
  const codeFor = (secret: string, offset = 0): string =>
    hotp(base32Decode(secret), stepAt(clock.now) + offset);
  const enrol: Harness["enrol"] = async (email) => {
    const cookie = await signUp(email);
    const setup = await call("POST", "/api/mfa/setup", { cookie });
    expect(setup.status).toBe(200);
    const secret = setup.body.secret as string;
    const enable = await call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: PASSWORD, code: codeFor(secret) },
    });
    expect(enable.status).toBe(200);
    // The code that enabled it is used up: move to the next step so later sign-ins can use a new one.
    clock.now += 30_000;
    return { cookie, secret, recoveryCodes: enable.body.recoveryCodes as string[] };
  };
  return { clock, store, sleeps, call, signUp, codeFor, enrol };
}

export const cookieValue = (r: Reply): string =>
  (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

describe("two-step sign-in over HTTP (in-memory store)", () => {
  const make = (): AuthStore => new MemoryAuthStore();

  it("set-up does nothing until a code is confirmed, then /api/me reports it", async () => {
    const h = await startMfa(make);
    const cookie = await h.signUp("ada@example.com");
    expect((await h.call("GET", "/api/me", { cookie })).body.mfaEnabled).toBe(false);
    const setup = await h.call("POST", "/api/mfa/setup", { cookie });
    expect(setup.status).toBe(200);
    expect(setup.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.body.otpauthUri).toContain("otpauth://totp/");
    expect(setup.body.otpauthUri).toContain(`secret=${String(setup.body.secret)}`);
    expect((await h.call("GET", "/api/me", { cookie })).body.mfaEnabled).toBe(false);
    // A pending secret does not change sign-in.
    const login = await h.call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(login.status).toBe(200);
    expect(login.body.user.email).toBe("ada@example.com");
    const enable = await h.call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: PASSWORD, code: h.codeFor(setup.body.secret) },
    });
    expect(enable.status).toBe(200);
    expect(enable.body.recoveryCodes).toHaveLength(10);
    expect((await h.call("GET", "/api/me", { cookie })).body.mfaEnabled).toBe(true);
  });

  it("stores the secret encrypted, never as the base32 text", async () => {
    const h = await startMfa(make);
    const { secret } = await h.enrol("ada@example.com");
    const record = await h.store.getMfa(
      (await h.store.findUserByEmail("ada@example.com"))?.id ?? "",
    );
    expect(record?.secretCiphertext).not.toContain(secret);
    expect(record?.enabledAt).not.toBe(null);
  });

  it("set-up again replaces a pending secret but never an enabled one", async () => {
    const h = await startMfa(make);
    const cookie = await h.signUp("ada@example.com");
    const first = await h.call("POST", "/api/mfa/setup", { cookie });
    const second = await h.call("POST", "/api/mfa/setup", { cookie });
    expect(second.body.secret).not.toBe(first.body.secret);
    // Only the newer secret confirms.
    const stale = await h.call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: PASSWORD, code: h.codeFor(first.body.secret) },
    });
    expect(stale.status).toBe(403);
    const ok = await h.call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: PASSWORD, code: h.codeFor(second.body.secret) },
    });
    expect(ok.status).toBe(200);
    const again = await h.call("POST", "/api/mfa/setup", { cookie });
    expect(again.status).toBe(409);
  });

  it("enabling needs the password and a right code, and changes nothing otherwise", async () => {
    const h = await startMfa(make);
    const cookie = await h.signUp("ada@example.com");
    const { body } = await h.call("POST", "/api/mfa/setup", { cookie });
    const wrongPassword = await h.call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: "not the password", code: h.codeFor(body.secret) },
    });
    const wrongCode = await h.call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: PASSWORD, code: "000000" },
    });
    expect(wrongPassword.status).toBe(403);
    expect(wrongCode.status).toBe(403);
    expect(wrongPassword.body).toEqual(wrongCode.body); // says nothing about which was wrong
    expect((await h.call("GET", "/api/me", { cookie })).body.mfaEnabled).toBe(false);
    expect((await h.call("POST", "/api/mfa/enable", { body: {} })).status).toBe(401);
  });

  it("enabling ends every other session and keeps this one", async () => {
    const h = await startMfa(make);
    const cookie = await h.signUp("ada@example.com");
    const other = cookieValue(
      await h.call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password: PASSWORD },
      }),
    );
    const { body } = await h.call("POST", "/api/mfa/setup", { cookie });
    await h.call("POST", "/api/mfa/enable", {
      cookie,
      body: { password: PASSWORD, code: h.codeFor(body.secret) },
    });
    expect((await h.call("GET", "/api/me", { cookie })).status).toBe(200);
    expect((await h.call("GET", "/api/me", { cookie: other })).status).toBe(401);
  });

  it("a correct password alone opens no session once two-step sign-in is on", async () => {
    const h = await startMfa(make);
    const { secret } = await h.enrol("ada@example.com");
    const first = await h.call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("set-cookie")).toBeNull();
    expect(first.body.user).toBeUndefined();
    expect(first.body.mfaRequired).toBe(true);
    expect(first.body.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const second = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge: first.body.challenge, code: h.codeFor(secret) },
    });
    expect(second.status).toBe(200);
    expect(second.body.user.email).toBe("ada@example.com");
    expect(second.headers.get("set-cookie")).toContain(`${COOKIE}=`);
    const me = await h.call("GET", "/api/me", { cookie: cookieValue(second) });
    expect(me.body.mfaEnabled).toBe(true);
  });

  it("a wrong password looks the same with or without two-step sign-in", async () => {
    const h = await startMfa(make);
    await h.enrol("ada@example.com");
    await h.signUp("plain@example.com");
    const withMfa = await h.call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: "wrong password here" },
    });
    const without = await h.call("POST", "/api/auth/login", {
      body: { email: "plain@example.com", password: "wrong password here" },
    });
    const unknown = await h.call("POST", "/api/auth/login", {
      body: { email: "nobody@example.com", password: "wrong password here" },
    });
    for (const r of [withMfa, without, unknown]) expect(r.status).toBe(401);
    expect(withMfa.body).toEqual(without.body);
    expect(withMfa.body).toEqual(unknown.body);
  });

  it("an account without two-step sign-in signs in as before, with no new fields", async () => {
    const h = await startMfa(make);
    await h.signUp("plain@example.com");
    const login = await h.call("POST", "/api/auth/login", {
      body: { email: "plain@example.com", password: PASSWORD },
    });
    expect(Object.keys(login.body)).toEqual(["user"]);
    expect(login.headers.get("set-cookie")).toContain(`${COOKIE}=`);
  });

  it("every second-step failure gives the same answer", async () => {
    const h = await startMfa(make);
    const { secret } = await h.enrol("ada@example.com");
    const start = async (): Promise<string> =>
      (
        await h.call("POST", "/api/auth/login", {
          body: { email: "ada@example.com", password: PASSWORD },
        })
      ).body.challenge as string;
    const wrongCode = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge: await start(), code: "000000" },
    });
    const unknownChallenge = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge: "x".repeat(43), code: h.codeFor(secret) },
    });
    const expired = await start();
    h.clock.now += 5 * 60_000 + 1000;
    const late = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge: expired, code: h.codeFor(secret) },
    });
    for (const r of [wrongCode, unknownChallenge, late]) expect(r.status).toBe(401);
    expect(wrongCode.body).toEqual(unknownChallenge.body);
    expect(wrongCode.body).toEqual(late.body);
    expect(wrongCode.body.error.code).toBe("invalid_code");
  });

  it("a challenge works once", async () => {
    const h = await startMfa(make);
    const { secret } = await h.enrol("ada@example.com");
    const challenge = (
      await h.call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password: PASSWORD },
      })
    ).body.challenge as string;
    const code = h.codeFor(secret);
    expect(
      (await h.call("POST", "/api/auth/login/mfa", { body: { challenge, code } })).status,
    ).toBe(200);
    expect(
      (await h.call("POST", "/api/auth/login/mfa", { body: { challenge, code } })).status,
    ).toBe(401);
  });

  it("five wrong codes use up a challenge, even for the right code afterwards", async () => {
    const h = await startMfa(make);
    const { secret } = await h.enrol("ada@example.com");
    const challenge = (
      await h.call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password: PASSWORD },
      })
    ).body.challenge as string;
    for (let i = 0; i < 5; i += 1)
      expect(
        (await h.call("POST", "/api/auth/login/mfa", { body: { challenge, code: "000000" } }))
          .status,
      ).toBe(401);
    const right = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, code: h.codeFor(secret) },
    });
    expect(right.status).toBe(401);
    expect(right.headers.get("set-cookie")).toBeNull();
  });

  it("a challenge is bound to the address that got it", async () => {
    const h = await startMfa(make, { depth: 1 });
    const { secret } = await h.enrol("ada@example.com");
    const challenge = (
      await h.call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password: PASSWORD },
        headers: { "x-forwarded-for": "203.0.113.5" },
      })
    ).body.challenge as string;
    const elsewhere = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, code: h.codeFor(secret) },
      headers: { "x-forwarded-for": "198.51.100.9" },
    });
    expect(elsewhere.status).toBe(401);
    const home = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, code: h.codeFor(secret) },
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(home.status).toBe(200);
  });

  it("wrong codes are rate limited per account and address, then answered 429", async () => {
    const h = await startMfa(make);
    await h.enrol("ada@example.com");
    const fresh = async (): Promise<string> =>
      (
        await h.call("POST", "/api/auth/login", {
          body: { email: "ada@example.com", password: PASSWORD },
        })
      ).body.challenge as string;
    let challenge = await fresh();
    for (let i = 0; i < 10; i += 1) {
      if (i > 0 && i % 5 === 0) challenge = await fresh();
      const r = await h.call("POST", "/api/auth/login/mfa", {
        body: { challenge, code: "000000" },
      });
      expect(r.status).toBe(401);
    }
    challenge = await fresh();
    const blocked = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, code: "000000" },
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("code failures count toward the all-addresses cap and slow the account down", async () => {
    const h = await startMfa(make, { guessLimitPerAccount: 3 });
    const { secret } = await h.enrol("ada@example.com");
    const challenge = (
      await h.call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password: PASSWORD },
      })
    ).body.challenge as string;
    expect(h.sleeps).toEqual([]);
    for (let i = 0; i < 3; i += 1)
      await h.call("POST", "/api/auth/login/mfa", { body: { challenge, code: "000000" } });
    // Three failures reached the cap, so the next attempt waits its turn behind the delay.
    const next = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, code: h.codeFor(secret) },
    });
    expect(next.status).toBe(200);
    expect(h.sleeps).toEqual([2000]);
  });

  it("refuses a malformed second step with a 400 and an exact set of fields", async () => {
    const h = await startMfa(make);
    const call = (body: unknown) => h.call("POST", "/api/auth/login/mfa", { body });
    expect((await call({ challenge: "x" })).status).toBe(400);
    expect((await call({ challenge: "x", code: "1", recoveryCode: "2" })).status).toBe(400);
    expect((await call({ code: "123456" })).status).toBe(400);
    expect((await call({ challenge: "x", code: 123456 })).status).toBe(400);
    expect((await call({ challenge: "x", code: "1".repeat(65) })).status).toBe(400);
  });

  it("disabling needs the password and a code, ends other sessions, and restores plain sign-in", async () => {
    const h = await startMfa(make);
    const { cookie, secret } = await h.enrol("ada@example.com");
    const wrong = await h.call("POST", "/api/mfa/disable", {
      cookie,
      body: { password: PASSWORD, code: "000000" },
    });
    expect(wrong.status).toBe(403);
    expect((await h.call("GET", "/api/me", { cookie })).body.mfaEnabled).toBe(true);
    const ok = await h.call("POST", "/api/mfa/disable", {
      cookie,
      body: { password: PASSWORD, code: h.codeFor(secret) },
    });
    expect(ok.status).toBe(200);
    expect((await h.call("GET", "/api/me", { cookie })).body.mfaEnabled).toBe(false);
    const login = await h.call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(login.body.user.email).toBe("ada@example.com");
    expect(
      (
        await h.call("POST", "/api/mfa/disable", {
          cookie,
          body: { password: PASSWORD, code: "1" },
        })
      ).status,
    ).toBe(409);
  });

  it("regenerating recovery codes replaces the old ones", async () => {
    const h = await startMfa(make);
    const { cookie, secret, recoveryCodes } = await h.enrol("ada@example.com");
    const fresh = await h.call("POST", "/api/mfa/recovery-codes", {
      cookie,
      body: { password: PASSWORD, code: h.codeFor(secret) },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.recoveryCodes).toHaveLength(10);
    const challenge = (
      await h.call("POST", "/api/auth/login", {
        body: { email: "ada@example.com", password: PASSWORD },
      })
    ).body.challenge as string;
    const old = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, recoveryCode: recoveryCodes[0] },
    });
    expect(old.status).toBe(401);
    const current = await h.call("POST", "/api/auth/login/mfa", {
      body: { challenge, recoveryCode: fresh.body.recoveryCodes[0] },
    });
    expect(current.status).toBe(200);
  });

  it("repeated wrong passwords on the settings routes are limited", async () => {
    const h = await startMfa(make);
    const cookie = await h.signUp("ada@example.com");
    await h.call("POST", "/api/mfa/setup", { cookie });
    for (let i = 0; i < 10; i += 1)
      expect(
        (
          await h.call("POST", "/api/mfa/enable", {
            cookie,
            body: { password: "nope nope nope", code: "000000" },
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await h.call("POST", "/api/mfa/enable", {
          cookie,
          body: { password: "nope nope nope", code: "000000" },
        })
      ).status,
    ).toBe(429);
  });

  it("without MFA_ENCRYPTION_KEY the settings answer 503 and nobody is let in on a password alone", async () => {
    const keyed = await startMfa(make);
    await keyed.enrol("ada@example.com");
    // Same data, a service that lost its key.
    const h = await startMfa(() => keyed.store, { withKey: false });
    const cookie = await h.signUp("plain@example.com");
    expect((await h.call("POST", "/api/mfa/setup", { cookie })).status).toBe(503);
    const login = await h.call("POST", "/api/auth/login", {
      body: { email: "ada@example.com", password: PASSWORD },
    });
    expect(login.status).toBe(503);
    expect(login.headers.get("set-cookie")).toBeNull();
  });
});
