# ADR-003: Control plane inside the Next.js dashboard

Status: Accepted (2026-12-02)

## Context
A separate control-plane service adds a deployable without a current consumer.

## Decision
Control-plane CRUD lives in Next.js route handlers and server actions over a shared packages/db. The data plane never calls it.

## Consequences
Smaller surface and faster delivery. If third parties need a management API, generate one from shared Zod contracts then.
