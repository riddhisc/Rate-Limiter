# Gatekeeper

Multi-tenant API protection and usage-control platform (rate limiting, quotas, abuse prevention) with SDKs and a dashboard. Self-hostable. Goals: show strong full-stack engineering and Forward Deployed Engineer skills (integration, debugging, runbooks, measured impact).

Source of truth for design: `docs/PROPOSAL.md` (approved, with amendments in section 11) and `docs/adr/`.

## Stack
pnpm 9 + Turborepo monorepo, Node 22, strict TypeScript. Fastify (apps/api), Next.js App Router (apps/dashboard), BullMQ (apps/worker), Redis 7, PostgreSQL 16, Drizzle, Better Auth, Vitest, Testcontainers, Playwright, k6.

## Conventions
- Strict TypeScript, **no `any`** (lint enforces). Small modules, meaningful names, comments only where intent is not obvious.
- Conventional commits (commitlint). Small commits. Each commit builds.
- Hot path (`POST /v1/check`) touches only Redis and process memory, never Postgres.
- Redis is the clock (Lua `TIME`). One Lua script, one round trip per check.
- Every algorithm has a Lua implementation and a TS reference implementation behind one interface; property tests compare them.
- Validate all external input with Zod. Secrets server-side only.
- New significant decision => new ADR in `docs/adr/`.

## Verify
`pnpm verify` (lint, typecheck, test, build). Integration tests need Docker (Testcontainers). Local services: `docker compose -f infra/docker-compose.yml up -d`.

## Phases
0 scaffold, 1 core+API+Redis, 2 SDK+example, 3a control-plane foundations, 3b rules, 4 analytics+worker+alerts, 5 CLI+docs+FDE, 6a proof, 6b ship. End of Phase 2 is the first safe stopping point. After each phase: give verify commands and interview talking points.

## PROGRESS
Update at the end of every session.

- 2026-12-02 (session 1): Phase 0 scaffold, CI, compose, ADRs 001-011, proposal amendments.
- 2026-12-02 (session 2): Phase 1 built. `packages/core` (4 algorithms Lua+TS, penalty ladder, quota, key projection, challenge tokens) and `apps/api` service layer (auth, rule matching, lists, check service, handlers, metrics, events) are verified: 144 + 21 tests pass against a real Redis 7, strict tsc clean. **Unverified** (no network in the build sandbox): Fastify/Zod/ioredis glue (`server.ts`, `main.ts`, `schemas.ts`, `config.ts`, `ioredis-client.ts`, `seed.ts`), the lockfile, ESLint/Prettier, real Vitest, Testcontainers. See `docs/PHASE-1.md` for the exact commands and expected fixes.
- Next: user runs `pnpm install && pnpm verify`, pastes errors; fix glue; commit lockfile; then Phase 2 (SDK + examples/nextjs-saas). Phase 1 is NOT done until `pnpm verify` is green.
- 2026-12-02 (session 3): Phase 2 built. `packages/sdk-js` (Gatekeeper client: hard timeout, circuit breaker, fail-open/closed, in-process fallback limiter, trusted-proxy IP extraction, Express/Next route handler/middleware/Server Action adapters, RateLimit-* and Retry-After) and `tests/integration` (real API handlers over HTTP + real Redis; kills the API mid-run) are verified: SDK 31 tests, integration 4 tests (stable over 4 runs), strict tsc clean. Totals verified here: core 144, api 21, sdk 31, integration 4. **Unverified**: `examples/nextjs-saas` (needs next/react install), plus all Phase 1 glue listed above. See `examples/nextjs-saas/DEMO.md`.
- Phase 2 is not signed off until the user runs `pnpm install && pnpm verify`, then the demo in `examples/nextjs-saas/DEMO.md`. After that: Phase 3a.
- 2026-12-03 (session 4): Step 3 backend built. `packages/db` migration + RLS tests (8, real Postgres), `packages/control-plane` (68 tests incl. cross-tenant matrix, mutation-tested), data-plane propagation (`LiveConfig`), Turnstile verifier + `/v1/challenge/verify`, connection-test marker (api 27 tests), `tests/integration/exit-check.test.ts` (rule edit -> enforcement changed in ~30ms over real Redis; also with pub/sub dropped via the 2s poll; key revocation <5s despite 30s auth cache). ADRs 012-014. **Not built yet**: Drizzle `schema.ts`, Postgres `ControlStore`, Better Auth wiring, `apps/dashboard` (UI, route handlers, rule builder, wizard). 3a "stop and show me" is therefore only half met: backend verified, UI not built. The "in the UI" part of the 3b exit check is unproven until the dashboard exists.
- Next: user runs `pnpm install && pnpm verify` (Phases 1-2 still unsigned); then build Postgres store + dashboard.
- 2026-12-03 (session 4b): Phase 4 worker core only. `apps/worker` rollup + alerts (11 tests, real Redis), rollup upsert/retention SQL verified on real Postgres, migration 0002. **Phase 3 is NOT done** (no dashboard/Postgres store/Better Auth), so the SSE view, charts, top offenders, plan-vs-quota, alert-rule storage and the exit check are not built; main.ts BullMQ glue unverified. Phase 5 not started. See docs/PHASE-4.md.
- 2026-12-06 (session 5): Demo deployed and front door built. API on Render free tier (Docker, Key Value Redis; sleeps after 15 min idle, about 1 min to wake; counters reset on restart), site on GitHub Pages (`.github/workflows/pages.yml`). Added CORS allow-list (`apps/api/src/cors.ts`, env `CORS_ORIGINS`), Swagger UI at `/docs`, `/` redirects to the site. Static multi-page site in `site/` (home, live demo, attack lab, simulator, replay, architecture; light/dark; view transitions; background API wake). Benchmarks in `bench/` and `docs/PERFORMANCE.md`; `docs/THREAT-MODEL.md`, `docs/INCIDENTS.md`, `docs/runbooks/`. New read-only endpoint `GET /v1/decisions/recent` (ADR-015) feeds the Replay page with masked live demo decisions; it needs `BOOTSTRAP_READ_KEY` (scope `decisions:read`, demo project only) and does not touch the `/v1/check` path. CI is green (lint, typecheck, tests). Next: dry-run mode for rules (plan first, ADR-016), then a CLI, then the dashboard with sign-in.
