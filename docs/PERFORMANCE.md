# Performance

All numbers come from the scripts in [bench/](../bench), so anyone can reproduce them.

## Hot path: the Redis Lua limiter on its own

Measured on 2026-12-05 with `node bench/core-bench.mjs`.

- Machine: 2 vCPU Intel Xeon at 2.1 GHz, Node 22, Redis 7.0.15 on the same machine.
- Latency: 20,000 sequential checks with one request in flight, after a warm-up.
- Throughput: 64 checks in flight for 5 seconds over one connection.
- Every check touches a different one of 1,000 clients, so this is realistic key spread, not one hot key.

| Algorithm (allow path) | p50 ms | p95 ms | p99 ms | max ms | checks/s |
| ---------------------- | -----: | -----: | -----: | -----: | -------: |
| fixed_window           |  0.079 |  0.114 |  0.265 |  8.386 |   55,220 |
| sliding_window_counter |  0.077 |  0.109 |  0.149 |  2.659 |   57,388 |
| token_bucket           |  0.087 |  0.123 |  0.160 |  2.099 |   55,499 |
| concurrency            |  0.082 |  0.118 |  0.172 |  4.537 |   52,653 |

Deny path (fixed_window, limit 1): p50 0.078 ms, p95 0.105 ms, p99 0.136 ms. Denying costs the same as allowing, so an attack does not make the limiter slower.

### What this means

- A check is one Redis round trip, about 0.08 ms at the median and under 0.3 ms at p99.
- One small machine, with the load generator and Redis fighting over the same two CPUs, sustains more than 50,000 checks per second.
- All four algorithms perform alike, so the algorithm can be chosen for behaviour, not speed.

### What this does not include

This is the decision engine only. A real request also pays for the network, TLS, HTTP parsing, API key lookup and rule matching. In production, latency is dominated by the round trip between the API and Redis, and between your app and the API. Keep Gatekeeper and its Redis in the same region.

## End to end over HTTP

Measured on 2026-12-05 with `node bench/http-load.mjs` against the public demo API.

- Client: a laptop (11th gen Intel Core i7, Node 24) on a home internet connection, far from the server.
- Server: Render free tier, a shared fraction of a CPU, with a free Key Value (Redis) store.
- Load: 10 concurrent clients for 20 seconds, a new client name on every request, so every check takes the allow path.

| Requests | Duration | Throughput | Errors | p50    | p95    | p99    | max     |
| -------- | -------- | ---------- | ------ | ------ | ------ | ------ | ------- |
| 699      | 20.3 s   | 34.5 / s   | 0      | 250 ms | 323 ms | 858 ms | 2630 ms |

All 699 requests returned `200` with an `allow` decision.

### How to read this

- The latency is mostly the internet. A round trip between a laptop and a free server far away is a couple of hundred milliseconds before any work is done. The core benchmark above shows the decision itself takes about 0.08 ms.
- The throughput is not the server's limit. With 10 clients each waiting about 0.25 s per answer, the most this test can send is about 40 requests per second. It measures the test setup, not the service.
- The rare slow requests (p99 and max) are typical of a shared free instance.
- Newer versions of the script also measure a bare `GET /healthz` as a baseline, and print how much extra a check costs on top of it.

To measure your own deployment, run `node bench/http-load.mjs <url>` from a machine close to the server and add the result here.

## Cost of the live-replay read endpoint

`GET /v1/decisions/recent` (ADR-015) reads the decision stream with `XREVRANGE ... COUNT 500`. To check that it cannot hurt `POST /v1/check`, the core benchmark was run alone (three runs) and again while a second connection read 500 stream entries 10 times a second. The endpoint's own limits allow at most one such read every 2 seconds, so that is about 20 times the worst case.

Measured on 2026-12-06 on a 2 vCPU machine, `fixed_window` allow path:

| Run                                 |   p50 ms |      p99 ms |
| ----------------------------------- | -------: | ----------: |
| Benchmark alone (3 runs)            | 0.058-0.059 | 0.119-0.146 |
| With 10 stream reads per second     |    0.063 |       0.204 |

The check path itself is unchanged: none of its source files differ from before the endpoint was added. The extra latency under 20 times the allowed read load is a few microseconds at the median and stays under a quarter of a millisecond at p99.
