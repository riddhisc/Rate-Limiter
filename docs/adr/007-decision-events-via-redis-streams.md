# ADR-007: Decision events via Redis Streams

Status: Accepted (2026-12-02)

## Context
Analytics must never slow or block the hot path.

## Decision
API XADDs a decision event to a capped stream after responding; the worker reads it in order and writes idempotent rollup upserts.

## Note (2026-12-06)
This ADR originally said the worker uses a consumer group. The code does not: `apps/worker` reads with `XRANGE` from a stored cursor (`redis-stream-source.ts`) and never trims, deletes or acknowledges entries. Delivery is still at-least-once because the cursor advances only after the rollup write, and the rollup upserts are idempotent. Because reads are non-destructive, other read-only consumers are safe; see ADR-015.

## Consequences
At-least-once delivery, bounded memory, no Kafka to operate. Under pressure events are dropped and counted; enforcement is unaffected.
