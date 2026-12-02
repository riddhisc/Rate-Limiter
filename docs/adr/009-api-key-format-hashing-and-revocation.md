# ADR-009: API key format, hashing, and revocation

Status: Accepted (2026-12-02)

## Context
Keys are authenticated on the hot path, so hashing must be fast, and revocation must be effective quickly.

## Decision
Keys are gk_<env>_<prefix>_<secret>, stored as HMAC-SHA256(secret, pepper), shown once, scoped, with two active keys during rotation. The API authenticates from a Redis projection gk:keys:<hash> plus a short-TTL in-process cache. Revoke and rotate overwrite or delete the projection in the same operation as the Postgres write, outbox-backed so Redis failures are retried. A required test proves a revoked key is rejected within the cache TTL.

## Consequences
High-entropy secrets do not need slow hashes, and bcrypt or argon2 would break the latency budget. Revocation latency is bounded by the cache TTL (default 30s) plus pub/sub invalidation.
