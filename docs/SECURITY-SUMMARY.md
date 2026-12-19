# Security summary

One page for a reader who wants to know where the project stands: what is protected and how that is checked, what is knowingly accepted, and what is not built. The detail is in [THREAT-MODEL.md](THREAT-MODEL.md) and the [decision records](adr). To report a problem, see [../SECURITY.md](../SECURITY.md).

Nothing here is a claim of "secure". Each line names the test or check that backs it, so you can run it and see.

## What is protected

### Rate limiting service (API and SDK)

| Protection | How it is checked |
| --- | --- |
| API keys are stored only as a keyed hash, shown once, and revoked within seconds (ADR-009) | `apps/api` tests; the revocation timing is measured in `tests/integration/src/exit-check.test.ts` |
| Challenge tokens are signed, short-lived and bound to project, subject and rule (ADR-010) | `apps/api/src/challenge.test.ts` |
| Tenants cannot read each other's data: Postgres row-level security behind org-scoped repositories (ADR-013) | `packages/db` tests on a real Postgres; `packages/control-plane/src/cross-tenant.test.ts` (mutation-tested) |
| Repeated wrong API keys are throttled before any hashing or Redis lookup | "failed-authentication throttle" in `apps/api/src/server.test.ts` |
| `/metrics` and the `/readyz` detail need a token; in production a missing token fails closed | `apps/api/src/ops-access.test.ts` and "fail closed in production" in `apps/api/src/server.test.ts` |
| The client address is read from the right of `X-Forwarded-For` by trusted-proxy depth; IPv6 is counted by /64 | `packages/sdk-js` tests; "groups IPv6 clients by /64" in the dashboard tests |
| Alert webhooks only go to public HTTPS addresses | `apps/worker/src/ssrf.test.ts` |
| Request bodies are size-limited (16 KB) and fields are validated with Zod | Validation is covered by the route tests; **the 16 KB limit itself has no test** |

### Dashboard accounts (ADR-018, ADR-019, ADR-020)

| Protection | How it is checked |
| --- | --- |
| Password hashes sit behind their own database role; a tenant transaction gets "permission denied" on accounts, sessions and emailed links | "tenant transactions cannot read or change accounts, sessions or emailed links" in `apps/dashboard/src/postgres.test.ts` (needs `DATABASE_URL`; CI provides a Postgres) |
| Passwords: scrypt with a stored cost, older hashes upgraded at the next sign-in, common passwords and the account's own email refused | `apps/dashboard/src/passwords.test.ts` |
| Failed logins are counted per account and address, so a stranger cannot lock the owner out | "a stranger's failed logins do not lock the real owner out" in `app.test.ts` |
| Many addresses guessing one account: checks run one at a time after a delay, with a short queue, and the account is never locked | "guessing one account from many addresses" in `app.test.ts`; `serial-gate.test.ts` |
| Sign-up, login and forgot-password answer the same for known and unknown addresses | "answers a taken address like a new one" and "answers the same for an account and for an unknown address" in `email.test.ts` |
| Emails are capped per mailbox and per address; links work once, expire (24 hours to confirm, 30 minutes to reset) and are stored only as hashes | `apps/dashboard/src/email.test.ts` |
| Optional second factor (TOTP, RFC 6238): checked against the RFC test vectors, a code works once, drift of one step, recovery codes work once | `apps/dashboard/src/totp.test.ts`; "two-step sign-in over HTTP" in `mfa-http.test.ts` and, with `DATABASE_URL`, `postgres.test.ts` |
| With two-step sign-in on, a correct password opens no session; every second-step failure looks the same; a challenge is one-time, expires in 5 minutes, is tied to the client address and dies after 5 wrong codes; failed codes are rate limited and slowed with password guesses | the same suite |
| A password reset does not skip the code | "a password reset does not skip the code" in the same suite |
| Second-factor secrets are encrypted (AES-256-GCM) and sit behind the auth role; the server refuses to start in production without a valid key | `mfa-crypto.test.ts`; "tenant role denied" and "auth role can store second-factor data" in `postgres.test.ts` |
| The session cookie is `__Host-` prefixed over https, cross-site writes are refused, and a write with a session cookie but no `Origin` or `Sec-Fetch-Site` is refused | "request safety" in `app.test.ts` |
| The session is checked before a body is read; routes without a session take at most 8 KB | "signs the caller in before reading a body" in `app.test.ts` |
| Guest sessions (ADR-022): no password, no mailbox, one hour; fixed limits on projects, rules, keys, list entries and rule windows; no invites, live keys, key rotation, email or two-step set-up; a guest organization can never change its guest flag; only an expired guest can be deleted by the account role | `apps/dashboard/src/guest-http-suite.ts` (run in memory and on Postgres), `packages/control-plane/src/guest.test.ts`, and the row-level security and `delete_guest_org` tests in `postgres.test.ts` |
| Guest traffic on the API shares one ceiling, applied after a rule matches, so guests cannot use up the API for everyone | `apps/api/src/guest-ceiling.test.ts` |

### Build, release and deployment

| Protection | How it is checked |
| --- | --- |
| Every workflow action is pinned to a commit and each pin was compared with its tag | `.github/workflows/*.yml`; the comparison was done with `git ls-remote` on 2026-12-15 |
| npm publishing runs in a protected GitHub environment, only for a commit on `main`, and publishes the tarballs that passed the checks | `.github/workflows/publish-npm.yml`; `node scripts/check-packs.mjs --self-test` |
| Packed packages are checked for `workspace:` references, source, tests, secrets and absolute paths | `scripts/check-packs.mjs` |
| The dashboard image runs as a non-root user, contains no source or test files, boots and answers sign-up and login | `dashboard-docker` job in `.github/workflows/ci.yml` |
| Dependencies are audited on every push to `main` and every pull request, CodeQL scans the code, Dependabot proposes updates weekly | `ci.yml`, `codeql.yml`, `.github/dependabot.yml` |

## What is accepted

These are choices made on purpose, with their cost. Each has a longer entry in the threat model.

- **Throttles live in memory, one process each.** Several instances would each count on their own, and a restart resets the counts. Run one dashboard instance, or move the counters to Redis before scaling out. The same is true of the API's failed-key throttle.
- **scrypt cost N=65536, not OWASP's first choice of 131072.** The larger cost needs twice the memory per hash, and Node runs several hashes at once on a 512 MiB free plan. The cost is stored with each hash and raised later without a migration.
- **The free plan uses one database login for everything.** The server switches to restricted roles for each job, but under a full SQL injection that login could switch back. The deploy runbook says how to use a separate login for real data.
- **A guessing attack can make the owner wait.** Once an account is over its cap, the owner's sign-in queues behind the attacker's guesses, and gets `429` with `Retry-After` if the queue is full. The account is never locked.
- **The second-factor key is one environment variable.** Whoever can read the database and `MFA_ENCRYPTION_KEY` can compute codes; losing the key makes authenticator codes unreadable (recovery codes still work). Challenges and their throttles are in memory per process.
- **Mail can be triggered by a stranger.** Each mailbox is capped at 3 emails an hour, so the worst case is a few unwanted emails and a delayed reset mail.
- **Sign-up timing is equalised, not proven equal.** One hash and one insert attempt happen for new and taken addresses alike; the difference between the two database paths is small and has not been measured.
- **One audit exception is ignored on purpose:** the zod advisory `GHSA-mrhx-c7xc-m3w5`, because request bodies are capped well below the size that triggers it. Migrating to zod 4 removes it.
- **Guest limits are partly per process.** The three starts an hour per address and the start queue are counted in memory in each dashboard process; the cap on guest organizations at once comes from the database. One guest can use up the shared API ceiling for all guests, and a guest key can keep working for up to a minute (the clean-up interval) plus the key cache time after the hour ends.
- **The free servers sleep.** The first visit after a quiet spell takes about a minute. That is shown on the site on purpose and is a cost choice, not a security one.
- **Bans live in Redis.** If the free demo Redis loses its data, bans reset.
- **The demo API key is public on purpose.** It can only call the rate-limited `demo` project.

## What is not built

- **Two-step sign-in is optional, and only TOTP.** Nothing forces an account to turn it on, so a password alone still signs in to most accounts. There is no QR code (the secret and an `otpauth://` link are shown), no WebAuthn or passkeys, and no fresh-code check before sensitive changes such as keys and members.
- **No bot, device or IP-reputation signals.** Gatekeeper counts requests; it does not judge behaviour.
- **No ready-made "credential stuffing detected" alert rule.** The alert machinery exists; that rule does not.
- **No protection against volumetric network floods.** Put a CDN or WAF in front.

## Not yet verified in practice

- **Two-step sign-in is built, and has not been tried with a real authenticator app** (such as Google Authenticator or Authy) in this repository's records. The codes are checked against the RFC vectors and the screens were driven in a headless browser, not a phone. The Blueprint has Render generate `MFA_ENCRYPTION_KEY`; keep a copy in a password manager.
- **The dashboard is deployed on Render, but not everything on it has been checked there.** Real email only reaches the account owner until a domain is verified. The guest flow, the clean-up job and the database migration for guests (0008) have been run in tests on a real Postgres (with a fake Redis publisher) and the guest flow in a headless browser, not on the live servers.
- **npm trusted publishing (no stored token) has not been used for a release.** The first release, 0.1.0, used a token. The workflow supports both; the switch is described in [runbooks/publish-npm.md](runbooks/publish-npm.md).
- **Redis integration tests need Docker or a Redis.** They run in CI; on a machine without them they are skipped or fail at setup.

## Check it yourself

```
pnpm verify                                       # build, lint, typecheck, test
DATABASE_URL=postgres://... pnpm --filter @gatekeeper/dashboard test   # includes the database role tests
node scripts/check-packs.mjs --self-test          # the package checks check themselves
node scripts/check-docs-facts.mjs                 # counts in the docs match the repository
```
