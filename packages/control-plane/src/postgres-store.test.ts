import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { PostgresControlStore, type SqlPool } from "./postgres-store.js";
import { useStoreFactory } from "./test-support.js";

/**
 * Runs the control plane's whole test suite (roles, keys, versioned rules, outbox, cross-tenant
 * attacks) against a real Postgres, with every test in its own database cloned from a migrated
 * template. CI provides DATABASE_URL (a superuser able to CREATE DATABASE); without it this file
 * does nothing. The same suites run against the in-memory store in their own files.
 */
const adminUrl = process.env.DATABASE_URL;

if (adminUrl !== undefined) {
  const prefix = `gk_cp_${randomBytes(4).toString("hex")}`;
  const template = `${prefix}_tmpl`;
  const created: string[] = [];
  const pools: { end(): Promise<void> }[] = [];
  let counter = 0;

  const psql = (url: string, sql: string): void => {
    execFileSync("psql", [url, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql], {
      stdio: "pipe",
    });
  };
  const urlFor = (name: string): string => {
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    return u.toString();
  };

  const asSqlPool = (pool: InstanceType<typeof pg.Pool>): SqlPool => ({
    query: async (text, params) => {
      const r = await pool.query<Record<string, unknown>>(
        text,
        params === undefined ? undefined : [...params],
      );
      return { rows: r.rows };
    },
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (text, params) => {
          const r = await client.query<Record<string, unknown>>(
            text,
            params === undefined ? undefined : [...params],
          );
          return { rows: r.rows };
        },
        release: () => {
          client.release();
        },
      };
    },
  });

  beforeAll(async () => {
    psql(adminUrl, `CREATE DATABASE ${template}`);
    const script = fileURLToPath(new URL("../../db/scripts/migrate.sh", import.meta.url));
    // Other test files create the shared role at the same moment; a collision is worth a retry.
    for (let attempt = 1; ; attempt++) {
      try {
        execFileSync("bash", [script], {
          env: { ...process.env, DATABASE_URL: urlFor(template) },
          stdio: "pipe",
        });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  });

  useStoreFactory(async () => {
    // Tests run one after another, so the previous test's connections can be closed now.
    // Keeping them open until the end exhausts the server's connection limit.
    await pools.pop()?.end();
    counter += 1;
    const name = `${prefix}_${String(counter)}`;
    psql(adminUrl, `CREATE DATABASE ${name} TEMPLATE ${template}`);
    created.push(name);
    const pool = new pg.Pool({ connectionString: urlFor(name), max: 4 });
    pool.on("error", () => undefined);
    pools.push(pool);
    const sql = asSqlPool(pool);
    return new PostgresControlStore({ pool: sql, system: sql });
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    for (const name of [...created, template])
      psql(adminUrl, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  await import("./control-plane.test.js");
  await import("./cross-tenant.test.js");
  await import("./guest.test.js");
} else {
  describe.skip("control plane on Postgres (set DATABASE_URL to run)", () => {
    it("runs the whole control-plane suite against a real database", () => undefined);
  });
}
