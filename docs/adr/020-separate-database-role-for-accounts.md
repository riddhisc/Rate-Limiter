# ADR-020: A separate database role for accounts

Status: Accepted (2026-12-14). Narrows ADR-017 and ADR-018.

## Context
Every tenant transaction runs as `gatekeeper_app` (ADR-017). Until migration 0005 that role could also read the whole `users` table, `password_hash` included. A query bug or an injection in tenant code could therefore leak every password hash, and Row Level Security does not help because accounts are not tenant data. On Render's free plan `DATABASE_URL` and `SYSTEM_DATABASE_URL` are even the same owner login.

## Decision
- **New role `gatekeeper_auth`** (NOLOGIN), created by migration 0005. It can: read and create `users`, update only `users.password_hash` and `users.email_verified_at`; read, create and delete `sessions`; read, create and delete `email_tokens`, and update only `email_tokens.used_at`. Nothing else.
- **`gatekeeper_app` loses all access** to `users`, `sessions` and `email_tokens`. The control plane never reads them (it stores and lists members by user id), so no column-level subset is kept. If a screen ever needs member emails, grant `SELECT (id, email, email_verified_at)` on `users` and never `password_hash`.
- **`PostgresAuthStore` runs as `gatekeeper_auth`** (`SET LOCAL ROLE` in every transaction, like the control store). `main.ts` passes the role explicitly.
- **The database login must be a member of both roles.** `migrate.ts` grants both memberships to the login it runs as, as it already did for `gatekeeper_app`.
- **Tests.** Inside a tenant transaction, `SELECT password_hash FROM users` fails with `permission denied`, as does every other read or write of the three tables. The auth role is checked to be unable to change an email or id, or read tenant tables. The whole auth suite runs as `gatekeeper_auth`.

## Consequences
- With one login that is a member of both roles (the demo setup), code that can run arbitrary SQL could still `SET ROLE gatekeeper_auth`. The role split protects against queries that are merely wrong or over-broad, not against full SQL injection. Parameterised queries are what stop injection.
- For anything beyond the demo, use three logins: `DATABASE_URL` is a login that is a member of only `gatekeeper_app` and `gatekeeper_auth` and owns nothing; `SYSTEM_DATABASE_URL` is the owner or a role with BYPASSRLS, used for migrations and cross-tenant jobs. The runbook has the steps. A fully separate login per role would close the remaining gap and is possible later, at the cost of a second pool.
- Existing deployments get the change by running migration 0005. The app role loses access at the same moment, so deploy the code and the migration together (`RUN_MIGRATIONS=true` does this).
