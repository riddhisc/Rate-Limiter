\# Gatekeeper



\*\*Rate limiting, quotas and abuse prevention for APIs, as a small self-hostable service.\*\*

Your app asks one question per request, "should this go through?", and gets `allow`, `deny` or `challenge` back in a few milliseconds. Rules change live, with no redeploy.



\*\*\[Live site, demo and rule simulator](https://riddhisc.github.io/Rate-Limiter/)\*\* · \*\*\[API reference (Swagger)](https://gatekeeper-api-f0xw.onrender.com/docs)\*\*



> The demo API runs on free hosting that sleeps when idle. The first request after a quiet spell can take about a minute.



\## What it does



\- \*\*Four limiting algorithms\*\* (fixed window, sliding window, token bucket, concurrency), each implemented twice, in Redis Lua and in TypeScript, and checked against each other with property tests.

\- \*\*Penalty ladder:\*\* repeat offenders are challenged, then temporarily banned, with escalating durations.

\- \*\*Monthly quotas and per-plan limits\*\*, plus allow and deny lists.

\- \*\*Live configuration:\*\* a rule edit reaches enforcement in about 30 ms in the test suite (27 to 38 ms measured), with a 2 s polling safety net if pub/sub drops a message.

\- \*\*Fast and safe hot path:\*\* `POST /v1/check` touches only Redis and process memory, never Postgres. Redis is the clock, so servers with skewed clocks cannot disagree. If Redis is slow, callers fail open or closed by choice.

\- \*\*Multi-tenant by design:\*\* Postgres row-level security, API keys hashed with HMAC-SHA256 and shown once, an append-only audit log, and cross-tenant access tests on every route.

\- \*\*Analytics path:\*\* decision events go to a capped Redis Stream (never blocking a decision), and a worker rolls them up into per-minute, day-partitioned tables with alert rules for email, Slack and signed webhooks.



\## How a check works



```

your app ──POST /v1/check──▶ Gatekeeper API ──one Lua script──▶ Redis

&#x20;  ▲                              │

&#x20;  └──── allow / deny / challenge ┘   (decision event ─▶ Redis Stream ─▶ worker ─▶ Postgres)

```



\## Try it



1\. Open the \[live site](https://riddhisc.github.io/Rate-Limiter/) and press \*\*Try it live\*\*. The demo rule allows 5 requests a minute per visitor, so the sixth is blocked.

2\. Use the in-browser \*\*rule simulator\*\*, which runs the same limiter code as the server, to see who would be blocked under a different rule.

3\. Read the \[API reference](https://gatekeeper-api-f0xw.onrender.com/docs) or call the API yourself:



```bash

curl -X POST https://gatekeeper-api-f0xw.onrender.com/v1/check \\

&#x20; -H "authorization: Bearer YOUR\_KEY" -H "content-type: application/json" \\

&#x20; -d '{"subject":{"type":"ip","value":"1.2.3.4"},"route":"/api/login","method":"POST"}'

```



\## Run it yourself



```bash

nvm use                 # Node 22

npm i -g pnpm@9.15.4

pnpm install

docker compose -f infra/docker-compose.yml up -d

pnpm verify             # build, lint, typecheck, test

```



\## Project layout



| Path | What is in it |

|---|---|

| `packages/core` | Limiting algorithms (Lua and TypeScript), penalty ladder, quotas, key handling, live config |

| `apps/api` | Fastify service: `/v1/check`, auth, rules, metrics, API docs |

| `apps/worker` | BullMQ worker: rollups, retention, alerts |

| `packages/sdk-js` | Client SDK with timeouts, circuit breaker, fallback limiter, Express and Next.js adapters |

| `packages/control-plane`, `packages/db` | Rule versioning, API keys, audit log, Postgres schema with row-level security |

| `examples/nextjs-saas` | A sample app protected by Gatekeeper |

| `site` | The public website and in-browser simulator (published with GitHub Pages) |

| `docs` | Proposal, architecture decision records (ADRs), phase notes |



\## Status



Core service, SDK, control-plane backend and the analytics worker are built and tested. The dashboard UI, the CLI and the remaining guides and runbooks are still in progress. See \[docs/PROPOSAL.md](docs/PROPOSAL.md) for the roadmap and \[docs/adr](docs/adr) for the design decisions.

