# ADR-013: Postgres RLS as defense in depth behind org-scoped repositories

Status: Accepted (2026-12-03)

## Context
Every control-plane query must be tenant-scoped. A single forgotten `WHERE org_id` is a data breach.

## Decision
Two layers. (1) Every `ControlStore` method takes `orgId` and there is no unscoped read. (2) Postgres RLS (FORCE) keyed on `app.org_id`, set with `SET LOCAL` per transaction by the application role; with no setting, queries return nothing (fail closed). Composite FKs `(project_id, org_id)` stop cross-org references. The audit log is append-only via triggers and privileges.

## Consequences
A bug in one layer is caught by the other. Tested at both layers (`packages/db` schema tests against real Postgres; `cross-tenant.test.ts` mutation-tested). Slight per-transaction overhead; connections must be used through a transaction helper.
