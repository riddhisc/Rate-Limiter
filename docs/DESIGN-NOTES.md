# Design notes

The ideas behind the main parts of Gatekeeper, in short. Full decisions and alternatives are in [docs/adr](adr) and [PROPOSAL.md](PROPOSAL.md).

## The decision path

- **One round trip, atomic.** The ban check, quota, algorithm and violation escalation run in one Lua script. There is no check-then-act race, and `TIME` is read inside Redis, so the clocks of API nodes cannot cause over-admission.
- **Two implementations, one oracle.** The TypeScript `MemoryLimiter` is both the SDK's local fallback and the reference. A property test runs 120 random scenarios of 300 operations each through both and fails on any divergence.
- **Concurrency.** 400 parallel attempts over 10 connections admit exactly the limit for each algorithm, and exactly 30 under a 30-request monthly quota.
- **Penalty ladder.** Violations decay from the end of the last ban, not the start, so a long ban cannot decay away its own history. Repeat offenders move to the next rung.
- **Sliding window counter** trades exactness for O(1) memory. The test shows it blocks the boundary burst that a fixed window allows.
- **Failure behaviour.** A Redis failure becomes a typed `503 store_unavailable`. The SDK then applies fail-open or fail-closed, which is a business choice per project. Analytics writes are bounded and dropped under pressure, and never block a decision.

## Keys and tenants

- **Revocation.** Revoking a key deletes its Redis projection. The API's key cache bounds staleness at 30 seconds, and a pub/sub message makes it near-immediate. A test proves a revoked key is rejected within the cache time.
- **Tenant isolation at two layers.** Repository scoping plus forced row-level security in Postgres, proven by a mutation-tested cross-tenant test matrix.
- **Leases embed the project id**, so another project cannot release them.

## Rule changes

- **Propagation order:** snapshot, then version, then publish. Pub/sub gives low latency and a version poll gives correctness, because pub/sub can lose messages. Versions only increase.
- **Measured:** an edited rule is enforced in about 27 ms with pub/sub, and within the 2 second poll if the message is lost.
- **Outbox.** Postgres is the source of truth. A Redis outage delays propagation but never loses it.

## Analytics

- **Cannot hurt decisions.** Fire-and-forget `XADD`, bounded in-flight writes, a capped stream, and drop-and-count under pressure.
- **Exactly-once rollups without distributed transactions.** The stream cursor moves in the same Postgres transaction as the upsert, with a single consumer. A crash before commit means a retry with no loss and no double count.
- **Retention** is `DROP TABLE` on a day partition, not a `DELETE`.
- **Signed webhooks** carry a timestamp to stop replay.
