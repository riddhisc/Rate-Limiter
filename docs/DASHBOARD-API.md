# Dashboard API

`apps/dashboard` is the server behind the dashboard: sign-in plus the control plane over HTTP. It is JSON only; it also serves the screens (below). See ADR-017 for the database connections, ADR-018 for sign-in and ADR-019 for email.

## Running it

```
DATABASE_URL=postgres://app_login@db/gatekeeper        # a login that is a member of gatekeeper_app and gatekeeper_auth
SYSTEM_DATABASE_URL=postgres://system_login@db/gatekeeper  # a login that bypasses row level security
REDIS_URL=redis://redis:6379
KEY_PEPPER=<32+ random characters, same value the API uses>
DASHBOARD_ORIGIN=https://dashboard.example.com         # the exact site origin; checked on writes. A comma-separated list of up to three exact origins is allowed while moving addresses; the first is used in emailed links
COOKIE_SECURE=true                                     # default; set false only for local http
TRUSTED_PROXY_DEPTH=1                                  # proxies in front of the server
RESEND_API_KEY=re_...                                  # required in production; the server will not start without it
EMAIL_FROM="Gatekeeper <no-reply@your-domain.com>"     # required with the key; the domain must be verified in Resend
NODE_ENV=production                                    # production never uses console mode
REQUIRE_VERIFIED_EMAIL=true                            # default; unconfirmed accounts cannot create organizations
PORT=3002
LEGACY_HOSTS=                                          # optional: old host names whose page requests get a 308 to the first DASHBOARD_ORIGIN (default empty; see the custom-domain runbook)
```

Without `RESEND_API_KEY` (and outside production) emails are printed to the server log instead of sent: handy locally, never used in production. `DASHBOARD_ORIGIN` is also the address used in emailed links.

Apply `packages/db/migrations` first (`pnpm --filter @gatekeeper/db migrate`), or set `RUN_MIGRATIONS=true` and the server applies them itself on start. To deploy, see docs/runbooks/deploy-dashboard.md. A background timer delivers queued changes to Redis every 5 seconds, finishes key rotations every minute and removes expired sessions hourly.

## Conventions

- Every route except `/healthz`, sign-up, login, forgot, reset and verify needs the session cookie.
- Writes need `Content-Type: application/json` and, from a browser, a same-origin request. A write that carries the session cookie must also carry an `Origin` or `Sec-Fetch-Site` header (every browser sends one); without both it is refused with 403. Calls without a cookie, such as sign-in, are not affected.
- The session cookie is `gk_session` over plain http (local development) and `__Host-gk_session` when `COOKIE_SECURE` is on (the default): `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`. Changing the name signs everyone out once.
- Bodies: 8 KB on routes that need no session (sign-up, login, forgot, reset, verify), 256 KB elsewhere. Sessions are checked before a body is read, so a client without one gets 401 whatever it sends.
- Limits (per process, in memory). Addresses are counted by IPv6 /64, and an IPv4-mapped address counts as its IPv4 address. Sign-up and login: 30 attempts per address per 10 minutes. Failed logins: 10 per account *and* address per 10 minutes, so a stranger's failures cannot lock the owner out; a success clears only that pair. After 50 failures per hour against one account from anywhere, logins to it wait 2 seconds each (they are never refused for this). Emails: 10 requests per address per hour, 3 emails per mailbox per hour, shared by sign-up, forgot and resend; over the mailbox limit the answer stays the same and nothing is sent. An attacker can therefore delay a victim's reset email by up to an hour; this is accepted.
- A write refused because of its `Origin` answers `403 request_not_verified` ("this request could not be verified"); the screens show a plain message that points back to the site. The server logs a refused origin at most once a minute per distinct value (printable characters only, cut to 100), never a cookie, and logs the allowed origins once at start.
- Errors look like `{ "error": { "code": "...", "message": "..." } }`. Validation errors add `issues: [{ path, message }]`.
- Status codes: 400 invalid, 401 not signed in, 403 not allowed, 404 not found (also for another organization's ids), 409 conflict, 412 someone changed it, 422 reused Idempotency-Key, 428 If-Match missing, 429 slow down (with `Retry-After`).
- Rules carry an `ETag` with their version. Updating needs `If-Match: "<version>"`. `Idempotency-Key` makes a rule write safe to retry.
- A new API key appears once, in the response that creates or rotates it, with `Cache-Control: no-store`.

## Routes

| Method and path | What it does | Role |
| --- | --- | --- |
| `POST /api/auth/signup` | Create an account with `{ email, password }`. Always answers 202 "check your email" and opens no session, whether or not the address is already registered (an existing owner gets an "already registered" email instead). Bad input is still 400 | none |
| `POST /api/auth/login` | Sign in with `{ email, password }`. An account without two-step sign-in gets `{ user }` and the session cookie. With it on, a correct password gets `200 { mfaRequired: true, challenge }` and **no cookie** (see "Two-step sign-in") | none |
| `POST /api/auth/login/mfa` | Second step: `{ challenge, code }` or `{ challenge, recoveryCode }`. On success `{ user }` and the session cookie. Every failure is `401 invalid_code` | none |
| `GET /api/demo` | Whether guest sessions are on, and their fixed limits: `{ enabled, limits: { projects, rules, keys, listEntries, minutes, maxWindowMinutes, startsPerHour, sampleRules } }` (see "Guest sessions") | none |
| `POST /api/demo/start` | Start a one-hour guest session: creates a guest account, one organization, one project and three sample rules, and sets the session cookie. `201 { user, org, project, expiresAt }`. `429` after 3 starts an hour from one address, `503 demo_full` when too many guests exist, `404` when guest mode is off. Body is ignored and limited to 8 KB | none |
| `POST /api/auth/logout` | Sign out | none |
| `POST /api/auth/forgot` | Email a reset link (always answers 202, for any address) | none |
| `POST /api/auth/reset` | Set a new password with `{ token, password }`; ends all sessions | none |
| `POST /api/auth/verify` | Confirm an address with `{ token }` | none |
| `POST /api/auth/resend-verification` | Email a new confirmation link | any |
| `GET /api/me` | The signed-in user, their organizations and `mfaEnabled` | any |
| `POST /api/mfa/setup` | Start set-up: creates a pending secret and returns `{ secret, otpauthUri }`. Calling it again replaces a pending secret; once two-step sign-in is on it answers 409 | any |
| `POST /api/mfa/enable` | `{ password, code }`: confirms set-up, returns `{ recoveryCodes }` (shown once) and ends all other sessions | any |
| `POST /api/mfa/disable` | `{ password, code }` or `{ password, recoveryCode }`: turns it off and ends all other sessions | any |
| `POST /api/mfa/recovery-codes` | `{ password, code }`: replaces the recovery codes, returns the new ones once | any |
| `POST /api/orgs` | Create an organization (the creator becomes owner) | any |
| `GET /api/orgs/:org/members` | List members | admin |
| `PUT` / `DELETE /api/orgs/:org/members/:user` | Set a role (`owner`, `admin`, `viewer`) or remove a member | owner |
| `GET` / `POST /api/orgs/:org/projects` | List or create projects | viewer / admin |
| `GET` / `PATCH` / `DELETE /api/orgs/:org/projects/:project` | Read, change or delete a project | viewer / admin / owner |
| `GET` / `POST /api/orgs/:org/projects/:project/keys` | List keys or create one | viewer / admin |
| `POST .../keys/:key/rotate`, `.../revoke` | Rotate with a grace period, or revoke | admin |
| `GET` / `POST .../rules` | List or create rules | viewer / admin |
| `GET` / `PUT .../rules/:rule` | Read, or update with `If-Match` | viewer / admin |
| `GET .../rules/:rule/versions` | Version history | viewer |
| `POST .../simulate` | Try a draft rule on synthetic traffic, saving nothing | viewer |
| `GET` / `PUT .../lists` | Allow and deny lists | viewer / admin |
| `GET /api/orgs/:org/audit?limit=` | Recent changes | admin |

## Two-step sign-in

Optional per account (turn it on from the Account security screen, or the routes above).

1. `POST /api/auth/login` with the right password returns `{ "mfaRequired": true, "challenge": "..." }` and sets no cookie. The challenge is random, one-time, valid 5 minutes, tied to the account and the client address, and used up after 5 attempts. A wrong password or unknown email answers exactly as it does for any account.
2. `POST /api/auth/login/mfa` with `{ challenge, code }` (6 digits from the authenticator app; spaces allowed) or `{ challenge, recoveryCode }` opens the session. A code works once. A wrong code, an unknown, expired or used challenge, or a challenge from another address all give the same `401 invalid_code`.
3. Failed codes are limited per account and address (10 per 10 minutes, then `429` with `Retry-After`), count toward the 50-per-hour all-addresses cap, and wait in the same one-at-a-time queue as password checks.

The settings routes (`/api/mfa/*`) need the session cookie and the current password. Wrong passwords or codes there are `403 verification_failed` (it does not say which was wrong) and are limited to 10 per 10 minutes per account. Without `MFA_ENCRYPTION_KEY` configured they answer `503 mfa_unavailable`, and an MFA account cannot sign in on its password alone. A password reset ends all sessions and does not turn MFA off.

## Guest sessions

`POST /api/demo/start` gives anyone a private workspace for one hour, with no sign-up (ADR-022). A guest is an account with `user.guest.expiresAt` set in `GET /api/me`; its session ends at that moment, and a clean-up job then deletes the account, its organization and everything in it, and the Redis keys of its projects.

Fixed limits for a guest organization: **3 projects, 10 rules, 5 active keys and 50 list entries.** Rules: window at most 1 hour, at most 1000 requests per window, no monthly quota, no plans. Over a limit: `403 guest_limit`. Not available to a guest (`403 guest_not_allowed`): `POST /api/orgs`, `PUT` and `DELETE /api/orgs/:org/members/:user`, `POST /api/mfa/*`, `POST /api/auth/resend-verification`, live keys (guests get `gk_test_` keys) and key rotation. A guest account has no password and no mailbox: `POST /api/auth/login` for its address is always `401`, and no email is ever sent to it.

## Not built yet

Nothing is listed here at the moment. The dashboard runs on Render as `gatekeeper-dashboard`; see `docs/runbooks/deploy-dashboard.md`.

## The screens

The server also serves a small single page app from `apps/dashboard/public` and `apps/dashboard/web` (Preact + Vite for the screens, plain TypeScript for the shared modules): a welcome page for visitors who are not signed in (what it does, create account or sign in, a link back to the project site), then sign in (with the second step), Account security (set up, turn off, new recovery codes), organizations (with a one-click sample project: an organization, a project and a login rule), projects (with a "what to do next" guide), members, audit, API keys, rules with a test button, and allow and deny lists. Every page is the same HTML file, read at startup, served with the unchanged strict Content Security Policy (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`).

- **Build (`pnpm --filter @gatekeeper/dashboard build:web`):** cleans `dist/web`, compiles the plain TypeScript modules in `apps/dashboard/web/src/app/` into `dist/web/app/*.js` with `tsc -p web/tsconfig.json`, and bundles the Preact screens in `apps/dashboard/web/preact/src/` into `dist/web/preact/preact.js` with Vite (`vite.config.mjs`). Shared modules under `/app/` and `/paths.js` are marked external in Vite so both layers share a single instance of `state`, `api`, `ApiError`, `router`, `layout`, `dom`, `config`, and `rules`.
- **Serving (`loadPages()` in `apps/dashboard/src/app.ts`):** only exact paths are registered in memory at startup with ETag/`304` and `cache-control: no-cache` (no directory serving). Fixed entries serve `/`, `/app.js`, `/style.css`, `/theme-init.js`, `/paths.js`, and `/preact.js`; `/app/<name>.js` entries are listed once at startup from `dist/web/app/`.
- **Split:** sign-in/sign-up/second step, password reset, email confirmation, organizations, project overview, standalone members and audit log pages, settings, API keys, rules, lists, and Account security are Preact components in `web/preact/src/`. The header/layout shell, welcome and demo screens, router, project section dispatcher (`overview.ts`), API helper, shared state, DOM helpers, config, and rule presets/types remain plain TypeScript in `web/src/app/`. See ADR-023.

### Page paths

The app uses the browser History API. The server answers `GET` and `HEAD` with the page only for an allow-list of client paths; every other path gets a small styled `404` page, and `/api/*` and unknown paths never fall back to the page (an unknown `/api` path is the JSON `404`). `/healthz` is unchanged. Matching is exact: no trailing slash, fixed segments in lower case, ids must be UUIDs.

| Path | Screen |
| --- | --- |
| `/`, `/sign-in`, `/sign-up`, `/forgot-password`, `/demo` | public |
| `/reset-password`, `/verify-email` | public; the token is in the fragment (`#token=...`) |
| `/dashboard`, `/orgs`, `/account/security` | signed in |
| `/orgs/:org`, `/orgs/:org/members`, `/orgs/:org/audit` | signed in |
| `/orgs/:org/projects/:project` and `.../rules`, `.../keys`, `.../lists`, `.../settings` | signed in |

A signed-out visitor on an app path is sent to `/sign-in?return_to=<path>`. After sign-in the page returns to that path only if it is a plain app path (no scheme, no `//`, no backslash, no control characters, at most 300 characters); anything else goes to `/dashboard`.

### Old links

These old `#/` links keep working for at least one release; the page rewrites them to the paths above in the browser: `#/try`, `#/login`, `#/signup`, `#/forgot`, `#/welcome`, `#/`, `#/security`, `#/org/ID`, `#/org/ID/p/PID`, `#/verify?token=...` and `#/reset?token=...`.

### Optional legacy host redirect

With `LEGACY_HOSTS` set, a `GET` or `HEAD` page request whose `Host` is listed gets `308` to the same path and query on the first `DASHBOARD_ORIGIN` entry. `/api/*`, `/healthz` and writes are never redirected. A crafted path such as `//evil.example` cannot change the target host.

To try it with no Docker, Redis or Postgres:

```
pnpm --filter @gatekeeper/dashboard dev:memory
```

Then open http://localhost:3002. Data lives in memory and is lost on restart.
