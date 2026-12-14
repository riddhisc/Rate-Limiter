# Deploy the dashboard on Render

The Blueprint in `render.yaml` defines `gatekeeper-dashboard` (Docker, `apps/dashboard/Dockerfile`), a free Postgres database `gatekeeper-db`, and reuses the existing Redis. It has not been run end to end by CI, so check each step the first time.

## Before the first deploy
1. **Resend.** Create an API key and verify the domain you will send from. Until the domain is verified, Resend only delivers to your own account address.
2. **Values you set in the Render dashboard** (they are marked `sync: false`, so Render asks):
   - `DASHBOARD_ORIGIN`: the exact public address, for example `https://gatekeeper-dashboard.onrender.com`. It is checked on every write and used in emailed links.
   - `RESEND_API_KEY` and `EMAIL_FROM` (for example `Gatekeeper <no-reply@your-domain.com>`). The server will not start in production without the key.
3. `KEY_PEPPER` is copied from `gatekeeper-api`, so both services hash keys the same way. Do not change it on one side only.

## What happens on start
With `RUN_MIGRATIONS=true` the server applies `packages/db/migrations` itself (each file once, under a lock, so two instances starting together take turns) and lets the database login switch to the restricted `gatekeeper_app` role (tenant data) and `gatekeeper_auth` role (accounts and sessions only; ADR-020). Tenant work runs as `gatekeeper_app`, so Row Level Security applies and password hashes cannot be read, even though one login serves everything on this plan (ADR-017 prefers two logins; see below).

## Check it worked
- `https://<dashboard>/healthz` answers, and `/` shows the sign-in page.
- Sign up, then open the confirmation email, create an organization and a project, and create a key.
- Send a request to the API with that key. The API picks up the rules through Redis within a few seconds.
- Logs: look for `[migrate] applying ...` on the first start only.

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
