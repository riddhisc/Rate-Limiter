# Gatekeeper

[![CI](https://github.com/riddhisc/Rate-Limiter/actions/workflows/ci.yml/badge.svg)](https://github.com/riddhisc/Rate-Limiter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Rate limiting, quotas and abuse prevention for APIs, as a small self-hostable service.**

Your app asks one question per request, "should this go through?", and gets `allow`, `deny` or `challenge` back in a few milliseconds. Rules change live, with no redeploy.

| | |
|---|---|
| **Live site, demo and rule simulator** | https://riddhisc.github.io/Rate-Limiter/ |
| **API reference** | https://riddhisc.github.io/Rate-Limiter/api-docs.html (fallback: https://gatekeeper-api-f0xw.onrender.com/docs) |

> The demo API runs on free hosting that sleeps when idle. The first request after a quiet spell can take about a minute.

## Contents

- [The problem](#the-problem)
- [What it does](#what-it-does)
- [Architecture](#architecture)
- [How it runs: what lives where](#how-it-runs-what-lives-where)
- [How one check works](#how-one-check-works)
- [Design decisions](#design-decisions)
- [Try it](#try-it)
- [API at a glance](#api-at-a-glance)
- [Rules](#rules)
- [Security model](#security-model)
- [Testing and measured results](#testing-and-measured-results)
- [Performance](#performance)
- [Deployment](#deployment)
- [Run it yourself](#run-it-yourself)
- [Project layout](#project-layout)
- [Status and roadmap](#status-and-roadmap)

## The problem

Every public API gets hit by traffic it should refuse: a script guessing passwords, a customer who loops a call 10,000 times, a free-plan user burning paid resources. Teams usually write ad hoc limiters inside each service, and then hit the same problems:

- Limits live in code, so changing one means a redeploy.
- Each server counts on its own, so the real limit is "limit times number of servers".
- A slow or dead limiter takes the whole API down with it.
- Nobody can see who is being blocked, or why.

Gatekeeper moves that decision into one small service with one question: **"should this request go through?"**

## What it does

- **Four limiting algorithms:** fixed window, sliding window, token bucket and concurrency. Each is implemented twice, in Redis Lua and in TypeScript, and property tests check that both give the same answers.
- **Penalty ladder:** repeat offenders are challenged first, then temporarily banned, with longer bans each time.
- **Monthly quotas and per-plan limits**, plus allow lists and deny lists.
- **Live configuration:** a rule edit reaches enforcement in about 30 ms in the test suite (27 to 38 ms measured). A 2 second polling safety net covers a lost pub/sub message.
- **Fast and safe hot path:** `POST /v1/check` touches only Redis and process memory, never Postgres. If Redis is slow, the caller chooses to fail open or fail closed.
- **Multi-tenant by design:** Postgres row-level security, API keys that are hashed and shown once, an append-only audit log, and cross-tenant access tests on every route.
- **Analytics path:** decision events go to a capped Redis Stream that never blocks a decision. A worker rolls them up per minute into day-partitioned tables and evaluates alert rules.
- **Attack lab:** an interactive page that replays password guessing, credential stuffing, scraping and floods against a rule, and shows which attacks get through and which real users are blocked.
- **Client SDK:** hard timeout, circuit breaker, in-process fallback limiter, trusted-proxy IP extraction, and Express and Next.js adapters.
- **Rule simulator and traffic replay:** test a rule in the browser, or paste a real request log and compare a draft rule with today's rule to see exactly which clients the change would newly block. It uses the same limiter code as the server.

## Architecture

~~~mermaid
flowchart LR
  subgraph Customer["Customer side"]
    APP["Your app<br/>(with SDK)"]
  end

  subgraph DP["Data plane (hot path)"]
    API["Gatekeeper API<br/>Fastify"]
    MEM["Process memory<br/>rules and key cache"]
    REDIS[("Redis<br/>Lua limiter, counters,<br/>key projection, config snapshot")]
    STREAM[["Redis Stream<br/>decision events"]]
  end

  subgraph CP["Control plane"]
    CTRL["Control plane<br/>rules, keys, audit"]
    PG[("PostgreSQL<br/>row-level security")]
  end

  subgraph AN["Analytics path"]
    WORKER["Worker<br/>BullMQ"]
    ALERT["Alerts<br/>email, Slack, webhook"]
  end

  APP -->|"POST /v1/check"| API
  API --> MEM
  API -->|"one Lua script"| REDIS
  API -.->|"never blocks"| STREAM
  CTRL --> PG
  CTRL -->|"snapshot + pub/sub"| REDIS
  REDIS -.->|"config update"| API
  STREAM --> WORKER
  WORKER -->|"per-minute rollups"| PG
  WORKER --> ALERT
~~~

The system is split into three paths so that a failure in one does not hurt the others:

| Path | What runs | Touches | Why it is separate |
|---|---|---|---|
| **Data plane** | `POST /v1/check` | Redis and process memory only | Must stay fast and available even if Postgres is down |
| **Control plane** | Rule edits, API keys, audit log | Postgres, then publishes to Redis | Slower, transactional work, kept off the hot path |
| **Analytics** | Worker rollups and alerts | Redis Stream, Postgres | Reads events later, so it can never slow a decision |

## How it runs: what lives where

One link is shared: the project site. It is only static files on GitHub Pages. Its pages call two live servers on Render's free tier: the API (the engine that answers checks) and the dashboard (the control panel with real accounts). Nothing on the site logs anyone in.

~~~mermaid
flowchart LR
  V["Visitor's browser"]
  SITE["Project site<br/>GitHub Pages, static files"]
  subgraph R["Render, free tier"]
    API["API<br/>checks and rules"]
    DASH["Dashboard<br/>accounts, projects, guests"]
    REDIS[("Redis<br/>counters, rule snapshots")]
    PG[("Postgres<br/>accounts, rules, audit")]
  end
  MAIL["Resend<br/>email"]
  KEEP["GitHub Actions<br/>every 5 minutes"]

  V -->|"loads pages"| SITE
  V -->|"demo calls, CORS"| API
  V -->|"sign in, try as guest"| DASH
  DASH --> PG
  DASH -->|"rule snapshots"| REDIS
  API --> REDIS
  DASH --> MAIL
  KEEP -.->|"keeps awake"| API
~~~

| Piece | Where | What it holds | What to expect |
|---|---|---|---|
| Project site | GitHub Pages | Static pages and scripts, no login, no cookies, no secrets | Always up |
| API | Render web service (free) | Check decisions, rules in memory, key cache | Sleeps after 15 minutes idle and takes about a minute to wake; a scheduled workflow pings it every 5 minutes (GitHub may delay a run) |
| Dashboard | Render web service (free) | Accounts, sessions, projects, keys, rules, audit log, guest sessions | Sleeps when idle and is not kept awake; the site shows a status chip while it wakes |
| Redis | Render Key Value (free), shared by both services | Counters, bans, published rule snapshots | Can lose its data, which resets counters and bans |
| Postgres | Render (free) | Accounts, organizations, rules, audit log | The free database is deleted after 30 days unless upgraded |
| Email | Resend | Confirmation and reset emails | Until a domain is verified, mail only reaches the account owner; [runbooks/custom-domain.md](docs/runbooks/custom-domain.md) prepares the move to `riddhichavan.com` subdomains |

Honest limits of this setup: sign-in, mailbox and guest-start throttles are counted in memory per process, so they are right for one instance of each service and would multiply across several (ADR-018, ADR-022). Guest sessions last one hour and are deleted by a job that runs every minute. The session cookie belongs to the dashboard's own address only (`__Host-gk_session`), so the site and the portfolio can never read it.

## How one check works

~~~mermaid
sequenceDiagram
  autonumber
  participant App as Your app (SDK)
  participant API as Gatekeeper API
  participant R as Redis
  participant S as Event stream

  App->>API: POST /v1/check (Bearer key, subject, route)
  API->>R: Look up hashed key projection
  R-->>API: project, scopes, status
  API->>API: Check allow/deny lists and match rule (in memory)
  API->>R: One Lua script: penalty, quota, limiter
  R-->>API: decision, remaining, reset time
  API-->>App: allow / deny / challenge + RateLimit headers
  API--)S: Decision event (fire and forget)
~~~

1. **Authenticate.** The Bearer key is hashed with HMAC-SHA256 and looked up in a Redis projection. No Postgres call.
2. **Check lists and match a rule.** Allow/deny lists and rules for the project are held in process memory (`check-service.ts`) and refreshed live. An allowlist or denylist match decides immediately; otherwise the route and method pick the rule.
3. **Decide in one round trip.** A single Lua script runs the penalty state, the quota and the chosen algorithm. It uses Redis `TIME` as the clock, so servers with skewed clocks cannot disagree.
4. **Answer and record.** The caller gets the decision with `Retry-After` and `RateLimit-*` information. A decision event is added to a capped stream without waiting for it.

### What the caller gets back

~~~json
{
  "decision": "allow",
  "reason": "ok",
  "ruleId": "login",
  "limit": 5,
  "remaining": 4,
  "resetMs": 51413,
  "policy": "5;w=60"
}
~~~

When the decision is `deny`, `retryAfterMs` says how long to wait. When it is `challenge`, the caller should ask the user to solve a challenge and send the resulting token on the next call.

## Design decisions

| Decision | Why | Trade-off |
|---|---|---|
| Hot path uses only Redis and memory | A check must stay in the low milliseconds and survive a Postgres outage | Rules and keys must be copied (projected) into Redis |
| One Lua script per check | Atomic: no race between "read the counter" and "increment it" | Logic lives in Lua, so it is written twice and cross-tested |
| Redis is the clock | Servers cannot disagree about when a window ends | Every check needs Redis time |
| Lua and TypeScript implementations behind one interface | The TypeScript version is a readable reference and powers the browser simulator | Two implementations to keep in step, guarded by property tests |
| Live config by snapshot, pub/sub and polling | Fast propagation, plus a safety net if a message is lost | Three mechanisms instead of one |
| Fail open or fail closed, chosen by the caller | A login route may want closed, a public page may want open | The caller must pick a policy |
| Keys hashed with a server-side pepper, shown once | A database leak does not leak usable keys | Lost keys cannot be recovered, only replaced |
| Events go to a capped stream | Analytics can never block or crash a decision | Under extreme load, old events are dropped |

The full reasoning is written up as architecture decision records in [docs/adr](docs/adr).

## Try it

1. Open the [live site](https://riddhisc.github.io/Rate-Limiter/) and press **Try it live**. The demo rule allows 5 requests a minute per visitor, so the sixth is blocked.
2. Open the **Attack lab**, pick an attack such as credential stuffing, and change what the limit counts to see which attacks get through and which real users get blocked.
3. Use the in-browser **rule simulator** to see who would be blocked under a different rule. It runs the same limiter code as the server.
4. Open the [API reference](https://gatekeeper-api-f0xw.onrender.com/docs), press **Authorize**, paste a key, and call `POST /v1/check` yourself.

Or call it from a terminal:

~~~bash
curl -X POST https://gatekeeper-api-f0xw.onrender.com/v1/check \
  -H "authorization: Bearer YOUR_KEY" \
  -H "content-type: application/json" \
  -d '{"subject":{"type":"ip","value":"1.2.3.4"},"route":"/api/login","method":"POST"}'
~~~

## API at a glance

| Method and path | Purpose |
|---|---|
| `POST /v1/check` | The hot path. Ask whether a request should go through |
| `POST /v1/check/release` | Release a concurrency lease when the work is done |
| `POST /v1/connection-test` | Confirm an integration reaches Gatekeeper |
| `GET /healthz` | Liveness |
| `GET /readyz` | Readiness (Redis and configuration loaded) |
| `GET /metrics` | Prometheus metrics, including `gatekeeper_auth_failures_total` (bearer token when `METRICS_TOKEN` is set) |
| `GET /docs` and `GET /openapi.json` | Interactive API reference and its OpenAPI document |

Errors use `application/problem+json` with a stable `code` such as `invalid_api_key`.

## Rules

A rule says which routes it covers, which algorithm to use, and what the limit is. This is the shape the simulator uses:

~~~json
{
  "id": "login",
  "routes": ["/login", "/api/login"],
  "algorithm": "sliding_window_counter",
  "limit": 5,
  "windowMs": 60000,
  "burst": 0,
  "leaseTtlMs": 30000,
  "penalty": {
    "challengeAfter": 3,
    "banAfter": 6,
    "decayMs": 600000,
    "banLadderMs": [30000, 120000]
  }
}
~~~

| Algorithm | Good for |
|---|---|
| `fixed_window` | Simple counters, cheapest to run |
| `sliding_window_counter` | Smooth limits without the burst at window edges |
| `token_bucket` | Allowing short bursts while keeping a steady average |
| `concurrency` | Capping simultaneous in-flight work, such as expensive jobs |

## Security model

- **API keys** look like `gk_live_<id>_<secret>`. Only an HMAC-SHA256 hash (with a server-side pepper) is stored. The plain key is shown once.
- **Revocation** takes effect in under 5 seconds even with a 30 second auth cache (covered by a test).
- **Tenant isolation** uses Postgres row-level security, with cross-tenant tests on every route.
- **Audit log** is append-only.
- **Input validation:** all external input is validated with Zod.
- **CORS** is an allow list. Only the public site's origin gets CORS headers, so the API stays server-to-server for everyone else.
- **Webhook safety:** alert webhooks only go to public HTTPS addresses. Private, loopback and cloud-metadata addresses are refused, and redirects are not followed.
- **IPv6 clients** are counted by their /64 prefix, so rotating addresses inside one range does not dodge a limit.
- **Summary:** [docs/SECURITY-SUMMARY.md](docs/SECURITY-SUMMARY.md) lists what is protected, what is accepted and what is not built (two-step sign-in is optional and TOTP only).
- **Reporting:** see [SECURITY.md](SECURITY.md). CodeQL scanning and weekly Dependabot updates are enabled.
- **The demo key** on the public site is intentionally public. It can only call the rate-limited `demo` project.

## Testing and measured results

| Area | Test files | What they prove |
|---|---|---|
| `packages/core` | 6 | Lua and TypeScript algorithms agree (property tests), keys, live config |
| `packages/control-plane` | 4 | Rule versioning, key lifecycle, cross-tenant access matrix |
| `packages/sdk-js` | 4 | Timeouts, circuit breaker, fallback limiter, adapters |
| `packages/cli` | 1 | The command line tool |
| `apps/api` | 11 | Auth, rule matching, lists, check service, challenge flow, ops endpoints, the OpenAPI snapshot and CORS |
| `apps/worker` | 3 | Rollups and alert evaluation against a real Redis |
| `apps/dashboard` | 15 | Sign-in, passwords, email, abuse controls and the control plane over HTTP; the Postgres tests need `DATABASE_URL` |
| `packages/db` | 1 | Migrations and row-level security on a real Postgres |
| `tests/integration` | 2 | Real HTTP and real Redis, including killing the API mid-run |

These are counts of test files, checked by `scripts/check-docs-facts.mjs` as part of `pnpm lint`. For the number of individual tests, run `pnpm test`: it prints one total per package, and the Redis and Postgres tests are skipped when no database is reachable.

| Measurement | Result |
|---|---|
| Rule edit to new rule enforced | about 30 ms (27 to 38 ms), with no redeploy |
| Same, with pub/sub messages dropped | recovered by the 2 second poll |
| API key revoked to key rejected | under 5 seconds, despite a 30 second cache |

These numbers come from the project's own automated tests running against real Redis and Postgres.

## Performance

| What | Result |
|---|---|
| One check, Redis Lua only (median) | about 0.08 ms, p99 under 0.3 ms |
| Checks per second, one small machine | more than 50,000 (Redis and load generator sharing 2 CPUs) |
| Live demo over the internet (free tier) | p50 250 ms, p95 323 ms, 0 errors in 699 requests |

The live number is mostly network distance, not the service. Methods, machines and caveats are in [docs/PERFORMANCE.md](docs/PERFORMANCE.md), and the scripts are in [bench](bench). The attacks Gatekeeper helps with, and the ones it cannot stop, are in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

## Deployment

The public demo runs entirely on free tiers:

| Piece | Where | How |
|---|---|---|
| Website and simulator | GitHub Pages | GitHub Actions builds `site/` and publishes it on every relevant push |
| API | Render (Docker, Blueprint in `render.yaml`) | Redis-compatible Key Value store attached |
| Dashboard | Render (Docker, same Blueprint) | Postgres and the same Key Value store attached; see [docs/runbooks/deploy-dashboard.md](docs/runbooks/deploy-dashboard.md) |
| Root URL of the API | Render | Redirects to the website |

Environment variables used by the API:

| Variable | Purpose |
|---|---|
| `KEY_PEPPER` | Secret used when hashing API keys |
| `CHALLENGE_SECRET` | Secret used to sign challenge tokens |
| `BOOTSTRAP_API_KEY` | Registers one demo key at startup |
| `BOOTSTRAP_PROJECT_ID` | Project the bootstrap key belongs to (default `demo`) |
| `CORS_ORIGINS` | Comma separated origins allowed to call the API from a browser |
| `SITE_URL` | Where `/` redirects and the docs "back" link points |

Free-tier note: the API sleeps after 15 minutes without traffic, and the free Redis can reset. The demo re-registers its key and loads its bootstrap rules on every start, so it recovers by itself.

## Run it yourself

~~~bash
nvm use                 # Node 22
npm i -g pnpm@9.15.4
pnpm install
docker compose -f infra/docker-compose.yml up -d
pnpm verify             # lint, typecheck, test, build
~~~

Integration tests use Docker (Testcontainers), so Docker must be running.

## Project layout

| Path | What is in it |
|---|---|
| `packages/core` | Limiting algorithms (Lua and TypeScript), penalty ladder, quotas, key handling, live config, rule simulator |
| `apps/api` | Fastify service: `/v1/check`, auth, rule matching, metrics, API docs, CORS |
| `apps/worker` | BullMQ worker: rollups, retention, alerts |
| `apps/dashboard` | Dashboard server with its own sign-in, email confirmation and password reset, the screens, and the control-plane API |
| `packages/sdk-js` | Client SDK with timeouts, circuit breaker, fallback limiter, Express and Next.js adapters |
| `packages/control-plane` | Rule versioning, API keys, audit log, propagation to the data plane, in-memory and Postgres stores |
| `packages/db` | Postgres migrations and row-level security |
| `examples/nextjs-saas` | A sample app protected by Gatekeeper, with an attack script |
| `tests/integration` | End-to-end tests over real HTTP and real Redis |
| `site` | The public website and in-browser simulator |
| `docs` | Proposal, architecture decision records, [threat model](docs/THREAT-MODEL.md), [performance](docs/PERFORMANCE.md), [runbooks](docs/runbooks), [incident write-ups](docs/INCIDENTS.md) |
| `bench` | Load and benchmark scripts |

## Status and roadmap

**Built and tested:** core limiting engine, API, SDK, command line tool ([docs/CLI.md](docs/CLI.md)), control-plane backend, live configuration, and the analytics worker. **Deployed:** public API and website with a live demo and simulator.

**Hardened (December 2026):** two security rounds on the dashboard sign-in, the database roles, passwords, CI and releases; see [docs/SECURITY-SUMMARY.md](docs/SECURITY-SUMMARY.md). **Still in progress:** a first real deploy of the dashboard (the files are ready, see docs/runbooks/deploy-dashboard.md), and the remaining guides and runbooks. The dashboard server and screens exist, see [docs/DASHBOARD-API.md](docs/DASHBOARD-API.md); try them with `pnpm --filter @gatekeeper/dashboard dev:memory`.

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for local setup, [docs/DESIGN-NOTES.md](docs/DESIGN-NOTES.md) for the main design ideas, [docs/PROPOSAL.md](docs/PROPOSAL.md) for the roadmap and [docs/adr](docs/adr) for the decisions. Full write-ups: [docs/APPLICATION-GUIDE.md](docs/APPLICATION-GUIDE.md) and [docs/DESIGN-SYSTEM.md](docs/DESIGN-SYSTEM.md). To protect your own site, see [docs/INTEGRATION-GUIDE.md](docs/INTEGRATION-GUIDE.md).

## License

MIT. See [LICENSE](LICENSE).
