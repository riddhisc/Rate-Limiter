# Command line tool

`packages/cli` builds a `gatekeeper` command. It has no dependencies beyond the core package, and it reuses the same rule checks and simulator as the API and the website.

Build it from the repository root, then run it with Node:

```
pnpm build
node packages/cli/dist/bin.js --help
```

(`pnpm --filter @gatekeeper/cli exec gatekeeper --help` works too.)

## Commands

| Command | What it does |
| --- | --- |
| `gatekeeper init [--out file] [--project id] [--force]` | Writes a starter rules file with a login rule and a default API rule. Refuses to overwrite without `--force`. |
| `gatekeeper validate <rules.json> [--json]` | Checks a rules file with the same constraints the API enforces: typos, bad numbers, duplicate rule ids, project fields. Warns about rules in dry-run mode. |
| `gatekeeper simulate <rules.json> --rule <id> [--pattern steady\|burst\|attack] [--rate n] [--subjects n] [--duration s] [--plan name] [--traffic events.json]` | Replays traffic against one rule on a virtual clock and prints allowed, blocked and challenged counts, the first block and the most blocked subjects. |
| `gatekeeper doctor --url <api> --key <key> [--ops-token t] [--timeout s]` | Checks reachability, dependencies, the API key, Redis, clock skew and latency, and says what to do about each problem. |

`doctor` reads `GATEKEEPER_API_URL`, `GATEKEEPER_API_KEY` and `GATEKEEPER_OPS_TOKEN` when the flags are missing. It uses `/healthz`, `/readyz` and `/v1/connection-test`, so it never uses up a rate limit or quota. The key is sent only as a bearer header and is never printed.

Exit codes: 0 fine, 1 problems found, 2 wrong usage. All three of `validate`, `simulate` and `doctor` accept `--json` for scripts.

## Traffic files

`--traffic` takes a JSON array of events. `atMs` and `subject` are required; `cost` and `plan` are optional.

```json
[
  { "atMs": 1000, "subject": "alice" },
  { "atMs": 1100, "subject": "alice", "cost": 5, "plan": "pro" }
]
```

## What the simulator leaves out

It applies one rule to the traffic you give it. Route matching, allow and deny lists, and concurrency lease releases are not part of it. For the effect of a rule on real traffic, put it in `dry_run` mode instead (ADR-016).

## Not built yet

Replaying recorded decisions from `/v1/decisions/recent` and pushing rules to a project need the control store with sign-in.
