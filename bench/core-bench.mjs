// Measures the Gatekeeper hot path (the Redis Lua limiter) with no HTTP, no network and no auth.
// Needs: pnpm --filter @riddhisc/gatekeeper-core build, and a Redis (default 127.0.0.1:6379, or REDIS_URL).
// Run:   node bench/core-bench.mjs
import os from "node:os";
import { performance } from "node:perf_hooks";
import { RedisLimiter } from "../packages/core/dist/index.js";
import { RespClient } from "../packages/core/dist/test-support/index.js";

const url = new URL(
  (process.env.REDIS_URL ?? "redis://127.0.0.1:6379").replace(/^(?!\w+:\/\/)/, "redis://"),
);
const SEQUENTIAL = Number(process.env.SEQUENTIAL ?? 20000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 64);
const SECONDS = Number(process.env.SECONDS ?? 5);
const SUBJECTS = 1000;
const NO_PENALTY = { challengeAfter: 0, banAfter: 0, decayMs: 600000, banLadderMs: [] };

const client = await RespClient.connect(url.hostname, Number(url.port || 6379));
const limiter = new RedisLimiter({ redis: client });
await limiter.warm();

const RUN = Date.now().toString(36);
let seq = 0;
function input(algorithm, subject, limit) {
  const tag = `{bench:${RUN}:${algorithm}:${subject}}`;
  return {
    keys: {
      state: `gk:${tag}:rl:r`,
      ban: `gk:${tag}:ban`,
      viol: `gk:${tag}:viol`,
      quota: `gk:${tag}:quota`,
    },
    spec: { algorithm, limit, windowMs: 60000, burst: 0, leaseTtlMs: 30000, penalty: NO_PENALTY },
    cost: 1,
    leaseId: `l${seq++}`,
  };
}

const pct = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const fmt = (ms) => ms.toFixed(3);

async function sequential(algorithm, limit, pickSubject) {
  for (let i = 0; i < 500; i++) await limiter.check(input(algorithm, pickSubject(i), limit)); // warm up
  const times = new Float64Array(SEQUENTIAL);
  for (let i = 0; i < SEQUENTIAL; i++) {
    const inp = input(algorithm, pickSubject(i), limit);
    const t = performance.now();
    await limiter.check(inp);
    times[i] = performance.now() - t;
  }
  const sorted = Array.from(times).sort((a, b) => a - b);
  return {
    p50: pct(sorted, 50),
    p95: pct(sorted, 95),
    p99: pct(sorted, 99),
    max: sorted[sorted.length - 1],
  };
}

async function concurrent(algorithm, limit) {
  const end = performance.now() + SECONDS * 1000;
  let done = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async (_, w) => {
      let i = w;
      while (performance.now() < end) {
        await limiter.check(input(algorithm, i % SUBJECTS, limit));
        i += CONCURRENCY;
        done++;
      }
    }),
  );
  return done / ((performance.now() - started) / 1000);
}

const rows = [];
for (const algorithm of ["fixed_window", "sliding_window_counter", "token_bucket", "concurrency"]) {
  const allow = await sequential(algorithm, 1_000_000_000, (i) => i % SUBJECTS);
  const ops = await concurrent(algorithm, 1_000_000_000);
  rows.push({ algorithm, ...allow, ops });
}
const deny = await sequential("fixed_window", 1, () => 0); // one subject, limit 1: almost every call is denied

console.log(`\nGatekeeper core benchmark (${new Date().toISOString().slice(0, 10)})`);
console.log(
  `Machine: ${os.cpus()[0]?.model.trim()} x${os.cpus().length}, Node ${process.version}, Redis ${url.host}`,
);
console.log(
  `Latency: ${SEQUENTIAL} sequential checks, one in flight. Throughput: ${CONCURRENCY} in flight for ${SECONDS}s.\n`,
);
console.log("| Algorithm (allow path) | p50 ms | p95 ms | p99 ms | max ms | checks/s |");
console.log("|---|---|---|---|---|---|");
for (const r of rows)
  console.log(
    `| ${r.algorithm} | ${fmt(r.p50)} | ${fmt(r.p95)} | ${fmt(r.p99)} | ${fmt(r.max)} | ${Math.round(r.ops).toLocaleString("en-US")} |`,
  );
console.log(
  `\nDeny path (fixed_window, limit 1): p50 ${fmt(deny.p50)} ms, p95 ${fmt(deny.p95)} ms, p99 ${fmt(deny.p99)} ms`,
);
client.close();
