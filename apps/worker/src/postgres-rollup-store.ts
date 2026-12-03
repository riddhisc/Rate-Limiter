import { mergeHist } from "./histogram.js";
import type { RollupStore } from "./rollup-job.js";
import type { RawEvent, RollupRow } from "./rollup.js";

/** The slice of a Postgres driver we need. `pg`'s PoolClient satisfies it. */
export interface SqlTx {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: readonly Record<string, unknown>[] }>;
}
export interface SqlClient {
  transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T>;
}

/** Resolves project -> org (rollups carry org_id for RLS). Unknown projects are skipped. */
export type OrgLookup = (
  tx: SqlTx,
  projectIds: readonly string[],
) => Promise<ReadonlyMap<string, string>>;

export const UPSERT_ROLLUP = `
INSERT INTO rollup_1m (bucket, project_id, org_id, route, rule_key, decision, count, latency_hist)
VALUES (to_timestamp($1::double precision / 1000), $2, $3, $4, $5, $6, $7, $8::jsonb)
ON CONFLICT (bucket, project_id, route, rule_key, decision) DO UPDATE
SET count = rollup_1m.count + EXCLUDED.count, latency_hist = (
  SELECT COALESCE(jsonb_agg(COALESCE(a.v, 0) + COALESCE(b.v, 0) ORDER BY i), '[]'::jsonb)
  FROM generate_series(0, GREATEST(jsonb_array_length(rollup_1m.latency_hist), jsonb_array_length(EXCLUDED.latency_hist)) - 1) AS i
  LEFT JOIN LATERAL (SELECT (rollup_1m.latency_hist ->> i)::bigint AS v) a ON true
  LEFT JOIN LATERAL (SELECT (EXCLUDED.latency_hist ->> i)::bigint AS v) b ON true)`;

export const ADVANCE_CURSOR = `
INSERT INTO rollup_cursor (consumer, last_id) VALUES ($1, $2)
ON CONFLICT (consumer) DO UPDATE SET last_id = EXCLUDED.last_id, updated_at = now()`;

export class PostgresRollupStore implements RollupStore {
  constructor(
    private readonly sql: SqlClient,
    private readonly orgOf: OrgLookup,
    private readonly consumer = "rollup-1m",
  ) {}

  cursor(): Promise<string> {
    return this.sql.transaction(async (tx) => {
      const r = await tx.query("SELECT last_id FROM rollup_cursor WHERE consumer = $1", [
        this.consumer,
      ]);
      const id = r.rows[0]?.last_id;
      return typeof id === "string" ? id : "0-0";
    });
  }

  apply(newCursor: string, rows: readonly RollupRow[], _seen: readonly RawEvent[]): Promise<void> {
    return this.sql.transaction(async (tx) => {
      const orgs = await this.orgOf(tx, [...new Set(rows.map((r) => r.projectId))]);
      for (const r of rows) {
        const org = orgs.get(r.projectId);
        if (org === undefined) continue; // deleted project: drop its events
        await tx.query(UPSERT_ROLLUP, [
          r.bucket,
          r.projectId,
          org,
          r.route,
          r.ruleKey,
          r.decision,
          r.count,
          JSON.stringify(mergeHist([], r.latencyHist)),
        ]);
      }
      await tx.query(ADVANCE_CURSOR, [this.consumer, newCursor]);
    });
  }
}

/** Run daily: make tomorrow's partition, drop the ones past retention. */
export async function maintainPartitions(
  sql: SqlClient,
  today: Date,
  retentionDays: number,
): Promise<{ created: string[]; dropped: number }> {
  const day = (offset: number): string =>
    new Date(today.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  return sql.transaction(async (tx) => {
    const created: string[] = [];
    for (const off of [0, 1]) {
      const r = await tx.query("SELECT ensure_rollup_partition($1::date) AS name", [day(off)]);
      created.push(String(r.rows[0]?.name));
    }
    const d = await tx.query("SELECT drop_rollup_partitions_before($1::date) AS n", [
      day(-retentionDays),
    ]);
    return { created, dropped: Number(d.rows[0]?.n ?? 0) };
  });
}
