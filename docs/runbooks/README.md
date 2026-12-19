# Runbooks

Short, step by step guides for the situations most likely to happen when Gatekeeper runs for real. Each one says how to recognise the problem, what to check, how to fix it, and how to confirm the fix.

| Situation | Runbook |
| --- | --- |
| Redis is down or slow | [redis-down.md](redis-down.md) |
| Setting up Redis for production (persistence, memory limit) | [../REDIS-OPERATIONS.md](../REDIS-OPERATIONS.md) |
| A customer says they are wrongly blocked | [wrongly-blocked.md](wrongly-blocked.md) |
| An API key has leaked | [leaked-key.md](leaked-key.md) |
| A deploy failed or broke something | [deploy-and-rollback.md](deploy-and-rollback.md) |
| Moving the site, API and dashboard to riddhichavan.com subdomains | [custom-domain.md](custom-domain.md) |

Real problems from the first deployment, and how they were solved, are written up in [../INCIDENTS.md](../INCIDENTS.md).

## Handy checks

```bash
curl https://YOUR-API/healthz      # the process is up
curl https://YOUR-API/readyz       # Redis reachable and rules loaded (503 if not)
curl -H "Authorization: Bearer $METRICS_TOKEN" https://YOUR-API/metrics      # counters, including gatekeeper_auth_failures_total

# Find the token in the Render dashboard (service, Environment, METRICS_TOKEN). In production /metrics needs it, and /readyz shows which part is down only with it:
curl -H "Authorization: Bearer $METRICS_TOKEN" https://YOUR-API/readyz
```

Useful metrics: `gatekeeper_checks_total` (decisions), `gatekeeper_store_errors_total` (Redis trouble), `gatekeeper_auth_failures_total` (wrong or unknown keys, by reason), `gatekeeper_events_dropped_total` (analytics events skipped), `gatekeeper_check_duration_seconds` (latency).
