# ADR-015: Public read-only decisions endpoint for the live replay

Status: Accepted (2026-12-06)

## Context
The website's Replay page compares two draft rules against a traffic log. Visitors can only use sample data or upload a file, so the feature never touches the running service. We want a "Load recent live traffic" button that feeds the in-browser replay engine with real decisions from the public demo, without touching how `POST /v1/check` behaves or performs.

## Decision
Add `GET /v1/decisions/recent` to `apps/api`.

- **Source.** The decision event stream `gk:events` (ADR-007). The worker reads it with `XRANGE` from a cursor and never trims or deletes. The endpoint reads with non-destructive `XREVRANGE ... COUNT 500`. It does not acknowledge, trim or consume anything, so it cannot affect the analytics worker.
- **Never writes.** No counters, penalty state, quota keys or stream entries. The rate limit for this endpoint is in process memory for the same reason: using Gatekeeper's own limiter would write counters.
- **Bounded.** At most 500 entries are examined per read. One shared read serves all callers for 2 seconds. The read has a 300 ms timeout and its own Redis connection, so it cannot queue ahead of a `/v1/check` command. Each client is limited to 10 requests a minute, with a global ceiling of 120.
- **Public project only.** A key must hold the new `decisions:read` scope, and its project must equal `DECISIONS_PUBLIC_PROJECT` (default `demo`). The stream is shared by every tenant, so events from other projects are filtered out.
- **A separate key.** The public demo check key stays `check` only. A second public key, registered at boot from `BOOTSTRAP_READ_KEY`, holds only `decisions:read`. Each key is rejected by the other's endpoint (tested both ways).
- **Masking.** IPv4 is truncated to /24, IPv6 to /48, and every other identifier (users, API keys, composites) becomes `type:` plus 8 hex characters of an HMAC. The HMAC key is derived from `KEY_PEPPER` with a fixed domain-separation label (`gatekeeper/decisions-mask/v1`), so the pepper itself is never used for masking. Route strings, which callers choose, lose their query string and control characters and are length-bounded.
- **Client IP for the rate limit.** Same rule as the SDK: the platform header if configured (`DECISIONS_CLIENT_IP_HEADER`), otherwise the Nth entry from the right of `X-Forwarded-For` (`DECISIONS_PROXY_DEPTH`, default 1). Entries left of that are client-controlled and ignored.

## Consequences
- **Busy second tenant.** The window is the newest 500 stream entries, filtered by project. If other tenants dominate the stream, fewer than the requested number of demo events come back. We return what was found and do not scan further, because an unbounded scan is exactly the load this design avoids. `scanned` and `count` are in the response so the caller can tell.
- **Masked clients group together.** Many visitors in one /24 appear as one client, so a replay of this data is coarser than the real traffic. The page says so.
- **Cold starts.** The demo runs on a free tier that sleeps. The page falls back to sample traffic when the API is asleep or returns nothing.
- **Free-tier Redis resets** on restart, so the stream may be empty after a deploy.
