# Use Gatekeeper in your own site

This guide shows how to put Gatekeeper's rate limiting in front of any website or API you run. It is written for someone who has not read the rest of the project.

## 1. Read this first: it needs a server

Rate limiting has to happen on a server you control. Anything that runs in the visitor's browser can be skipped, edited or copied, so a limit enforced there protects nothing.

| Kind of site                                                          | Can it use Gatekeeper?                                                                   |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Site with its own backend (Express, Next.js, Fastify, Django, Rails)  | Yes. Add the check to the backend.                                                       |
| API only                                                              | Yes. This is the main use case.                                                          |
| Static site on GitHub Pages, with no backend                          | Not by itself. There is no server to run the check. See section 8.                       |
| Static site that calls a form service or someone else's API           | Not directly. Put your own small backend or serverless function in front, see section 8. |

The Gatekeeper website on GitHub Pages works as a demo only because it calls a public demo API with a public demo key. Do not copy that pattern for a real site.

## 2. How it works in one minute

1. A visitor sends a request to your site.
2. Before doing any work, your server asks Gatekeeper: "Visitor X wants `POST /api/login`. Allowed?"
3. Gatekeeper answers `allow`, `deny` or `challenge`, with how many requests are left.
4. Your server continues, or replies with HTTP 429 and a `Retry-After` header.

If Gatekeeper cannot answer in time (slow, down, or waking up), your server does not hang. It waits at most the timeout you set, then either lets the request through with a coarse local limit (fail-open, the default) or blocks it (fail-closed).

## 3. What you need

| You need                                                                        | Where it comes from                                         |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| A running Gatekeeper API (a URL)                                                | Self-host it, section 4                                     |
| An API key for your project                                                     | Section 4                                                   |
| Rules saying which routes are limited and how much                              | Section 5                                                   |
| A few lines of code in your server                                              | Section 6                                                   |
| The key stored only on the server, as an environment variable                   | Never in browser code, never committed to git               |

## 4. Run your own Gatekeeper API and get a key

The public demo API is for demos. Its key only works for the demo project, so for a real site you run your own.

**Locally, to try it:**

```bash
docker compose -f infra/docker-compose.yml up -d redis
export KEY_PEPPER=dev-pepper CHALLENGE_SECRET=dev-secret
pnpm --filter @gatekeeper/api seed mysite   # prints: API key (shown once): gk_test_...
pnpm --filter @gatekeeper/api dev           # API on http://localhost:3001
```

Copy the printed key straight away. It is shown once and only a hash is stored.

**Hosted (for example on Render):** the repository's `Dockerfile` and `render.yaml` show the setup. The API needs a Redis instance and these environment variables:

| Variable               | Meaning                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `REDIS_URL`            | Your Redis connection string                                                             |
| `KEY_PEPPER`           | A long random secret used when hashing API keys. Never change it once keys exist.        |
| `CHALLENGE_SECRET`     | A long random secret used for challenge tokens                                           |
| `TURNSTILE_SECRET`     | Optional. A Cloudflare Turnstile secret, which turns on the human-check endpoint         |
| `RULES_FILE`           | Path to your rules file (section 5)                                                      |
| `BOOTSTRAP_PROJECT_ID` | The project the bootstrap key belongs to                                                 |
| `BOOTSTRAP_API_KEY`    | The key your site will send. Same format as the seed command prints.                     |

For more than one site, run the seed command once per project. It writes the key into Redis, so one API can serve several sites, each with its own project and key.

## 5. Write the rules

Rules live in a JSON file. Add a project for your site. Routes support `*` at the end, so `/api/*` covers everything under `/api/`.

```json
{
  "projects": [
    {
      "id": "mysite",
      "name": "My site",
      "version": 1,
      "failMode": "open",
      "trustedProxyDepth": 1,
      "allowlist": [],
      "denylist": [],
      "rules": [
        {
          "id": "login",
          "routes": ["/login", "/api/login"],
          "methods": ["POST"],
          "algorithm": "fixed_window",
          "limit": 5,
          "windowMs": 60000,
          "penalty": {
            "challengeAfter": 2,
            "banAfter": 5,
            "decayMs": 600000,
            "banLadderMs": [60000, 600000, 3600000]
          }
        },
        {
          "id": "api-default",
          "routes": ["/api/*"],
          "algorithm": "sliding_window_counter",
          "limit": 100,
          "windowMs": 60000
        }
      ]
    }
  ]
}
```

What the main fields mean:

- `limit` and `windowMs`: how many requests are allowed per window (60000 ms is one minute).
- `algorithm`: `fixed_window` (simple), `sliding_window_counter` (smoother) or `token_bucket` (allows short bursts, set `burst`).
- `penalty`: people who keep hitting the limit are escalated, first to a challenge, then to a temporary ban that grows each time.
- `trustedProxyDepth`: how many proxies sit in front of your app (section 7).
- `mode`: set `"dry_run"` on a rule to try it on real traffic without blocking anyone. Everyone is let through, each answer says what the rule would have done, and `/metrics` counts it as `dry_run_deny` and so on. Remove it (or set `"enforce"`) when you are happy with the limit.

A complete example with per-plan limits and monthly quotas is in `apps/api/config/rules.example.json`.

## 6. Add the check to your code

### Option A: the SDK (Node, Express, Next.js)

The SDK is in `packages/sdk-js`. It adds the timeout, circuit breaker, local fallback, client IP detection and the standard `429` and `RateLimit-*` headers for you.

Create one client and reuse it:

```ts
import { Gatekeeper } from "@riddhisc/gatekeeper-sdk";

export const gatekeeper = new Gatekeeper({
  apiUrl: process.env.GATEKEEPER_URL!,
  apiKey: process.env.GATEKEEPER_API_KEY!,
  timeoutMs: 150,
  failMode: "open",
  trustedProxyDepth: 1,
  fallback: {
    rules: [
      { id: "login-fallback", routes: ["/api/login"], algorithm: "fixed_window", limit: 3, windowMs: 60_000 },
    ],
  },
});
```

**Express:**

```ts
import express from "express";
import { expressMiddleware } from "@riddhisc/gatekeeper-sdk";
import { gatekeeper } from "./gatekeeper";

const app = express();
app.use("/api", expressMiddleware(gatekeeper)); // every /api route is checked
```

**Next.js** (`middleware.ts`):

```ts
import { NextResponse, type NextRequest } from "next/server";
import { createGate } from "@riddhisc/gatekeeper-sdk";
import { gatekeeper } from "@/lib/gatekeeper";

const gate = createGate(gatekeeper);

export async function middleware(req: NextRequest) {
  const g = await gate(req);
  if (g.response !== null) return g.response; // a ready-made 429
  return NextResponse.next({ headers: g.headers });
}

export const config = { matcher: ["/api/:path*"] };
```

A full working Next.js app is in `examples/nextjs-saas`, with an attack script and a demo walkthrough.

**Other frameworks** (Hono, Cloudflare Workers, anything using `Request` and `Response`): use `guard(gatekeeper, request)`. It returns `response` (a 429 to send back, or `null`) and the headers to add.

**Installing the SDK.** `npm install @riddhisc/gatekeeper-sdk` (it installs `@riddhisc/gatekeeper-core` with it). Releases are published from GitHub Actions with provenance; see [runbooks/publish-npm.md](runbooks/publish-npm.md). Option B needs nothing installed.

### Option B: plain HTTP (any language)

Your server calls `POST /v1/check` with the key in an `Authorization: Bearer` header:

```bash
curl -X POST https://YOUR-GATEKEEPER/v1/check \
  -H "Authorization: Bearer $GATEKEEPER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"subject":{"type":"ip","value":"203.0.113.9"},"route":"/api/login","method":"POST"}'
```

Read the decision from the reply. If it is `deny` or `challenge`, send HTTP 429 to the visitor and pass on the `retryAfterMs` value as a `Retry-After` header in seconds. Use a short timeout (about 100 to 200 ms) on this call and decide what to do if it fails. The exact reply shape is on the live API's `/docs` page.

`subject` is who is being counted. Use `ip` for anonymous visitors, `user` for signed-in users, or `api_key` for API clients.

## 7. Get the visitor's real IP right

Limits are counted per visitor, so Gatekeeper must see the real client address, not your load balancer's.

- Set `trustedProxyDepth` to the number of proxies you run in front of the app (hosting platforms usually count as one).
- If your platform sets a header that visitors cannot forge (for example `cf-connecting-ip` behind Cloudflare), set `clientIpHeader` to that name instead.
- Never trust the first entry of `X-Forwarded-For`. The SDK reads it from the right for this reason.

## 8. Static sites: how to still protect a form or API

A static site cannot rate limit itself. What you protect is the thing it calls. Pick one:

1. **Add a tiny backend.** A serverless function (Vercel, Netlify, Cloudflare Workers) that receives the form post, runs the Gatekeeper check, and only then forwards to your real service. The browser talks to your function, never to the third-party service directly.
2. **Protect your existing API.** If the static page calls an API you already run, put the check in that API (section 6).
3. **Accept that it is a demo.** If the page only calls a public, read-only, free endpoint, there may be nothing to protect.

Whichever you choose, keep the Gatekeeper key inside the function or server, never in the page's JavaScript. If the key is in the page, anyone can read it and use your allowance.

Also remember the browser will block calls to your function from another domain unless it answers with the right CORS headers.

## 9. Check it works

Send more requests than the limit, from one terminal:

```bash
for i in 1 2 3 4 5 6 7 8; do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST https://YOUR-SITE/api/login
done
```

With a limit of 5 per minute you should see five normal responses, then `429`. Further attempts escalate to a challenge response, then a temporary ban, as the penalty rules say. Watch for the `RateLimit-Remaining` header counting down. If every request is allowed, the usual causes are the route not matching a rule, the wrong project key, or the check running after the work instead of before it.

## 10. Before you go live

- **Key safety:** server-side environment variable only, never in git, never in browser code. Rotate it if it leaks.
- **Failure mode:** `open` keeps your site up if Gatekeeper is down (with the coarse local fallback), `closed` blocks instead. `failMode` applies to the whole `Gatekeeper` instance, so if login or payment routes need `closed` while public pages use `open`, create separate `Gatekeeper` instances.
- **Timeout:** keep it small. The check itself is fast, so a timeout of 100 to 200 ms mostly covers the network.
- **Free hosting sleeps:** a free Render instance can take about a minute to wake after being idle. The SDK's timeout and fallback keep your site responsive meanwhile, but for a real site use an instance that stays on, or host the API yourself.
- **Watch for degraded answers:** every decision carries a `source`. Anything other than `api` means the SDK is running degraded, so log it with the `onError` callback. A wrong or revoked API key (HTTP 401/403) also fails open by default (`failMode: "open"`), so check for `e.code === "http_4xx"` and `e.status === 401 || e.status === 403` in `onError` (for example, `onError: (e) => { if (e.code === "http_4xx" && (e.status === 401 || e.status === 403)) console.error("bad Gatekeeper key", e.status); }`).
- **Metrics:** the API exposes `/metrics` with allow and deny counts. Set `METRICS_TOKEN` (required in production) so only requests with that bearer token can read it.
- **Redis persistence:** the free and development Redis forget everything on restart, including bans and monthly quotas. For a real site use a Redis with persistence and `maxmemory-policy noeviction`. See [REDIS-OPERATIONS.md](REDIS-OPERATIONS.md).

## 11. Current limits of the project

These are the honest gaps today, so you can plan around them:

- The dashboard for creating projects, keys and rules in a browser exists (`apps/dashboard`, see [DASHBOARD-API.md](DASHBOARD-API.md)) but is not deployed for the public yet. You can run it yourself; otherwise projects and keys come from the seed command or environment variables, and rules from the rules file.
- There is only one bootstrap key per API process through environment variables. More keys come from the seed command.
- The public demo API runs on a free tier and is meant for demonstrations, not for your production traffic.

See also: [APPLICATION-GUIDE.md](APPLICATION-GUIDE.md) for the whole system, [THREAT-MODEL.md](THREAT-MODEL.md) for what it defends against, and `examples/nextjs-saas/DEMO.md` for a worked demo.
