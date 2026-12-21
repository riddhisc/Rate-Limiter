# Gatekeeper: Complete Application Documentation

## 1. Overview

Gatekeeper is a multi-tenant service that decides, for every incoming API request, whether it should go through. It provides rate limiting, monthly quotas and abuse prevention behind one small HTTP question: "should this request be allowed?". A check takes about 0.08 ms of server time (Redis, measured locally), and rules can be changed live without redeploying anything.

### The problem it solves

Most teams start with a limit written directly in application code. That approach breaks down in predictable ways:

- Limits live in code, so changing one means a redeploy.
- Each server counts on its own, so the real limit is the limit times the number of servers.
- A slow or dead limiter takes the whole API down with it.
- Nobody can see who is being blocked, or why.

Gatekeeper moves the decision into one service that every app instance asks. Counting is shared, rules are central and versioned, failures are handled by an explicit policy, and every decision is recorded.

### What it offers

| Capability | What it means in practice |
| --- | --- |
| Four limiting algorithms | Fixed window, sliding window counter, token bucket and concurrency limits, each written twice (Redis Lua and TypeScript) and cross-checked by tests. |
| Abuse protection | A penalty ladder that moves a repeat offender from allowed, to challenged, to temporarily banned, with longer bans for repeat offences. |
| Quotas | Monthly usage limits per customer or plan, with plan-specific overrides. |
| Allow and deny lists | A denylist match always wins over an allowlist match. |
| Live rules | Editing a rule is enforced in about 30 ms with no redeploy. |
| Safe failure | If the store is down the API answers with a typed error, and the SDK applies fail-open or fail-closed as the project chose. |
| Key management | API keys are shown once, stored only as keyed hashes, and revocation takes effect within seconds. |
| Observability | Prometheus metrics, readiness checks, a decision event stream and rollups for analytics. |
| Developer tools | A JavaScript SDK, a public live demo, an attack lab, a rule simulator and a traffic replay tool. |

### Who uses it

Two roles interact with the system. An application developer calls the check endpoint (through the SDK) before doing work, and acts on the answer. An operator, such as a platform or security engineer, defines rules, issues and revokes keys, and watches decisions and alerts. The public website exists for a third audience: people evaluating the project, who can try the live API, simulate rules and replay traffic in the browser.

### The standout idea

An existing rate limiting library tells you what happened after the fact. Gatekeeper lets a team test a rule before it goes live: the simulator runs a draft rule against generated traffic, and the replay page runs a draft rule against real (masked) recent decisions from the live demo, showing exactly which clients the new limit would block that today's limit does not.

## 2. Architecture

Gatekeeper is split into three paths that share Redis and Postgres but never wait on each other. The part that decides allow or deny (the data plane) touches only Redis and process memory, so a slow dashboard or a database outage cannot slow a check.

```text
Your app (SDK) --check--> Gatekeeper API (Fastify, rules in memory) --Lua--> Redis 7 (limiter, counters)
                                   |                                          ^
                                   | publish (never blocks)                   | snapshot + pub/sub
                                   v                                          |
                          Redis Stream (decision events)              Control plane (rules, keys, audit)
                                   |                                          |
                                   v                                          v
                          Worker (BullMQ) --rollups--> PostgreSQL 16 (row-level security)
                                   |
                                   +--notify--> Alerts (email, Slack, webhook)
```

| Path | What runs | What it touches | Why it is separate |
| --- | --- | --- | --- |
| Data plane | POST /v1/check in the Fastify API, one Lua script per check | Redis and process memory (rules and key cache) | Latency and availability: never Postgres on the hot path |
| Control plane | Rules, API keys, audit log | Postgres with row-level security; publishes a snapshot and a pub/sub update to Redis | Changes take effect in the API without a restart or a database read per request |
| Analytics | Decision events on a Redis Stream, read by the BullMQ worker | Postgres rollups per minute; alerts by email, Slack or webhook | Event publishing is fire-and-forget and capped, so analytics can lag without affecting checks |

### Tech stack

| Layer | Choice |
| --- | --- |
| Repo and build | pnpm 9 workspaces with Turborepo |
| Language and runtime | Strict TypeScript on Node 22 |
| API | Fastify, input validated with Zod |
| Dashboard | Next.js (planned) |
| Background jobs | BullMQ |
| Data stores | Redis 7 and PostgreSQL 16, with Drizzle |
| Authentication (dashboard) | Better Auth |
| Testing | Vitest, Testcontainers, Playwright, k6 for load |

The folder-by-folder layout is in section 12.

## 3. Life of a request

A check is one HTTP call, answered after a single Redis round trip. This section follows `POST /v1/check` from the SDK to the answer.

### Step by step

1. **Authenticate.** The Bearer key is hashed with HMAC-SHA256 using a server-side pepper and looked up as a key projection in Redis. The result (project, scopes, status) is cached in process memory for 30 seconds, and a pub/sub message evicts it immediately when a key is revoked. Postgres is never called.
2. **Validate.** The body is checked with Zod: subject (type and value), route, method, optional plan, cost and challenge token. A bad body returns `400 invalid_request`.
3. **Match a rule.** The project's rules are held in process memory and refreshed live. The route and method choose the rule. A request that matches no rule is allowed.
4. **Lists first.** A denylist match returns `deny` (reason `denylisted`). Otherwise an allowlist match returns `allow` (reason `allowlisted`), and neither touches a counter.
5. **Apply plan and challenge.** A per-plan override can change the limit. A valid challenge token raises the limit by a bounded multiplier. A cost larger than the rule's capacity can never succeed and returns `400 cost_exceeds_limit`.
6. **Decide in Redis.** One Lua script checks the ban state, the monthly quota, the chosen algorithm and the violation ladder atomically. Redis `TIME` is the clock, so the API servers' own clocks never matter.
7. **Answer.** The caller receives the decision with `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and, when blocked, `Retry-After`.
8. **Record.** A decision event is added to a capped Redis Stream without waiting for it. This step cannot delay or fail the answer.

### What comes back

```json
{
  "decision": "allow",
  "reason": "ok",
  "ruleId": "login",
  "limit": 5,
  "remaining": 4,
  "resetMs": 51413,
  "policy": "5;w=60"
}
```

`decision` is `allow`, `deny` or `challenge`. When it is `deny`, `retryAfterMs` says how long to wait, and a banned caller also receives `banUntil`. When it is `challenge`, the app should ask the user to solve a challenge and send the resulting token on the next call. A concurrency rule also returns a `lease` that must be released with `POST /v1/check/release` when the work ends.

### Failure behaviour

| Situation | What the API does | What the SDK does |
| --- | --- | --- |
| Redis fails mid-check | Returns `503 store_unavailable` and counts a store error | Applies the project's fail-open or fail-closed policy; a circuit breaker stops repeated calls to a failing API |
| API is slow or unreachable | Not applicable | Hard timeout, then the policy, with an in-process fallback limiter so abuse is still limited |
| Missing or malformed key | `401 invalid_api_key` and a metrics increment by reason | Surfaces the error |
| Revoked key | `401 api_key_revoked` within seconds | Surfaces the error |
| Key lacks the `check` scope | `403 insufficient_scope` | Surfaces the error |
| Event stream is slow or full | Drops the event and counts it; the decision is unaffected | Not applicable |

Fail-open or fail-closed is a business decision per route, not a technical default: a login route may want to fail closed, a public page may want to fail open.

## 4. Limiting and abuse protection

Every rule names an algorithm, a limit and a window. On top of that, a rule can add a penalty ladder, a monthly quota, per-plan overrides and a challenge multiplier. All of it runs inside the same atomic Lua script.

### Algorithms

| Algorithm | How it counts | Best for | Trade-off |
| --- | --- | --- | --- |
| `fixed_window` | One counter per window that resets at the boundary | Simple limits, cheapest to run | Allows a burst of twice the limit across a window edge |
| `sliding_window_counter` | Weights the previous window's count against the current one | Smooth limits without the edge burst | Approximate, but constant memory (O(1) per subject) |
| `token_bucket` | A bucket refills at a steady rate; each request spends tokens; `burst` adds capacity | Allowing short bursts with a steady average | Capacity is limit plus burst, so `cost` is checked against that |
| `concurrency` | Counts in-flight work using leases that expire after `leaseTtlMs` | Capping expensive simultaneous jobs | The caller must release the lease, or it expires on its own |

Each algorithm exists twice. The Lua version runs in Redis in production. The TypeScript version (`MemoryLimiter`) is the readable reference, the SDK's local fallback, and the engine behind the in-browser simulator. A property test runs 120 random scenarios of 300 operations through both and fails on any difference. A concurrency test sends 400 parallel attempts over 10 connections and checks that exactly the limit is admitted for each algorithm.

### Penalty ladder

A rule can escalate against a subject that keeps hitting the limit:

| Setting | Meaning |
| --- | --- |
| `challengeAfter` | After this many violations, answer `challenge` instead of a plain deny |
| `banAfter` | After this many violations, ban the subject |
| `banLadderMs` | Ban durations by repeat offence, for example 30 s, then 2 min |
| `decayMs` | How long a clean record takes to forgive earlier violations |

Violations decay from the end of the last ban, not its start, so a long ban cannot erase its own history. Repeat offenders move to the next, longer rung. In the demo rule, five requests are allowed, the sixth is denied as `rate_limited`, the next two require a challenge, and the following one is `banned` with a `Retry-After`.

### Quotas and plans

A rule can carry a `monthlyQuota`. The quota is counted per subject and resets at the start of the next calendar month (UTC), and the response includes the quota used, its limit and when it resets. A rule can also define `plans`, so a customer on a larger plan gets a different `limit` or `monthlyQuota`. The request names its plan in the `plan` field.

### Allow lists and deny lists

A project can list subjects that bypass limits (allowlist) or are always refused (denylist). The denylist wins when a subject is on both, and neither list consumes a counter. A single IPv6 address on the denylist blocks its whole /64, because a client can move freely inside that range. An allowlist entry stays exact, so trusting one address never trusts its neighbours.

### Challenges

When the ladder reaches `challenge`, the app can present a human check, such as Cloudflare Turnstile. The verification endpoint, `/v1/challenge/verify`, checks the answer and issues a signed, short-lived token bound to the project and subject. The route is served only when the server has a `TURNSTILE_SECRET` (a free Cloudflare Turnstile secret); without it the route does not exist and challenge answers cannot be resolved. A token is bound to the project, the subject and the rule, and lasts 5 minutes. Sending that token on the next check raises the limit by a multiplier the rule caps (`challenge.multiplier`). A forged or expired token has no effect, which is covered by a test.

### Subjects

A subject is what the limit counts. It has a type (`ip`, `api_key`, `user` or `composite`) and a value. A composite subject combines several parts and is order-independent, so the same parts in a different order are counted together. Choosing the subject is the main design decision for a rule: a limit counted per IP stops one machine, while a limit counted per customer stops many machines acting for the same customer.

## 5. Rules and live configuration

Rules are data, not code. They are versioned per project, validated on input, and pushed to every API server without a redeploy. An edited rule is enforced in about 30 ms in the test suite (27 to 38 ms measured).

### The shape of a rule

```json
{
  "id": "login",
  "routes": ["/login", "/api/login"],
  "methods": ["POST"],
  "algorithm": "sliding_window_counter",
  "limit": 5,
  "windowMs": 60000,
  "burst": 0,
  "leaseTtlMs": 30000,
  "monthlyQuota": 100000,
  "plans": { "pro": { "limit": 50 } },
  "challenge": { "multiplier": 3 },
  "penalty": {
    "challengeAfter": 3,
    "banAfter": 6,
    "decayMs": 600000,
    "banLadderMs": [30000, 120000]
  }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Letters, digits, `_` and `-`, up to 64 characters |
| `routes`, `methods` | Which requests the rule covers; methods are optional and case-insensitive |
| `algorithm`, `limit`, `windowMs` | What to count and how many per window |
| `burst` | Extra capacity for the token bucket |
| `leaseTtlMs` | How long a concurrency lease lives if it is never released |
| `monthlyQuota`, `plans` | Quota and per-plan overrides |
| `challenge.multiplier` | How much a solved challenge raises the limit (1 to 100) |
| `penalty` | The ladder; a ban requires a ban ladder, and `challengeAfter` must be below `banAfter` |
| `mode` | `enforce` (default) or `dry_run`, which never blocks and reports what would have happened |

Invalid rules are rejected with a clear message before they are stored.

### How a change reaches enforcement

The control plane writes in a fixed order so a reader never sees a half-updated state:

1. The rule change is saved in Postgres with a new, ever-increasing version, together with an outbox row in the same transaction.
2. The full rule snapshot is written to Redis.
3. The version number is written to Redis.
4. A pub/sub message tells every API server a new version exists.

Pub/sub is fast but can lose a message, so each API server also polls the version number (every 2 seconds in tests, and every `CONFIG_POLL_MS`, default 5 seconds, in the running API). A server that missed the message notices the higher version and reloads the snapshot. Because Postgres is the source of truth and the outbox retries, a Redis outage delays a change but never loses it.

### Safe updates

- **Versions only go up.** An update that carries an `If-Match` header must match the current version, otherwise the control plane answers `412`, and `428` if the header is missing.
- **Idempotent writes.** An `Idempotency-Key` makes a retried update safe.
- **Audit.** Every change is recorded in an append-only audit log.
- **Simulation before saving.** The simulator (the same limiter code as the server) shows who a rule would block before it is saved.

### The demo deployment

The public demo has no Postgres. It loads a bootstrap rules file at start-up, registers one public demo key, and keeps serving the bootstrap rules for a short time even if Redis resets. Its demo rule allows 5 requests per minute on `/api/login` per visitor.

### Dry-run mode

Set `"mode": "dry_run"` on a rule to try it on live traffic without blocking anyone (ADR-016). The limiter evaluates every request, but the caller is always allowed (`allow`, `ok`, `retryAfterMs: 0`), and the response carries a `dryRun` object with the decision and reason the rule would have given. The rule keeps its state apart from everything else, so a trial cannot ban or challenge anyone and cannot use up a monthly quota. Trial results appear in `/metrics` as `gatekeeper_checks_total{decision="dry_run_deny"}` and its `dry_run_allow` and `dry_run_challenge` siblings, so the share of traffic a new limit would have blocked is `dry_run_deny` divided by all `dry_run_*` checks. Change the mode back to `enforce` (or remove the field) to start enforcing. Counters start clean at that moment.

## 6. API reference

The API is a small JSON service on Fastify. The live reference with a try-it console is at `/docs` on the API host, and the machine-readable OpenAPI document is at `/openapi.json`. Every authenticated call sends `Authorization: Bearer <key>`.

### Endpoints

| Method and path | Auth scope | Purpose |
| --- | --- | --- |
| `POST /v1/check` | `check` | The hot path: should this request go through? |
| `POST /v1/check/release` | `check` | Release a concurrency lease when the work is done |
| `POST /v1/connection-test` | `check` | Confirm an integration reaches Gatekeeper |
| `POST /v1/challenge/verify` | `check` | Verify a human challenge and issue a signed token (served only when `TURNSTILE_SECRET` is set) |
| `GET /v1/decisions/recent` | `decisions:read` | Recent masked decisions of the public demo project |
| `GET /healthz` | none | Liveness |
| `GET /readyz` | none (detail needs the ops token, when set) | Readiness: `503` if Redis is down or configuration is missing |
| `GET /metrics` | ops token, when set | Prometheus metrics |
| `GET /docs`, `GET /openapi.json` | none | Interactive reference and OpenAPI document |
| `GET /` | none | Redirects to the public website |

### POST /v1/check

Request body:

| Field | Type | Notes |
| --- | --- | --- |
| `subject.type` | `ip`, `api_key`, `user`, `composite` | What is being limited |
| `subject.value` | string, up to 256 characters | For example the client IP |
| `subject.parts` | object | Only for `composite` subjects |
| `route` | string, 1 to 512 characters | For example `/api/login` |
| `method` | string, up to 16 characters | For example `POST` |
| `plan` | string, optional | Selects a per-plan limit |
| `cost` | integer, optional | Units this request consumes (default 1, up to 10,000) |
| `challengeToken` | string, optional | Token from a solved challenge |

Unknown fields are rejected. The response body is described in section 3, and the headers `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and `Retry-After` carry the same information for standard clients.

### Errors

Errors use `application/problem+json` with a stable `code`, so clients can branch on the code rather than the text.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | The body or query failed validation |
| 400 | `cost_exceeds_limit` | The cost can never fit within the rule's capacity |
| 400 | `invalid_subject` | A composite subject has no parts |
| 400 | `invalid_lease` | A lease to release is malformed |
| 401 | `invalid_api_key` | Key missing, malformed or unknown |
| 401 | `api_key_revoked` | The key was revoked |
| 403 | `insufficient_scope` | The key lacks the scope this endpoint needs |
| 403 | `project_not_configured` | The project has no rules |
| 403 | `lease_forbidden` | A lease belongs to another project |
| 403 | `not_public` | A decisions read for a project that is not public |
| 429 | `rate_limited` | The decisions endpoint limit was reached; see `Retry-After` |
| 503 | `store_unavailable` | Redis failed during a check |
| 503 | `events_unavailable` | Recent decisions could not be read in time |

### GET /v1/decisions/recent

This read-only endpoint feeds the website's Replay page with real, masked traffic from the public demo. It is designed so it cannot affect `/v1/check`.

- **Access:** needs the `decisions:read` scope, and serves only the project named in `DECISIONS_PUBLIC_PROJECT` (default `demo`). The public check key cannot read decisions, and the public read key cannot call `/v1/check`.
- **Query:** `limit`, an integer from 1 to 500 (default 200). Anything else returns `400`.
- **Response:** newest first, with `scanned` (stream entries examined), `count`, and for each decision the time, masked client, route, method, decision, reason and rule id.
- **Masking:** IPv4 addresses are truncated to /24, IPv6 to /48, and every other identifier becomes `type:` plus 8 hex characters of a keyed hash. Raw IPs, keys and other tenants' data are never returned.
- **Load limits:** at most 500 stream entries are read, once per 2 seconds however many visitors ask, with a 300 ms timeout on a separate Redis connection. Each client is limited to 10 requests a minute and all clients together to 120, counted in process memory so Redis is never written.
- **Busy second tenant:** if other tenants dominate the newest 500 events, fewer demo events come back; the endpoint returns what it found and does not scan further.

### CORS

Browsers may call the API only from origins on an allow list (`CORS_ORIGINS`, default the public site). Other origins receive no CORS headers, so the API remains server-to-server for everyone else. Preflight requests answer `204` for `GET`, `POST` and `OPTIONS` with the `authorization` and `content-type` headers.

## 7. Security model and threat model

Gatekeeper is an application-layer decision service. It is not a firewall, a CDN or a bot-detection product, and it works best behind one. The full analysis is in `docs/THREAT-MODEL.md`; this section summarises it.

### Controls that are built

| Area | Control |
| --- | --- |
| API keys | Format \`gk\_(live |
| Revocation | Revoking deletes the key's Redis projection. The API's 30 second cache is also evicted by a pub/sub message, so a revoked key is rejected within 5 seconds (covered by a test). |
| Scopes | A key carries scopes such as `check` or `decisions:read`, and each endpoint requires one. |
| Tenant isolation | Postgres row-level security as defence in depth behind project-scoped repositories, plus a cross-tenant test matrix on every route. Leases embed the project id so another project cannot release them. |
| Challenge tokens | Signed, short-lived and bound to the project and subject (ADR-010). |
| Audit | An append-only audit log of control-plane changes. |
| Input | A 16 KB body limit, and strict Zod validation of every external field. |
| Time | Redis `TIME` is the only clock, so skewed servers cannot disagree about window edges. |
| Observability | `gatekeeper_auth_failures_total` by reason (`missing`, `malformed`, `unknown`, `revoked`) makes key guessing visible. |
| Secrets | `KEY_PEPPER` and `CHALLENGE_SECRET` stay server-side. The masking key for public decisions is derived from the pepper with a fixed label, never the pepper itself. |

### Attacks and what Gatekeeper does

| Attack | Gatekeeper's response | Honest limit |
| --- | --- | --- |
| Password guessing | Per-client limit on the login route, then the penalty ladder | A patient attacker under the limit still gets a few guesses per window |
| Credential stuffing | Limit by account, not only by address, and run the ladder on the account | A per-address limit alone does not stop it; the chosen subject decides the result |
| Scraping and API abuse | Per-key and per-plan limits, monthly quotas, token bucket | Many keys or accounts look like many users |
| Cost abuse (such as AI calls) | The `cost` field and the concurrency algorithm | Needs the app to send an honest cost |
| Application-layer flood | Denying costs the same as allowing, about 0.08 ms | Gatekeeper can itself be flooded; put a CDN or WAF in front |
| Volumetric DDoS | None; out of scope | Needs a CDN or cloud DDoS protection |
| Limiter as the weak point | SDK timeout, circuit breaker, fallback limiter, fail-open or fail-closed | Fail-open lets traffic through during an outage |
| Spoofed client address | The SDK reads the address from the right of `X-Forwarded-For` by trusted proxy depth; depth 0 ignores it | A wrong depth weakens this; the SDK warns when it looks wrong |
| Leaked API key | Hashed storage, scopes, revocation under 5 seconds | A leaked key works until revoked; the public demo uses `gk_test_` keys |
| Cross-tenant reads | Row-level security and cross-tenant tests | Redis keys are separated by project in the key name only |

### Why the choice of subject matters

The app decides what a limit counts. Limiting login by address lets a botnet of 10,000 addresses try 3 guesses each without being blocked, while the target account takes 30,000 guesses. Limiting by account name stops the same botnet after a few guesses per account. Using both rules together catches both patterns. The Attack lab on the website lets a visitor switch between the two and watch the result change.

### The public demo's safety

The demo check key and the demo read key are public on purpose. The check key can call only the rate-limited `demo` project. The read key can only read masked demo decisions and cannot call `/v1/check`. CORS allows only the public site's origin.

### Known gaps

- Failed authentication is counted but not throttled; a flood of wrong keys costs a lookup each.
- Bans live in Redis, so they reset if Redis loses its data. The free demo Redis can do this.
- There are no bot or reputation signals: Gatekeeper sees counts, not behaviour.
- If the app sends an attacker-controlled value as the subject, the attacker can pick a new identity per request.
- There is no ready-made alert for attack patterns such as credential stuffing yet, although alert rules exist in the worker.

## 8. Data model and analytics

Data lives in two places with different jobs. Redis holds what the hot path needs. Postgres holds the system of record and the analytics. The hot path never reads Postgres.

### Redis

| Data | Key or channel | Purpose |
| --- | --- | --- |
| Key projection | `gk:keys:<hash>` | Project, scopes and status for an API key hash, so authentication needs no database |
| Limiter state | Keys built per project and subject with a hash tag, for example `{project:subject}` | Counters, ban and violation state, quota; the hash tag keeps one subject's keys on one Redis Cluster slot |
| Rule snapshot and version | Written by the control plane | The live configuration every API server loads |
| Pub/sub channels | Config and key-invalidation channels | Fast notices that a rule changed or a key was revoked |
| Decision events | Stream `gk:events`, capped at about 100,000 entries | Every decision, for analytics and the replay page |

### Postgres

| Table | Holds |
| --- | --- |
| `organizations`, `memberships` | Tenants and who belongs to them |
| `projects` | Each project's settings, such as fail mode and trusted proxy depth |
| `api_keys` | Key metadata and hashes, never the key itself |
| `rules`, `rule_versions` | The current rule and its full version history |
| `list_entries` | Allowlist and denylist entries |
| `idempotency_keys` | Responses remembered so retried writes are safe |
| `outbox` | Changes waiting to be published to Redis |
| `audit_log` | Append-only record of control-plane changes |
| `rollup_1m`, `rollup_cursor` | Per-minute analytics partitioned by day, and the worker's position in the event stream |

Every tenant table has forced row-level security with a policy that compares the row's organisation to the one set for the transaction, so a missed filter in code cannot leak another tenant's data.

### Decision events

After answering, the API adds one event to the stream without waiting for it. Each event holds the time, project, rule id, route, method, subject type and value, decision, reason, latency in milliseconds and plan. Writes are bounded: if more than 1,000 are in flight, the event is dropped and `gatekeeper_events_dropped_total` is incremented, so analytics can never slow or fail a decision. The stream is capped, so memory is bounded.

### The analytics worker

The worker (BullMQ, in `apps/worker`) reads the stream in order and writes one-minute rollups to Postgres.

- **Reads:** it uses `XRANGE` from a stored cursor and never deletes, trims or acknowledges entries, so other read-only consumers are safe.
- **Exactly-once rollups:** the cursor moves in the same Postgres transaction as the rollup upsert, with a single consumer. A crash before commit means a retry with no loss and no double count.
- **Rollups:** counts per minute, decision and reason, with a latency histogram stored as `jsonb` and merged element by element on upsert.
- **Retention:** a daily job creates upcoming day partitions and drops partitions older than `ROLLUP_RETENTION_DAYS` (default 30). Dropping a partition is `DROP TABLE`, not a slow `DELETE`.
- **Alerts:** threshold and ratio rules with a cooldown, delivered by email, Slack or signed webhook. A failing channel does not stop the others. Webhooks carry a timestamped HMAC signature (`t=...,v1=...`) with a 5 minute replay window, and a verifier is provided.

### Status of the analytics work

The event stream, the rollups, the alert logic and retention are built and tested. The dashboard views that read the rollups (live view, charts, top offenders, plan against quota) and the stored alert rules depend on the dashboard, which is not built yet.

## 9. SDK, website and demo tools

### The JavaScript SDK

`@riddhisc/gatekeeper-sdk` is how an application talks to Gatekeeper. It is built so that Gatekeeper can never become the thing that takes the app down.

| Feature | Behaviour |
| --- | --- |
| Hard timeout | A check that takes too long is abandoned, then the project's fail policy applies |
| Circuit breaker | After repeated failures the SDK stops calling for a while instead of piling on |
| Fail-open or fail-closed | Chosen per integration: open lets traffic through when Gatekeeper is unreachable, closed blocks it |
| Local fallback limiter | The same in-process `MemoryLimiter` used as the test reference, so abuse is still limited during an outage |
| Client IP extraction | Trusted proxy depth, read from the right of `X-Forwarded-For`; depth 0 ignores the header; an optional platform header wins; warnings when the depth looks wrong |
| Adapters | Express middleware, Next.js route handler and middleware, and Server Actions |
| Standard headers | Sets `RateLimit-*` and `Retry-After` on responses |

The repository includes `examples/nextjs-saas`, a demo app with a login route and an AI endpoint, and a five-minute demo script.

### The public website

The site is a static multi-page site in `site/`, built by `scripts/build-site.mjs` and published to GitHub Pages by `.github/workflows/pages.yml` whenever the site, the build script or the core limiter code changes. The build copies the limiter code (`simulate.js`, `memory-limiter.js`, `types.js`, and `keys.js` with Node-only parts removed) into the site so the browser tools run the same code as the server.

| Page | What a visitor can do |
| --- | --- |
| Home | See what Gatekeeper is, a speed note (0.08 ms server-side against about 250 ms through the internet and free hosting), links to the design decisions, and a status pill showing whether the free API server is awake |
| Live demo | Send real requests to the live API and watch a five-step meter fill until the sixth request is blocked |
| Attack lab | Replay password guessing, credential stuffing, scraping and floods against a rule, switch what the limit counts, and see which attacks pass and which real users are blocked |
| Simulator | Edit a rule and see who it would block on generated traffic, using the same limiter code |
| Replay | Compare today's rule with a draft rule on a request log and see which clients the draft newly blocks |
| Architecture | A visual explanation of the data plane, control plane and analytics path |

The site supports light and dark themes (remembered per browser), a back-to-top button, smooth page-to-page transitions (cross-document view transitions) and link prefetching. When any page opens, it wakes the API server in the background, because the free Render server sleeps after 15 minutes idle and takes about a minute to start; the status pill reads "Waking the free server, this can take about a minute" and then "Live". The header shows a chip for the API or the dashboard only while that server is waking up (about a minute; the seconds are in the hover text) or did not answer. When both are online the header shows nothing.

### The live demo

The demo calls `POST /v1/check` on the real API with a public demo key that can reach only the `demo` project. The visitor's id is stored for the browser session and used as the subject, route `/api/login`, so each visitor has their own allowance of 5 requests per minute.

### Replay with live traffic

The Replay page reads a log of lines in the form `time, client`, where time can be an ISO date or Unix seconds or milliseconds. The log can come from three places:

- **Sample traffic:** a generated mix of normal users, API keys, scrapers and one flood.
- **An uploaded or pasted file:** processed entirely in the browser, never uploaded.
- **Recent live traffic:** the button calls `GET /v1/decisions/recent` with the public read key, converts the masked decisions into the same log format and feeds the same replay engine. A line above the results says how many real decisions were used and that clients are masked.

If the free server is asleep, rate-limited or returns nothing, the page says so in plain words and loads the sample traffic instead. Because clients are masked (IPv4 shown as /24), many real visitors in one network appear as one client, which makes live replays coarser than the real traffic.

## 10. Deployment and operations

The public demo runs on free tiers. The free tiers trade availability for cost: the API sleeps after 15 minutes without traffic, taking about a minute to wake, and the free Redis can reset, which clears counters and bans.

### How it runs: what lives where

One link is shared with the world: the project site on GitHub Pages. It is static files whose scripts call two live servers on Render's free tier. The API is the engine that answers checks. The dashboard is the control panel with real accounts. Nothing on the site logs anyone in, so there is no login form, session cookie or account call on GitHub Pages.

| Piece | Where | What it holds | What to expect |
| --- | --- | --- | --- |
| Project site | GitHub Pages | Static pages and scripts, with no login, cookies or secrets | Always up. Its header shows a status chip only while the API or the dashboard is waking up or unreachable, and nothing when both are online |
| API | Render web service (free) | Check decisions, rules in memory, the key cache | Sleeps after 15 minutes idle and takes about a minute to wake. The `keep-warm` workflow pings `/healthz` every 5 minutes, and GitHub may delay a scheduled run by a few minutes |
| Dashboard | Render web service (free) | Accounts, sessions, projects, keys, rules, audit log and guest sessions | Sleeps when idle and is not kept awake. The first visit after a quiet spell can take about a minute |
| Redis | Render Key Value (free), shared by both services | Counters, bans, key projections and published rule snapshots | Can lose its data, which resets counters and bans |
| Postgres | Render (free) | Accounts, organizations, rules, audit log, with row-level security | Render deletes the free database after 30 days unless it is upgraded |
| Email | Resend | Confirmation and reset links | With `onboarding@resend.dev` mail only reaches the account owner until a domain is verified |

What this means in practice:

- **Browsers talk to three origins, each for one job.** The site (pages), the API (demo checks; CORS allows only the site's origin) and the dashboard (sign-in; the session cookie `__Host-gk_session` belongs to the dashboard's own host and is never sent to the site, the API or the portfolio).
- **The dashboard and the API meet only in Redis.** The dashboard writes rules to Postgres and publishes a snapshot to Redis; the API reads the snapshot and never touches Postgres.
- **Guest sessions** ("Try the live dashboard") need no sign-up: one hour, a small fixed set of limits (ADR-022), deleted by a job every minute.
- **Throttles are per process.** Sign-in, mailbox, failed-key and guest-start limits are counted in memory in each running process. That is right for one instance and wrong for several; the threat model says so, and moving them to Redis is the known next step.
- **Free tier cold starts are visible on purpose.** The site says when a server is waking rather than hiding it.
- **A custom domain is prepared, not done.** [runbooks/custom-domain.md](runbooks/custom-domain.md) lists the add-only DNS records and the order of the setting changes.

### Where each piece runs

| Piece | Host | How it deploys |
| --- | --- | --- |
| Website | GitHub Pages | The `pages` workflow builds `site/` and publishes it when the site, the build script or the core limiter code changes |
| API | Render web service (Docker) | The `render.yaml` blueprint builds the `Dockerfile`; Render redeploys when `main` changes |
| Redis | Render Key Value (free) | Attached to the API through `REDIS_URL` |
| Dashboard | Render web service (Docker) | The same blueprint builds `apps/dashboard/Dockerfile`; it uses the free Postgres and the shared Key Value store |
| Postgres | Render (free) | Attached to the dashboard through `DATABASE_URL`; migrations run at start when `RUN_MIGRATIONS=true` |
| Continuous integration | GitHub Actions | The `ci` workflow runs on every push and pull request against real Redis 7 and Postgres 16 |

The CI steps are install with a frozen lockfile, build, lint (ESLint and the Prettier check), typecheck, tests, and a non-blocking audit of production dependencies.

### API environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `REDIS_URL` | Redis connection | `redis://localhost:6379` |
| `KEY_PEPPER` | Secret for hashing API keys and deriving the masking key (required) | none |
| `CHALLENGE_SECRET` | Secret for signing challenge tokens (required) | none |
| `TURNSTILE_SECRET` | Cloudflare Turnstile secret. Turns on `/v1/challenge/verify` (optional) | none |
| `BOOTSTRAP_API_KEY` | Registers one public demo key with the `check` scope at every start | none |
| `BOOTSTRAP_PROJECT_ID` | Project the bootstrap key belongs to | `demo` |
| `BOOTSTRAP_READ_KEY` | Registers the public read key with the `decisions:read` scope only | none |
| `DECISIONS_PUBLIC_PROJECT` | The one project the decisions endpoint may serve | the bootstrap project, else `demo` |
| `METRICS_TOKEN` | Bearer token for `/metrics` and for the detail in `/readyz`. Generated by `render.yaml` on Render (read it under the service's Environment tab; MONITORING.md shows how to send it). Required in production: when unset there, `/metrics` is refused and the `/readyz` detail is hidden, and the server logs a warning. Outside production both stay open | none |
| `AUTH_FAILURE_LIMIT` | Wrong API keys allowed per client address and window before answering `429` (`0` turns it off) | `20` |
| `AUTH_FAILURE_WINDOW_MS` | Window for the failed-key limit, in milliseconds | `60000` |
| `DECISIONS_PROXY_DEPTH` | Trusted proxies in front of the API, for the per-visitor rate limit | `1` |
| `DECISIONS_CLIENT_IP_HEADER` | A platform header carrying the real client IP, if one exists | none |
| `CORS_ORIGINS` | Comma-separated origins allowed to call the API from a browser | the public site |
| `GUEST_CEILING_PER_MINUTE` | API: shared budget of checks per minute for all guest projects together (ADR-022) | 600 |
| `LEGACY_HOSTS` | Dashboard: optional comma-separated old host names whose page requests get a 308 to the first `DASHBOARD_ORIGIN` | empty |
| `DEMO_ENABLED` | Dashboard: set to `true` to allow "Try the live dashboard" guest sessions (ADR-022) | off |
| `DEMO_MAX_GUESTS` | Dashboard: most guest organizations that may exist at once | 40 |
| `SITE_URL` | Where `/` redirects and where the docs page links back | the public site |
| `RULES_FILE` | Bootstrap rules file | `config/rules.example.json` |
| `CONFIG_POLL_MS` | How often the API polls the rule version | `5000` |
| `PORT`, `LOG_LEVEL` | Listen port and log level | `3001`, `info` |

The worker adds `DATABASE_URL`, and `ROLLUP_RETENTION_DAYS` (default 30). The two bootstrap keys and the pepper are set in the Render dashboard, not committed; the blueprint marks them as unsynced values.

### Starting up safely

Because the free Redis can restart empty, the API re-registers the demo keys, loads the bootstrap rules and warms its Lua scripts on every start. It waits for the Redis connection to be ready before sending start-up commands, since the hot-path client is deliberately configured to fail fast (no offline queue and a 100 ms command timeout).

### Health and monitoring

- `GET /healthz` says the process is up. `GET /readyz` says Redis is reachable and rules are loaded, and answers `503` otherwise.
- `GET /metrics` exposes `gatekeeper_checks_total` by decision and reason, `gatekeeper_check_duration_seconds`, `gatekeeper_store_errors_total`, `gatekeeper_events_dropped_total` and `gatekeeper_auth_failures_total` by reason.

### Runbooks

Short step-by-step guides in `docs/runbooks` cover the situations most likely to occur. Each says how to recognise the problem, what to check, how to fix it and how to confirm.

| Situation | File |
| --- | --- |
| Redis is down or slow | `redis-down.md` |
| A customer says they are wrongly blocked | `wrongly-blocked.md` |
| An API key has leaked | `leaked-key.md` |
| A deploy failed or broke something | `deploy-and-rollback.md` |

### Incidents from the first deployment

`docs/INCIDENTS.md` records real problems met while taking the project from tests to a live API, each with cause, fix and lesson.

1. The server crashed on start because start-up commands ran before the fail-fast Redis client was ready.
2. Every call returned `401 invalid_api_key` because the deployed start-up code never registered the bootstrap key; the \`auth\_failures\` metric with reason \`unknown\` showed it.
3. Responses alternated between allow and `403` because the live config's short "no config" memory returned nothing instead of the bootstrap rules.
4. The Docker build failed because a file had been saved in the wrong package.
5. The first request after a quiet spell took a minute because the free server was asleep, which led to waking the API in the background from the site.

## 11. Testing and performance

Tests run against a real Redis 7 and a real Postgres 16, not mocks. In CI they are services of the workflow; locally Testcontainers starts them, or `REDIS_URL` points at an existing Redis.

### Test suites

| Area | Test files | What they prove |
| --- | --- | --- |
| `packages/core` | 6 | Lua and TypeScript algorithms agree (property tests), concurrency admits exactly the limit, key handling, live config |
| `packages/control-plane` | 4 | Rule versioning, key lifecycle, audit, and a mutation-tested cross-tenant access matrix |
| `packages/sdk-js` | 4 | Timeout, circuit breaker, fallback limiter, IP extraction, adapters |
| `packages/cli` | 1 | The command line tool |
| `apps/api` | 11 | Auth, rule matching, lists, check service, challenge tokens, handlers, ops endpoints, and the decisions endpoint, the OpenAPI snapshot and CORS |
| `apps/worker` | 3 | Rollups (no loss, no double count), alert evaluation, signed webhooks |
| `apps/dashboard` | 15 | Sign-in, password hashing and upgrades, email confirmation and reset, abuse controls, the control plane over HTTP, and (with `DATABASE_URL`) the database roles |
| `packages/db` | 1 | Migrations and row-level security on a real Postgres |
| `tests/integration` | 2 | Real HTTP and Redis, including killing the API mid-run and rule changes reaching enforcement |

These are counts of test files, checked by `scripts/check-docs-facts.mjs` (part of `pnpm lint`). `pnpm test` prints the number of tests for each package.

The tests of the decisions endpoint cover cross-tenant isolation, wrong-scope keys in both directions (the check key cannot read, the read key cannot check), masking with no raw identifier in the body, the 500-event cap, the busy-tenant case, the shared cache, the timeout, read-only behaviour, per-client and global rate limits, and client IP handling behind a proxy including a spoofed `X-Forwarded-For`.

### Behaviour measured by the tests

| Measurement | Result |
| --- | --- |
| Rule edit to new rule enforced | about 30 ms (27 to 38 ms), no redeploy |
| Same with pub/sub messages dropped | recovered by the version poll |
| Key revoked to key rejected | under 5 seconds, despite a 30 second cache |

### Speed of the decision itself

Measured with `node bench/core-bench.mjs` on a 2 vCPU machine with Redis on the same machine, 20,000 sequential checks and then 64 in flight for 5 seconds, over 1,000 different clients.

| Algorithm (allow path) | p50 | p95 | p99 | Checks per second |
| --- | --- | --- | --- | --- |
| `fixed_window` | 0.079 ms | 0.114 ms | 0.265 ms | 55,220 |
| `sliding_window_counter` | 0.077 ms | 0.109 ms | 0.149 ms | 57,388 |
| `token_bucket` | 0.087 ms | 0.123 ms | 0.160 ms | 55,499 |
| `concurrency` | 0.082 ms | 0.118 ms | 0.172 ms | 52,653 |

Denying costs the same as allowing (p50 0.078 ms), so an attack does not make the limiter slower. All four algorithms perform alike, so the algorithm can be chosen for behaviour rather than speed. This is the decision engine only. A real request also pays for the network, TLS, HTTP parsing, key lookup and rule matching, so keep Gatekeeper and its Redis in the same region.

### End to end over the internet

Measured with `node bench/http-load.mjs` from a laptop against the live demo on Render's free tier: 699 requests in 20.3 seconds with 10 concurrent clients, 0 errors, p50 250 ms, p95 323 ms, p99 858 ms and a slowest request of 2,630 ms. The latency is mostly the distance to the server and the free hosting, not the service. The test is limited to about 40 requests per second by its own round trips, so it measures the test setup, not the server's capacity.

### Effect of the decisions endpoint on the hot path

No file on the `/v1/check` path changed when the decisions endpoint was added. To check the shared Redis, the core benchmark was run alone (p50 0.058 to 0.059 ms and p99 0.119 to 0.146 ms for `fixed_window`) and again while another connection read 500 stream entries 10 times a second, about 20 times what the endpoint's limits allow (p50 0.063 ms, p99 0.204 ms). The difference is a few microseconds at the median.

## 12. Local development and conventions

### Run the checks

```bash
nvm use 22 && corepack enable
pnpm install
docker compose -f infra/docker-compose.yml up -d    # Redis and Postgres
pnpm verify                                         # build, lint, typecheck, test
```

Integration tests start Redis with Testcontainers, so Docker must be running. To reuse the compose Redis instead, set `REDIS_URL=localhost:6379`. Database tests need `DATABASE_URL` for a superuser, and the cross-package integration tests need Redis.

### Try the API by hand

```bash
export KEY_PEPPER=dev-pepper CHALLENGE_SECRET=dev-secret REDIS_URL=redis://localhost:6379
pnpm --filter @gatekeeper/api seed demo     # prints a key, shown once
pnpm --filter @gatekeeper/api dev           # API on :3001
```

Then send ten `POST /v1/check` calls with the printed key and one subject. Expected: five `allow`, then `rate_limited`, two `challenge_required`, then `banned` with a `Retry-After`. `GET /readyz` and `GET /metrics` show readiness and counters.

### Benchmarks

`node bench/core-bench.mjs` measures the decision engine against a local Redis. `node bench/http-load.mjs <url>` measures a deployed API from the machine that runs it, and also reports a `/healthz` baseline so the cost of a check can be separated from the network. Both scripts print tables that can be pasted into `docs/PERFORMANCE.md`.

### Repository layout

| Path | What is in it |
| --- | --- |
| `packages/core` | Limiting algorithms in Lua and TypeScript, penalty ladder, quotas, key handling, live config, rule simulator |
| `packages/control-plane` | Orgs and roles, projects, keys, versioned rules, audit, outbox, simulator |
| `packages/db` | Postgres migrations, row-level security, rollup partitions |
| `packages/sdk-js` | The client SDK and framework adapters |
| `packages/config` | Shared TypeScript configuration |
| `apps/api` | Fastify service: check, auth, rule matching, metrics, docs, CORS, decisions endpoint |
| `apps/worker` | BullMQ worker: rollups, retention, alerts |
| `apps/dashboard` | Planned Next.js dashboard (not built yet) |
| `site/` | The public static website |
| `bench/` | Benchmark scripts |
| `examples/` | The Next.js SaaS demo app |
| `tests/integration` | Cross-package tests over HTTP |
| `infra/` | Docker Compose and related files |
| `docs/` | Design notes, ADRs, threat model, performance, runbooks, incidents |

### Conventions

- Strict TypeScript with no `any`, enforced by lint. Small modules and meaningful names; comments only where intent is not obvious.
- Conventional commits, checked by commitlint. Small commits, and each commit builds.
- The hot path touches only Redis and process memory, never Postgres.
- Redis is the clock. One Lua script and one round trip per check.
- Every algorithm has a Lua and a TypeScript implementation behind one interface, compared by property tests.
- All external input is validated with Zod, and secrets stay server-side.
- A significant decision gets a new ADR in `docs/adr`. Sixteen exist so far, from the choice of Fastify and Lua to dry-run mode.
- Prettier formats the code (100 columns, double quotes, trailing commas), and CI fails if a file is not formatted.

## 13. Roadmap, decisions and glossary

### Status

| Area | State |
| --- | --- |
| Core engine: four algorithms in Lua and TypeScript, penalty ladder, quotas, lists, challenge tokens | Built and tested |
| API: check, release, connection test, auth with fast revocation, metrics, docs, CORS | Built, tested and deployed |
| SDK and example app | Built and tested |
| Control-plane logic: orgs, projects, keys, versioned rules, audit, outbox, live propagation | Built and tested at the package level |
| Analytics worker: rollups, alerts, retention | Built and tested; start-up wiring has no automated test of its own |
| Public website: live demo, attack lab, simulator, replay with live traffic | Built and deployed |
| Decisions endpoint for live replay | Built, tested and deployed |
| Benchmarks, threat model, runbooks, incident log | Written |
| Postgres-backed control store (`PostgresControlStore`, ADR-017) | Built; the control-plane suite also runs against a real Postgres |
| Dashboard server: sign-in and the control plane over HTTP (`apps/dashboard`, ADR-018) | Built and tested; deployable with its Dockerfile and `render.yaml` |
| Dashboard screens, email verification, password reset | Built and tested (ADR-019); sign-up answers `202` and the cookie is `__Host-gk_session` over HTTPS |
| `POST /v1/challenge/verify` route | Built and registered; served only when `TURNSTILE_SECRET` is set |
| Dry-run mode for rules | Built (ADR-016) |
| Command line tool (`init`, `validate`, `simulate`, `doctor`) | Built (`packages/cli`); replay and pushing rules not built |

### Next steps

1. Command line replay of recorded traffic and pushing rules (`init`, `validate`, `simulate` and `doctor` exist).
2. The dashboard screens on top of the dashboard server, then email verification and deployment.
3. A Grafana dashboard definition for the existing metrics.
4. A 10-second recording of the Attack lab for the home page (a placeholder is in place), and a tagged release.

### Architecture decision records

Each significant decision is a short record in `docs/adr` with the context, the choice and the consequences.

| ADR | Decision |
| --- | --- |
| 001 | Fastify for the data-plane API |
| 002 | Lua scripts in Redis with hash-tagged keys |
| 003 | Control plane inside the Next.js dashboard |
| 004 | Postgres partitioned rollups, no ClickHouse in v1 |
| 005 | Drizzle ORM over Prisma |
| 006 | Better Auth for dashboard authentication |
| 007 | Decision events via Redis Streams |
| 008 | Rule propagation: snapshot, pub/sub, version poll |
| 009 | API key format, hashing and revocation |
| 010 | Signed, short-lived challenge tokens |
| 011 | Dogfood: rate limit the control plane with Gatekeeper |
| 012 | Own organisation tables, Better Auth for identity only |
| 013 | Postgres row-level security as defence in depth |
| 014 | Control-plane logic in a package behind a store port |
| 015 | Public read-only decisions endpoint for the live replay |

### Glossary

| Term | Meaning |
| --- | --- |
| Subject | What a limit counts: an IP, API key, user or a composite of parts |
| Rule | A project's limit for some routes: algorithm, limit, window, penalty, quota |
| Data plane | The hot path that answers checks, using only Redis and memory |
| Control plane | The slower, transactional side that manages rules, keys and the audit log in Postgres |
| Projection | A copy of control-plane data (a key, a rule snapshot) placed in Redis for the hot path |
| Penalty ladder | Escalation from deny to challenge to ban, with longer bans for repeat offences |
| Fail-open, fail-closed | What the caller does when Gatekeeper cannot answer: allow the request, or refuse it |
| Lease | A token for one unit of concurrent work, released when the work ends |
| Pepper | A server-side secret mixed into key hashes so a database leak cannot reveal usable keys |
| Hash tag | The `{...}` part of a Redis key that decides which Cluster slot it lives on |
| Rollup | Per-minute counts and latency histograms built from decision events |
| Outbox | A table of changes waiting to be published, so a Redis outage delays but never loses a change |
| Row-level security | A Postgres feature that filters every query to the current tenant's rows |
| Cold start | The delay when a free-tier server wakes after being idle |
