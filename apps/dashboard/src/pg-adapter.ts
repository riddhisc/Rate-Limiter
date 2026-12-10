import type { SqlPool } from "@gatekeeper/control-plane";
import type pg from "pg";

/** Lets a node-postgres pool serve the control store, which asks for rows only. */
export function toSqlPool(pool: InstanceType<typeof pg.Pool>): SqlPool {
  return {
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
  };
}
