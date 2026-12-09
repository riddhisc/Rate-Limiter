# ADR-016: Dry-run mode for rules

Status: Accepted (2026-12-10)

## Context
Changing a limit on live traffic is risky: a rule that is too strict blocks real customers, and you only find out after they complain. The simulator and replay answer "what would happen" against recorded traffic, but not against what your site is receiving right now. We want a rule to be tried on live traffic without anyone being blocked.

## Decision
A rule gets an optional `mode`: `enforce` (the default, and today's behaviour) or `dry_run`.

- **The caller is always let through.** A dry-run rule answers `allow` with reason `ok` and `retryAfterMs: 0`. The response gains a `dryRun` object with the `decision` and `reason` the rule would have given.
- **Nothing leaks in either direction.** A dry-run rule uses its own Redis keys (the usual four with a `:dry` suffix, still inside the same hash tag). It cannot ban or challenge anyone, cannot add to the subject's violation count that other rules use, and cannot use up a monthly quota that the rule will count once enforced. Switching a rule to `enforce` starts it clean.
- **Penalties are off.** The trial uses a penalty policy with no challenge and no ban, and violations are forgotten after a second.
- **Visible in metrics.** Trial results are counted as `gatekeeper_checks_total{decision="dry_run_allow|dry_run_deny|dry_run_challenge"}`, with the would-be reason. The ratio of `dry_run_deny` to all trial checks is the share of traffic the new limit would have blocked.
- **Same code path.** The limiter, the Lua scripts and the algorithms are unchanged. The only hot-path addition is one comparison on the rule's mode.

## Consequences
- **Trial traffic is not in the decision events.** Events record what callers were told (`allow`). The would-be answer is in the response and the metrics, not in the event stream, so Replay does not show it.
- **Counters start fresh at the switch.** A client that was over the limit during the trial gets a clean window once the rule is enforced. This is deliberate, and it means the first minutes of enforcement can look a little more generous than the trial predicted.
- **Concurrency rules** still issue a lease when the trial would have allowed the request, so SDK callers release it as usual.
- **Allow and deny lists still win.** They are checked before the rule, so a denylisted client is still blocked by the denylist while the rule is on trial.
