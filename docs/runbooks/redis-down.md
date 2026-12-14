# Runbook: Redis is down or slow

## How you notice

- `GET /readyz` returns `503` with `"redis": "down"` (the `redis` detail appears only when you send the `METRICS_TOKEN` bearer token, which is required in production).
- `gatekeeper_store_errors_total` keeps rising on `/metrics`.
- Callers using the SDK report decisions with source `fail-open` or `fail-closed`, or `fallback`.
- Everything returns `401 invalid_api_key` after Redis came back (see "After Redis returns" below).

## What the callers experience

Gatekeeper keeps its decisions and its API key list in Redis, so it cannot decide without it. The SDK protects your app in the meantime: a hard timeout and a circuit breaker stop it waiting, and then it either uses its in-process fallback limiter, or fails open (lets requests through) or closed (blocks them), depending on `failMode`. Nothing hangs.

## Steps

1. Confirm: `curl https://YOUR-API/readyz`. If `redis` says `down`, continue.
2. Check the Redis service on your host (on Render, the Key Value instance's page: status, restarts, memory).
3. If it is restarting or out of memory, wait for it to come back, or raise its size. Do not restart the API as a first move: it will reconnect by itself.
4. Decide, while it is down, whether sensitive routes such as login should fail closed. This is set per SDK client with `failMode`.
5. When `/readyz` is healthy again, follow the next section.

## After Redis returns

A Redis that restarted without persistence comes back empty. That means:

- **API keys are gone.** Every call returns `401 invalid_api_key`. Restart the API so the bootstrap key is registered again, or re-register your keys.
- **Rules are reloaded** from the control plane, or from the bootstrap rules file when no snapshot exists.
- **Counters, bans and quotas are reset.** Everyone gets a fresh allowance, including recent offenders. Expect a short burst of traffic that would have been blocked.

Confirm with a test call (`POST /v1/check`) and check the dashboard or metrics for `allow` decisions.

## Prevent it next time

- Use a Redis with persistence for production, with `maxmemory-policy noeviction`. See [../REDIS-OPERATIONS.md](../REDIS-OPERATIONS.md). The free demo Redis is memory only.
- Keep Gatekeeper and its Redis in the same region, so a slow link is not mistaken for an outage.
- Alert on `/readyz` failing and on `gatekeeper_store_errors_total` rising.
