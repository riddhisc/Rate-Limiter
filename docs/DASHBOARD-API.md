# Dashboard API

`apps/dashboard` is the server behind the dashboard: sign-in plus the control plane over HTTP. It is JSON only; it also serves the screens (below). See ADR-017 for the database connections, ADR-018 for sign-in and ADR-019 for email.

## Running it

```
DATABASE_URL=postgres://app_login@db/gatekeeper        # a login that is a member of gatekeeper_app and gatekeeper_auth
SYSTEM_DATABASE_URL=postgres://system_login@db/gatekeeper  # a login that bypasses row level security
REDIS_URL=redis://redis:6379
KEY_PEPPER=<32+ random characters, same value the API uses>
DASHBOARD_ORIGIN=https://dashboard.example.com         # the exact site origin; checked on writes
COOKIE_SECURE=true                                     # default; set false only for local http
TRUSTED_PROXY_DEPTH=1                                  # proxies in front of the server
RESEND_API_KEY=re_...                                  # required in production; the server will not start without it
EMAIL_FROM="Gatekeeper <no-reply@your-domain.com>"     # required with the key; the domain must be verified in Resend
NODE_ENV=production                                    # production never uses console mode
REQUIRE_VERIFIED_EMAIL=true                            # default; unconfirmed accounts cannot create organizations
PORT=3002
```

Without `RESEND_API_KEY` (and outside production) emails are printed to the server log instead of sent: handy locally, never used in production. `DASHBOARD_ORIGIN` is also the address used in emailed links.

Apply `packages/db/migrations` first (`pnpm --filter @gatekeeper/db migrate`), or set `RUN_MIGRATIONS=true` and the server applies them itself on start. To deploy, see docs/runbooks/deploy-dashboard.md. A background timer delivers queued changes to Redis every 5 seconds, finishes key rotations every minute and removes expired sessions hourly.

## Conventions

- Every route except `/healthz`, sign-up, login, forgot, reset and verify needs the session cookie.
- Writes need `Content-Type: application/json` and, from a browser, a same-origin request.
- Errors look like `{ "error": { "code": "...", "message": "..." } }`. Validation errors add `issues: [{ path, message }]`.
- Status codes: 400 invalid, 401 not signed in, 403 not allowed, 404 not found (also for another organization's ids), 409 conflict, 412 someone changed it, 422 reused Idempotency-Key, 428 If-Match missing, 429 slow down (with `Retry-After`).
- Rules carry an `ETag` with their version. Updating needs `If-Match: "<version>"`. `Idempotency-Key` makes a rule write safe to retry.
- A new API key appears once, in the response that creates or rotates it, with `Cache-Control: no-store`.

## Routes

| Method and path | What it does | Role |
| --- | --- | --- |
| `POST /api/auth/signup`, `/login`, `/logout` | Create an account, sign in, sign out | none |
| `POST /api/auth/forgot` | Email a reset link (always answers 202, for any address) | none |
| `POST /api/auth/reset` | Set a new password with `{ token, password }`; ends all sessions | none |
| `POST /api/auth/verify` | Confirm an address with `{ token }` | none |
| `POST /api/auth/resend-verification` | Email a new confirmation link | any |
| `GET /api/me` | The signed-in user and their organizations | any |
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

## Not built yet

Running the dashboard on Render.

## The screens

The server also serves a small single page app from `apps/dashboard/public` (no build step, no framework): sign in, organizations, projects, members, audit, API keys, rules with a test button, and allow and deny lists. Only `/`, `/app.js` and `/style.css` are served, each read at startup, with a strict Content Security Policy.

To try it with no Docker, Redis or Postgres:

```
pnpm --filter @gatekeeper/dashboard dev:memory
```

Then open http://localhost:3002. Data lives in memory and is lost on restart.
