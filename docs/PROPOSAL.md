# Gatekeeper: Architecture Proposal (for approval before any code)

Status: **Approved** with the amendments listed at the end of this file.
Contents: decisions and trade-offs, diagrams, data model, API contract, roadmap, risks, open questions.

---

## 0. Ambiguities and scope flags (read first)

Your brief is large. I'd rather split it now than discover it in Phase 4.

| # | Issue | My proposal |
|---|-------|-------------|
| 1 | "Control plane" is not defined as a separate service. | Keep it **inside `apps/dashboard`** (Next.js route handlers + server actions over a shared `packages/db`). One fewer deployable. The data plane never calls it. ADR-003 records the alternative. |
| 2 | Phase 3 (dashboard + auth + rules + rule builder + simulator + API keys + audit log) is two phases of work. | Split into **3a** (auth, orgs, projects, API keys, audit log) and **3b** (rules CRUD, rule builder, simulator, versioned propagation, onboarding wizard). |
| 3 | Phase 6 bundles load tests, hardening, and deployment. | Split into **6a** (k6, chaos, benchmark report) and **6b** (deploy, CI/CD, public demo). |
| 4 | "Real measured numbers" in the case study and postmortem. | They will be real, but from **synthetic attack traffic we generate** against the demo app. The case study will say so plainly. Credibility beats polish. |
| 5 | Turnstile needs Cloudflare keys. | Use Cloudflare's published test keys in dev/CI; real keys only in the deployed demo. Verification sits behind an interface so it is mockable. |
| 6 | Benchmark vs `@upstash/ratelimit`, `express-rate-limit`, `rate-limiter-flexible`. | Fair comparison needs the same Redis, same host, same algorithm class. The report will list the methodology and caveats (e.g. ours makes a network hop to the API; theirs talk to Redis directly). That hop is the honest cost of centralised policy. |
| 7 | Redis Cluster. | **Out of scope for v1**, but keys are designed with hash tags so we can move to Cluster without a rewrite. |
| 8 | ClickHouse. | **Not used in v1** (ADR-004), with an explicit threshold for when to revisit. |

---

## 1. Principles that drive the design

1. **The hot path touches only Redis and process memory.** Postgres is never on `/v1/check`. A Postgres outage must not affect decisions.
2. **One Redis round trip per check.** One Lua script evaluates ban state, the rate limit, the quota, and violation escalation atomically.
3. **The API is stateless.** All state is in Redis or Postgres. Any instance can serve any request.
4. **Redis is the clock.** Lua uses `redis.call('TIME')`, so API-node clock skew cannot cause over-admission.
5. **Every algorithm has two implementations of one interface:** Lua (production) and pure TypeScript (local fallback, and a reference oracle for property tests that compare the two).
6. **Fail behaviour is a first-class, per-project setting** (fail-open or fail-closed), documented and tested. It is not an accident of exception handling.

---

## 2. System architecture

```mermaid
flowchart LR
  subgraph Customer["Customer system"]
    App["Customer app<br/>(Next.js / Express / webhook)"]
    SDK["@gatekeeper/sdk<br/>timeout + local fallback<br/>rule snapshot cache"]
    App --> SDK
  end

  subgraph DataPlane["Data plane (stateless, N replicas)"]
    API["apps/api (Fastify)<br/>POST /v1/check<br/>in-memory: key cache, rule cache"]
  end

  subgraph State["State"]
    Redis[("Redis<br/>counters, bans, challenge state<br/>rule snapshots, Streams, pub/sub")]
    PG[("PostgreSQL<br/>tenants, projects, keys, rules<br/>audit log, partitioned rollups")]
  end

  subgraph ControlPlane["Control plane"]
    Dash["apps/dashboard (Next.js)<br/>auth, rules, analytics, SSE"]
  end

  Worker["apps/worker (BullMQ)<br/>rollups, alerts, webhooks, retention"]
  Turnstile["Cloudflare Turnstile"]
  Sinks["Email / Slack / Webhooks"]
  Obs["OTel Collector, Prometheus, Grafana"]

  SDK -- "POST /v1/check (timeout ~50ms)" --> API
  SDK -. "GET /v1/config (ETag)" .-> API
  API -- "EVALSHA (1 round trip)" --> Redis
  API -- "XADD decision events (async, bounded)" --> Redis
  API -- "verify challenge" --> Turnstile

  Dash -- "CRUD (Drizzle)" --> PG
  Dash -- "publish rule snapshot vN + PUBLISH invalidate" --> Redis
  Redis -- "invalidate channel" --> API
  Dash -- "SSE live tail" --> Redis

  Worker -- "XREADGROUP events" --> Redis
  Worker -- "upsert rollups, read rules" --> PG
  Worker --> Sinks

  API -. "metrics, traces, logs" .-> Obs
  Worker -. "metrics, traces, logs" .-> Obs
  Dash -. "metrics, traces, logs" .-> Obs
```

### Request flow for `POST /v1/check`

1. SDK extracts client IP (trusted-proxy depth), builds the subject (IP, API key, user ID, or composite), and calls the API with a hard timeout.
2. API authenticates the project key. The key is hashed and looked up in an in-process LRU (TTL ~30s). It falls back to Redis, which holds a key-hash projection and never touches Postgres.
3. API resolves the matching rule by route, plan, and method from the in-memory rule snapshot (versioned).
4. API runs one `EVALSHA`. The script returns `{decision, remaining, resetMs, retryAfterMs, violations, banUntil}`.
5. If the decision is `deny` and the penalty ladder says so, it escalates to `challenge` or a temporary ban inside the same script.
6. API responds, then fire-and-forget `XADD`s an event to a capped Redis Stream. If Redis Streams back up, events are dropped and counted (decisions never wait on analytics).
7. SDK maps the decision to HTTP 429 plus `Retry-After` and `RateLimit-*` headers, or runs the challenge flow.

### Degradation matrix (documented and tested in Phase 6)

| Failure | Behaviour |
|---|---|
| Redis down | API returns 503 with a typed `store_unavailable` code. SDK applies the project's fail mode. Fail-open lets traffic through but the SDK's **local in-memory limiter still applies** as a coarse safety net. Fail-closed denies. |
| Postgres down | Data plane unaffected. Dashboard shows degraded. Worker retries with backoff. Rule changes are blocked. |
| SDK ↔ API partition | SDK timeout fires, then the fail mode applies. A circuit breaker avoids paying the timeout on every request. |
| Worker down | Events accumulate in the capped Stream. Analytics lag and alerts delay, but enforcement is unaffected. |

---

## 3. Key decisions (each becomes an ADR in `docs/adr/`)

| ADR | Decision | Why | Rejected / revisit trigger |
|---|---|---|---|
| 001 | **Fastify** for `apps/api` | Mature, schema-first validation, first-class pino logging, solid OpenTelemetry instrumentation, predictable p99 on long-lived Node. | Hono is leaner and edge-portable, but the data plane is a long-lived Node service and I want the plugin/observability ecosystem. Revisit if we need edge deployment. |
| 002 | **Lua scripts in Redis**, `EVALSHA`, hash-tagged keys `gk:{project:subject}:…` | Atomicity without distributed locks. A single round trip. Cluster-ready. | Redis Functions (newer, less portable across managed Redis). Revisit on Redis 8-only deployments. |
| 003 | Control plane lives in the Next.js app, shared `packages/db` | Smaller surface area and faster to ship. | A separate Fastify control API. Revisit if third parties need a management API (then add it from the OpenAPI spec). |
| 004 | **Postgres native partitioned rollups**, no ClickHouse in v1 | Self-hostable with fewer moving parts. Rollups are small: 1-minute buckets × (project, route, decision, plan), keyed and pre-aggregated by the worker. Dashboards query rollups, not raw events. | ClickHouse. Revisit at roughly >5k decisions/s sustained with a need for raw-event querying (top-N keys over arbitrary windows). Raw events are *not* stored long-term. |
| 005 | **Drizzle** over Prisma | SQL-close, light runtime, easy partition DDL and `ON CONFLICT` upserts for rollups. | Prisma: better DX for relations, but weaker for partitioning and upsert-heavy workloads. |
| 006 | **Better Auth** (email + OAuth, organization plugin) | Orgs and roles are built in and it lives in our own DB. | Auth.js (no org model). Hosted auth (breaks self-hosting). |
| 007 | **Events via Redis Streams** (not direct DB writes) | Decouples hot path from analytics. Consumer groups give at-least-once delivery. Rollup upserts are idempotent per (bucket, dimension). | Kafka (overkill for self-hosting). |
| 008 | **Rule propagation**: Postgres is the source of truth, a versioned snapshot is written to Redis, and `PUBLISH` triggers invalidation. API nodes also poll the version key (every ~5s) as a safety net for missed pub/sub messages. | Pub/sub alone is lossy. A version poll bounds staleness. SDK caches via `ETag` and polls on a jittered interval. | Long-poll or SSE to SDKs. Revisit if propagation SLO of ≤5s is not enough. |
| 009 | **API keys**: `gk_<env>_<prefix>_<secret>`, stored as HMAC-SHA256(secret, server pepper), shown once, scoped, with rotation (two active keys during overlap). | High-entropy secrets do not need slow hashes, and slow hashes would blow the latency budget. The prefix allows lookup and display without exposing the secret. | argon2/bcrypt on the hot path. |
| 010 | **Challenge tokens**: HMAC-signed (or Ed25519) compact token with `sub`, `exp` (≤10 min), `mult`, project-bound. Verified statelessly in the API. | No store lookup. A short TTL limits replay. | Server-side session tokens. |
| 011 | **Dogfooding**: the control-plane API is rate limited by Gatekeeper itself, with a local fallback. | Strong FDE story, and it keeps us honest. | A separate limiter. |

### Algorithm interface (`packages/core`)

```ts
interface Limiter {
  readonly kind: "fixed_window" | "sliding_window_counter" | "token_bucket" | "concurrency";
  check(input: CheckInput): Promise<LimiterResult>;   // consumes `cost`
  release?(input: ReleaseInput): Promise<void>;       // concurrency only
}
```

- `packages/core` exports the TypeScript reference implementation, the Lua source, and shared Zod types.
- Property tests run the same random operation sequences against both implementations. Concurrency tests run against real Redis (Testcontainers) with N parallel clients, asserting admissions never exceed capacity.
- The concurrency limiter uses a lease with TTL (heartbeat-free) so a crashed client cannot leak slots forever.

### Penalty and challenge ladder (inside the Lua script)

```
violations in window W:  1–(N-1) → deny only
                         N        → challenge (Turnstile)
                         N+M      → temp ban 1m → 10m → 1h → 24h (escalating, capped, decays after quiet period)
valid challenge token    → limits × multiplier until token expiry
```

Ladder parameters are per-rule config, validated by Zod.

---

## 4. Data model

### 4.1 PostgreSQL (Drizzle)

```mermaid
erDiagram
  ORGANIZATION ||--o{ MEMBERSHIP : has
  USER ||--o{ MEMBERSHIP : joins
  ORGANIZATION ||--o{ PROJECT : owns
  PROJECT ||--o{ API_KEY : issues
  PROJECT ||--o{ RULE : defines
  PROJECT ||--o{ PLAN : defines
  PROJECT ||--o{ LIST_ENTRY : "allow/deny"
  PROJECT ||--o{ ALERT_RULE : configures
  PROJECT ||--o{ WEBHOOK_ENDPOINT : notifies
  PROJECT ||--o{ ROLLUP_1M : aggregates
  PROJECT ||--o{ AUDIT_LOG : records
  RULE ||--o{ RULE_VERSION : versions

  ORGANIZATION { uuid id PK  text name  text slug }
  USER { uuid id PK  text email  text name }
  MEMBERSHIP { uuid org_id FK  uuid user_id FK  enum role "owner|admin|viewer" }
  PROJECT { uuid id PK  uuid org_id FK  text name  enum fail_mode "open|closed"  int trusted_proxy_depth  bigint config_version }
  API_KEY { uuid id PK  uuid project_id FK  text prefix  bytea secret_hash  text[] scopes  timestamptz revoked_at  timestamptz expires_at  timestamptz last_used_at }
  PLAN { uuid id PK  uuid project_id FK  text name  bigint monthly_quota }
  RULE { uuid id PK  uuid project_id FK  text name  int current_version  boolean enabled }
  RULE_VERSION { uuid rule_id FK  int version  jsonb spec  uuid created_by  timestamptz created_at }
  LIST_ENTRY { uuid id PK  uuid project_id FK  enum kind "allow|deny"  enum subject_type  text value  timestamptz expires_at }
  ALERT_RULE { uuid id PK  uuid project_id FK  jsonb condition  jsonb channels  enum state }
  WEBHOOK_ENDPOINT { uuid id PK  uuid project_id FK  text url  bytea signing_secret }
  ROLLUP_1M { timestamptz bucket PK  uuid project_id PK  text route PK  text rule_id PK  text decision PK  bigint count  jsonb latency_hist }
  AUDIT_LOG { uuid id PK  uuid org_id FK  uuid actor_id  text action  text target_type  uuid target_id  jsonb diff  inet ip  timestamptz at }
```

Notes:
- `rollup_1m` is **range-partitioned by day** (retention = drop partition, instant and cheap). Hourly/daily rollups are produced from it.
- `rule_version.spec` is the immutable, Zod-validated rule document. The rule-spec fields are: algorithm, limit, window, burst, key strategy, route matcher, plan overrides, penalty ladder, challenge config, monthly quota, mode `enforce|dry_run`.
- Updates are idempotent via an `Idempotency-Key` header (stored with response hash) and use optimistic concurrency (`If-Match: <version>`).
- `audit_log` is append-only (no UPDATE/DELETE grants for the app role).
- Rows are scoped by `org_id`. Tenant isolation is enforced in the data layer (every query goes through an org-scoped repository) and verified by a dedicated test that attempts cross-tenant access on every route.

### 4.2 Redis key layout

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `gk:{p:s}:rl:<ruleId>:<window>` | hash or string | window | counter / bucket state |
| `gk:{p:s}:viol` | string | decay | violation count |
| `gk:{p:s}:ban` | string | ban length | temp ban |
| `gk:{p:s}:quota:<YYYYMM>` | string | period end + grace | monthly usage |
| `gk:{p:s}:conc:<ruleId>` | zset | lease TTL | concurrency leases |
| `gk:cfg:<projectId>` | string (JSON) | none | versioned rule snapshot |
| `gk:cfgver:<projectId>` | string | none | version for cheap polling |
| `gk:keys:<hash>` | string | none | API key projection (project, scopes, status). Written on create, **overwritten/deleted on revoke or rotate** |
| `gk:events` | stream (MAXLEN ~) | capped | decision events |

`{p:s}` is the hash tag (`projectId:subjectHash`), which keeps all keys for one subject in one slot.

---

## 5. API contract (OpenAPI 3.1, data plane)

The full spec will live at `apps/api/openapi.yaml` and be **generated from the Zod schemas** in `packages/core` so code and docs cannot drift. This is the v1 shape I'm proposing:

```yaml
openapi: 3.1.0
info: { title: Gatekeeper Data Plane API, version: 1.0.0 }
servers: [{ url: https://api.gatekeeper.example }]
security: [{ bearerKey: [] }]

paths:
  /v1/check:
    post:
      operationId: check
      summary: Evaluate a request against the project's rules
      parameters:
        - { name: Idempotency-Key, in: header, required: false, schema: { type: string } }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/CheckRequest' }
      responses:
        '200':
          description: Decision made (allow, deny, or challenge)
          headers:
            RateLimit-Limit:     { schema: { type: integer } }
            RateLimit-Remaining: { schema: { type: integer } }
            RateLimit-Reset:     { schema: { type: integer }, description: seconds until reset }
          content:
            application/json:
              schema: { $ref: '#/components/schemas/CheckResponse' }
        '400': { $ref: '#/components/responses/Problem' }
        '401': { $ref: '#/components/responses/Problem' }
        '429': { description: Control-plane or per-key abuse of this API itself, $ref: '#/components/responses/Problem' }
        '503': { description: store_unavailable; SDK applies fail mode, $ref: '#/components/responses/Problem' }

  /v1/check/release:
    post:
      operationId: release
      summary: Release a concurrency lease
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/ReleaseRequest' }
      responses:
        '204': { description: Released }

  /v1/challenge/verify:
    post:
      operationId: verifyChallenge
      summary: Verify a Turnstile response and mint a challenge token
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [subject, turnstileToken]
              properties:
                subject:        { $ref: '#/components/schemas/Subject' }
                turnstileToken: { type: string }
      responses:
        '200':
          description: Token issued
          content:
            application/json:
              schema:
                type: object
                required: [token, expiresAt]
                properties:
                  token:     { type: string }
                  expiresAt: { type: string, format: date-time }
        '422': { $ref: '#/components/responses/Problem' }

  /v1/config:
    get:
      operationId: getConfig
      summary: Rule snapshot for SDK-side fallback and caching
      parameters:
        - { name: If-None-Match, in: header, schema: { type: string } }
      responses:
        '200':
          description: Snapshot
          headers: { ETag: { schema: { type: string } } }
          content:
            application/json:
              schema: { $ref: '#/components/schemas/ConfigSnapshot' }
        '304': { description: Not modified }

  /v1/connection-test:
    post:
      operationId: connectionTest
      summary: Used by the onboarding wizard and `gatekeeper doctor`
      responses:
        '200':
          content:
            application/json:
              schema:
                type: object
                properties:
                  projectId:     { type: string }
                  keyScopes:     { type: array, items: { type: string } }
                  configVersion: { type: integer }
                  redis:         { type: string, enum: [ok, degraded, down] }
                  serverTime:    { type: string, format: date-time }

  /healthz: { get: { security: [], responses: { '200': { description: Process alive } } } }
  /readyz:  { get: { security: [], responses: { '200': { description: Redis reachable and config loaded }, '503': { description: Not ready } } } }
  /metrics: { get: { security: [], responses: { '200': { description: Prometheus text format } } } }

components:
  securitySchemes:
    bearerKey: { type: http, scheme: bearer, description: "gk_<env>_<prefix>_<secret>" }

  schemas:
    Subject:
      type: object
      required: [type, value]
      properties:
        type:  { type: string, enum: [ip, api_key, user, composite] }
        value: { type: string, maxLength: 256 }
        parts:
          type: object
          additionalProperties: { type: string }
          description: Used when type=composite (e.g. { ip, user })

    CheckRequest:
      type: object
      required: [subject, route, method]
      properties:
        subject:   { $ref: '#/components/schemas/Subject' }
        route:     { type: string, description: Route template, e.g. /api/ai/chat }
        method:    { type: string }
        plan:      { type: string, description: Optional plan name to select quota }
        cost:      { type: integer, minimum: 1, default: 1 }
        ruleId:    { type: string, description: Optional explicit rule override }
        challengeToken: { type: string }
        dryRun:    { type: boolean, default: false }

    CheckResponse:
      type: object
      required: [decision, ruleId, ruleVersion, limit, remaining, resetMs]
      properties:
        decision:   { type: string, enum: [allow, deny, challenge] }
        reason:     { type: string, enum: [ok, rate_limited, quota_exceeded, banned, denylisted, challenge_required] }
        ruleId:     { type: string }
        ruleVersion: { type: integer }
        limit:      { type: integer }
        remaining:  { type: integer }
        resetMs:    { type: integer }
        retryAfterMs: { type: integer }
        banUntil:   { type: string, format: date-time }
        lease:      { type: string, description: Concurrency lease id (release when done) }
        quota:
          type: object
          properties: { used: { type: integer }, limit: { type: integer }, resetsAt: { type: string, format: date-time } }

    ReleaseRequest:
      type: object
      required: [lease]
      properties: { lease: { type: string } }

    ConfigSnapshot:
      type: object
      required: [version, projectId, failMode, trustedProxyDepth, rules]
      properties:
        version: { type: integer }
        projectId: { type: string }
        failMode: { type: string, enum: [open, closed] }
        trustedProxyDepth: { type: integer }
        rules: { type: array, items: { type: object } }

  responses:
    Problem:
      description: RFC 9457 problem details
      content:
        application/problem+json:
          schema:
            type: object
            required: [type, title, status]
            properties:
              type:   { type: string }
              title:  { type: string }
              status: { type: integer }
              detail: { type: string }
              code:   { type: string, description: Stable machine-readable error code }
```

The control-plane API (rules CRUD, keys, alerts) is Next.js route handlers whose request/response schemas share the same Zod contracts. It's documented in `docs/` rather than in a public OpenAPI file in v1 (see ADR-003).

---

## 6. Repository layout

```
gatekeeper/
├─ apps/
│  ├─ api/            Fastify data plane
│  ├─ dashboard/      Next.js control plane
│  └─ worker/         BullMQ jobs
├─ packages/
│  ├─ core/           algorithms (TS + Lua), Zod schemas, types
│  ├─ db/             Drizzle schema, migrations, org-scoped repositories   [added]
│  ├─ sdk-js/         client SDK (Node, Next.js, Express)
│  ├─ cli/            gatekeeper init | doctor | simulate
│  └─ config/         shared tsconfig / eslint / vitest presets             [added]
├─ examples/          nextjs-saas, express-api, webhook-receiver
├─ infra/             docker-compose, Dockerfiles, Fly.io/Terraform, Grafana provisioning
├─ bench/             k6 scripts, comparison harness, committed results
├─ docs/              adr/, integration-guides/, runbooks/, solution-architecture.md, case-study.md, postmortem-example.md
└─ .github/workflows/
```

`packages/db` and `packages/config` are additions to your list. Without `db`, the dashboard and worker would duplicate schema code.

---

## 7. Phased roadmap

Every phase ends with: green CI, a demo you can run in under 5 minutes, exact verify commands, and interview talking points.

| Phase | Scope | Exit criteria (demoable) |
|---|---|---|
| **0. Scaffold** | pnpm + Turborepo, strict TS config, ESLint/Prettier, Vitest, commitlint, CI (lint/typecheck/test/build), Docker Compose (Redis + Postgres), ADRs 001–011 committed | `pnpm i && pnpm verify` is green on a clean clone |
| **1. Core + API + Redis** | Four algorithms (TS + Lua), property and concurrency tests (Testcontainers), `/v1/check`, API-key auth (seeded), static rule file, penalty ladder, quota, allow/denylist, `/healthz` `/readyz` `/metrics`, structured logs | `curl` loop shows allow→deny→ban; concurrency test proves zero over-admission; p99 smoke test |
| **2. SDK + example app** | `sdk-js` (Node, Express, Next.js middleware/route wrapper/Server Actions), IP extraction with proxy depth, timeout, circuit breaker, fail-open/closed, local fallback, 429 + headers. `examples/nextjs-saas` login + AI endpoint | Brute-force the login and AI endpoint, see real 429s; kill the API and see fallback |
| **3a. Control plane foundations** | Better Auth (email + OAuth), orgs, roles, projects, API keys (hash, show-once, rotate, scopes), audit log, rate-limited control-plane API | Sign up → create project → create key → data plane accepts it. Cross-tenant isolation tests |
| **3b. Rules** | Rule builder UI with Zod validation, "test this rule" simulator, versioned and idempotent updates, propagation (snapshot + pub/sub + poll), onboarding wizard with connection test, Turnstile challenge flow | Edit a rule in the UI and watch enforcement change in <5s without redeploy |
| **4. Analytics + worker + alerts** | Event stream, rollups (partitioned), SSE live view, charts, top offenders, latency, plan-vs-quota, alert rules → email/Slack/webhook (signed), retention job | Run an attack script and watch the dashboard and an alert fire |
| **5. CLI + docs + FDE materials** | `init`, `doctor`, `simulate`; integration guides, runbooks, solution architecture, other two examples, demo script, non-technical README | A "support engineer" test: break a config on purpose and fix it using only `doctor` |
| **6a. Proof** | k6 load tests, correctness under concurrency, Redis-kill chaos, benchmark vs competitors, the staged incident and postmortem, case study numbers | Committed scripts and results; report published |
| **6b. Ship** | Fly.io deployment (Terraform optional), GitHub Actions publish-on-tag and deploy-on-main, Playwright E2E, "attack me" page, read-only demo dashboard, Grafana provisioning, security pass | Public URL works; npm package published |

Rough relative sizing (not calendar promises): P0 S, P1 L, P2 M, P3a M, P3b L, P4 L, P5 L, P6a M, P6b M.

---

## 8. Top risks

1. **Lua + Redis semantics bugs** (off-by-one at window boundaries, token-bucket float drift). Mitigation: TS reference oracle + property tests from day one.
2. **Over-building the dashboard** and starving the proof work. Mitigation: phases 3a/3b are cut so each is shippable alone. Phase 6a is non-negotiable because it is the evidence for the portfolio claim.
3. **Benchmark credibility.** Mitigation: publish methodology, hardware, versions, and raw results, and state where competitors win.
4. **Free-tier hosting limits** for the public demo. Mitigation: demo traffic caps, dogfooded rate limits on the "attack me" page.

---

## 9. Decisions I need from you

1. **Fastify vs Hono**: I recommend Fastify (ADR-001). OK?
2. **Drizzle + Better Auth**: OK, or do you have a strong preference for Prisma / Auth.js?
3. **Control plane inside Next.js** (no separate API service): OK?
4. **Hosting target for the live demo**: Fly.io (API + worker + Redis/Postgres) with the dashboard on Vercel, or everything on Fly.io? I lean Fly.io for the data plane and Vercel for the dashboard.
5. **Phase split** (3a/3b and 6a/6b) and the **Phase 0 scaffold**: OK to proceed this way?
6. **Package manager and runtime versions**: pnpm 9+, Node 22 LTS, Redis 7, Postgres 16. OK?

Reply "approved" (optionally with changes) and I'll start Phase 0 and Phase 1.

---

## 10. What you should be able to explain about this design

- Why the hot path avoids Postgres, and what happens when Postgres goes down.
- Why one Lua script per check gives atomicity and one round trip, and why Redis `TIME` (not the app clock) is the source of time.
- Sliding window counter vs token bucket vs fixed window: accuracy, memory, burst behaviour, and when each is right.
- How rule changes propagate without redeploy and how staleness is bounded (pub/sub is lossy, so there is a version poll).
- Fail-open vs fail-closed as a business decision, not a technical default.
- Why Postgres rollups instead of ClickHouse, and the numeric trigger for switching.
- Why API keys use HMAC-SHA256 rather than bcrypt (high-entropy secrets, latency budget).

---

## 11. Amendments (approved 2026-12-02)

1. `rollup_1m.latency_hist` is `jsonb` (array of bucket counts with fixed, documented bucket bounds), not `bigint`.
2. **Key revocation must reach the data plane.** Revoking or rotating a key in the control plane updates or deletes its Redis projection `gk:keys:<hash>` in the same operation as the Postgres write (outbox-backed so a Redis failure is retried, not lost). The API's in-process key cache has a short TTL (default 30s) and is also invalidated via pub/sub. Required test: a revoked key is rejected within the cache TTL.
3. **Hosting cost:** hosting target is decided at Phase 6b. Check current Fly.io pricing then; Render or Railway are fallbacks.
4. **Safe stopping point:** the end of Phase 2 is a shippable, interview-ready project. Phases 3+ are additive.
5. Versions: pnpm 9, Node 22, Redis 7, Postgres 16.
