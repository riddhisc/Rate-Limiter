# Benchmarks

Two small scripts with no extra dependencies. Results and the machines they ran on are written up in [docs/PERFORMANCE.md](../docs/PERFORMANCE.md).

## 1. Core hot path (no network)

Measures the Redis Lua limiter on its own: latency per check and checks per second, for all four algorithms.

```bash
pnpm --filter @riddhisc/gatekeeper-core build
node bench/core-bench.mjs                              # Redis on 127.0.0.1:6379
REDIS_URL=redis://127.0.0.1:6390 node bench/core-bench.mjs
```

Options (environment variables): `SEQUENTIAL` (default 20000), `CONCURRENCY` (default 64), `SECONDS` (default 5).

## 2. HTTP load against a running API

Sends real `POST /v1/check` calls and reports requests per second and latency percentiles as the caller sees them.

```bat
set KEY=gk_test_demo0001_...&& node bench/http-load.mjs https://gatekeeper-api-f0xw.onrender.com
```

Options (environment variables): `CONCURRENCY` (default 10), `SECONDS` (default 20), `MODE` (`unique` for the allow path, `same` for the deny path), `ROUTE` (default `/api/login`).

Keep it gentle on a free host: 10 to 20 concurrent clients for 20 to 30 seconds is plenty. The script first waits for a sleeping server to wake up, so the cold start is not counted in the results.
