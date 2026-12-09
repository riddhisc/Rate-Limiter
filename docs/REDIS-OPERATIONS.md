# Running Redis for Gatekeeper

Gatekeeper decides every request in Redis, so Redis settings decide how well Gatekeeper survives a restart or a full disk. This page says what lives in Redis, what is lost when Redis loses its data, and which settings to use in production.

## What lives in Redis

| Data | Lifetime | If it is lost |
| --- | --- | --- |
| Counters and token buckets per client | Expire on their own after the rule's window | Everyone gets a fresh allowance. Harmless in normal use. |
| Penalty state (violations) | Expires after the penalty decay time | Repeat offenders start again from zero. |
| **Bans** | Until the ban ends | **Banned clients are unbanned immediately.** |
| Monthly quotas | Until the month ends plus a grace period | **Everyone's monthly usage resets to zero.** |
| API key projections | No expiry | **Every call returns `401 invalid_api_key`** until keys are registered again. |
| Rule snapshot | No expiry | Reloaded from the control plane or the bootstrap file. |
| Decision event stream | Capped length | Recent analytics are lost. Decisions are not affected. |

The two that matter most are bans and quotas. Losing a counter costs nothing, but losing a ban lets an attacker back in, and losing quotas can give away a month of usage.

## What the free and development setups do

- The development compose file starts Redis with `--appendonly no --save ""`. Nothing is written to disk, so every restart empties it. That is on purpose: tests and demos start clean.
- The free demo Key Value instance is memory only. It can be reset by the host at any time. This is fine for a demo and not for production.

## Production settings

Use a Redis that keeps its data on disk, and make it refuse writes instead of deleting data when it is full.

```conf
# Keep an append-only log of writes and flush it every second.
appendonly yes
appendfsync everysec

# Set a ceiling below the machine's memory, and never evict.
maxmemory 512mb
maxmemory-policy noeviction
```

Why these values:

- **`appendonly yes` with `everysec`** means a crash or restart loses at most about one second of writes. `always` is safer but slower on every check. Most setups pick `everysec`.
- **`maxmemory` with `noeviction`** is the important pair. With the common `allkeys-lru` policy, a full Redis silently deletes keys to make room, and the oldest keys can be bans or API key projections. With `noeviction`, a full Redis refuses new writes. Gatekeeper then reports a store error, which you can see in `gatekeeper_store_errors_total` and `/readyz`, and the SDK applies its `failMode`. A loud failure is better than a silent one.
- **Pick the size from measurements, not guesses.** Run `INFO memory` and `INFO keyspace` under realistic load and leave generous headroom. Each active client uses a small group of keys, so memory grows with the number of distinct clients inside the longest window, not with total traffic.

Managed Redis services (Render Key Value on a paid plan, Upstash, ElastiCache, Redis Cloud and similar) expose these as settings. Check two things in your provider's dashboard: that persistence is switched on, and that the eviction policy is `noeviction`. Some providers default to an evicting policy.

## Replicas and failover

A replica copies the primary asynchronously, so a failover can lose the last moments of writes. That is usually acceptable for counters. It is another reason to keep persistence on and to treat bans as best effort during a failover.

## After a flush or restart without persistence

Follow [runbooks/redis-down.md](runbooks/redis-down.md). In short: restart the API so the bootstrap key is registered again, confirm with a test call, and expect a short burst of traffic that would normally have been blocked.

## Checklist before going live

- [ ] Persistence is on (`appendonly yes`, or the provider's equivalent).
- [ ] `maxmemory` is set and `maxmemory-policy` is `noeviction`.
- [ ] Gatekeeper and Redis are in the same region.
- [ ] Alerts exist for `/readyz` failing and for `gatekeeper_store_errors_total` rising.
- [ ] You have tested a restart of Redis once, on purpose, and watched the recovery.
