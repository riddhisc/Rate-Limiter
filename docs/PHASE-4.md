# Phase 4 handoff (partial: worker core)

## Built and verified here (real Redis 7 + Postgres 16)
- Events: the API's `StreamEventPublisher` (capped stream, bounded in-flight, never throws) — tested: cap holds, Redis down does not throw.
- `apps/worker` core: parse/aggregate to 1-minute rollups with a latency histogram; `runRollupOnce`/`drain` consume the stream with a cursor that moves **in the same transaction** as the upsert (crash before commit -> retried, no loss, no double count; re-run adds nothing). 6 tests.
- Alerts: threshold/ratio evaluation, cooldown, per-channel failure isolation (retry next tick if all fail), Slack, email (Mailer port), HMAC-signed webhooks (`t=..,v1=..`, 5 min replay window) + verifier. 5 tests.
- SQL: migration `0002_rollup_cursor.sql`; the rollup upsert (adds counts, sums histograms element-wise) and partition retention (`drop_rollup_partitions_before`) were run against real Postgres via PREPARE/EXECUTE: 2 + 3 -> 5, histograms summed, old partition dropped.

## Unverified glue (run on your machine)
`apps/worker/src/main.ts` (BullMQ schedulers, pg pool), `postgres-rollup-store.ts` driver wiring.
```bash
pnpm install && pnpm --filter @gatekeeper/worker add bullmq ioredis pg && pnpm --filter @gatekeeper/worker add -D @types/pg
docker compose -f infra/docker-compose.yml up -d
DATABASE_URL=postgres://gatekeeper:gatekeeper@localhost:5432/gatekeeper packages/db/scripts/migrate.sh
DATABASE_URL=... REDIS_URL=redis://localhost:6379 pnpm --filter @gatekeeper/worker exec tsx src/main.ts
API_KEY=<seeded key> ./scripts/attack.sh 300
psql $DATABASE_URL -c "select decision, sum(count) from rollup_1m group by 1"
```

## NOT built yet
Alert-rule persistence + a worker job that calls `runAlerts`; SSE live view; dashboard charts, top offenders, plan-vs-quota; Playwright "attack -> dashboard updates -> alert fires" exit check. These need the dashboard (Phase 3 UI), which does not exist yet.

## Talking points
- Analytics can never hurt decisions: fire-and-forget XADD, bounded in-flight, capped stream, drop-and-count.
- Exactly-once rollups without distributed transactions: cursor + upsert in one Postgres transaction, single consumer.
- Retention is `DROP TABLE` on a day partition, not a DELETE.
- Signed webhooks with timestamp to stop replay.
