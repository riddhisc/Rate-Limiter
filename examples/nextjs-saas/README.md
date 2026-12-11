# Example: Next.js SaaS ("Acme AI")

A realistic customer-style integration: a login page (Server Action), a JSON login route, a paid-style AI endpoint,
and a middleware-guarded public route, all protected by `@riddhisc/gatekeeper-sdk`.

See [DEMO.md](DEMO.md) for the 5-minute walkthrough.

| Surface | Integration | Gatekeeper rule (apps/api/config/rules.example.json) |
|---|---|---|
| `/login` form | `protectAction` on a Server Action | `login`: 5/min, challenge after 2 violations, escalating bans |
| `POST /api/login` | `withGatekeeper` | `login` |
| `POST /api/ai/chat` | `withGatekeeper`, user + plan aware | `ai-chat`: token bucket 20/min + burst 10, monthly quota, plans |
| `/api/public/*` | Next.js `middleware.ts` + `createGate` | `api-default`: sliding window 100/min |
