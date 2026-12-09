import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Runs against a real Postgres. CI provides DATABASE_URL (a superuser able to CREATE DATABASE);
 * locally: `docker compose -f infra/docker-compose.yml up -d postgres` and
 * DATABASE_URL=postgres://gatekeeper:gatekeeper@localhost:5432/postgres pnpm test
 */
const adminUrl = process.env.DATABASE_URL;
const suite = adminUrl === undefined ? describe.skip : describe;

function psql(url: string, sql: string): string {
  return execFileSync("psql", [url, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function fails(url: string, sql: string): string {
  try {
    psql(url, sql);
  } catch (error) {
    return String((error as { stderr?: unknown }).stderr ?? error);
  }
  throw new Error(`expected SQL to fail: ${sql}`);
}

suite("schema, tenant isolation and audit log (real Postgres)", () => {
  const dbName = `gk_t_${randomBytes(4).toString("hex")}`;
  let url = "";
  let orgA = "";
  let orgB = "";
  let projA = "";
  let projB = "";
  const asApp = (org: string | null, sql: string): string =>
    psql(
      url,
      `SET ROLE gatekeeper_app; ${org === null ? "" : `SET app.org_id = '${org}';`} ${sql}`,
    );

  beforeAll(() => {
    const admin = new URL(adminUrl ?? "");
    psql(adminUrl ?? "", `CREATE DATABASE ${dbName}`);
    admin.pathname = `/${dbName}`;
    url = admin.toString();
    execFileSync("bash", [fileURLToPath(new URL("../scripts/migrate.sh", import.meta.url))], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: "pipe",
    });
    orgA = psql(
      url,
      "INSERT INTO organizations (name, slug) VALUES ('Org A', 'org-a') RETURNING id",
    );
    orgB = psql(
      url,
      "INSERT INTO organizations (name, slug) VALUES ('Org B', 'org-b') RETURNING id",
    );
    projA = psql(
      url,
      `INSERT INTO projects (org_id, slug, name) VALUES ('${orgA}', 'shop', 'Shop A') RETURNING id`,
    );
    projB = psql(
      url,
      `INSERT INTO projects (org_id, slug, name) VALUES ('${orgB}', 'shop', 'Shop B') RETURNING id`,
    );
    psql(
      url,
      `INSERT INTO memberships (org_id, user_id, role) VALUES ('${orgA}', 'u1', 'owner'), ('${orgB}', 'u1', 'viewer'), ('${orgB}', 'u2', 'owner')`,
    );
    psql(
      url,
      `INSERT INTO audit_log (org_id, actor_id, action, target_type, target_id) VALUES ('${orgA}', 'u1', 'project.create', 'project', '${projA}')`,
    );
  });
  afterAll(() => {
    psql(adminUrl ?? "", `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  });

  it("each org sees only its own rows, and no org context means no rows", () => {
    expect(asApp(orgA, "SELECT name FROM projects")).toBe("Shop A");
    expect(asApp(orgB, "SELECT name FROM projects")).toBe("Shop B");
    expect(asApp(null, "SELECT count(*) FROM projects")).toBe("0");
    expect(asApp(orgA, "SELECT count(*) FROM audit_log")).toBe("1");
    expect(asApp(orgB, "SELECT count(*) FROM audit_log")).toBe("0");
  });

  it("cannot write into, or modify, another org's rows", () => {
    expect(
      fails(
        url,
        `SET ROLE gatekeeper_app; SET app.org_id = '${orgA}'; INSERT INTO projects (org_id, slug, name) VALUES ('${orgB}', 'evil', 'x')`,
      ),
    ).toContain("row-level security");
    expect(
      asApp(orgA, `UPDATE projects SET name = 'pwned' WHERE id = '${projB}' RETURNING id`),
    ).toBe("");
    expect(asApp(orgA, `DELETE FROM projects WHERE id = '${projB}' RETURNING id`)).toBe("");
    expect(psql(url, `SELECT name FROM projects WHERE id = '${projB}'`)).toBe("Shop B");
  });

  it("composite foreign keys reject a child row that mixes orgs, even for a superuser", () => {
    const err = fails(
      url,
      `INSERT INTO api_keys (org_id, project_id, prefix, secret_hash, scopes, created_by) VALUES ('${orgB}', '${projA}', 'p1', 'h1', ARRAY['check'], 'u')`,
    );
    expect(err).toContain("foreign key");
  });

  it("a user can list the orgs they belong to, but that does not expose tenant data", () => {
    expect(
      psql(
        url,
        "SET ROLE gatekeeper_app; SET app.user_id = 'u1'; SELECT count(*) FROM organizations",
      ),
    ).toBe("2");
    expect(
      psql(url, "SET ROLE gatekeeper_app; SET app.user_id = 'u1'; SELECT count(*) FROM projects"),
    ).toBe("0");
    expect(
      psql(
        url,
        "SET ROLE gatekeeper_app; SET app.user_id = 'u3'; SELECT count(*) FROM organizations",
      ),
    ).toBe("0");
  });

  it("audit_log is append-only for the app role and for the owner", () => {
    expect(
      asApp(
        orgA,
        "INSERT INTO audit_log (org_id, actor_id, action, target_type, target_id) VALUES (current_setting('app.org_id')::uuid, 'u1', 'x', 'y', 'z') RETURNING id",
      ),
    ).toBeTruthy();
    expect(
      fails(
        url,
        `SET ROLE gatekeeper_app; SET app.org_id = '${orgA}'; UPDATE audit_log SET action = 'forged'`,
      ),
    ).toContain("permission denied");
    expect(
      fails(url, `SET ROLE gatekeeper_app; SET app.org_id = '${orgA}'; DELETE FROM audit_log`),
    ).toContain("permission denied");
    expect(fails(url, "UPDATE audit_log SET action = 'forged'")).toContain("append-only");
    expect(fails(url, "DELETE FROM audit_log")).toContain("append-only");
    expect(fails(url, "TRUNCATE audit_log")).toContain("append-only");
  });

  it("rule versions are immutable history for the app role", () => {
    const rule = psql(
      url,
      `INSERT INTO rules (org_id, project_id, rule_key, current_version) VALUES ('${orgA}', '${projA}', 'login', 1) RETURNING id`,
    );
    psql(
      url,
      `INSERT INTO rule_versions (rule_id, org_id, version, spec, created_by) VALUES ('${rule}', '${orgA}', 1, '{"limit":5}', 'u1')`,
    );
    expect(
      fails(
        url,
        `SET ROLE gatekeeper_app; SET app.org_id = '${orgA}'; UPDATE rule_versions SET spec = '{}'`,
      ),
    ).toContain("permission denied");
  });

  it("rollups are day-partitioned, hold a jsonb latency histogram, and retention drops whole partitions", () => {
    expect(psql(url, "SELECT ensure_rollup_partition('2026-12-01'::date)")).toBe(
      "rollup_1m_20261201",
    );
    expect(psql(url, "SELECT ensure_rollup_partition('2026-12-02'::date)")).toBe(
      "rollup_1m_20261202",
    );
    psql(
      url,
      `INSERT INTO rollup_1m (bucket, project_id, org_id, route, rule_key, decision, count, latency_hist) VALUES ('2026-12-01 10:00+00', '${projA}', '${orgA}', '/api/login', 'login', 'deny', 7, '[3,2,1,1,0]')`,
    );
    expect(psql(url, "SELECT latency_hist->>2 FROM rollup_1m")).toBe("1");
    expect(
      fails(
        url,
        `INSERT INTO rollup_1m (bucket, project_id, org_id, route, rule_key, decision) VALUES ('2030-01-01 00:00+00', '${projA}', '${orgA}', '/x', 'r', 'allow')`,
      ),
    ).toContain("no partition");
    expect(psql(url, "SELECT drop_rollup_partitions_before('2026-12-02'::date)")).toBe("1");
    expect(psql(url, "SELECT count(*) FROM rollup_1m")).toBe("0");
  });

  it("the app role is unprivileged: not a superuser, cannot bypass row security, owns nothing", () => {
    const flags = psql(
      url,
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
         FROM pg_roles WHERE rolname = 'gatekeeper_app'`,
    );
    expect(flags).toBe("f|f|f|f|f");
    // An owner can switch row security off for its own table, so the app role must own none.
    expect(
      psql(
        url,
        `SELECT count(*) FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
          WHERE r.rolname = 'gatekeeper_app' AND c.relnamespace = 'public'::regnamespace`,
      ),
    ).toBe("0");
    expect(
      fails(url, "SET ROLE gatekeeper_app; ALTER TABLE projects DISABLE ROW LEVEL SECURITY"),
    ).toMatch(/must be owner/);
    expect(fails(url, "SET ROLE gatekeeper_app; CREATE ROLE sneaky")).toMatch(/permission denied/);
    expect(fails(url, "SET ROLE gatekeeper_app; ALTER ROLE gatekeeper_app SUPERUSER")).toMatch(
      /permission denied/,
    );
    expect(
      fails(url, "SET ROLE gatekeeper_app; SET row_security = off; SELECT * FROM projects"),
    ).toMatch(/row-level security policy/);
  });

  it("every tenant table forces row security, including for its owner", () => {
    const rows = psql(
      url,
      `SELECT c.relname FROM pg_class c
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
         AND NOT c.relispartition AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
       ORDER BY 1`,
    );
    expect(rows).toBe("");
    const guarded = Number(
      psql(
        url,
        `SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace
          AND relkind IN ('r', 'p') AND relforcerowsecurity`,
      ),
    );
    expect(guarded).toBeGreaterThanOrEqual(8);
  });

  it("idempotency keys are unique per org but reusable across orgs", () => {
    psql(
      url,
      `INSERT INTO idempotency_keys (org_id, key, request_hash, response) VALUES ('${orgA}', 'k1', 'h', '{}'), ('${orgB}', 'k1', 'h', '{}')`,
    );
    expect(
      fails(
        url,
        `INSERT INTO idempotency_keys (org_id, key, request_hash, response) VALUES ('${orgA}', 'k1', 'h', '{}')`,
      ),
    ).toContain("duplicate key");
  });
});
