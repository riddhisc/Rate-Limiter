// Load test for a running Gatekeeper API. No dependencies, works on Windows, macOS and Linux.
// Usage (cmd):   set KEY=gk_test_...&& node bench/http-load.mjs https://gatekeeper-api-f0xw.onrender.com
// Options (env): CONCURRENCY=10  SECONDS=20  MODE=unique|same  ROUTE=/api/login
//   unique = a new client for every request (measures the allow path)
//   same   = one client for every request (measures the deny path after the limit is hit)
import os from "node:os";
import { performance } from "node:perf_hooks";

const base = (process.argv[2] ?? "").replace(/\/$/, "");
const key = process.env.KEY ?? "";
if (base === "" || key === "") {
  console.error("Usage: set KEY=<api key>&& node bench/http-load.mjs <api base url>");
  process.exit(1);
}
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 10);
const SECONDS = Number(process.env.SECONDS ?? 20);
const MODE = process.env.MODE ?? "unique";
const ROUTE = process.env.ROUTE ?? "/api/login";
const RUN = Date.now().toString(36);
let n = 0;

async function call() {
  const subject = MODE === "same" ? `load-${RUN}-same` : `load-${RUN}-${n++}`;
  const started = performance.now();
  try {
    const res = await fetch(`${base}/v1/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        subject: { type: "user", value: subject },
        route: ROUTE,
        method: "POST",
      }),
      signal: AbortSignal.timeout(30000),
    });
    const body = await res.json().catch(() => ({}));
    return {
      ms: performance.now() - started,
      status: res.status,
      decision: body.decision ?? "none",
    };
  } catch {
    return { ms: performance.now() - started, status: 0, decision: "error" };
  }
}

async function ping() {
  const started = performance.now();
  try {
    const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(30000) });
    await res.text();
    return res.status === 200 ? performance.now() - started : NaN;
  } catch {
    return NaN;
  }
}

console.log(`Waking the server (a free Render instance can take up to a minute)...`);
for (let i = 0; i < 12; i++) {
  const r = await call();
  if (r.status === 200) {
    console.log(
      `Ready after ${Math.round(r.ms)} ms. Running ${CONCURRENCY} concurrent clients for ${SECONDS}s (${MODE})...\n`,
    );
    break;
  }
  if (i === 11) {
    console.error(`Server did not answer 200 (last status ${r.status}). Check KEY and the URL.`);
    process.exit(1);
  }
}
for (let i = 0; i < 20; i++) await call(); // warm connections

// Baseline: a bare GET /healthz (network + HTTP, no auth, no Redis), one at a time.
const pings = [];
for (let i = 0; i < 30; i++) pings.push(await ping());
const base50 = pings.filter(Number.isFinite).sort((a, b) => a - b)[Math.floor(pings.length / 2)];

const results = [];
const end = performance.now() + SECONDS * 1000;
const t0 = performance.now();
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (performance.now() < end) results.push(await call());
  }),
);
const elapsed = (performance.now() - t0) / 1000;

const ok = results.filter((r) => r.status === 200);
const lat = ok.map((r) => r.ms).sort((a, b) => a - b);
const pct = (p) =>
  lat.length === 0 ? NaN : lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
const count = (f) => results.reduce((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {});

console.log(`Gatekeeper HTTP load test (${new Date().toISOString().slice(0, 10)})`);
console.log(
  `Target ${base}  Client ${os.cpus()[0]?.model.trim()} x${os.cpus().length}, Node ${process.version}`,
);
console.log(
  `Requests ${results.length} in ${elapsed.toFixed(1)}s = ${(results.length / elapsed).toFixed(1)} per second, ${CONCURRENCY} concurrent`,
);
console.log(`Status codes   ${JSON.stringify(count((r) => r.status))}`);
console.log(`Decisions      ${JSON.stringify(count((r) => r.decision))}`);
console.log(
  `Latency (200s) p50 ${pct(50).toFixed(0)} ms, p95 ${pct(95).toFixed(0)} ms, p99 ${pct(99).toFixed(0)} ms, max ${lat[lat.length - 1]?.toFixed(0)} ms`,
);
if (Number.isFinite(base50)) {
  console.log(`Baseline       GET /healthz p50 ${base50.toFixed(0)} ms (network + HTTP only)`);
  console.log(
    `A check adds   about ${Math.max(0, pct(50) - base50).toFixed(0)} ms at the median (key lookup, rule match, Redis)`,
  );
}
console.log(
  `\nThese numbers include the network round trip from this machine, so they are higher than the server's own time.`,
);
