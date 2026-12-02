# ADR-001: Fastify for the data-plane API

Status: Accepted (2026-12-02)

## Context
The data plane is a long-lived Node service where p99 latency, structured logging and OpenTelemetry coverage matter.

## Decision
Use Fastify for apps/api, with Zod-derived schemas for validation and OpenAPI generation.

## Consequences
Mature plugin ecosystem and pino logging out of the box. Gives up Hono's edge portability. Revisit if edge deployment becomes a requirement.
