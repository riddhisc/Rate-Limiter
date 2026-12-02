# ADR-011: Dogfood: rate limit the control plane with Gatekeeper

Status: Accepted (2026-12-02)

## Context
The platform's own API must be protected, and using the product demonstrates it.

## Decision
Control-plane routes call Gatekeeper with a local in-memory fallback.

## Consequences
Strong credibility and integration testing. Needs a bootstrap path so the control plane works when the data plane is down (local fallback).
