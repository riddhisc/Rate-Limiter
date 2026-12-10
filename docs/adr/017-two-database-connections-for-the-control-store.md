# ADR-017: Two database connections for the Postgres control store

Status: Accepted (2026-12-10)

## Context
The control store keeps organisations, projects, keys, rules and the audit log in Postgres. Row Level Security (ADR-013) hides one tenant's rows from another: every tenant transaction sets `app.org_id` and runs as the restricted `gatekeeper_app` role. Three jobs cannot work that way because they look across tenants:

- checking that a new key prefix is unused anywhere,
- finding keys whose rotation grace period has ended, in every org,
- listing and marking outbox entries for delivery to Redis.

## Decision
`PostgresControlStore` takes two connections.

- **`pool`** serves everything a user triggers. Each transaction runs `SET LOCAL ROLE gatekeeper_app` and sets `app.org_id`, so a query that forgets its `WHERE org_id = ...` still sees nothing from other tenants.
- **`system`** serves only the three cross-tenant jobs above. It connects as a role that bypasses Row Level Security. It is never used inside a request's transaction, and nothing a user sends reaches it except a key prefix value, which is passed as a parameter.

Ids that come from outside (project, key) are checked to be UUIDs before they reach a query, so a malformed id answers "not found" instead of a database error. The rule update lock is `SELECT ... FOR UPDATE`, so two editors of the same rule are serialised and the second one loses the version check.

## Consequences
- **Two credentials to manage.** Production needs the app role and the system role. The system role is the more powerful one and should not be reachable from request handlers.
- **Tested against a real Postgres.** The full control-plane suite (roles, keys, versioned rules, outbox, the cross-tenant matrix) runs against the Postgres store, one database per test cloned from a migrated template. Breaking the tenant setting makes 67 of 68 tests fail, so the suite does notice a loss of isolation.
- **The in-memory store stays.** It is the quick way to run the logic tests and the reference the Postgres store must agree with.
