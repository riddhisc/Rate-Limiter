# Development guide

How to build, test and run Gatekeeper locally, plus the conventions the code follows.

## Stack

pnpm 9 and Turborepo monorepo, Node 22, strict TypeScript. Fastify (`apps/api`), Next.js App Router (`apps/dashboard`), BullMQ (`apps/worker`), Redis 7, PostgreSQL 16, Drizzle, Better Auth, Vitest, Testcontainers, Playwright, k6.

## Conventions

- Strict TypeScript, no `any` (lint enforces it). Small modules, meaningful names, comments only where intent is not obvious.
- Conventional commits (commitlint). Small commits, and each commit builds.
- The hot path (`POST /v1/check`) touches only Redis and process memory, never Postgres.
- Redis is the clock (Lua `TIME`). One Lua script, one round trip per check.
- Every algorithm has a Lua implementation and a TypeScript reference implementation behind one interface, and property tests compare the two.
- All external input is validated with Zod. Secrets stay server-side.
- A significant decision gets a new ADR in [docs/adr](adr).

## Run the checks

```bash
nvm use 22 && corepack enable
pnpm install
docker compose -f infra/docker-compose.yml up -d    # Redis and Postgres

pnpm verify                                         # build, lint, typecheck, test
```

Integration tests start Redis with Testcontainers, so Docker must be running. To reuse the Redis from the compose file instead, set `REDIS_URL`:

```bash
REDIS_URL=localhost:6379 pnpm test
```

Database tests need a superuser URL, and the cross-package integration tests need Redis:

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/gatekeeper_test pnpm --filter @gatekeeper/db test
REDIS_URL=localhost:6379 pnpm --filter @gatekeeper/integration-tests test
```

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

To exercise the analytics worker, run an attack against the API and look at the rollups:

```bash
DATABASE_URL=postgres://gatekeeper:gatekeeper@localhost:5432/gatekeeper packages/db/scripts/migrate.sh
DATABASE_URL=... REDIS_URL=redis://localhost:6379 pnpm --filter @gatekeeper/worker exec tsx src/main.ts
API_KEY=<seeded key> ./scripts/attack.sh 300
psql $DATABASE_URL -c "select decision, sum(count) from rollup_1m group by 1"
```

## Design choices worth knowing

- **Zod lives in `apps/api`, not `packages/core`.** This keeps `core` dependency-free, so it is easy to test and light for the SDK.
- **A small Prometheus registry** (`metrics.ts`) instead of `prom-client`. The metric set is small and fixed, and the registry has tests.
- **`denylisted` and `allowlisted` are decision reasons.** A denylist match wins over an allowlist match.
- **A test-clock variant of the Lua script** reads `nowMs` from ARGV so the property test can drive a fake clock. Production uses `RedisLimiter({ redis })`, which reads Redis `TIME` and ignores any client time. Correctness never depends on TTLs; TTLs are garbage collection only.
- **Events include the raw subject value**, which is needed for "top offending keys". The public decisions endpoint masks it (see ADR-015).

## What is built, what is not

Built and tested: the core engine, the API, the SDK, the control-plane backend, live configuration, and the analytics worker (rollups, alerts, retention). Deployed: the public API and the website with a live demo.

Not built yet: email verification and password reset, deploying the dashboard, command line replay and pushing rules, and the remaining guides. The worker's BullMQ and `pg` wiring (`apps/worker/src/main.ts`) has no automated test of its own; the rollup logic it calls does. See the roadmap in [PROPOSAL.md](PROPOSAL.md).
