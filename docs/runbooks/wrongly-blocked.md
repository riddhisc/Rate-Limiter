# Runbook: a customer says they are wrongly blocked

## Collect these first

Ask for the exact time, the route they called, the client or key they used, and the response they received (the `decision`, `reason` and `retryAfterMs` fields, or the `Retry-After` header).

## What the reason means

| Reason | Meaning | Usual fix |
| --- | --- | --- |
| rate limit | They went over the limit in the current window | Wait `retryAfterMs`, or raise the limit if it is too tight |
| ban | The penalty ladder banned them after repeated violations | A ban ends on its own; the ladder length decides when. Consider a gentler ladder |
| quota | Their monthly quota is used up | Raise the quota or move them to a bigger plan |
| denylisted | Their address or key is on a deny list | Remove the entry if it was a mistake |

## Steps

1. Reproduce from the data: take their request log for the period and use the **Replay your traffic** tool on the website, with the live rule as the current rule. If the tool blocks them, the rule is the cause and not a bug.
2. Look at their peak requests per minute against the limit. If normal use exceeds the limit, the limit is wrong for them, not the customer.
3. Check that the app sends the right `subject`. If it sends a shared value (a company's single outgoing address, for example), many real users share one allowance. Send the user or key instead of the address.
4. Fix the cause: raise the limit, add a per-plan override, allow-list the customer, or fix the subject.
5. Before shipping a new limit, replay the same log against the draft rule, and confirm that "newly blocked" is empty for real customers.

## Be honest with the customer

State what happened and when it will stop (for a ban, say when it ends). Then say what changed so it does not happen again.

## Known gap

There is no admin screen for lifting a single ban yet. It ends by itself, and the dashboard that would offer a "lift ban" button is still to be built.
