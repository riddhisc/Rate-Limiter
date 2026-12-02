# ADR-007: Decision events via Redis Streams

Status: Accepted (2026-12-02)

## Context
Analytics must never slow or block the hot path.

## Decision
API XADDs a decision event to a capped stream after responding; the worker consumes with a consumer group and writes idempotent rollup upserts.

## Consequences
At-least-once delivery, bounded memory, no Kafka to operate. Under pressure events are dropped and counted; enforcement is unaffected.
