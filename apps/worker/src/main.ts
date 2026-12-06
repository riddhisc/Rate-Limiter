// Wiring only: BullMQ schedulers and the pg pool. The rollup and alert logic it calls is covered by tests.
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import { RedisStreamSource } from "./redis-stream-source.js";
import { drain } from "./rollup-job.js";
import {
  maintainPartitions,
  PostgresRollupStore,
  type SqlClient,
} from "./postgres-rollup-store.js";

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined) throw new Error("DATABASE_URL is required");
const retentionDays = Number(process.env.ROLLUP_RETENTION_DAYS ?? 30);

const pool = new pg.Pool({ connectionString: databaseUrl });
const sql: SqlClient = {
  async transaction(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};

const redis = new Redis(redisUrl);
const bullConnection = { connection: new Redis(redisUrl, { maxRetriesPerRequest: null }) };
const source = new RedisStreamSource({
  command: (...args) => redis.call(String(args[0]), ...args.slice(1).map(String)),
});
const store = new PostgresRollupStore(sql, async (tx, ids) => {
  if (ids.length === 0) return new Map();
  const r = await tx.query("SELECT id, org_id FROM projects WHERE id = ANY($1::uuid[])", [ids]);
  return new Map(r.rows.map((row) => [String(row.id), String(row.org_id)]));
});

const queue = new Queue("gatekeeper-maintenance", bullConnection);
// jobId-keyed repeatables: restarting the worker never duplicates the schedule.
await queue.upsertJobScheduler("rollup", { every: 10_000 });
await queue.upsertJobScheduler("partitions", { pattern: "5 0 * * *" });

new Worker(
  "gatekeeper-maintenance",
  async (job) => {
    if (job.name === "rollup") await drain(source, store);
    if (job.name === "partitions") await maintainPartitions(sql, new Date(), retentionDays);
  },
  { ...bullConnection, concurrency: 1 }, // one consumer: the cursor design assumes a single reader
);
