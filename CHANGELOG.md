# Changelog

All notable changes are documented here. Format: Keep a Changelog; versioning: SemVer.

## [Unreleased]

### Added
- Dry-run mode for rules (`"mode": "dry_run"`, ADR-016): a rule can be tried on live traffic without blocking anyone.
- Security hardening: webhook SSRF guard, IPv6 /64 grouping, challenge tokens bound to their rule, failed-authentication throttle, separate cache for unknown keys, `SECURITY.md`, CodeQL and Dependabot, Redis operations guide, a multi-stage non-root Docker image checked in CI, and a blocking dependency audit.
- Public demo: API on Render, static site on GitHub Pages with live demo, attack lab, simulator, replay and architecture pages.
- `GET /v1/decisions/recent`: read-only, rate-limited, masked view of recent demo decisions for the Replay page (ADR-015).
- Benchmarks (`bench/`), performance results, threat model, incident log and runbooks.
- Monorepo scaffold, CI, Docker Compose, ADRs 001-011.
- Core limiters (fixed window, sliding window counter, token bucket, concurrency) in Lua and TS; penalty ladder; monthly quota.
- API service layer: key auth with revocation, route rules, allow/denylists, metrics, decision events.
- `@gatekeeper/sdk`: timeout, circuit breaker, fail-open/closed, local fallback, Express and Next.js adapters.
- `examples/nextjs-saas` demo app.
- Control-plane core (`packages/control-plane`): orgs/roles, projects, API keys (shown once, rotation with grace, revocation), versioned rules (If-Match, Idempotency-Key), simulator, append-only audit, transactional outbox, cross-tenant test matrix.
- Data plane: challenge verification logic with a Turnstile verifier (mockable; served as `/v1/challenge/verify` once `TURNSTILE_SECRET` is set), connection-test first-check marker, live config propagation (pub/sub + 2s version poll).
- Postgres migration with RLS, partitioned rollups (`packages/db`).

