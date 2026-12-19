# Talking points

Notes for explaining Gatekeeper to an engineer, including the weak spots. Every number has a source in the repository, named next to it, so none of it is from memory. If a number here disagrees with the source, the source wins.

## The thirty-second version

Gatekeeper is a service that tells an application whether a request should go through. It limits by client, account, key or plan, keeps monthly quotas, and slows repeat offenders with a ladder of challenge then temporary ban. One check is one Redis round trip. Teams change rules from a dashboard and the change reaches enforcement in about 30 ms, with no redeploy. It is multi-tenant, so one customer's data and rules are isolated from another's.

## Numbers I can defend

| Claim | Source and how to reproduce |
| --- | --- |
| A check takes about 0.08 ms at the median and under 0.3 ms at p99, over 50,000 checks per second | [PERFORMANCE.md](PERFORMANCE.md), `node bench/core-bench.mjs`. Redis on the same 2 vCPU machine as the load generator, Redis Lua only, not a real request |
| About 250 ms on the live demo | [PERFORMANCE.md](PERFORMANCE.md), `node bench/http-load.mjs`. Mostly network distance and Render's free tier |
| A rule edit reaches enforcement in about 30 ms (27 to 38 ms); with pub/sub dropped, a 2 second poll recovers it | `tests/integration/src/exit-check.test.ts` |
| A revoked key is rejected within 5 seconds, despite a 30 second cache | the same file, and `apps/api/src/auth.test.ts` |
| A guest session lasts one hour and is limited to 3 projects, 10 rules, 5 test keys and 50 list entries | `packages/control-plane/src/guest-policy.ts`; checked against the docs by `scripts/check-docs-facts.mjs` |
| 22 architecture decision records | `ls docs/adr`; checked by `scripts/check-docs-facts.mjs` |
| 8 database migrations | `ls packages/db/migrations` |
| Guessing one dashboard account is capped at about 1800 attempts an hour, from any number of addresses | 3600 seconds divided by the 2 second delay; the delay, cap and queue are in `apps/dashboard/src/app.ts` and tested in "guessing one account from many addresses" |

Two numbers I would not quote: how many tests there are (it changes; `pnpm test` prints the current totals), and anything about production load, because the project has no real users.

## Decisions and their honest trade-offs

**Redis Lua, one script, Redis as the clock (ADR-002).** Atomic decisions and no clock skew between servers. The cost: every check needs Redis, so Redis is a dependency of the hot path. I handled that on the client side (hard timeout, circuit breaker, in-process fallback limiter, fail open or closed per route) rather than pretending Redis never fails.

**Two implementations of every algorithm.** Lua in production and TypeScript as a reference; property tests compare them. The cost is writing everything twice; the property tests exist to keep the two in agreement.

**Fail open or fail closed is the caller's choice.** Open keeps the site up during an outage but lets abuse through; closed protects login but can lock people out. There is no right default, so the SDK makes the choice explicit. I would pick closed for login and open for read-only pages.

**Row-level security as a second layer (ADR-013).** Every query is already scoped by organisation in code; RLS catches the day someone forgets. The cost is a transaction helper on every query and a restricted database role to maintain.

**My own sign-in instead of a library (ADR-018, replacing the plan in ADR-012).** I needed sign-in that could be tested with no outside service, and the control plane only needs a stable user id. The cost is that I now own password storage, sessions, email links and abuse controls, which is exactly the part where libraries are safer by default. This is the decision I would revisit first, and the reason the identity sits behind an `AuthStore` interface.

**scrypt with N=65536, not the larger cost I could have picked (ADR-018).** OWASP's password guidance lists Argon2id first and scrypt as an alternative; I chose scrypt because it ships with Node, so no native dependency. A cost of 131072 needs 128 MiB per hash, Node runs four hashes at once, and the free Render plan has 512 MiB, so I chose 65536 (64 MiB per hash). On the one development machine I timed it, 65536 took roughly 240 ms and 131072 roughly 370 ms; those are rough and machine-specific. The cost is stored with each hash, and hashes made with an older cost are replaced at the next sign-in, so raising it later needs no migration. The honest answer: this is a limit set by the hosting plan, not by security.

**Optional TOTP, written with `node:crypto` (ADR-021).** I wanted a second factor without a new dependency, so the code is HMAC-SHA1 per RFC 6238 and is tested against the RFC's own vectors. Choices and costs: the secret is encrypted with AES-256-GCM using a key from the environment, so a database leak alone does not give out second factors, but the key is one more secret to back up (lose it and authenticator codes cannot be read; recovery codes, stored as hashes, still work). Used codes are remembered per user with a compare-and-swap so a code works once, even under parallel requests. The password step returns a one-time challenge instead of a session, and the failed-code counter is separate from the password counter, because a correct password resets the latter and an attacker who has the password could otherwise wipe their own failures. It is optional, so accounts that do not turn it on are no safer than before; forcing it, a QR code and WebAuthn are not built.

**One front door, two servers behind it.** The project site is static files on GitHub Pages, and it is the only link I share. It cannot host a login, because Pages cannot run server code, so accounts live on the dashboard's own address and the site just links to it and warms it up. The cost: three origins, free servers that sleep (the site shows this as a status chip instead of hiding it), and a dashboard cookie that never reaches the site. The benefit is that the part a recruiter opens first never goes down.

**Guest organizations instead of "sign up to look around" (ADR-022).** "Try the live dashboard" creates a throwaway account with no password and no mailbox, one organization and sample rules, for one hour. The risks are abuse and clutter, so the limits are fixed (projects, rules, keys, list entries, rule windows), no live keys, no invites, no email, three starts an hour per address, a cap on guests at once, one shared traffic ceiling on the API, and a job every minute that deletes expired guests with their keys and Redis data. The honest costs: the start throttle and queue are per process, one guest can use up the shared ceiling, and a guest key can outlive the hour by the clean-up interval plus the key cache. I chose these over asking visitors for an email address, which most would not give.

**Slow the guesser, never lock the account.** A lockout lets a stranger lock the owner out of their own account. So failures are counted per account and address, and an account under attack from many addresses gets a delay and a one-at-a-time queue instead. The cost: during an attack the owner can wait a few seconds, or get `429` and try again. I accepted that over giving attackers a denial-of-service switch.

**In-memory throttles.** Sign-in, mailbox and failed-key limits are counted in each process. They are simple, fast and need no extra service, but they multiply across instances and reset on restart. That is fine for one instance and wrong for several. Moving them to Redis is the known next step, and the threat model says so.

**Same answer for known and unknown addresses.** Login, forgot-password and sign-up do not reveal whether an address has an account. The cost is a worse sign-up experience (you are told to check your email either way). I did not claim timing is perfectly equal: sign-up does one hash and one insert for both cases, but the two database paths could differ slightly and I have not measured it.

**Supply chain.** Workflow actions are pinned to commits, publishing needs a reviewer-approved environment and a commit on `main`, and the exact tarballs that were checked are the ones published. The cost is Dependabot noise and slower releases. Two things I have not proven: a release without a stored npm token (the first release used a token), and real email to people other than me (it needs a verified domain; the runbook prepares that).

## Weak spots to name before I am asked

- **Two-step sign-in is optional.** It is built and tested, but not forced, so an account that never turns it on is protected by its password alone. It has not been tried with a real authenticator app (the key is generated by the Render Blueprint).
- **The free-plan setup uses one database login.** The server switches to restricted roles per job, but under a full SQL injection that login could switch back. The runbook says how to use a separate login for real data.
- **Free servers sleep.** The first visit after a quiet spell takes about a minute, and only the API is kept awake. The site says so, but it is still a rough first impression.
- **No real traffic.** The benchmarks are honest but synthetic. I do not know how it behaves with real, hostile traffic.
- **One audit exception is ignored on purpose** (a zod advisory that needs a zod 4 migration), with the reason written in the threat model.
- **I could not run every check on every machine.** Redis and Postgres tests need a database; they run in CI, and are skipped locally without one.

## Questions to expect

- *Why not use a library for rate limiting?* Many libraries count inside one process or one framework. This is a shared service with rules changed live, per-tenant isolation, quotas and an audit trail. For one app on one server, a library is the better choice.
- *What happens when Redis is down?* The SDK times out, trips its circuit breaker, and either fails open or uses an in-process fallback limiter, per route. Bans live in Redis, so a Redis that loses its data forgets them (REDIS-OPERATIONS.md).
- *How do you stop credential stuffing?* Limit by account, not only by address, and use the ladder on that account. A per-address limit alone does not. The Attack lab on the site shows the difference, and the threat model says which part depends on the app sending an honest subject.
- *What would you do next?* Move the throttles to Redis (the second-step challenges and the guest start limit are in memory too), consider forcing MFA for organization owners, and move to my own domain so sign-up email works for everyone.
- *What went wrong?* [INCIDENTS.md](INCIDENTS.md) has the real ones: a start-up crash caused by a setting that was right for the hot path, a 401 found through a metric label, and a cache branch that returned nothing. The lesson in each is written down.

## Ten-minute demo order

1. The live site and the Attack lab: switch what the limit counts from address to account and watch credential stuffing go from passing to blocked.
2. The live demo on the site: send requests until one is blocked, and show the `Retry-After` and `RateLimit-*` information in the answer.
3. Open a rule in the simulator, replay a sample log, and show which clients a change would newly block.
4. Show `docs/adr` and one threat-model row, including its "honest limit" column.
5. Run `node scripts/check-packs.mjs --self-test` and `pnpm --filter @gatekeeper/dashboard test`, to show tests that fail when a protection is removed.
