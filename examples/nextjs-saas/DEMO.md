# 5-minute demo: brute force, real 429s, API killed, fallback

**Audience line:** "Gatekeeper is a bouncer for your API. It counts how often each visitor knocks and
turns away the ones who knock too much, without slowing down honest visitors. If the bouncer's office
loses power, the doorman keeps a simple paper tally so the building stays protected."

## Setup (do before the demo, ~3 minutes)

```bash
# Terminal A: Redis + Gatekeeper API
docker compose -f infra/docker-compose.yml up -d redis
export KEY_PEPPER=dev-pepper CHALLENGE_SECRET=dev-secret
pnpm --filter @gatekeeper/api seed demo          # prints:  API key (shown once): gk_test_...
pnpm --filter @gatekeeper/api dev                # API on :3001

# Terminal B: the customer's Next.js app
cd examples/nextjs-saas && cp .env.example .env.local
#   edit .env.local: paste the key into GATEKEEPER_API_KEY
pnpm dev                                         # app on :3000

# Terminal C: the "attacker"
cd examples/nextjs-saas
```

Sanity check: `curl -s localhost:3001/readyz` shows `"ready":true`, and http://localhost:3000/login loads.

## The script

**0:00 What we're protecting (30s).** Open http://localhost:3000. Two things matter: the login page
(attackers guess passwords) and `/api/ai/chat` (every call costs real money).

**0:30 Normal use (30s).** Sign in once with a wrong password in the browser: "Wrong email or password."
Honest users are unaffected.

**1:00 Brute force (60s).** In Terminal C:

```bash
node scripts/attack.mjs login 12
```

Point out: first 5 attempts reach the app (status 401 = the app's own "wrong password"); attempt 6 is a real
**HTTP 429** with `Retry-After`; then "challenge required" (this is where a Turnstile challenge would appear);
then a temporary ban. The `ratelimit-remaining` column counts down. Say: "The attacker got 5 guesses
instead of 5 million."

**2:00 Protecting the money (60s).**

```bash
node scripts/attack.mjs ai 40
curl -s localhost:3001/metrics | grep gatekeeper_checks_total
```

~30 calls pass (20/minute plus a burst of 10), the rest are 429s. Say: "Each blocked call is a model call
we did not pay for. The metrics show allow vs deny counts for the dashboard we build in Phase 3."

**3:00 Kill the API (60s).** Stop Terminal A (Ctrl-C). Then, in Terminal C:

```bash
ATTACK_IP=203.0.113.77 node scripts/attack.mjs login 8
```

Point out: `source` changes from `api` to `fallback`. The first 3 attempts pass, then 429s from the
**local fallback limiter**, with no added latency once the circuit breaker opens (see the ms column).
Say: "The vendor's service is down and the customer's site is still protected, coarsely, and still fast."
Also show the customer app's log line: `[gatekeeper] degraded: network ...`.

**4:00 Recovery and the choice (45s).** Restart Terminal A (`pnpm --filter @gatekeeper/api dev`), wait ~5 seconds,
run `ATTACK_IP=203.0.113.88 node scripts/attack.mjs login 3`: `source` is back to `api`. Then explain the
business decision: "`GATEKEEPER_FAIL_MODE=open` keeps the site up during an outage; `closed` blocks everything
(503) instead. A bank picks closed; a content site picks open. It's a per-project setting."

**4:45 Close (15s).** "Everything you saw was measured and tested: 200 automated tests, including one that kills the API mid-run."

## If something looks off

| Symptom | Likely cause |
|---|---|
| Every request shows `source: fail-open` | The app cannot reach the API or the key is wrong. Check `[gatekeeper] degraded:` in Terminal B. `http_4xx` = bad or revoked key. |
| 429s start immediately even for different `ATTACK_IP` values | Next is appending its own address to `X-Forwarded-For`, so all clients look identical. Set `GATEKEEPER_TRUSTED_PROXY_DEPTH=0` and use the browser, or run behind a real proxy. (This is exactly what `gatekeeper doctor` will diagnose in Phase 5.) |
| Limits never trigger on localhost | Remove `127.0.0.1` from the allowlist in `apps/api/config/rules.example.json`. |
