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

Run `node bench/http-load.mjs <url>` against your own deployment and record the result here.
The public demo runs on free hosting (a shared fraction of a CPU, and a sleeping instance), so its numbers measure the free tier and the internet distance, not the design.
