# Phase 3 handoff (backend half)

## Run locally
```bash
pnpm install
docker compose -f infra/docker-compose.yml up -d
pnpm format && pnpm verify
# DB tests (needs a superuser URL):
DATABASE_URL=postgres://postgres:postgres@localhost:5432/gatekeeper_test pnpm --filter @gatekeeper/db test
REDIS_URL=localhost:6379 pnpm --filter @gatekeeper/integration-tests test
```
Expected fixes on first run: lockfile, ESLint/Prettier nits, the vitest shim used here is not real vitest (`toThrow(string)`, nested `toMatchObject` behave slightly differently).

## What is verified (sandbox, real Redis 7 / Postgres 16)
core 144+5+9, api 27, sdk 31, integration 4+3, db 8, control-plane 68.

## Exit check
`tests/integration/src/exit-check.test.ts`: `ControlPlane.updateRule` -> Redis snapshot/version/pub-sub -> `LiveConfig` -> `CheckService`. Measured 27ms with pub/sub; bounded by the 2s poll if the message is lost. Revoked key rejected within 5s though the auth cache TTL is 30s (pub/sub invalidation).

## Still to build
1. `packages/db/src/schema.ts` (Drizzle mirror of `0001_init.sql`) and `PostgresControlStore` (transaction helper doing `SET LOCAL app.org_id/app.user_id`; run the same behaviour tests as `MemoryControlStore`).
2. Better Auth (email + OAuth) in `apps/dashboard`, mapping `user.id` to `Actor`.
3. Dashboard route handlers (Zod, `Idempotency-Key`, `If-Match` -> 428/412), `rateLimit` hook calling the Gatekeeper SDK with local fallback.
4. UI: projects, keys (show once), rule builder + simulator, audit log, onboarding wizard (poll `getOnboardingStatus`).
5. Playwright test: edit a rule in the UI, assert enforcement changes < 5s.

## Interview talking points
- Tenant isolation at two layers (repository scoping + FORCE RLS), proven by a mutation-tested cross-tenant matrix.
- Propagation: write order snapshot -> version -> publish; pub/sub for latency, poll for correctness; versions monotonic.
- Outbox: Postgres is truth; Redis outage delays propagation but never loses it.
- Revocation latency bounded by pub/sub, not by cache TTL.
