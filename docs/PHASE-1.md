# Phase 1 handoff: core, API, Redis

## Status

| Part | State |
|---|---|
| `packages/core`: 4 algorithms in Lua and TS, penalty ladder, quota, key projection, challenge tokens | **Verified**: 144 tests green against real Redis 7, strict `tsc` clean |
| `apps/api`: auth, rule matching, lists, check service, handlers, metrics, events | **Verified**: 21 tests green against real Redis 7, strict `tsc` clean |
| `apps/api`: `server.ts`, `main.ts`, `schemas.ts`, `config.ts`, `ioredis-client.ts`, `seed.ts` (Fastify, Zod, ioredis glue) | **Written but never compiled or run** (packages could not be installed in the build sandbox) |
| Lockfile, ESLint, Prettier, Vitest itself, Testcontainers, Docker | **Not run** |

The tests were run with a local stand-in for Vitest and a local Redis 7 process. Run the real thing with the commands below.

## Run it on your machine

```bash
cd gatekeeper
nvm use 22 && corepack enable
pnpm install                       # creates pnpm-lock.yaml
docker compose -f infra/docker-compose.yml up -d

pnpm lint                          # expect some style fixes; run `pnpm format` first
pnpm typecheck                     # expect small errors in the unverified glue (see below)
pnpm test                          # Testcontainers starts Redis itself; Docker must be running
pnpm build
```

To reuse the compose Redis instead of Testcontainers: `REDIS_URL=localhost:6379 pnpm test`.

### Where I expect the first problems (the unverified glue)

1. `schemas.ts` -> `config.ts`: `exactOptionalPropertyTypes` can reject Zod's `T | undefined` optional fields when assigned to the `?: T` interfaces in `types.ts`. Fix by mapping in `config.ts` or by relaxing those interface fields to `T | undefined`.
2. `server.ts`: Fastify 5 typings for `reply.header(...)`/`reply.status(...).send(...)`. The logic is simple; adjust types as the compiler asks.
3. `ioredis-client.ts`: argument typing for `xadd` and `evalsha` spreads.
4. Versions in `package.json` files are caret ranges from my memory. Bump if an install fails.
5. If ESLint's strict type-checked preset flags tests (e.g. `no-non-null-assertion`, unnecessary conditions), fix them rather than disabling rules.

Paste any errors back to me and I'll fix them.

## Try the API by hand

```bash
export KEY_PEPPER=dev-pepper CHALLENGE_SECRET=dev-secret REDIS_URL=redis://localhost:6379
pnpm --filter @gatekeeper/api seed demo        # prints a key, shown once
pnpm --filter @gatekeeper/api dev              # API on :3001, rules from apps/api/config/rules.example.json

KEY=gk_test_...   # paste from the seed output
for i in $(seq 1 10); do
  curl -s -i localhost:3001/v1/check -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
    -d '{"subject":{"type":"ip","value":"203.0.113.9"},"route":"/login","method":"POST"}' \
    | grep -E "HTTP/|RateLimit-Remaining|Retry-After|\"decision\"|\"reason\"" | tr '\n' ' '; echo
done
curl -s localhost:3001/readyz; curl -s localhost:3001/metrics | grep gatekeeper_checks
```

Expected: five `allow`, then `rate_limited`, two `challenge_required`, then `banned` with `Retry-After`.

## Deviations from the proposal (decisions you may want to veto)

- **Zod lives in `apps/api`, not `packages/core`.** This keeps `core` dependency-free so it is fully testable and light for the SDK. A shared `contracts` package can come later.
- **Own tiny Prometheus registry** (`metrics.ts`) instead of `prom-client`: the metric set is small and fixed, and it has tests. Swap if you prefer the standard library.
- **Extra reasons** `denylisted` and `allowlisted` in `CheckResponse`; the OpenAPI sketch only listed `challenge_required` and friends. Denylist wins over allowlist.
- **Test-clock script variant.** The same Lua can be built to read `nowMs` from ARGV so the property test can drive a fake clock. Production uses `RedisLimiter({ redis })` which reads Redis `TIME` and ignores any client time. Correctness never depends on TTLs; TTLs are garbage collection only.
- **Not in Phase 1:** `/v1/challenge/verify` (Turnstile), `/v1/config`, per-request `dryRun`, Redis pub/sub invalidation for the key cache (the `invalidate` hook exists), rule hot-reload. They belong to Phases 2 and 3b.
- Events include the raw subject value (needed for "top offending keys"). Retention and IP privacy get decided in Phase 4.

## Interview talking points

- **One round trip, atomic.** Ban check, quota, algorithm and violation escalation run in one Lua script, so there is no check-then-act race, and `TIME` is read inside Redis so API node clocks cannot cause over-admission.
- **Two implementations, one oracle.** The TS `MemoryLimiter` doubles as the SDK's local fallback and as the reference. The property test runs 120 random scenarios x 300 operations through both and fails on any divergence (it found no mismatches).
- **Concurrency proof.** 400 parallel attempts over 10 connections admit exactly the limit for each algorithm and exactly 30 under a 30-request monthly quota.
- **Penalty ladder design.** Violations decay from the end of the last ban, not the start, so a long ban cannot "decay away" its own history; repeat offenders escalate to the next rung.
- **Sliding window counter** trades exactness for O(1) memory; the test shows it blocks the boundary burst a fixed window allows.
- **Key revocation.** Revocation deletes the Redis projection; the API's cache bounds staleness at 30s by default and `invalidate()` makes it immediate. A test proves a revoked key is rejected within the TTL.
- **Tenant safety.** Leases embed the project id and cannot be released by another project.
- **Graceful degradation.** Redis failure becomes a typed `503 store_unavailable`; the SDK (Phase 2) applies fail-open or fail-closed. Analytics writes are bounded and dropped under pressure, never blocking a decision.
