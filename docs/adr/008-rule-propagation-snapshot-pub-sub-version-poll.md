# ADR-008: Rule propagation: snapshot, pub/sub, version poll

Status: Accepted (2026-12-02)

## Context
Rule changes must reach enforcement without a redeploy, with bounded staleness.

## Decision
Postgres is the source of truth. On change, write a versioned snapshot to Redis and PUBLISH an invalidation. API nodes also poll the version key every 2s (default) because pub/sub is lossy. SDKs use ETag with jittered polling. Updates use Idempotency-Key and If-Match optimistic concurrency.

## Consequences
Staleness is bounded by the poll interval even if a message is lost. More moving parts than polling alone.
