# ADR-012: Own org/membership tables; Better Auth for identity only

Status: Accepted (2026-12-03)

## Context
Better Auth can manage organizations and roles itself. Our tenant boundary is a security property we must test directly, and Row Level Security policies need to reference membership.

## Decision
Better Auth owns users, sessions and OAuth accounts. `orgs`, `memberships` (owner/admin/viewer), projects and everything below are our tables. The auth `user.id` is the only coupling.

## Consequences
We control the schema RLS and the cross-tenant tests are written against. Swapping the auth library later touches one adapter. We write the membership code ourselves (small, fully tested).
