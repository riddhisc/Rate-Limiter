# Changelog

All notable changes are documented here. Format: Keep a Changelog; versioning: SemVer.

## [Unreleased]

### Added
- Site: a warm-up script on every page that wakes the free Render API and dashboard in the background and shows a status chip for each (checking, waking up with elapsed time, online, unreachable); a live status strip on the home page with real counts from the API's public decisions window (never filled in while the API sleeps); a content security policy on every page (`scripts/check-site.mjs` enforces it); site tests in `tests/site` (`pnpm test:site`).
- Dashboard front door: a welcome page for signed-out visitors, a link back to the project site in the header, a short explanation of organizations, projects, keys and rules, a one-click sample project, and a "what to do next" guide with a ready curl command on each project page.
- A Show/Hide button on every password field in the dashboard.
- Optional two-step sign-in (TOTP) for the dashboard (ADR-021): set up, turn off and new recovery codes from an Account security screen; sign-in asks for a code (or a recovery code) after the password; `GET /api/me` reports `mfaEnabled`. New routes `POST /api/mfa/setup`, `/enable`, `/disable`, `/recovery-codes` and `POST /api/auth/login/mfa`. New tables `user_mfa` and `mfa_recovery_codes` behind `gatekeeper_auth` (migration `0006_mfa.sql`). TOTP is implemented with `node:crypto`; no new dependency.
- New setting `MFA_ENCRYPTION_KEY` (32 bytes, base64; optional `MFA_KEY_VERSION`, `MFA_ENCRYPTION_KEY_PREVIOUS`, `MFA_KEY_VERSION_PREVIOUS`). The dashboard refuses to start in production without a valid key. **Back it up.** See docs/runbooks/deploy-dashboard.md.


### Fixed
- Sign-up failed on a managed Postgres (such as Render) with `permission denied to set role "gatekeeper_auth"`: the migration user created the application roles but could not switch to them. Migration `0007_role_membership.sql` grants that membership. It is safe to run again, and for a superuser it changes nothing.

### Changed
- `GET /api/me` now also returns `mfaEnabled`. A login for an account that has two-step sign-in on answers `200 { mfaRequired, challenge }` with no cookie instead of opening a session; accounts without it are unchanged.

### Documentation
- Added `docs/SECURITY-SUMMARY.md` (what is protected, accepted and not built, each with the test or check behind it) and `docs/INTERVIEW-NOTES.md` (talking points with the trade-offs stated plainly).
- The test tables in the README and the application guide now count test files instead of quoting test totals that had drifted apart, and `scripts/check-docs-facts.mjs` (part of `pnpm lint`) fails when the ADR count on the site or those tables no longer match the repository.

### Security
- Sign-in data (users, sessions, email tokens) moved behind a separate database role, `gatekeeper_auth`; the tenant role `gatekeeper_app` can no longer read it (migration `0005_auth_role.sql`, ADR-020).
- Dashboard sign-in: login failures are throttled per email and address, with a delay (never a lockout) per account; sign-up always answers `202` and never reveals whether an address is registered; the session cookie is `__Host-gk_session` over HTTPS; unauthenticated routes accept bodies up to 8 KB; cookie-carrying writes with no Origin and no Sec-Fetch-Site are refused.
- Passwords: scrypt cost raised to N=2^16, hashes upgrade on the next login, the 10,000 most common passwords and the account's own email are rejected, and a rejected reset password no longer burns the reset link.
- CI and release: all workflow actions are pinned to commit IDs, npm publishing runs in the `npm-publish` environment from `main` only, packed packages are checked before publishing, and the dashboard Docker image is built and smoke-tested in CI.
- API: in production, `/metrics` is refused and the `/readyz` detail is hidden when `METRICS_TOKEN` is not set (it used to be open). Set `METRICS_TOKEN` or Prometheus gets `401`.
- Dashboard sign-in: once an account has had 50 failures in an hour from all addresses together, password checks for it run one at a time, each after the 2 second delay, with at most 5 waiting (then `429` with `Retry-After`). However many addresses an attacker uses, that is about 1800 guesses per account per hour. The account is never locked.
- Release: the npm tarballs that pass the pack checks are the ones that get published (`npm publish <tarball>`), and the check fails on a missing, duplicated or unexpected tarball. The runbook now describes the three stages: first release with a token, then trusted publishing, then deleting the token.
- CI: CodeQL moved to v4.39.6; every pinned action SHA was checked against its tag.
- Deployment: `render.yaml` generates `METRICS_TOKEN` for the API; `.env.example` and the monitoring docs say where to find it and how to send it.
- Docs: the threat model's statements about sign-up and reset timing now agree with the code.

### Changed
- The SDK and core packages are renamed `@riddhisc/gatekeeper-sdk` and `@riddhisc/gatekeeper-core` and are set up for publishing to npm from GitHub Actions with provenance (tag `npm-v<version>`, see docs/runbooks/publish-npm.md).
- Dependabot no longer proposes major updates for vitest, typescript and vite, which must be upgraded together.

### Added
- Website page "Use it" (`site/integrate.html`): copy-paste steps to get a key, write a rule and add the check to an Express, Next.js or plain HTTP server.
- Home page: a 10-second Attack lab recording (`site/assets/attack-lab.gif`) replaces the placeholder.
- Dashboard deployment: `apps/dashboard/Dockerfile`, a `gatekeeper-dashboard` service and database in `render.yaml`, and `RUN_MIGRATIONS=true` so the server applies its own migrations on start. See docs/runbooks/deploy-dashboard.md.
- Email confirmation and password reset (ADR-019): hashed single-use links (24 hours to confirm, 30 minutes to reset), rate limits, all sessions ended after a reset, Resend for sending and a console mode for development only. Migration `0004_email_tokens.sql`. Unconfirmed accounts cannot create organizations.
- Dashboard screens (`apps/dashboard/public`) and a `dev:memory` script to try them locally with no services.
- Dashboard server (`apps/dashboard`): email and password sign-in with server-side sessions, and the control plane over HTTP (organizations, members, projects, keys, versioned rules, lists, audit). See docs/DASHBOARD-API.md and ADR-018.
- `PostgresControlStore` (ADR-017): the control store on Postgres with Row Level Security. The control-plane test suite runs against it when `DATABASE_URL` is set.
- `gatekeeper` command line tool (`packages/cli`): `init`, `validate`, `simulate` and `doctor`. See docs/CLI.md.
- Grafana dashboard and monitoring guide (`infra/grafana-dashboard.json`, docs/MONITORING.md).

## [0.1.0] - 2026-12-10

First tagged release. The data plane, SDK, control-plane logic, worker and public demo are in place. The dashboard UI, the Postgres-backed control store with sign-in and the command line tool are not built yet.

### Added
- Core limiters (fixed window, sliding window counter, token bucket, concurrency) in Redis Lua and TypeScript, cross-checked by tests; penalty ladder (challenge, then escalating bans); monthly quotas; per-plan overrides.
- API service: `POST /v1/check`, lease release, connection test, key authentication with revocation, route rules, allow and deny lists, Prometheus metrics, decision events on a Redis Stream.
- Dry-run mode for rules (`"mode": "dry_run"`, ADR-016): a rule can be tried on live traffic without blocking anyone.
- Human-check verification (`POST /v1/challenge/verify`, served when `TURNSTILE_SECRET` is set) with signed challenge tokens bound to project, subject and rule.
- `@gatekeeper/sdk`: timeout, circuit breaker, fail-open or fail-closed, local fallback, Express and Next.js adapters.
- Control-plane core (`packages/control-plane`): organisations and roles, projects, API keys (shown once, rotation with grace, revocation), versioned rules, simulator, append-only audit log, transactional outbox, cross-tenant test matrix.
- Worker: rollups into Postgres and alerts by email, Slack or webhook.
- Postgres schema with row-level security and partitioned rollups (`packages/db`).
- `GET /v1/decisions/recent`: read-only, rate-limited, masked view of recent demo decisions for the Replay page (ADR-015).
- Public demo: API on Render, and a static site on GitHub Pages with a live demo, attack lab, simulator, replay and architecture pages.
- Documentation: application guide, integration guide, design system, threat model, ADRs 001-016, runbooks, incident log, performance results and benchmarks.

### Security
- Webhook SSRF guard: only public HTTPS addresses, no redirects.
- IPv6 clients are counted by /64; a denied IPv6 address blocks its /64.
- Throttle on repeated wrong API keys, and a separate small cache for unknown keys.
- `/metrics` and the `/readyz` detail can be protected with `METRICS_TOKEN`.
- Multi-stage Docker image running as a non-root user, built and smoke-tested in CI.
- Blocking dependency audit, CodeQL scanning, Dependabot, `SECURITY.md`.
- Tests that the application database role is unprivileged and that every tenant table forces row-level security.
- Redis operations guide (persistence, memory limit, eviction policy).
