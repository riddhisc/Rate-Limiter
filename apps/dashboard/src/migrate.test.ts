import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, migrationsDir } from "./migrate.js";

/** Needs DATABASE_URL (a superuser able to CREATE DATABASE); skipped without it. */
const adminUrl = process.env.DATABASE_URL;
const suite = adminUrl === undefined ? describe.skip : describe;

function psql(url: string, sql: string): string {
  return execFileSync("psql", [url, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
  }).trim();
}

describe("migrationsDir", () => {
  it("finds the repository's migrations and honours an override", () => {
    expect(readdirSync(migrationsDir({})).some((f) => f.endsWith(".sql"))).toBe(true);
    expect(migrationsDir({ MIGRATIONS_DIR: migrationsDir({}) })).toBe(migrationsDir({}));
    expect(migrationsDir({ MIGRATIONS_DIR: "/nope" })).toBe(migrationsDir({}));
  });
});

suite("migrate", () => {
  const dbName = `gk_mig_${randomBytes(4).toString("hex")}`;
  let url = "";
  let pool: InstanceType<typeof pg.Pool>;

  beforeAll(() => {
    psql(adminUrl ?? "", `CREATE DATABASE ${dbName}`);
    const u = new URL(adminUrl ?? "");
    u.pathname = `/${dbName}`;
    url = u.toString();
    pool = new pg.Pool({ connectionString: url, max: 4 });
  });
  afterAll(async () => {
    await pool.end();
    psql(adminUrl ?? "", `DROP DATABASE ${dbName} WITH (FORCE)`);
  });

  it("applies every file once, even when two instances start together, and is a no-op after", async () => {
    const dir = migrationsDir({});
    const all = readdirSync(dir).filter((f) => f.endsWith(".sql"));
    const [a, b] = await Promise.all([migrate(pool, dir), migrate(pool, dir)]);
    expect([...a, ...b].sort()).toEqual([...all].sort());
    expect(await migrate(pool, dir)).toEqual([]);
    expect(psql(url, "SELECT count(*) FROM schema_migrations")).toBe(String(all.length));
    expect(psql(url, "SELECT count(*) FROM email_tokens")).toBe("0");
    expect(psql(url, "SELECT pg_has_role(current_user, 'gatekeeper_app', 'MEMBER')")).toBe("t");
    expect(psql(url, "SELECT pg_has_role(current_user, 'gatekeeper_auth', 'MEMBER')")).toBe("t");
  });

  it("rolls a failing file back and reports which one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    writeFileSync(join(dir, "9001_ok.sql"), "CREATE TABLE mig_ok (id int);");
    writeFileSync(join(dir, "9002_bad.sql"), "CREATE TABLE mig_half (id int); SELECT 1/0;");
    await expect(migrate(pool, dir)).rejects.toThrow(/9002_bad.sql failed/);
    expect(psql(url, "SELECT to_regclass('mig_ok') IS NOT NULL")).toBe("t");
    expect(psql(url, "SELECT to_regclass('mig_half') IS NULL")).toBe("t");
  });
});
