# Threat model

What attacks Gatekeeper is meant to stop, what it only slows down, and what it cannot do. Written so a reader can judge the project honestly.

## Where Gatekeeper sits

Gatekeeper is an application-layer decision service. Your app (or the SDK) asks "should this request go through?" before doing the work. It is not a firewall, a CDN or a bot-detection product, and it works best behind one.

```
internet --> CDN / WAF (volumetric attacks) --> your app + SDK --> Gatekeeper --> Redis
```

## Attacks and how Gatekeeper helps

| Attack                                                | What it looks like                                          | What Gatekeeper does                                                                                           | Honest limit                                                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Password guessing** (brute force)                   | One client hammers `/login` from one address                | Per-client limit on the login route, then the penalty ladder: challenge, then a ban that grows each time       | A patient attacker staying under the limit still gets a few guesses per window                                       |
| **Credential stuffing**                               | Many addresses, each making only a few attempts             | Limit by account (the user being attacked), not only by address, and use the penalty ladder on that account    | A per-address limit alone does not stop this. Which `subject` the app sends decides the result                       |
| **Scraping and API abuse**                            | One customer or key pulls far more than a normal user       | Per-key limits, per-plan limits, monthly quotas, token bucket for steady use with small bursts                 | A scraper using many keys or accounts looks like many users                                                          |
| **Cost abuse** (expensive calls, such as AI requests) | Few requests, each very costly                              | The `cost` field charges a request more than one unit, and the concurrency algorithm caps simultaneous work    | Needs the app to send an honest cost                                                                                 |
| **Application-layer flood** (HTTP flood)              | Huge numbers of cheap requests                              | Denying costs the same as allowing (about 0.08 ms in the benchmark), and a denied request skips the real work  | Gatekeeper itself can be flooded. Put a CDN or WAF in front, and keep the SDK timeout and fallback limiter on        |
| **Volumetric DDoS** (network floods)                  | Saturates bandwidth before any request is parsed            | Nothing. It is out of scope                                                                                    | Needs a CDN or cloud DDoS protection                                                                                 |
| **Limiter used as the weak point**                    | Slow or kill Gatekeeper so the app breaks or lets all in    | SDK hard timeout, circuit breaker, in-process fallback limiter, and a choice of fail open or fail closed       | Fail open lets traffic through during an outage. Pick closed for sensitive routes such as login                      |
| **Spoofed client address**                            | Attacker sets `X-Forwarded-For` to dodge or frame an address | The SDK counts trusted proxies and reads the address from the right of the header. Depth 0 ignores it entirely | A wrong proxy depth in the app weakens this. The SDK warns when the depth looks wrong                                |
| **Stolen or leaked API key**                          | A key found in a repository or a log                        | Keys are stored only as an HMAC-SHA256 hash, shown once, scoped, and revocation takes effect in under 5 s      | A leaked key works until revoked. Use `gk_test_` keys in public demos, as this project does                          |
| **Forged or replayed challenge token**                | Reusing a token to skip a challenge                         | Tokens are signed, short-lived, and bound to the project, the subject and the rule they were issued for, and expire after 5 minutes (ADR 010)        | A valid token can be used by its owner on that rule until it expires                                                             |
| **Reading another customer's data**                   | Tenant A reads tenant B's rules, keys or events             | Postgres row-level security as defence in depth, plus cross-tenant tests on every route (ADR 013)              | Redis keys are separated by project in the key name, not by a database-level wall                                    |
| **Clock tricks**                                      | Servers with skewed clocks disagree on window edges         | Redis is the clock for every decision                                                                          | Requires every check to reach Redis                                                                                  |
| **Oversized or malformed input**                      | Huge bodies or odd JSON to crash the API                    | 16 KB body limit and schema validation of every field                                                          | None known beyond normal HTTP server limits                                                                          |

## Why the choice of subject matters

Gatekeeper limits "per subject", and the app chooses the subject. The same attack looks very different depending on that choice:

- Limit login by **address**: a botnet with 10,000 addresses sends 3 guesses each. Nothing is blocked, and the target account takes 30,000 guesses.
- Limit login by **account name**: the same botnet is stopped after a handful of guesses for each account, and the penalty ladder starts challenging that account.
- Use both, with separate rules: addresses that attack many accounts, and accounts attacked from many addresses, are each caught by one of the two.

The **Attack lab** on the website lets you try this: pick credential stuffing, switch what the limit counts between address and account, and watch the result change. A planned improvement to the replay tool is to let you pick which log column is the subject, so you can test both choices on your own traffic.

## Controls already built

- API keys: HMAC-SHA256 with a server-side pepper, shown once, fast revocation (ADR 009).
- Signed, short-lived challenge tokens (ADR 010).
- Tenant isolation with row-level security and tests (ADR 013).
- Append-only audit log of control-plane changes.
- Redis as the single clock, one atomic Lua script per decision.
- Strict input validation and a request size limit.
- Metrics for authentication failures by reason, which makes key-guessing visible.

## Dashboard sign-in

The dashboard has its own accounts (ADR-018, ADR-019, ADR-020). What protects them:

- **Guessing.** Failed logins are counted per account and address, so a stranger's failures cannot lock the owner out. A high per-account cap across all addresses only adds a delay. IPv6 clients are grouped by /64. Passwords are scrypt hashes (N=65536; older hashes are upgraded at the next sign-in), hash time is spent for unknown accounts too, and common passwords are refused.
- **Account enumeration.** Login, forgot-password and sign-up answer the same for known and unknown addresses. Sign-up opens no session and mails the owner of a taken address instead. Timing differs by route. **Forgot-password** answers before it looks the address up or sends anything (both run after the response is written), so its response time does not depend on whether an account exists; **resend** works the same way and only acts on the signed-in user's own address. **Sign-up** does wait for work: one password hash and one insert attempt, the same for a new and a taken address, and the mail for either case is sent after the response. What is left is the database taking the normal insert path or the duplicate-key error path, which is small next to the hash (about a quarter of a second) but has not been measured and is not removed.
- **Mail abuse.** At most 3 emails per mailbox per hour (sign-up, forgot and resend share it) and 10 requests per address per hour. A request from an address over its own limit does not count against the mailbox.
- **Cookies and CSRF.** `__Host-` session cookie over https, `SameSite=Lax`, an Origin check on writes, and a write with a session cookie but no `Origin` or `Sec-Fetch-Site` is refused.
- **Cheap rejection.** The session is checked before a body is read, and routes without a session take at most 8 KB.
- **Database.** Password hashes sit behind their own role, which tenant queries cannot use (ADR-020).

Accepted limits: an attacker can delay a victim's reset email by up to an hour per mailbox (the mailbox cap); the throttles are in memory per instance, so several instances multiply them; once an account has had 50 failures in an hour from all addresses together, password checks for it run one at a time, each after a 2 second delay, with at most 5 waiting. However many addresses an attacker uses, that is at most about 1800 guesses per account per hour, so a very large distributed attack is still limited, not stopped. The same queue means that during such an attack the real owner can wait a few seconds, and if the queue is full gets `429` with `Retry-After` and must try again; the account is never locked.

## MFA (TOTP)

**Known gap: there is no second factor.** A stolen or guessed password is enough to sign in to the dashboard. It was left out of this round on purpose (it is a feature, not a fix). Proposed design:

- **Authenticator app (TOTP, RFC 6238):** 30 second codes, SHA-1, 6 digits for compatibility, one step of clock drift allowed, and a code can be used only once (store the last accepted step per user).
- **Secret at rest:** the TOTP secret is encrypted before it is stored (AES-256-GCM with a key from an environment variable, never in the database), so a database leak does not hand out second factors.
- **Recovery codes:** 10 single-use codes shown once, stored only as hashes (like session tokens), each usable once. Using one tells the user and offers to set up a new device.
- **Enforcement:** optional for everyone, required first for organization owners, then admins, with a short grace period. Creating an organization or changing members, keys or rules asks for a recent code (within 15 minutes).
- **Sign-in flow:** the password step returns a short-lived "second factor needed" token instead of a session. The code step is rate limited like login (per account and address).
- **Reset:** a password reset must not bypass the second factor. It ends all sessions, and signing in afterwards still asks for a code.
- **Storage and role:** a new table behind the `gatekeeper_auth` role (ADR-020).

## Known gaps and next hardening steps

- **Failed authentication is throttled in memory, per API instance.** After 20 wrong keys from one address (IPv6 counted by /64) in a minute, that address gets `429` with `Retry-After` before any hashing or Redis lookup. It is not shared between instances, and a shared egress address with a bad key can lock itself out until the minute ends. It depends on the proxy depth being right: if the real client address cannot be found, the throttle stays off rather than blocking everyone.
- **`/metrics` and the `/readyz` detail need `METRICS_TOKEN`.** In production (`NODE_ENV=production`) a missing token refuses `/metrics` with `401` and hides the `/readyz` detail, so forgetting it fails closed. Outside production they stay open for local work. `/docs` stays public on purpose, because it is the demo's API explorer.
- **Dashboard throttles are in memory, per process.** Sign-in, mailbox and per-account limits are not shared between instances and reset on restart. Run one dashboard instance, or move them to Redis before scaling out. See "Dashboard sign-in" above.
- **Password reset and "already registered" email cost the attacker nothing to trigger.** Each mailbox is capped at 3 messages an hour, so the worst case is a few unwanted emails, not a flood. Forgot-password and resend hide timing by answering before the lookup and the send; sign-up equalises the expensive part (one hash and one insert attempt for new and taken addresses) but its database insert and duplicate-key paths can still differ by a small, unmeasured amount (see "Account enumeration" above).
- **No multi-factor sign-in yet.** See "MFA (TOTP)" above.
- **The free-plan database uses one login for both roles.** Under full SQL injection that login could switch roles. Use a separate login for real data (ADR-020).
- **One dependency advisory is knowingly ignored.** The dependency audit blocks CI on high severity findings, except `GHSA-mrhx-c7xc-m3w5` (zod memory use on oversized constrained collections). It is only fixed in zod 4, which needs a code migration. Request bodies are capped at 16 KiB and the rules file is written by the operator, so oversized input cannot reach the schemas. Migrating to zod 4 removes the exception.
- **Bans live in Redis.** If Redis loses its data, bans reset. The free demo Redis can do this. Production needs Redis persistence and `noeviction` (see [REDIS-OPERATIONS.md](REDIS-OPERATIONS.md)).
- **No bot or reputation signals.** Gatekeeper sees counts, not behaviour. It does not use IP reputation, device fingerprints or header analysis.
- **Subject honesty.** If the app sends an attacker-controlled value as the subject (for example an unverified header), the attacker can pick a new identity for every request.
- **Demo key is public on purpose.** It can only call the rate-limited `demo` project, but anyone can use it to consume that project's allowance.
- **No automated alert on attack patterns yet.** Alert rules exist in the worker, but a ready-made "credential stuffing detected" rule (many accounts failing from one source) is not built.

## Related reading

- [Security summary](SECURITY-SUMMARY.md): protected, accepted and not built, on one page
- [Architecture decision records](adr)
- [Performance results](PERFORMANCE.md)
