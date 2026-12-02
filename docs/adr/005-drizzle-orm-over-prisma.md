# ADR-005: Drizzle ORM over Prisma

Status: Accepted (2026-12-02)

## Context
The schema needs partition DDL and upsert-heavy rollup writes.

## Decision
Use Drizzle with SQL migrations.

## Consequences
SQL-close and light at runtime. Less relation convenience than Prisma.
