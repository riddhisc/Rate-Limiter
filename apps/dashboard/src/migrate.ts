import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

/** Where the .sql files are: next to the compiled code in the image, else the monorepo copy. */
export function migrationsDir(env: Readonly<Record<string, string | undefined>>): string {
  const candidates = [
    env.MIGRATIONS_DIR,
    fileURLToPath(new URL("../migrations", import.meta.url)),
    fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url)),
  ];
  for (const dir of candidates) if (dir !== undefined && dir !== "" && existsSync(dir)) return dir;
  throw new Error("cannot find the migrations folder (set MIGRATIONS_DIR)");
}

const LOCK_KEY = 727_274_001;

/**
 * Applies each migration file once, in name order, each in its own transaction, recording it in
 * `schema_migrations` (the same table packages/db/scripts/migrate.sh uses, so both can be mixed).
 * An advisory lock makes two instances starting together take turns. Then makes sure the login can
 * switch to the restricted `gatekeeper_app` and `gatekeeper_auth` roles, which is how the app
 * enforces row level security and keeps password hashes away from tenant queries when one database
 * login is used for everything. Returns the names applied this time.
 */
export async function migrate(
  pool: InstanceType<typeof pg.Pool>,
  dir: string,
  log: (line: string) => void = () => undefined,
): Promise<string[]> {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const name of files) {
      const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
      if (done.rows.length > 0) continue;
      log(`applying ${name}`);
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(join(dir, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${name} failed: ${(error as Error).message}`);
      }
      applied.push(name);
    }
    for (const role of ["gatekeeper_app", "gatekeeper_auth"]) {
      await client.query(
        `DO $$ BEGIN
           IF NOT pg_has_role(current_user, '${role}', 'MEMBER') THEN
             EXECUTE 'GRANT ${role} TO ' || quote_ident(current_user);
           END IF;
         END $$`,
      );
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
    } finally {
      client.release();
    }
  }
  return applied;
}
