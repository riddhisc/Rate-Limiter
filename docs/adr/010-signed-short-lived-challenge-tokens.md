# ADR-010: Signed, short-lived challenge tokens

Status: Accepted (2026-12-02)

## Context
After a Turnstile success the client must get raised limits without a store lookup.

## Decision
Issue an HMAC-signed compact token with subject, expiry (5 minutes by default), the rule it was solved for, multiplier and project binding; verify statelessly.

## Consequences
No lookup and cheap to verify. Tokens cannot be revoked before expiry, so TTL is kept short.
