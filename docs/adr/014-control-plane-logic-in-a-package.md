# ADR-014: Control-plane logic lives in packages/control-plane behind a store port

Status: Accepted (2026-12-03)

## Context
Business rules (roles, versioning, idempotency, rotation, outbox, propagation) are the part worth testing hard, and Next.js route handlers are a poor place for them.

## Decision
`ControlPlane` is a framework-free class over a `ControlStore` port and a `DataPlanePublisher` port. `MemoryControlStore` runs the full test-suite without a database; the Postgres store implements the same port and reuses the same behaviour tests. The dashboard's route handlers are thin: parse with Zod, build the `Actor` from the session, call `ControlPlane`.

## Consequences
68 tests run in milliseconds. Memory and Postgres stores can drift, so the store contract tests must run against both.
