# Changelog

All notable changes are documented here. Format: Keep a Changelog; versioning: SemVer.

## [Unreleased]

### Added
- Monorepo scaffold, CI, Docker Compose, ADRs 001-011.
- Core limiters (fixed window, sliding window counter, token bucket, concurrency) in Lua and TS; penalty ladder; monthly quota.
- API service layer: key auth with revocation, route rules, allow/denylists, metrics, decision events.
- `@gatekeeper/sdk`: timeout, circuit breaker, fail-open/closed, local fallback, Express and Next.js adapters.
- `examples/nextjs-saas` demo app.
