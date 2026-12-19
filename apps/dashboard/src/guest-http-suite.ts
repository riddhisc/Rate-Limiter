/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
// Guest organizations (ADR-022) over HTTP. Shared by the in-memory run (guest-http.test.ts) and the
// Postgres run, so the same promises are checked against both stores.
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane, GUEST_LIMITS, type ControlStore } from "@gatekeeper/control-plane";
import type { DataPlanePublisher, KeyProjection, ProjectConfig } from "@riddhisc/gatekeeper-core";
import { createApp } from "./app.js";
import type { AuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { reapGuests, SAMPLE_RULES } from "./guest.js";
import type { Mailer } from "./mailer.js";

const PASSWORD = "a long enough password";
/** Organization slugs are unique across the database, so each use gets its own. */
const slug = (prefix: string): string => `${prefix}-${randomBytes(3).toString("hex")}`;

class RecordingPublisher implements DataPlanePublisher {
  snapshots: ProjectConfig[] = [];
  revoked: string[] = [];
  purged: string[] = [];
  failing = false;
  private check(): void {
    if (this.failing) throw new Error("redis down");
  }
  publishSnapshot(config: ProjectConfig): Promise<void> {
    this.check();
    this.snapshots.push(config);
    return Promise.resolve();
  }
  setKeyProjection(_hash: string, _projection: KeyProjection): Promise<void> {
    this.check();
    return Promise.resolve();
  }
  revokeKey(hash: string): Promise<void> {
    this.check();
    this.revoked.push(hash);
    return Promise.resolve();
  }
  purgeProject(projectId: string): Promise<void> {
    this.check();
    this.purged.push(projectId);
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

interface Reply {
  status: number;
  body: any;
  headers: Headers;
}
export interface Stores {
  readonly auth: AuthStore;
  readonly control: ControlStore;
}

async function boot(
  makeStores: () => Stores | Promise<Stores>,
  options: { demo?: { maxGuests?: number; startsPerHour?: number } | null } = {},
) {
  const clock = { now: 1_700_000_000_000 };
  const { auth: authStore, control } = await makeStores();
  const publisher = new RecordingPublisher();
  const mails: { to: string }[] = [];
  const mailer: Mailer = {
    send: (m) => {
      mails.push({ to: m.to });
      return Promise.resolve();
    },
  };
  const pending: Promise<void>[] = [];
  const cp = new ControlPlane({
    store: control,
    publisher,
    pepper: "pepper",
    clock: () => clock.now,
  });
  const auth = new AuthService({
    store: authStore,
    mailer,
    clock: () => clock.now,
    log: () => undefined,
  });
  const demo = options.demo === null ? undefined : (options.demo ?? {});
  const server: Server = createApp({
    cp,
    auth,
    secureCookies: false,
    requireVerifiedEmail: false,
    trustedProxyDepth: 1,
    clock: () => clock.now,
    log: () => undefined,
    settle: (work) => {
      pending.push(work);
    },
    ...(demo === undefined ? {} : { demo }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const call = async (
    method: string,
    path: string,
    init: { body?: unknown; cookie?: string; ip?: string } = {},
  ): Promise<Reply> => {
    const res = await fetch(base + path, {
      method,
      headers: {
        "x-forwarded-for": init.ip ?? "198.51.100.1",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.cookie === undefined
          ? {}
          : { cookie: init.cookie, "sec-fetch-site": "same-origin" }),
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
  const startGuest = async (ip = "198.51.100.1") => {
    const r = await call("POST", "/api/demo/start", { ip });
    const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    return { r, cookie, org: r.body?.org, project: r.body?.project };
  };
  const signUp = async (email: string): Promise<string> => {
    await call("POST", "/api/auth/signup", {
      body: { email, password: PASSWORD },
      ip: "203.0.113.9",
    });
    const login = await call("POST", "/api/auth/login", {
      body: { email, password: PASSWORD },
      ip: "203.0.113.9",
    });
    expect(login.status).toBe(200);
    return (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  };
  const reap = () => reapGuests({ auth, cp, log: () => undefined });
  const wait = async () => {
    await Promise.all(pending.splice(0));
  };
  return { clock, call, startGuest, signUp, reap, publisher, mails, cp, auth, wait, authStore };
}

export function describeGuestHttp(name: string, makeStores: () => Stores | Promise<Stores>): void {
  describe(`guest organizations (${name})`, () => {
    it("starts a guest session with one organization, one project and the sample rules", async () => {
      const h = await boot(makeStores);
      const { r, cookie } = await h.startGuest();
      expect(r.status).toBe(201);
      expect(cookie).toMatch(/^gk_session=/);
      expect(r.headers.get("set-cookie")).toMatch(/HttpOnly/);
      expect(r.body.user.guest.expiresAt).toBe(h.clock.now + GUEST_LIMITS.sessionMs);
      expect(r.body.user.email).toMatch(/^guest-[0-9a-f]{16}@guest\.invalid$/);
      expect(r.body.org.guest).toBe(true);
      const me = await h.call("GET", "/api/me", { cookie });
      expect(me.status).toBe(200);
      expect(me.body.user.guest.expiresAt).toBe(r.body.user.guest.expiresAt);
      expect(me.body.orgs).toHaveLength(1);
      const projects = await h.call("GET", `/api/orgs/${r.body.org.id}/projects`, { cookie });
      expect(projects.body.projects).toHaveLength(1);
      const rules = await h.call(
        "GET",
        `/api/orgs/${r.body.org.id}/projects/${r.body.project.id}/rules`,
        { cookie },
      );
      expect((rules.body.rules as { key: string }[]).map((x) => x.key).sort()).toEqual(
        SAMPLE_RULES.map((x) => x.id as string).sort(),
      );
      expect(h.publisher.snapshots.at(-1)?.guest).toBe(true);
    });

    it("has no password and no mailbox: nobody can sign in to it or get mail sent to it", async () => {
      const h = await boot(makeStores);
      const { r } = await h.startGuest();
      const email = r.body.user.email as string;
      for (const password of [PASSWORD, "", "!", "guest"])
        expect(
          (await h.call("POST", "/api/auth/login", { body: { email, password } })).status,
        ).toBe(401);
      expect((await h.call("POST", "/api/auth/forgot", { body: { email } })).status).toBe(202);
      await h.wait();
      expect(h.mails).toEqual([]);
      const signup = await h.call("POST", "/api/auth/signup", {
        body: { email: "someone@guest.invalid", password: PASSWORD },
      });
      expect(signup.status).toBe(400);
    });

    it("ends the session when the hour is up", async () => {
      const h = await boot(makeStores);
      const { cookie } = await h.startGuest();
      h.clock.now += GUEST_LIMITS.sessionMs - 1000;
      expect((await h.call("GET", "/api/me", { cookie })).status).toBe(200);
      h.clock.now += 2000;
      expect((await h.call("GET", "/api/me", { cookie })).status).toBe(401);
    });

    it("allows 3 starts per hour per address, groups an IPv6 /64 as one, and recovers after the hour", async () => {
      const h = await boot(makeStores);
      for (let i = 0; i < 3; i++) expect((await h.startGuest("192.0.2.7")).r.status).toBe(201);
      const fourth = await h.startGuest("192.0.2.7");
      expect(fourth.r.status).toBe(429);
      expect(Number(fourth.r.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await h.startGuest("192.0.2.8")).r.status).toBe(201); // a different address is fine
      for (let i = 0; i < 3; i++)
        expect((await h.startGuest(`2001:db8:1:2::${String(i + 1)}`)).r.status).toBe(201);
      expect((await h.startGuest("2001:db8:1:2:ffff::9")).r.status).toBe(429); // same /64
      h.clock.now += 3_600_001;
      expect((await h.startGuest("192.0.2.7")).r.status).toBe(201);
    });

    it("says the demo is full once the cap is reached, and has room again after clean-up", async () => {
      const h = await boot(makeStores, { demo: { maxGuests: 2, startsPerHour: 50 } });
      expect((await h.startGuest("192.0.2.1")).r.status).toBe(201);
      expect((await h.startGuest("192.0.2.2")).r.status).toBe(201);
      const full = await h.startGuest("192.0.2.3");
      expect(full.r.status).toBe(503);
      expect(full.r.body.error.code).toBe("demo_full");
      expect(full.r.body.error.message).toMatch(/full/);
      h.clock.now += GUEST_LIMITS.sessionMs + 1000;
      await h.reap();
      expect((await h.startGuest("192.0.2.3")).r.status).toBe(201);
    });

    it("does not overshoot the cap when starts arrive together", async () => {
      const h = await boot(makeStores, { demo: { maxGuests: 3, startsPerHour: 50 } });
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => h.startGuest(`192.0.2.${String(i + 10)}`)),
      );
      expect(results.filter((x) => x.r.status === 201)).toHaveLength(3);
      expect(results.filter((x) => x.r.status === 503)).toHaveLength(5);
    });

    it("takes only a small body on the open start route", async () => {
      const h = await boot(makeStores);
      const big = await h.call("POST", "/api/demo/start", { body: { pad: "x".repeat(9000) } });
      expect(big.status).toBe(413);
    });

    it("answers 404 when guest mode is switched off, and guests cannot be created another way", async () => {
      const h = await boot(makeStores, { demo: null });
      expect((await h.call("POST", "/api/demo/start")).status).toBe(404);
      expect((await h.call("GET", "/api/demo")).body.enabled).toBe(false);
    });

    it("refuses invites, member changes, second-factor setup, email sending and extra organizations", async () => {
      const h = await boot(makeStores);
      const { r, cookie } = await h.startGuest();
      const org = r.body.org.id as string;
      const blocked: [string, string, unknown?][] = [
        ["POST", "/api/mfa/setup"],
        ["POST", "/api/mfa/enable", { password: "x", code: "123456" }],
        ["POST", "/api/mfa/disable", { password: "x", code: "123456" }],
        ["POST", "/api/mfa/recovery-codes", { password: "x", code: "123456" }],
        ["POST", "/api/auth/resend-verification"],
        ["POST", "/api/orgs", { name: "Mine", slug: "mine-org" }],
        ["PUT", `/api/orgs/${org}/members/someone`, { role: "viewer" }],
        ["DELETE", `/api/orgs/${org}/members/${r.body.user.id}`],
      ];
      for (const [method, path, body] of blocked) {
        const res = await h.call(method, path, { cookie, ...(body === undefined ? {} : { body }) });
        expect([method + " " + path, res.status, res.body.error.code]).toEqual([
          method + " " + path,
          403,
          "guest_not_allowed",
        ]);
      }
      await h.wait();
      expect(h.mails).toEqual([]);
      const members = await h.call("GET", `/api/orgs/${org}/members`, { cookie });
      expect(members.body.members).toHaveLength(1);
    });

    it("refuses live keys and key rotation, and issues test keys scoped to the guest project", async () => {
      const h = await boot(makeStores);
      const { r, cookie } = await h.startGuest();
      const keys = `/api/orgs/${r.body.org.id}/projects/${r.body.project.id}/keys`;
      const live = await h.call("POST", keys, { cookie, body: { scopes: ["check"], env: "live" } });
      expect([live.status, live.body.error.code]).toEqual([403, "guest_not_allowed"]);
      const made = await h.call("POST", keys, { cookie, body: { scopes: ["check"], label: "t" } });
      expect(made.status).toBe(201);
      expect(made.body.key).toMatch(/^gk_test_/);
      const rotate = await h.call("POST", `${keys}/${made.body.apiKey.id}/rotate`, { cookie });
      expect([rotate.status, rotate.body.error.code]).toEqual([403, "guest_not_allowed"]);
    });

    it("enforces the fixed limits: projects, rules, keys and list entries", async () => {
      const h = await boot(makeStores);
      const { r, cookie } = await h.startGuest();
      const org = r.body.org.id as string;
      const proj = r.body.project.id as string;
      const base = `/api/orgs/${org}/projects`;
      // projects: 1 exists, 2 more allowed
      for (const slug of ["second", "third"])
        expect((await h.call("POST", base, { cookie, body: { slug, name: slug } })).status).toBe(
          201,
        );
      const fourth = await h.call("POST", base, { cookie, body: { slug: "fourth", name: "x" } });
      expect([fourth.status, fourth.body.error.code]).toEqual([403, "guest_limit"]);
      // rules: 3 seeded, 7 more allowed
      for (let i = 0; i < GUEST_LIMITS.rules - SAMPLE_RULES.length; i++)
        expect(
          (
            await h.call("POST", `${base}/${proj}/rules`, {
              cookie,
              body: {
                id: `r${String(i)}`,
                routes: ["/x"],
                algorithm: "fixed_window",
                limit: 5,
                windowMs: 60_000,
              },
            })
          ).status,
        ).toBe(201);
      const extra = await h.call("POST", `${base}/${proj}/rules`, {
        cookie,
        body: {
          id: "extra",
          routes: ["/x"],
          algorithm: "fixed_window",
          limit: 5,
          windowMs: 60_000,
        },
      });
      expect([extra.status, extra.body.error.code]).toEqual([403, "guest_limit"]);
      const long = await h.call("POST", `${base}/${proj}/rules`, {
        cookie,
        body: {
          id: "long",
          routes: ["/x"],
          algorithm: "fixed_window",
          limit: 5,
          windowMs: 7_200_000,
        },
      });
      expect(long.status).toBe(400);
      // keys
      for (let i = 0; i < GUEST_LIMITS.keys; i++)
        expect(
          (await h.call("POST", `${base}/${proj}/keys`, { cookie, body: { scopes: ["check"] } }))
            .status,
        ).toBe(201);
      const sixth = await h.call("POST", `${base}/${proj}/keys`, {
        cookie,
        body: { scopes: ["check"] },
      });
      expect([sixth.status, sixth.body.error.code]).toEqual([403, "guest_limit"]);
      // list entries
      const entries = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ type: "ip", value: `10.1.0.${String(i)}` }));
      const ok = await h.call("PUT", `${base}/${proj}/lists`, {
        cookie,
        body: { allowlist: entries(GUEST_LIMITS.listEntries), denylist: [] },
      });
      expect(ok.status).toBe(200);
      const over = await h.call("PUT", `${base}/${proj}/lists`, {
        cookie,
        body: { allowlist: entries(GUEST_LIMITS.listEntries), denylist: entries(1) },
      });
      expect([over.status, over.body.error.code]).toEqual([403, "guest_limit"]);
    });

    it("keeps guests apart from each other and from real accounts", async () => {
      const h = await boot(makeStores, { demo: { startsPerHour: 50 } });
      const a = await h.startGuest("192.0.2.1");
      const b = await h.startGuest("192.0.2.2");
      const real = await h.signUp("real@example.com");
      const realOrg = await h.call("POST", "/api/orgs", {
        cookie: real,
        body: { name: "Real", slug: slug("real-org") },
      });
      expect(realOrg.status).toBe(201);
      const probes = (org: string) => [
        ["GET", `/api/orgs/${org}/projects`],
        ["GET", `/api/orgs/${org}/audit`],
        ["GET", `/api/orgs/${org}/members`],
      ];
      for (const [cookie, org] of [
        [a.cookie, b.org.id],
        [b.cookie, a.org.id],
        [a.cookie, realOrg.body.org.id],
        [real, a.org.id],
      ] as [string, string][])
        for (const [method, path] of probes(org)) {
          const res = await h.call(method as string, path as string, { cookie });
          expect([path, res.status]).toEqual([path, 403]);
        }
      // and a guest cannot read another guest's project by id inside its own org
      const cross = await h.call("GET", `/api/orgs/${a.org.id}/projects/${b.project.id}`, {
        cookie: a.cookie,
      });
      expect(cross.status).toBe(404);
    });

    it("leaves normal accounts exactly as they were", async () => {
      const h = await boot(makeStores);
      const cookie = await h.signUp("normal@example.com");
      const me = await h.call("GET", "/api/me", { cookie });
      expect(me.body.user.guest).toBeUndefined();
      const org = await h.call("POST", "/api/orgs", {
        cookie,
        body: { name: "N", slug: slug("normal-org") },
      });
      expect(org.status).toBe(201);
      expect(org.body.org.guest).toBeUndefined();
      const base = `/api/orgs/${org.body.org.id}/projects`;
      for (let i = 0; i < GUEST_LIMITS.projects + 2; i++)
        expect(
          (await h.call("POST", base, { cookie, body: { slug: `p${String(i)}`, name: "P" } }))
            .status,
        ).toBe(201);
      const live = await h.call(
        "POST",
        `${base}/${(await h.call("GET", base, { cookie })).body.projects[0].id}/keys`,
        {
          cookie,
          body: { scopes: ["check"], env: "live" },
        },
      );
      expect(live.status).toBe(201);
      expect(live.body.key).toMatch(/^gk_live_/);
      expect(
        (
          await h.call("PUT", `/api/orgs/${org.body.org.id}/members/friend`, {
            cookie,
            body: { role: "viewer" },
          })
        ).status,
      ).toBe(200);
      expect((await h.call("POST", "/api/mfa/setup", { cookie })).status).not.toBe(403);
      await h.reap();
      expect((await h.call("GET", "/api/me", { cookie })).status).toBe(200);
    });

    it("deletes expired guests with everything they own, and nothing else", async () => {
      const h = await boot(makeStores, { demo: { startsPerHour: 50 } });
      const real = await h.signUp("real@example.com");
      const realOrg = await h.call("POST", "/api/orgs", {
        cookie: real,
        body: { name: "R", slug: slug("real-org") },
      });
      const realProject = await h.call("POST", `/api/orgs/${realOrg.body.org.id}/projects`, {
        cookie: real,
        body: { slug: "shop", name: "Shop" },
      });
      expect(realProject.status).toBe(201);

      const old = await h.startGuest("192.0.2.1");
      const keyRes = await h.call(
        "POST",
        `/api/orgs/${old.org.id}/projects/${old.project.id}/keys`,
        { cookie: old.cookie, body: { scopes: ["check"] } },
      );
      expect(keyRes.status).toBe(201);
      h.clock.now += 30 * 60_000;
      const fresh = await h.startGuest("192.0.2.2");
      h.clock.now += 31 * 60_000; // the first guest is now 61 minutes old, the second 31

      expect(await h.cp.systemCountGuestOrgs()).toBe(2);
      const result = await h.reap();
      expect(result).toEqual({ users: 1, orgs: 1 });
      expect(await h.cp.systemCountGuestOrgs()).toBe(1);

      // the expired guest: session, account, organization all gone; its key revoked, Redis purged
      expect((await h.call("GET", "/api/me", { cookie: old.cookie })).status).toBe(401);
      expect(h.publisher.revoked).toHaveLength(1);
      expect(h.publisher.purged).toEqual([old.project.id]);
      expect(await h.cp.listOrgs(old.r.body.user.id)).toEqual([]);
      expect(await h.authStore.findUserById(old.r.body.user.id)).toBeNull();

      // the live guest and the real account are untouched
      expect((await h.call("GET", "/api/me", { cookie: fresh.cookie })).status).toBe(200);
      expect(
        (await h.call("GET", `/api/orgs/${fresh.org.id}/projects`, { cookie: fresh.cookie })).body
          .projects,
      ).toHaveLength(1);
      expect((await h.call("GET", "/api/me", { cookie: real })).status).toBe(200);
      expect(
        (await h.call("GET", `/api/orgs/${realOrg.body.org.id}/projects`, { cookie: real })).body
          .projects,
      ).toHaveLength(1);

      // a second sweep has nothing left to do
      expect(await h.reap()).toEqual({ users: 0, orgs: 0 });
    });

    it("retries a guest whose clean-up failed, and never deletes it half way", async () => {
      const h = await boot(makeStores);
      const g = await h.startGuest();
      h.clock.now += GUEST_LIMITS.sessionMs + 1;
      h.publisher.failing = true;
      expect(await h.reap()).toEqual({ users: 0, orgs: 0 });
      expect(await h.cp.systemCountGuestOrgs()).toBe(1);
      expect(await h.authStore.findUserById(g.r.body.user.id)).not.toBeNull();
      h.publisher.failing = false;
      expect(await h.reap()).toEqual({ users: 1, orgs: 1 });
      expect(await h.cp.systemCountGuestOrgs()).toBe(0);
    });

    it("never deletes an account that is not an expired guest, even when asked to", async () => {
      const h = await boot(makeStores);
      const real = await h.signUp("real@example.com");
      const me = await h.call("GET", "/api/me", { cookie: real });
      const g = await h.startGuest();
      expect(await h.auth.deleteExpiredGuests([me.body.user.id, g.r.body.user.id])).toBe(0);
      expect(await h.authStore.findUserById(me.body.user.id)).not.toBeNull();
      expect(await h.authStore.findUserById(g.r.body.user.id)).not.toBeNull();
    });
  });
}
