# Monitoring

Gatekeeper exposes Prometheus metrics at `GET /metrics`. A ready-made Grafana dashboard lives in [`infra/grafana-dashboard.json`](../infra/grafana-dashboard.json).

## Metrics

| Metric | Type | Meaning |
| --- | --- | --- |
| `gatekeeper_checks_total{decision,reason}` | counter | Every decision. `decision` is `allow`, `deny` or `challenge`; rules in dry-run mode use `dry_run_allow`, `dry_run_deny` or `dry_run_challenge` with the would-be reason. |
| `gatekeeper_check_duration_seconds` | histogram | Time to decide a check, Redis round trip included. |
| `gatekeeper_store_errors_total` | counter | Redis failures on the hot path. |
| `gatekeeper_events_dropped_total` | counter | Analytics events dropped under pressure. Decisions are never affected. |
| `gatekeeper_auth_failures_total{reason}` | counter | Failed API key checks: `missing`, `malformed`, `unknown`, `revoked`, `throttled`. |

## Scraping

**Where to find the token on Render.** The blueprint (`render.yaml`) generates `METRICS_TOKEN` for the `gatekeeper-api` service. Open the service in the Render dashboard, choose **Environment**, and use the eye icon next to `METRICS_TOKEN` to reveal it. If the service was created before the blueprint had this line and you set the value by hand, that value is the one in use. Keep it out of chat, tickets and the repository.

Try it from a terminal (the token goes in a variable, not on the command line you share):

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" https://YOUR-API/metrics | head
curl -i https://YOUR-API/metrics   # no token: 401 with www-authenticate: Bearer
```

In production `METRICS_TOKEN` is required (without it `/metrics` answers 401), so Prometheus must send it as a bearer token:

```yaml
scrape_configs:
  - job_name: gatekeeper
    scheme: https
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/gatekeeper-token
    static_configs:
      - targets: ["gatekeeper-api-f0xw.onrender.com"]
```

Put the token alone in `gatekeeper-token`, with no trailing newline.

## Dashboard

In Grafana choose Dashboards, New, Import, upload `infra/grafana-dashboard.json`, then pick your Prometheus data source. Panels cover traffic, blocked share, latency percentiles, authentication failures, store errors and rules on trial.

## Suggested alerts

```yaml
groups:
  - name: gatekeeper
    rules:
      - alert: GatekeeperStoreErrors
        expr: sum(increase(gatekeeper_store_errors_total[5m])) > 0
        for: 2m
        labels: { severity: page }
        annotations:
          summary: Redis errors on the decision path
      - alert: GatekeeperSlowDecisions
        expr: histogram_quantile(0.95, sum by (le) (rate(gatekeeper_check_duration_seconds_bucket[5m]))) > 0.1
        for: 10m
        labels: { severity: ticket }
        annotations:
          summary: p95 decision time above 100 ms
      - alert: GatekeeperAuthFailureSpike
        expr: sum(rate(gatekeeper_auth_failures_total[5m])) > 5
        for: 5m
        labels: { severity: ticket }
        annotations:
          summary: Many failed API key attempts
      - alert: GatekeeperHighBlockShare
        expr: sum(rate(gatekeeper_checks_total{decision="deny"}[5m])) / sum(rate(gatekeeper_checks_total{decision!~"dry_run_.*"}[5m])) > 0.5
        for: 10m
        labels: { severity: ticket }
        annotations:
          summary: More than half of checks are being blocked
```

Tune the thresholds to your traffic. A sudden jump in the blocked share is either an attack or a rule that is too tight; check the dry-run panels before loosening anything.
