# ADR-004: Postgres partitioned rollups, no ClickHouse in v1

Status: Accepted (2026-12-02)

## Context
Dashboards need time-series aggregates, not raw event queries. The project must stay self-hostable with few moving parts.

## Decision
Worker aggregates events into rollup_1m (range-partitioned by day, latency_hist as jsonb bucket counts). Retention drops partitions. Raw events are not stored long term.

## Consequences
Simple operations. Limits: no arbitrary raw-event queries. Revisit ClickHouse at roughly >5k decisions/s sustained or when raw-event analytics are required.
