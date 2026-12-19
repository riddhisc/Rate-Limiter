/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { execFileSync } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ControlPlane, PostgresControlStore } from "@gatekeeper/control-plane";
import type { DataPlanePublisher } from "@riddhisc/gatekeeper-core";
import { createApp } from "./app.js";
import { describeGuestHttp } from "./guest-http-suite.js";
import { describeMfaStore } from "./mfa-store-contract.js";
import { describeMfaHttp } from "./mfa-http-suite.js";
import { PostgresAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { toSqlPool } from "./pg-adapter.js";

/**
 * Real Postgres: accounts, sessions and the whole HTTP API on top of the Postgres stores.
 * CI provides DATABASE_URL (a superuser able to CREATE DATABASE). Without it this is skipped.
 */
const adminUrl = process.env.DATABASE_URL;
const suite = adminUrl === undefined ? describe.skip : describe;

const publisher: DataPlanePublisher = {
  publishSnapshot: () => Promise.resolve(),
  setKeyProjection: () => Promise.resolve(),
  revokeKey: () => Promise.resolve(),
};

function psql(url: string, sql: string): string {
  return execFileSync("psql", [url, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function failure(url: string, sql: string): string {
  try {
    psql(url, sql);
  } catch (error) {
    return String((error as { stderr?: unknown }).stderr ?? error);
  }
  throw new Error(`expected SQL to fail: ${sql}`);
}

/** Registers an account and signs in (sign-up itself opens no session). */
async function signUp(auth: AuthService, email: string, password: string) {
  const result = await auth.register(email, password);
  if (!result.created) throw new Error("expected a new account");
  return auth.login(email, password);
}

suite("dashboard on a real Postgres", () => {
  const dbName = `gk_dash_${randomBytes(4).toString("hex")}`;
  let url = "";
  let pool: InstanceType<typeof pg.Pool>;
  const clock = { now: 1_700_000_000_000 };

  beforeAll(async () => {
    const admin = new URL(adminUrl ?? "");
    psql(adminUrl ?? "", `CREATE DATABASE ${dbName}`);
    admin.pathname = `/${dbName}`;
    url = admin.toString();
    const script = fileURLToPath(
      new URL("../../../packages/db/scripts/migrate.sh", import.meta.url),
    );
    // Other test files create the shared role at the same moment; a collision is worth a retry.
    for (let attempt = 1; ; attempt++) {
      try {
        execFileSync("bash", [script], {
          env: { ...process.env, DATABASE_URL: url },
          stdio: "pipe",
        });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
    pool = new pg.Pool({ connectionString: url, max: 8 });
    pool.on("error", () => undefined);
  });

  afterAll(async () => {
    await pool.end();
    psql(adminUrl ?? "", `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  });

  it("stores accounts and sessions, and only hashes of session tokens", async () => {
    const auth = new AuthService({
      store: new PostgresAuthStore(toSqlPool(pool)),
      clock: () => clock.now,
    });
    const session = await signUp(auth, "Ada@Example.com", "a long enough password");
    expect((await auth.authenticate(session.token))?.email).toBe("ada@example.com");
    expect(psql(url, "SELECT token_hash FROM sessions")).not.toContain(session.token);
    expect(psql(url, "SELECT password_hash FROM users")).toMatch(/^scrypt\$/);
    expect((await auth.register("ada@example.com", "another long password")).created).toBe(false);
    const again = await auth.login("ADA@example.com", "a long enough password");
    expect(again.token).not.toBe(session.token);
    await auth.logout(session.token);
    expect(await auth.authenticate(session.token)).toBeNull();

    clock.now += 15 * 86_400_000;
    expect(await auth.authenticate(again.token)).toBeNull();
    expect(await auth.sweepExpired()).toBe(0); // authenticate already removed it
    await auth.login("ada@example.com", "a long enough password");
    clock.now += 15 * 86_400_000;
    expect(await auth.sweepExpired()).toBe(1);
  });

  it("the auth role can create accounts and change only a password and the confirmed time", () => {
    const as = (sql: string): string => failure(url, `SET ROLE gatekeeper_auth; ${sql}`);
    expect(as("UPDATE users SET email = 'x'")).toMatch(/permission denied/);
    expect(as("UPDATE users SET id = 'x'")).toMatch(/permission denied/);
    expect(as("UPDATE email_tokens SET user_id = 'x'")).toMatch(/permission denied/);
    expect(as("UPDATE sessions SET user_id = 'x'")).toMatch(/permission denied/);
    expect(as("SELECT * FROM api_keys")).toMatch(/permission denied/);
    expect(as("SELECT * FROM memberships")).toMatch(/permission denied/);
    expect(
      as("INSERT INTO users (id, email, password_hash) VALUES ('u', 'MiXed@Case.com', 'h')"),
    ).toMatch(/check constraint/);
  });

  it("the auth role can store second-factor data but not rewrite whose it is or touch accounts", () => {
    const as = (sql: string): string => failure(url, `SET ROLE gatekeeper_auth; ${sql}`);
    expect(as("UPDATE user_mfa SET user_id = 'x'")).toMatch(/permission denied/);
    expect(as("UPDATE mfa_recovery_codes SET user_id = 'x'")).toMatch(/permission denied/);
    expect(as("UPDATE mfa_recovery_codes SET code_hash = 'x'")).toMatch(/permission denied/);
    expect(
      as(
        "INSERT INTO user_mfa (user_id, secret_ciphertext, key_version) VALUES ('nobody', 'x', 0)",
      ),
    ).toMatch(/check constraint|violates/);
    expect(
      as(
        "INSERT INTO user_mfa (user_id, secret_ciphertext, key_version) VALUES ('nobody', 'x', 1)",
      ),
    ).toMatch(/foreign key/);
  });

  describeMfaStore("postgres store", () => new PostgresAuthStore(toSqlPool(pool)));

  // Guest organizations over HTTP on the real database. Each test starts from no guests and no
  // leftovers: guest organizations go through delete_guest_org(), the way the clean-up job does it.
  describeGuestHttp("postgres stores", () => {
    psql(url, "SELECT delete_guest_org(id) FROM organizations WHERE is_demo");
    psql(url, "DELETE FROM users");
    const sql = toSqlPool(pool);
    return {
      auth: new PostgresAuthStore(sql),
      control: new PostgresControlStore({ pool: sql, system: sql }),
    };
  });

  it("the auth role may delete only guests whose hour is up (row level security)", () => {
    psql(url, "SELECT delete_guest_org(id) FROM organizations WHERE is_demo");
    psql(url, "DELETE FROM users");
    psql(
      url,
      `INSERT INTO users (id, email, password_hash, is_demo, demo_expires_at) VALUES
         ('g-old', 'g-old@guest.invalid', '!', true, now() - interval '1 minute'),
         ('g-new', 'g-new@guest.invalid', '!', true, now() + interval '1 hour')`,
    );
    psql(
      url,
      "INSERT INTO users (id, email, password_hash) VALUES ('real', 'real@example.com', 'h')",
    );
    const as = (sql: string): string =>
      psql(url, `SET ROLE gatekeeper_auth; ${sql}`)
        .replace(/SET\n?/g, "")
        .trim();
    // a plain DELETE matches nothing it is not allowed to remove: only the expired guest goes
    as("DELETE FROM users");
    expect(psql(url, "SELECT string_agg(id, ',' ORDER BY id) FROM users")).toBe("g-new,real");
    expect(as("DELETE FROM users WHERE id = 'real'")).not.toMatch(/ERROR/);
    expect(psql(url, "SELECT count(*) FROM users WHERE id = 'real'")).toBe("1");
    // the demo flag and expiry stay a pair
    expect(
      failure(
        url,
        "INSERT INTO users (id, email, password_hash, is_demo) VALUES ('x','x@y.zz','h',true)",
      ),
    ).toMatch(/check constraint/);
    expect(
      failure(url, "SET ROLE gatekeeper_auth; UPDATE users SET is_demo = true WHERE id = 'real'"),
    ).toMatch(/permission denied/);
  });

  it("the guest flag of an organization or project cannot be switched off, and audit rows of real organizations stay", () => {
    const org =
      psql(
        url,
        "INSERT INTO organizations (name, slug, is_demo) VALUES ('G', 'guest-flag-1', true) RETURNING id",
      ).split("\n")[0] ?? "";
    expect(failure(url, `UPDATE organizations SET is_demo = false WHERE id = '${org}'`)).toMatch(
      /is_demo cannot be changed/,
    );
    const real =
      psql(
        url,
        "INSERT INTO organizations (name, slug) VALUES ('R', 'real-flag-1') RETURNING id",
      ).split("\n")[0] ?? "";
    expect(failure(url, `UPDATE organizations SET is_demo = true WHERE id = '${real}'`)).toMatch(
      /is_demo cannot be changed/,
    );
    psql(
      url,
      `INSERT INTO audit_log (org_id, actor_id, action, target_type, target_id) VALUES ('${real}', 'u', 'a', 't', 'x'), ('${org}', 'u', 'a', 't', 'x')`,
    );
    // a real organization's audit log cannot be deleted, not even by the owner; a guest's can
    expect(failure(url, `DELETE FROM audit_log WHERE org_id = '${real}'`)).toMatch(/append-only/);
    expect(failure(url, `UPDATE audit_log SET action = 'b' WHERE org_id = '${org}'`)).toMatch(
      /append-only/,
    );
    expect(
      failure(
        url,
        `SELECT delete_guest_org('${real}')::text; DELETE FROM audit_log WHERE org_id = '${real}'`,
      ),
    ).toMatch(/append-only/);
    expect(psql(url, `SELECT delete_guest_org('${real}')`)).toBe("f");
    expect(psql(url, `SELECT delete_guest_org('${org}')`)).toBe("t");
    expect(psql(url, `SELECT count(*) FROM audit_log WHERE org_id = '${real}'`)).toBe("1");
    expect(psql(url, `SELECT count(*) FROM organizations WHERE id IN ('${org}')`)).toBe("0");
    // no application role may call it or delete audit rows
    expect(failure(url, `SET ROLE gatekeeper_app; SELECT delete_guest_org('${org}')`)).toMatch(
      /permission denied/,
    );
    expect(failure(url, `SET ROLE gatekeeper_app; DELETE FROM audit_log`)).toMatch(
      /permission denied/,
    );
  });
  // The same two-step sign-in suite over HTTP, on the real database. Accounts are cleared first so
  // each test can reuse its email addresses.
  describeMfaHttp("postgres store", () => {
    psql(url, "DELETE FROM users");
    return new PostgresAuthStore(toSqlPool(pool));
  });

  it("tenant transactions cannot read or change accounts, sessions or emailed links", async () => {
    const forbidden = [
      "SELECT password_hash FROM users",
      "SELECT email FROM users",
      "SELECT count(*) FROM users",
      "SELECT token_hash FROM sessions",
      "SELECT token_hash FROM email_tokens",
      "UPDATE users SET password_hash = 'x'",
      "INSERT INTO users (id, email, password_hash) VALUES ('t', 't@example.com', 'x')",
      "DELETE FROM sessions",
      "SELECT secret_ciphertext FROM user_mfa",
      "SELECT count(*) FROM user_mfa",
      "SELECT code_hash FROM mfa_recovery_codes",
      "INSERT INTO user_mfa (user_id, secret_ciphertext, key_version) VALUES ('t', 'x', 1)",
      "UPDATE user_mfa SET enabled_at = now()",
      "DELETE FROM user_mfa",
      "DELETE FROM mfa_recovery_codes",
    ];
    for (const statement of forbidden)
      expect(failure(url, `SET ROLE gatekeeper_app; ${statement}`)).toMatch(/permission denied/);

    // The same, through the pool the way a tenant request runs: BEGIN, SET LOCAL ROLE, org set.
    const org = psql(
      url,
      "INSERT INTO organizations (name, slug) VALUES ('Tenant', 'tenant-perm') RETURNING id",
    ).split("\n")[0];
    const client = await pool.connect();
    try {
      // A failed statement aborts its transaction, so each table gets a fresh one.
      for (const query of [
        "SELECT password_hash FROM users",
        "SELECT secret_ciphertext FROM user_mfa",
        "SELECT code_hash FROM mfa_recovery_codes",
      ]) {
        await client.query("BEGIN");
        try {
          await client.query('SET LOCAL ROLE "gatekeeper_app"');
          await client.query("SELECT set_config('app.org_id', $1, true)", [org]);
          await expect(client.query(query)).rejects.toThrow(/permission denied/);
        } finally {
          await client.query("ROLLBACK");
        }
      }
    } finally {
      client.release();
    }
  });

  it("upgrades an old password hash on login, only ever replacing the hash it checked", async () => {
    const sql = toSqlPool(pool);
    const store = new PostgresAuthStore(sql);
    const auth = new AuthService({ store, clock: () => clock.now });
    const password = "a rarely used passphrase";
    const salt = randomBytes(16);
    const old = `scrypt$32768$8$1$${salt.toString("base64")}$${scryptSync(password, salt, 64, { N: 32_768, r: 8, p: 1, maxmem: 256 * 32_768 * 8 }).toString("base64")}`;
    await store.createUser({
      id: "legacy-user",
      email: "legacy@example.com",
      passwordHash: old,
      createdAt: clock.now,
      emailVerifiedAt: null,
    });
    await auth.login("legacy@example.com", password);
    const upgraded = psql(url, "SELECT password_hash FROM users WHERE id = 'legacy-user'");
    expect(upgraded).toMatch(/^scrypt\$65536\$8\$1\$/);
    await auth.login("legacy@example.com", password); // the new hash verifies
    // A stale upgrade (the password changed since it was checked) changes nothing.
    expect(await store.upgradePasswordHash("legacy-user", old, "forged")).toBe(false);
    expect(psql(url, "SELECT password_hash FROM users WHERE id = 'legacy-user'")).toBe(upgraded);
  });

  it("verifies email and resets passwords on Postgres, each link working once", async () => {
    const sql = toSqlPool(pool);
    const sent: string[] = [];
    const auth = new AuthService({
      store: new PostgresAuthStore(sql),
      mailer: { send: (m) => Promise.resolve(void sent.push(m.text)) },
      baseUrl: "https://dash.test",
      clock: () => clock.now,
    });
    const tokenOf = (text: string): string => /token=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? "";
    const session = await signUp(auth, "grace@example.com", "a long enough password");
    expect(session.user.emailVerified).toBe(false);
    await auth.requestEmailVerification(session.user.id);
    const verify = tokenOf(sent[0] ?? "");
    expect(psql(url, "SELECT count(*) FROM email_tokens WHERE token_hash = '" + verify + "'")).toBe(
      "0",
    );
    expect(await auth.verifyEmail(verify)).toBe(true);
    expect(await auth.verifyEmail(verify)).toBe(false);
    expect((await auth.authenticate(session.token))?.emailVerified).toBe(true);

    await auth.requestPasswordReset("grace@example.com");
    const reset = tokenOf(sent[1] ?? "");
    const both = await Promise.all([
      auth.resetPassword(reset, "brand new password"),
      auth.resetPassword(reset, "another new password"),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await auth.authenticate(session.token)).toBeNull();
    await auth.login("grace@example.com", both[0] ? "brand new password" : "another new password");

    await auth.requestPasswordReset("grace@example.com");
    clock.now += 31 * 60_000;
    expect(await auth.resetPassword(tokenOf(sent[2] ?? ""), "late password here")).toBe(false);
    expect(await auth.sweepExpired()).toBeGreaterThanOrEqual(0);
    expect(psql(url, "SELECT count(*) FROM email_tokens WHERE used_at IS NULL")).toBe("0");
  });

  it("serves the whole HTTP API from the Postgres stores", async () => {
    const sql = toSqlPool(pool);
    const cp = new ControlPlane({
      store: new PostgresControlStore({ pool: sql, system: sql }),
      publisher,
      pepper: "pepper",
    });
    const server = createApp({
      cp,
      auth: new AuthService({ store: new PostgresAuthStore(sql) }),
      secureCookies: false,
      requireVerifiedEmail: false,
      log: () => undefined,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const send = async (method: string, path: string, body?: unknown, cookie?: string) => {
        const res = await fetch(base + path, {
          method,
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(cookie === undefined ? {} : { cookie, "sec-fetch-site": "same-origin" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { res, json: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
      };
      const signup = await send("POST", "/api/auth/signup", {
        email: "owner@example.com",
        password: "a long enough password",
      });
      expect(signup.res.status).toBe(202);
      const signin = await send("POST", "/api/auth/login", {
        email: "owner@example.com",
        password: "a long enough password",
      });
      const cookie = (signin.res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const org = await send("POST", "/api/orgs", { name: "Acme", slug: "acme" }, cookie);
      expect(org.res.status).toBe(201);
      const prefix = `/api/orgs/${String(org.json.org.id)}`;
      const project = await send(
        "POST",
        `${prefix}/projects`,
        { slug: "shop", name: "Shop" },
        cookie,
      );
      expect(project.res.status).toBe(201);
      const pid = String(project.json.project.id);
      const rule = await send(
        "POST",
        `${prefix}/projects/${pid}/rules`,
        { id: "login", routes: ["/login"], algorithm: "fixed_window", limit: 5, windowMs: 60_000 },
        cookie,
      );
      expect(rule.res.status).toBe(201);
      const me = await send("GET", "/api/me", undefined, cookie);
      expect(me.json.orgs).toHaveLength(1);
      await send("POST", "/api/auth/signup", {
        email: "other@example.com",
        password: "a long enough password",
      });
      const other = await send("POST", "/api/auth/login", {
        email: "other@example.com",
        password: "a long enough password",
      });
      const otherCookie = (other.res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      expect((await send("GET", `${prefix}/projects`, undefined, otherCookie)).res.status).toBe(
        403,
      );
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
