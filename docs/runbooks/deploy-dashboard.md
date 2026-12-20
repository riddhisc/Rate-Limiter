# Deploy the dashboard on Render

The Blueprint in `render.yaml` defines `gatekeeper-dashboard` (Docker, `apps/dashboard/Dockerfile`), a free Postgres database `gatekeeper-db`, and reuses the existing Redis. It has not been run end to end by CI, so check each step the first time.

## Before the first deploy
1. **Resend.** Create an API key and verify the domain you will send from. Until the domain is verified, Resend only delivers to your own account address.
2. **Values you set in the Render dashboard** (they are marked `sync: false`, so Render asks):
   - `DASHBOARD_ORIGIN`: the exact public address, for example `https://gatekeeper-dashboard.onrender.com`. It is checked on every write and used in emailed links. Write it as scheme and host only, in lower case: no path, no trailing slash, no spaces, no wildcard. While the dashboard answers on two addresses (a move to a custom domain), give a short comma-separated list, for example `https://gatekeeper-app.riddhichavan.com,https://gatekeeper-dashboard.onrender.com`. A write is accepted only when its `Origin` header equals one entry exactly, and the **first** entry is the one used in emailed links. At most three entries; a malformed value stops the server from starting, so the previous deploy keeps running and the log says which entry is wrong.
   - `RESEND_API_KEY` and `EMAIL_FROM` (for example `Gatekeeper <no-reply@your-domain.com>`). The server will not start in production without the key.
3. **`MFA_ENCRYPTION_KEY`** (second-factor secrets). The Blueprint has Render generate it (`generateValue`, a random 256-bit base64 value, which is the format needed). To make one by hand: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. The server will not start in production without a valid key. **Back it up now**: open the service's Environment tab in Render and copy the value into a password manager. If it is lost, authenticator codes can no longer be read and everyone who turned on two-step sign-in is locked out, except people who still have a recovery code (those work without the key, and let them turn it off and set up again). Do not change the value on a running service: that has the same effect. To rotate on purpose, set the new key as `MFA_ENCRYPTION_KEY` with `MFA_KEY_VERSION=2` and keep the old one as `MFA_ENCRYPTION_KEY_PREVIOUS` with `MFA_KEY_VERSION_PREVIOUS=1`; each secret is re-encrypted with the new key the next time its owner signs in with a code, and the old key can be dropped once no account is left on it (this rotation path is unit-tested, not exercised on Render).
4. `KEY_PEPPER` is copied from `gatekeeper-api`, so both services hash keys the same way. Do not change it on one side only.

## What happens on start
With `RUN_MIGRATIONS=true` the server applies `packages/db/migrations` itself (each file once, under a lock, so two instances starting together take turns) and lets the database login switch to the restricted `gatekeeper_app` role (tenant data) and `gatekeeper_auth` role (accounts and sessions only; ADR-020). Tenant work runs as `gatekeeper_app`, so Row Level Security applies and password hashes cannot be read, even though one login serves everything on this plan (ADR-017 prefers two logins; see below).

## Check it worked
- `https://<dashboard>/healthz` answers, and `/` shows the sign-in page.
- Sign up, then open the confirmation email, create an organization and a project, and create a key.
- Open Account security, set up two-step sign-in with a real authenticator app, sign out and in again with a code, and try a recovery code. This has not been done yet.
- Send a request to the API with that key. The API picks up the rules through Redis within a few seconds.
- Logs: look for `[migrate] applying ...` on the first start only.

## Letting visitors try it (portfolio demo)
Resend's test sender only delivers to the account owner's address, so a visitor cannot confirm their email, and an unconfirmed account cannot create an organization (ADR-019). For a public portfolio demo, set `REQUIRE_VERIFIED_EMAIL=false` on `gatekeeper-dashboard`. Visitors can then sign in and create an organization straight away. The trade-off: anyone can create accounts, organizations and keys with an address they never proved, so keep the per-address sign-up limits, expect junk data, and turn it back on (delete the variable) once a domain is verified in Resend.

## Limits of this setup
- **One database login (demo only).** The owner login is also the system connection. That is acceptable for a demo, not for real data. For anything beyond it, create a second login and give it to `DATABASE_URL`:
  ```sql
  CREATE ROLE gatekeeper_login LOGIN PASSWORD '...' NOINHERIT;  -- owns nothing, no other rights
  GRANT gatekeeper_app, gatekeeper_auth TO gatekeeper_login;
  ```
  Keep the owner only in `SYSTEM_DATABASE_URL`. Then a bug in tenant code cannot act as the owner, and `gatekeeper_app` alone cannot read `users.password_hash`. If you set `RUN_MIGRATIONS=true`, the migration login (`SYSTEM_DATABASE_URL`) is the one that gets both memberships.
- **Free database.** Render's free Postgres is deleted after 30 days unless upgraded. Do not use it for data you need to keep.
- **Free web services sleep** after inactivity, so the first request is slow, and in-memory rate limit counters reset when it restarts.
- The login throttles and email limits are per process. Run one instance.

## Rollback
Redeploy the previous commit from the Render dashboard. Migrations are additive and are not undone; a rollback of the code is safe with the newer tables in place.

## Guest sessions ("Try the live dashboard")

`render.yaml` sets `DEMO_ENABLED=true` and `DEMO_MAX_GUESTS=40` on `gatekeeper-dashboard`. Delete `DEMO_ENABLED` (or set it to `false`) to switch guest starts off; guests already running are still cleaned up. The cap is the most guest organizations that may exist at once; raise it only if Postgres and Redis have room (each guest holds a few rows and a handful of Redis keys for an hour). On `gatekeeper-api`, `GUEST_CEILING_PER_MINUTE` (default 600) is the shared budget for guest traffic. The clean-up job logs `[guests]` lines on failure; a guest that cannot be cleaned up (Redis unreachable) is simply retried every minute. To see what exists: `SELECT count(*) FROM organizations WHERE is_demo;`. To remove every guest by hand: `SELECT delete_guest_org(id) FROM organizations WHERE is_demo;` then `DELETE FROM users WHERE is_demo;`. See ADR-022.
