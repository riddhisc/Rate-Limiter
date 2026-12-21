/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane, MemoryControlStore } from "@gatekeeper/control-plane";
import type { DataPlanePublisher } from "@riddhisc/gatekeeper-core";
import { COOKIE, createApp } from "./app.js";
import { MemoryAuthStore, type AuthStore } from "./auth-store.js";
import { AuthService, RESET_TTL_MS, VERIFY_TTL_MS, sessionHash } from "./auth.js";
import { ConsoleMailer, ResendMailer, createMailer, type Mail, type Mailer } from "./mailer.js";

const PASSWORD = "a long enough password";
const NEW_PASSWORD = "another long password";
const MINUTE = 60_000;

const publisher: DataPlanePublisher = {
  publishSnapshot: () => Promise.resolve(),
  setKeyProjection: () => Promise.resolve(),
  revokeKey: () => Promise.resolve(),
};

class Outbox implements Mailer {
  readonly sent: Mail[] = [];
  send(mail: Mail): Promise<void> {
    this.sent.push(mail);
    return Promise.resolve();
  }
}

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

async function start(
  options: { mailer?: Mailer; store?: AuthStore; requireVerified?: boolean; depth?: number } = {},
) {
  const clock = { now: 1_700_000_000_000 };
  const store = options.store ?? new MemoryAuthStore();
  const outbox = new Outbox();
  const pending: Promise<void>[] = [];
  const logged: unknown[][] = [];
  const auth = new AuthService({
    store,
    mailer: options.mailer ?? outbox,
    baseUrl: "https://dash.test/",
    clock: () => clock.now,
  });
  const server = createApp({
    cp: new ControlPlane({
      store: new MemoryControlStore(),
      publisher,
      pepper: "pepper",
      clock: () => clock.now,
    }),
    auth,
    secureCookies: false,
    requireVerifiedEmail: options.requireVerified ?? true,
    ...(options.depth === undefined ? {} : { trustedProxyDepth: options.depth }),
    clock: () => clock.now,
    log: (...args) => logged.push(args),
    settle: (work) => {
      pending.push(
        work.catch((error: unknown) => {
          logged.push(["send failed", error]);
        }),
      );
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(cookie === undefined ? {} : { cookie, "sec-fetch-site": "same-origin" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: (text === "" ? null : JSON.parse(text)) as any,
      headers: res.headers,
    };
  };
  const settled = async (): Promise<void> => {
    await Promise.all(pending.splice(0));
  };
  /** Registers (which sends the confirmation email), then signs in and returns the cookie. */
  const signUp = async (email: string): Promise<string> => {
    const r = await call("POST", "/api/auth/signup", { email, password: PASSWORD });
    expect(r.status).toBe(202);
    await settled();
    const login = await call("POST", "/api/auth/login", { email, password: PASSWORD });
    expect(login.status).toBe(200);
    return (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  };
  const forgot = async (email: string) => {
    const r = await call("POST", "/api/auth/forgot", { email });
    await settled();
    return r;
  };
  return { clock, store, outbox, logged, auth, call, signUp, forgot, settled };
}

const tokenIn = (mail: Mail | undefined): string => {
  const match = /\/(?:verify-email|reset-password)#token=([A-Za-z0-9_-]+)/.exec(mail?.text ?? "");
  if (match?.[1] === undefined) throw new Error("no link in the email");
  return match[1];
};

describe("emailed links", () => {
  it("put the token in the fragment only, never in the path or the query", async () => {
    const { outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    const links = outbox.sent
      .map((m) => /https?:\/\/\S+#token=\S+/.exec(m.text)?.[0])
      .filter((l): l is string => l !== undefined);
    expect(links).toHaveLength(2);
    for (const link of links) {
      const url = new URL(link);
      const token = url.hash.slice("#token=".length);
      expect(token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
      expect(url.search).toBe("");
      expect(url.pathname).not.toContain(token);
      expect(link.split("#")[0]).not.toContain(token);
      expect(["/verify-email", "/reset-password"]).toContain(url.pathname);
      expect(url.origin).toBe("https://dash.test");
    }
  });

  it("build from the first configured origin without doubling a trailing slash", async () => {
    const sent: string[] = [];
    const auth = new AuthService({
      store: new MemoryAuthStore(),
      baseUrl: "https://app.example.com/",
      mailer: {
        send: (m) => {
          sent.push(m.text);
          return Promise.resolve();
        },
      },
    });
    await auth.notifyAlreadyRegistered("someone@example.com");
    expect(sent[0]).toContain("https://app.example.com/sign-in");
    expect(sent[0]).not.toContain("//sign-in");
    expect(sent[0]).not.toContain("#/");
  });
});

describe("email confirmation", () => {
  it("signup emails a link, stores only a hash of the token, and the link works once", async () => {
    const { call, store, outbox, clock, signUp } = await start();
    const cookie = await signUp("ada@example.com");
    expect(outbox.sent).toHaveLength(1);
    expect(outbox.sent[0]?.to).toBe("ada@example.com");
    expect(outbox.sent[0]?.text).toContain("https://dash.test/verify-email#token=");
    const token = tokenIn(outbox.sent[0]);

    // The raw token is not what is stored; only its hash opens the record.
    expect(await store.consumeEmailToken(token, "verify", clock.now)).toBeNull();
    expect((await call("GET", "/api/me", undefined, cookie)).body.user.emailVerified).toBe(false);

    expect((await call("POST", "/api/auth/verify", { token })).status).toBe(200);
    expect((await call("GET", "/api/me", undefined, cookie)).body.user.emailVerified).toBe(true);
    const again = await call("POST", "/api/auth/verify", { token });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe("invalid_token");
  });

  it("rejects wrong, expired and other-purpose tokens", async () => {
    const { call, clock, outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    const token = tokenIn(outbox.sent[0]);

    for (const bad of ["", "nonsense", `${token}x`, token.slice(1), "a".repeat(300)]) {
      const r = await call("POST", "/api/auth/verify", { token: bad });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("invalid_token");
    }

    // A reset link is not a verification link, and trying it there does not use it up.
    await forgot("ada@example.com");
    const resetToken = tokenIn(outbox.sent[1]);
    expect((await call("POST", "/api/auth/verify", { token: resetToken })).status).toBe(400);
    expect(
      (await call("POST", "/api/auth/reset", { token: resetToken, password: NEW_PASSWORD })).status,
    ).toBe(200);
  });

  it("a verification link expires after 24 hours", async () => {
    const { call, clock, outbox, signUp } = await start();
    await signUp("ada@example.com");
    const token = tokenIn(outbox.sent[0]);
    clock.now += VERIFY_TTL_MS;
    const r = await call("POST", "/api/auth/verify", { token });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("invalid_token");
  });

  it("a verification link still works just before 24 hours", async () => {
    const { call, clock, outbox, signUp } = await start();
    await signUp("ada@example.com");
    const token = tokenIn(outbox.sent[0]);
    clock.now += VERIFY_TTL_MS - 1;
    expect((await call("POST", "/api/auth/verify", { token })).status).toBe(200);
  });

  it("resending makes the older link stop working", async () => {
    const { call, outbox, signUp, settled } = await start();
    const cookie = await signUp("ada@example.com");
    const first = tokenIn(outbox.sent[0]);
    expect((await call("POST", "/api/auth/resend-verification", {}, cookie)).status).toBe(202);
    await settled();
    expect(outbox.sent).toHaveLength(2);
    const second = tokenIn(outbox.sent[1]);
    expect((await call("POST", "/api/auth/verify", { token: first })).status).toBe(400);
    expect((await call("POST", "/api/auth/verify", { token: second })).status).toBe(200);
    // Already confirmed: another request sends nothing.
    await call("POST", "/api/auth/resend-verification", {}, cookie);
    await settled();
    expect(outbox.sent).toHaveLength(2);
    expect((await call("POST", "/api/auth/resend-verification", {})).status).toBe(401);
  });

  it("limits emails to three an hour for one mailbox, sign-up included", async () => {
    const { call, outbox, signUp, settled, clock } = await start();
    const cookie = await signUp("ada@example.com");
    for (let i = 0; i < 5; i++) {
      expect((await call("POST", "/api/auth/resend-verification", {}, cookie)).status).toBe(202);
      await settled();
    }
    expect(outbox.sent).toHaveLength(3); // the sign-up email counts as the first of the three
    clock.now += 61 * MINUTE;
    await call("POST", "/api/auth/resend-verification", {}, cookie);
    await settled();
    expect(outbox.sent).toHaveLength(4);
  });

  it("an unconfirmed account cannot create an organization until it confirms", async () => {
    const { call, outbox, signUp } = await start();
    const cookie = await signUp("ada@example.com");
    const blocked = await call("POST", "/api/orgs", { name: "Acme", slug: "acme" }, cookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("email_not_verified");
    await call("POST", "/api/auth/verify", { token: tokenIn(outbox.sent[0]) });
    expect((await call("POST", "/api/orgs", { name: "Acme", slug: "acme" }, cookie)).status).toBe(
      201,
    );
  });
});

describe("sign-up never reveals whether an address has an account", () => {
  it("answers a taken address like a new one, and mails the owner instead of creating anything", async () => {
    const { call, store, outbox, signUp, settled } = await start();
    await signUp("ada@example.com");
    outbox.sent.length = 0;
    const fresh = await call("POST", "/api/auth/signup", {
      email: "new@example.com",
      password: PASSWORD,
    });
    const taken = await call("POST", "/api/auth/signup", {
      email: "ADA@example.com",
      password: NEW_PASSWORD,
    });
    await settled();
    expect(taken.status).toBe(202);
    expect(taken.body).toEqual(fresh.body);
    expect(taken.headers.get("set-cookie")).toBeNull();
    expect(fresh.headers.get("set-cookie")).toBeNull();
    // The owner of the taken address is told, and the new password changed nothing.
    const notice = outbox.sent.find((m) => m.to === "ada@example.com");
    expect(notice?.subject).toBe("You already have a Gatekeeper account");
    expect(notice?.text).toContain("https://dash.test/sign-in");
    expect(notice?.text).not.toContain("token=");
    expect(outbox.sent.find((m) => m.to === "new@example.com")?.text).toContain(
      "/verify-email#token=",
    );
    expect(
      (await call("POST", "/api/auth/login", { email: "ada@example.com", password: NEW_PASSWORD }))
        .status,
    ).toBe(401);
    expect(
      (await call("POST", "/api/auth/login", { email: "ada@example.com", password: PASSWORD }))
        .status,
    ).toBe(200);
    expect(await store.findUserByEmail("ada@example.com")).not.toBeNull();
  });

  it("does not flood one mailbox through sign-up, and the answer stays the same", async () => {
    const { call, outbox, settled } = await start();
    const answers = [];
    for (let i = 0; i < 5; i++)
      answers.push(
        await call("POST", "/api/auth/signup", { email: "ada@example.com", password: PASSWORD }),
      );
    await settled();
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([202]));
    expect(outbox.sent).toHaveLength(3);
  });
});

describe("password reset", () => {
  it("answers the same for an account and for an unknown address", async () => {
    const { call, outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    outbox.sent.length = 0;
    const known = await forgot("ada@example.com");
    const unknown = await forgot("nobody@example.com");
    const garbage = await forgot("not an email at all");
    expect([known.status, unknown.status, garbage.status]).toEqual([202, 202, 202]);
    expect(known.body).toEqual(unknown.body);
    expect(known.body).toEqual(garbage.body);
    expect(outbox.sent).toHaveLength(1);
    expect(outbox.sent[0]?.to).toBe("ada@example.com");
    expect((await call("POST", "/api/auth/forgot", {})).status).toBe(400);
  });

  it("sets the password, ends every session, and the link works once", async () => {
    const { call, outbox, signUp, forgot } = await start();
    const first = await signUp("ada@example.com");
    const second = (
      await call("POST", "/api/auth/login", { email: "ada@example.com", password: PASSWORD })
    ).headers.get("set-cookie");
    expect(second).toContain(COOKIE);
    outbox.sent.length = 0;
    await forgot("ada@example.com");
    const token = tokenIn(outbox.sent[0]);
    expect(outbox.sent[0]?.text).toContain("https://dash.test/reset-password#token=");

    const done = await call("POST", "/api/auth/reset", { token, password: NEW_PASSWORD });
    expect(done.status).toBe(200);
    expect(done.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await call("GET", "/api/me", undefined, first)).status).toBe(401);
    expect(
      (await call("POST", "/api/auth/login", { email: "ada@example.com", password: PASSWORD }))
        .status,
    ).toBe(401);
    expect(
      (await call("POST", "/api/auth/login", { email: "ada@example.com", password: NEW_PASSWORD }))
        .status,
    ).toBe(200);

    const reused = await call("POST", "/api/auth/reset", {
      token,
      password: "yet another password",
    });
    expect(reused.status).toBe(400);
    expect(reused.body.error.code).toBe("invalid_token");
    // The reuse did not change the password.
    expect(
      (await call("POST", "/api/auth/login", { email: "ada@example.com", password: NEW_PASSWORD }))
        .status,
    ).toBe(200);
  });

  it("rejects wrong tokens", async () => {
    const { call, outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    const token = tokenIn(outbox.sent[1]);
    for (const bad of ["", "nonsense", `${token}x`, token.slice(1), "a".repeat(300)]) {
      const r = await call("POST", "/api/auth/reset", { token: bad, password: NEW_PASSWORD });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("invalid_token");
    }
    // A verification link cannot reset a password.
    const verifyToken = tokenIn(outbox.sent[0]);
    expect(
      (await call("POST", "/api/auth/reset", { token: verifyToken, password: NEW_PASSWORD }))
        .status,
    ).toBe(400);
    expect((await call("POST", "/api/auth/verify", { token: verifyToken })).status).toBe(200);
  });

  it("expires after 30 minutes", async () => {
    const { call, outbox, clock, signUp, forgot } = await start();
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    const late = tokenIn(outbox.sent[1]);
    clock.now += RESET_TTL_MS; // exactly at the limit is already expired
    const r = await call("POST", "/api/auth/reset", { token: late, password: NEW_PASSWORD });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("invalid_token");

    clock.now += 61 * MINUTE; // the per-mailbox limit has passed too
    await forgot("ada@example.com");
    const fresh = tokenIn(outbox.sent[2]);
    clock.now += RESET_TTL_MS - 1;
    expect(
      (await call("POST", "/api/auth/reset", { token: fresh, password: NEW_PASSWORD })).status,
    ).toBe(200);
  });

  it("a newer link cancels the older one", async () => {
    const { call, outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    await forgot("ada@example.com");
    const [older, newer] = [tokenIn(outbox.sent[1]), tokenIn(outbox.sent[2])];
    expect(
      (await call("POST", "/api/auth/reset", { token: older, password: NEW_PASSWORD })).status,
    ).toBe(400);
    expect(
      (await call("POST", "/api/auth/reset", { token: newer, password: NEW_PASSWORD })).status,
    ).toBe(200);
  });

  it("a common password, or the address itself, is refused without using up the link", async () => {
    const { call, outbox, signUp, forgot } = await start();
    await signUp("averylongmailbox@example.com");
    await forgot("averylongmailbox@example.com");
    const token = tokenIn(outbox.sent[1]);
    for (const weak of ["1234567890", "averylongmailbox", "AVeryLongMailbox@example.com"]) {
      const r = await call("POST", "/api/auth/reset", { token, password: weak });
      expect(r.status).toBe(400);
      expect(r.body.error.issues[0].path).toBe("password");
    }
    expect((await call("POST", "/api/auth/reset", { token, password: NEW_PASSWORD })).status).toBe(
      200,
    );
  });

  it("a weak new password is refused without using up the link", async () => {
    const { call, outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    const token = tokenIn(outbox.sent[1]);
    const weak = await call("POST", "/api/auth/reset", { token, password: "short" });
    expect(weak.status).toBe(400);
    expect(weak.body.error.issues[0].path).toBe("password");
    expect((await call("POST", "/api/auth/reset", { token, password: NEW_PASSWORD })).status).toBe(
      200,
    );
  });

  it("cancels every other emailed link and confirms the address", async () => {
    const { call, outbox, store, clock, signUp, forgot } = await start();
    const cookie = await signUp("ada@example.com");
    const verifyToken = tokenIn(outbox.sent[0]);
    await forgot("ada@example.com");
    const token = tokenIn(outbox.sent[1]);
    await call("POST", "/api/auth/reset", { token, password: NEW_PASSWORD });
    expect((await call("POST", "/api/auth/verify", { token: verifyToken })).status).toBe(400);
    const login = await call("POST", "/api/auth/login", {
      email: "ada@example.com",
      password: NEW_PASSWORD,
    });
    const fresh = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect((await call("GET", "/api/me", undefined, fresh)).body.user.emailVerified).toBe(true);
    expect((await call("GET", "/api/me", undefined, cookie)).status).toBe(401);
    expect(await store.deleteExpiredEmailTokens(clock.now + 365 * 86_400_000)).toBe(0);
  });

  it("only one of two simultaneous requests with the same link succeeds", async () => {
    const { auth, outbox, signUp, forgot } = await start();
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    const token = tokenIn(outbox.sent[1]);
    const results = await Promise.all([
      auth.resetPassword(token, NEW_PASSWORD),
      auth.resetPassword(token, "a different password!"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("checks the stored hash against the token in the service as well", async () => {
    const real = new MemoryAuthStore();
    const store: AuthStore = Object.create(real) as AuthStore;
    // A store that claims a token but hands back a record for a different hash must not be trusted.
    store.consumeEmailToken = async (hash, purpose, now) => {
      const record = await real.consumeEmailToken(hash, purpose, now);
      return record === null ? null : { ...record, tokenHash: sessionHash("something else") };
    };
    const { auth, outbox, signUp, forgot } = await start({ store });
    await signUp("ada@example.com");
    await forgot("ada@example.com");
    expect(await auth.resetPassword(tokenIn(outbox.sent[1]), NEW_PASSWORD)).toBe(false);
  });
});

describe("limits and failures", () => {
  it("sends at most three reset emails an hour to one mailbox, silently", async () => {
    const { outbox, signUp, forgot, clock } = await start();
    await signUp("ada@example.com");
    outbox.sent.length = 0;
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push(await forgot("ada@example.com"));
    expect(answers.map((a) => a.status)).toEqual([202, 202, 202, 202, 202]);
    expect(outbox.sent).toHaveLength(2); // sign-up already used one of the three
    clock.now += 61 * MINUTE;
    await forgot("ada@example.com");
    expect(outbox.sent).toHaveLength(3);
  });

  it("a request from an address that is over its own limit does not use up the mailbox's", async () => {
    const { call, outbox, settled } = await start({ depth: 1 });
    const from = (ip: string, email: string) =>
      call("POST", "/api/auth/forgot", { email }, undefined, { "x-forwarded-for": ip });
    // An attacker's address spends its 10 requests on other mailboxes, then keeps hammering.
    for (let i = 0; i < 10; i++) await from("203.0.113.7", `x${String(i)}@example.com`);
    for (let i = 0; i < 5; i++)
      expect((await from("203.0.113.7", "victim@example.com")).status).toBe(429);
    await settled();
    // None of that counted against the victim's mailbox, so a request from elsewhere still sends.
    outbox.sent.length = 0;
    // (the victim needs an account for a mail to exist)
    await call("POST", "/api/auth/signup", { email: "victim@example.com", password: PASSWORD });
    await settled();
    outbox.sent.length = 0;
    await from("198.51.100.8", "victim@example.com");
    await settled();
    expect(outbox.sent).toHaveLength(1);
    expect(outbox.sent[0]?.to).toBe("victim@example.com");
  });

  it("limits are counted per IPv6 /64, not per address", async () => {
    const { call } = await start({ depth: 1 });
    const from = (ip: string, email: string) =>
      call("POST", "/api/auth/forgot", { email }, undefined, { "x-forwarded-for": ip });
    for (let i = 0; i < 5; i++) await from("2001:db8:5:6::1", `a${String(i)}@example.com`);
    for (let i = 0; i < 5; i++) await from("2001:db8:5:6:9::2", `b${String(i)}@example.com`);
    expect((await from("2001:db8:5:6:7:7:7:7", "c@example.com")).status).toBe(429);
  });

  it("limits one address to 10 requests an hour", async () => {
    const { call, outbox } = await start();
    for (let i = 0; i < 10; i++)
      expect(
        (await call("POST", "/api/auth/forgot", { email: `u${String(i)}@example.com` })).status,
      ).toBe(202);
    const blocked = await call("POST", "/api/auth/forgot", { email: "another@example.com" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).not.toBeNull();
    expect(outbox.sent).toHaveLength(0);
  });

  it("limits link submissions per address", async () => {
    const { call } = await start();
    for (let i = 0; i < 20; i++)
      expect((await call("POST", "/api/auth/verify", { token: `guess${String(i)}` })).status).toBe(
        400,
      );
    expect((await call("POST", "/api/auth/verify", { token: "guess" })).status).toBe(429);
    expect(
      (await call("POST", "/api/auth/reset", { token: "guess", password: NEW_PASSWORD })).status,
    ).toBe(429);
  });

  it("a failing mail service does not change the answer or leak into it", async () => {
    const failing: Mailer = { send: () => Promise.reject(new Error("mail service down")) };
    const { call, logged, settled } = await start({ mailer: failing });
    const signup = await call("POST", "/api/auth/signup", {
      email: "ada@example.com",
      password: PASSWORD,
    });
    expect(signup.status).toBe(202);
    const forgot = await call("POST", "/api/auth/forgot", { email: "ada@example.com" });
    expect(forgot.status).toBe(202);
    await settled();
    expect(logged.length).toBe(2);
    expect(JSON.stringify(forgot.body)).not.toContain("down");
  });
});

describe("the email sender", () => {
  it("console mode is for development only", () => {
    expect(createMailer({})).toBeInstanceOf(ConsoleMailer);
    expect(createMailer({ NODE_ENV: "development" })).toBeInstanceOf(ConsoleMailer);
    expect(() => createMailer({ NODE_ENV: "production" })).toThrow(/RESEND_API_KEY is required/);
    expect(() => createMailer({ NODE_ENV: "production", RESEND_API_KEY: "  " })).toThrow(
      /RESEND_API_KEY is required/,
    );
    // Render sets RENDER=true, so a forgotten NODE_ENV still counts as production.
    expect(() => createMailer({ RENDER: "true" })).toThrow(/RESEND_API_KEY is required/);
  });

  it("uses Resend when a key is set, and needs a sender address with it", () => {
    expect(() => createMailer({ RESEND_API_KEY: "re_123" })).toThrow(/EMAIL_FROM/);
    expect(
      createMailer({ NODE_ENV: "production", RESEND_API_KEY: "re_123", EMAIL_FROM: "G <a@b.co>" }),
    ).toBeInstanceOf(ResendMailer);
  });

  it("posts the email to Resend and reports failure without leaking the message", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fetchStub = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response("{}", { status }));
    }) as unknown as typeof fetch;
    const mailer = new ResendMailer({ apiKey: "re_key", from: "G <a@b.co>", fetch: fetchStub });
    const mail = {
      to: "ada@example.com",
      subject: "Hi",
      text: "link https://x/reset-password#token=SECRET",
    };
    await mailer.send(mail);
    expect(calls[0]?.url).toBe("https://api.resend.com/emails");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer re_key");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      from: "G <a@b.co>",
      to: ["ada@example.com"],
      subject: "Hi",
      text: mail.text,
    });
    status = 422;
    const error = await mailer.send(mail).catch((e: unknown) => e as Error);
    expect(String(error)).toContain("HTTP 422");
    expect(String(error)).not.toContain("SECRET");
    expect(String(error)).not.toContain("ada@example.com");
  });

  it("console mode prints the message", async () => {
    const lines: string[] = [];
    await new ConsoleMailer((l) => lines.push(l)).send({
      to: "a@b.co",
      subject: "S",
      text: "body",
    });
    expect(lines.join("\n")).toContain("a@b.co");
    expect(lines.join("\n")).toContain("body");
  });
});
