# ADR-002: Lua scripts in Redis with hash-tagged keys

Status: Accepted (2026-12-02)

## Context
Each check must be atomic and cost one Redis round trip, without distributed locks, and be cluster-ready later.

## Decision
Implement each algorithm as a Lua script run via EVALSHA. Key layout gk:{projectId:subjectHash}:... so all keys of one subject share a slot. Time comes from redis.call('TIME'), never the app clock.

## Consequences
Atomic, one round trip, no API-node clock skew. Lua is harder to test, so every algorithm also has a pure TypeScript reference implementation and property tests comparing both. Redis Functions were considered and rejected for portability across managed Redis.
