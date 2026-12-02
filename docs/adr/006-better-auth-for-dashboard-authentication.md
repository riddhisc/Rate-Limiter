# ADR-006: Better Auth for dashboard authentication

Status: Accepted (2026-12-02)

## Context
Need email and OAuth login plus organizations and roles, in our own database so the product stays self-hostable.

## Decision
Use Better Auth with its organization plugin; roles are owner, admin, viewer.

## Consequences
Orgs and roles built in. Younger library than Auth.js; keep auth behind a thin interface in the dashboard. Hosted auth rejected because it breaks self-hosting.
