# Changelog

All notable changes are documented here. Format: Keep a Changelog; versioning: SemVer.

## [Unreleased]

### Changed
- Dashboard files carry an `ETag` and answer `If-None-Match` with a `304` and no body while unchanged, still with `no-cache` so a new release shows at once. `index.html` preloads every module so the browser fetches them in parallel instead of one import at a time. A test fails if a module is missing from the preload list.
- The dashboard script is split from one 2,400-line `app.js` into a short entry file and small ES modules in `public/app/` (api, dom, layout, auth, guest, orgs, rules, and so on). No build step, no new dependency, and the strict content security policy is unchanged. The server serves the module files from a list read at startup. Behaviour is the same; a test now fails when a module passes 350 lines or uses a markup-parsing sink.

### Added
- Dashboard paths and screens: the app uses clean History-API paths (`/sign-in`, `/sign-up`, `/demo`, `/dashboard`, `/orgs/...`) instead of `#/` links. The server serves the page only for an allow-list of client paths, a small styled 404 for the rest, and the JSON 404 for `/api`. Old `#/` links and old emailed links keep working for at least one release. Verification and reset links now carry the token in the fragment (`/verify-email#token=`, `/reset-password#token=`), which the page removes after reading. A `return_to` after sign-in is accepted only for a plain app path.
- Dashboard header with a project switcher, section links, an account menu and the guest banner when signed in, and a slim header (logo that links to the site, Docs, Sign in, Create account) when signed out. Page titles read "X | Gatekeeper"; the app pages are `noindex`.
- Full-page `/sign-in` and `/sign-up` with "Try the demo workspace (no sign-up)", and a `/demo` page whose single button reads "Open the demo workspace" with limits read from `GET /api/demo` (now also `maxWindowMinutes`, `startsPerHour`, `sampleRules`).
- Overview screen for a project from existing data only (rules, keys, list entries, latest audit entries), with a "Send a request to see activity" hint and a copyable curl using a placeholder key. A guest sees the same screen labelled "Sample data".
- Site: "Sign in" and "Create account" in every header and the mobile menu, as plain links to the app. The addresses live in `site/assets/config.js`; `node scripts/site-config.mjs` rewrites the content security policy and marked links, and `scripts/check-site.mjs` fails when a page drifts. The status chip is named "App".
- Optional `LEGACY_HOSTS` (default empty): `GET`/`HEAD` page requests for a listed old host get a `308` to the same path on the first `DASHBOARD_ORIGIN`. `/api`, `/healthz` and writes are never redirected.
- Site footer in columns on every page (Try it, Build with it, The app, Project) with a link to every page and to the demo workspace, Sign in and Create account. The "Next" cards at the bottom of pages are gone: the footer and the top menu already link everywhere. The Back to top button is smaller, stops above the footer instead of covering it, and scrolls up more slowly; the text "Back to top" links are gone.
- Runbook sections for moving the API to `gatekeeper-api.riddhichavan.com` and for retiring the old dashboard address.
- The dashboard moves to `https://gatekeeper-app.riddhichavan.com`. Every dashboard link on the site ("Try the live dashboard", the Dashboard page buttons and the footer), the warm-up script and its status chip now use the new address, and the dashboard's own "Back to the Gatekeeper site" and header links use `https://gatekeeper.riddhichavan.com`. The site's content security policy `connect-src` lists exactly the API, the new dashboard and (for the rollback window only) the old onrender.com dashboard address. `DASHBOARD_ORIGIN` accepts a comma-separated list of up to three exact origins (no wildcards, exact string match, the first is used in emailed links), so both dashboard addresses can answer during the move. `scripts/check-site.mjs`, `tests/site/custom-domain.test.mjs`, `apps/dashboard/src/origins.test.ts` and the runbook `docs/runbooks/custom-domain.md` (with the exact order to merge, deploy and set the variable) cover it.
- One brand across the site and the dashboard: the dashboard now has the site's header (logo, the same eight links in the same order, a light/dark switch and a mobile menu), colours, font stack, favicon and "Name | Gatekeeper" page titles, with a "Back to the Gatekeeper site" link and the API docs page one click away. Every site page has the same navigation order (Live demo, Attack lab, Simulator, Replay, Dashboard, API docs, Architecture, Use it) and a footer note with "Open the real dashboard", the wake-up time and the email limit. `tests/site/brand.test.mjs` fails if the navigation, shared colours, icon or theme script drift apart. The dashboard's strict content security policy is unchanged (the theme script is served from its own origin).
- Runbook `docs/runbooks/custom-domain.md`: how to move the site, dashboard and API to `gatekeeper`, `gatekeeper-app` and `gatekeeper-api` subdomains of riddhichavan.com and send email from the verified `send.riddhichavan.com` subdomain. It lists only records to add (BigRock DNS), the order of the setting changes (`CORS_ORIGINS`, `DASHBOARD_ORIGIN`, `EMAIL_FROM`), cookie behaviour, a checklist and a rollback. It is preparation only: no DNS record has been added.
- Guest organizations (ADR-022): "Try the live dashboard" starts a one-hour guest session with no sign-up. `POST /api/demo/start` (open route, 8 KB body) creates a guest account (no password, no mailbox), one organization, one project and three sample rules; `GET /api/demo` reports whether it is on. Fixed limits (3 projects, 10 rules, 5 test keys, 50 list entries, rule windows of at most an hour), 3 starts an hour per address, a cap on guest organizations at once (`DEMO_MAX_GUESTS`, default 40, answer `503 demo_full`), and no invites, live keys, key rotation, email or two-step set-up for guests. A job every minute deletes expired guests with their keys, Redis keys and rows. The API spends one shared budget for all guest projects (`GUEST_CEILING_PER_MINUTE`, default 600). Migration `0008_guest_orgs.sql`; new setting `DEMO_ENABLED` (off unless set; on in `render.yaml`). Dashboard banner with a countdown and a "Create a free account" button, and "Try the live dashboard" buttons on the dashboard welcome and sign-in screens and on the project site.
- API reference inside the site (`site/api-docs.html`): every endpoint, request and response shapes, and a Try it button that calls the live API with the public demo keys only. It shows a build-time snapshot of the OpenAPI document (`site/assets/openapi.json` and `openapi-snapshot.js`, generated by `scripts/gen-openapi-snapshot.mjs` from `apps/api/src/openapi.ts`; CI fails when it is stale) immediately, then swaps in the live `/openapi.json` when the API answers. The Render `/docs` explorer stays as a fallback and is linked once in the footer as "Raw API reference"; the top navigation no longer points at an onrender.com address. New API tests (`apps/api/src/docs.test.ts`) check that the snapshot matches what the API serves and that CORS allows only the site origin.
- Site: a warm-up script on every page that wakes the free Render API and dashboard in the background and shows a status chip for each (checking, waking up with elapsed time, online, unreachable); a live status strip on the home page with real counts from the API's public decisions window (never filled in while the API sleeps); a content security policy on every page (`scripts/check-site.mjs` enforces it); site tests in `tests/site` (`pnpm test:site`).
- Dashboard front door: a welcome page for signed-out visitors, a link back to the project site in the header, a short explanation of organizations, projects, keys and rules, a one-click sample project, and a "what to do next" guide with a ready curl command on each project page.
- A Show/Hide button on every password field in the dashboard.
- Optional two-step sign-in (TOTP) for the dashboard (ADR-021): set up, turn off and new recovery codes from an Account security screen; sign-in asks for a code (or a recovery code) after the password; `GET /api/me` reports `mfaEnabled`. New routes `POST /api/mfa/setup`, `/enable`, `/disable`, `/recovery-codes` and `POST /api/auth/login/mfa`. New tables `user_mfa` and `mfa_recovery_codes` behind `gatekeeper_auth` (migration `0006_mfa.sql`). TOTP is implemented with `node:crypto`; no new dependency.
- New setting `MFA_ENCRYPTION_KEY` (32 bytes, base64; optional `MFA_KEY_VERSION`, `MFA_ENCRYPTION_KEY_PREVIOUS`, `MFA_KEY_VERSION_PREVIOUS`). The dashboard refuses to start in production without a valid key. **Back it up.** See docs/runbooks/deploy-dashboard.md.


### Fixed
- Dashboard: signed-out and non-guest screens printed the word "null" under the header (a missing guest banner was passed to `replaceChildren`).
- Sign-up failed on a managed Postgres (such as Render) with `permission denied to set role "gatekeeper_auth"`: the migration user created the application roles but could not switch to them. Migration `0007_role_membership.sql` grants that membership. It is safe to run again, and for a superuser it changes nothing.

### Changed
- After creating an account the dashboard signs the person in with the details just typed and goes to the page they were heading for. If that sign-in does not work (the address was already taken, or two-step sign-in is on), it shows the sign-in form with the address filled in. Sign-up itself still opens no session and answers the same for every address.
- A write refused for its origin now answers `403 request_not_verified` and the screens show "This request could not be verified. Reload the page, or start from https://gatekeeper.riddhichavan.com." instead of "cross-site requests are not allowed". The server logs the allowed origins once at start and a refused origin at most once a minute per distinct value (sanitised).
- Site header status chips are quiet: a chip for the API or the dashboard appears only while that server is waking up or did not answer, and nothing is shown when both are online or during the first three seconds of a check. The visible text no longer counts seconds (it is a polite live region), the seconds stay in the hover text, and on phones a chip is a dot. The warm-up logic is unchanged; the new pure function `chipView` in `site/assets/warmup-core.js` decides what to show and is covered by `tests/site/warmup-core.test.mjs` and `tests/site/chips-source.test.mjs`.
- The audit log trigger now lets a row go when its organization is a guest (only `delete_guest_org()` does this); the log stays append-only for every real organization. The account role (`gatekeeper_auth`) may now delete users, but row level security limits that to guests whose hour is up.
- `GET /api/me` now also returns `mfaEnabled`. A login for an account that has two-step sign-in on answers `200 { mfaRequired, challenge }` with no cookie instead of opening a session; accounts without it are unchanged.

### Documentation
- "How it runs: what lives where" in `README.md`, `docs/APPLICATION-GUIDE.md` and `site/architecture.html` (with an inline diagram): the site on GitHub Pages as the only shared link, the API and the dashboard on Render's free tier, Redis, Postgres and email, what each holds and what to expect (cold starts, per-process throttles, the free database). `docs/SECURITY-SUMMARY.md` and `docs/INTERVIEW-NOTES.md` now cover guest sessions and the one-front-door design with their trade-offs, and the "not yet verified" lines match the real state (the dashboard is deployed; real email and a real authenticator app are not checked). `scripts/check-docs-facts.mjs` fails when one of the three architecture pages loses the section or the README contents link.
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
