# Security policy

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

Use GitHub's private reporting: open the **Security** tab of this repository and choose **Report a vulnerability**.

Include what you found, how to reproduce it, and what you think the impact is. A short description is enough to start.

## What to expect

- An acknowledgement within 3 working days.
- A first assessment within 7 days.
- A fix or a clear plan for one, and credit if you want it, once the issue is confirmed.

This is a small project maintained by one person, so these are goals, not guarantees.

## Scope

In scope: the API, the worker, the SDK, the database migrations and the static site in this repository.

Out of scope: the free demo hosting itself (GitHub Pages and Render), denial-of-service by sheer volume against the demo, and anything that needs physical access to a machine.

## Supported versions

Only the latest commit on `main` is supported.

## How the project protects itself

See [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) for the threats considered and the controls in place. Automated checks run on every push: tests, lint, a dependency audit and CodeQL code scanning. Dependabot proposes dependency updates weekly.
