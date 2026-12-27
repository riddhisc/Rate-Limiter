# @riddhisc/gatekeeper-sdk

Rate limiting, quotas and abuse protection for Node, Express and Next.js, backed by a Gatekeeper API.

```bash
npm install @riddhisc/gatekeeper-sdk
```

```ts
import { Gatekeeper } from "@riddhisc/gatekeeper-sdk";

export const gatekeeper = new Gatekeeper({
  apiUrl: process.env.GATEKEEPER_URL!,
  apiKey: process.env.GATEKEEPER_API_KEY!,
  timeoutMs: 80,            // hard budget per check (default 100)
  failMode: "open",         // "open" (default) or "closed" when the API cannot answer
  trustedProxyDepth: 1,     // reverse proxies YOU operate in front of the app; 0 ignores X-Forwarded-For
  fallback: { rules: [{ id: "fb", routes: ["/api/*"], algorithm: "fixed_window", limit: 60, windowMs: 60_000 }] },
  onError: (e) => console.warn("[gatekeeper]", e.code, e.message),
});
```

| Framework | Use |
|---|---|
| Express / Node http | `app.use(expressMiddleware(gatekeeper))` |
| Next.js route handler | `export const POST = withGatekeeper(gatekeeper, handler)` |
| Next.js middleware | `const g = await createGate(gatekeeper)(req); if (g.response) return g.response;` |
| Next.js Server Action | `protectAction(gatekeeper, action, { route, getHeaders: () => headers() })` |
| Anything else | `const d = await gatekeeper.check({ subject, route, method })` |

## Failure behaviour

`check()` never throws. If the API times out, is unreachable, or answers 5xx/429, the decision follows `failMode`:

- **open**: the local in-memory `fallback` rules apply if one matches the route; otherwise the request is allowed.
- **closed**: the request is denied (HTTP 503 with `Retry-After`).

`failMode` applies to the whole `Gatekeeper` instance, so routes that need different policies (for example, `closed` on `/api/login` and `open` on public routes) need separate `Gatekeeper` instances.

After `failureThreshold` consecutive failures (default 5) a circuit breaker stops calling the API for `resetMs` (default 10s), then lets one probe through. Every degraded decision has `source !== "api"` and `degradedBecause`, and is sent to `onError`.

A wrong or revoked API key (HTTP 401/403) never trips the breaker, and because `failMode` defaults to `"open"`, it fails open by default. Catch it in `onError` so a misconfigured key does not go unnoticed:

```ts
onError: (e) => {
  if (e.code === "http_4xx" && (e.status === 401 || e.status === 403)) {
    console.error("[gatekeeper] invalid or revoked API key", e.status);
  }
}
```

## Client IP

`trustedProxyDepth: N` takes the Nth address from the right of `X-Forwarded-For`. Too low and everyone behind your proxy shares one IP; too high and clients can spoof theirs. When the SDK cannot determine the IP it warns once through `onError`.
