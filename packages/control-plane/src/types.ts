import type { ListEntry, Rule } from "@riddhisc/gatekeeper-core";

export type Role = "owner" | "admin" | "viewer";

/** Who is calling. The role is NOT part of it: the service always re-reads membership from the store. */
export interface Actor {
  readonly userId: string;
  readonly orgId: string;
  readonly ip?: string;
}

export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  /** True for a guest organization: a one-hour demo with fixed limits (ADR-022). */
  readonly guest?: boolean;
}

export interface Project {
  readonly id: string;
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly failMode: "open" | "closed";
  readonly trustedProxyDepth: number;
  readonly configVersion: number;
  /** Copied from the organization when the project is created. Never changes afterwards. */
  readonly guest?: boolean;
}

export type KeyScope = "check" | "config:read";
export const KEY_SCOPES: readonly KeyScope[] = ["check", "config:read"];

export interface ApiKeyRecord {
  readonly id: string;
  readonly orgId: string;
  readonly projectId: string;
  readonly prefix: string;
  /** HMAC-SHA256 of the full key. Never returned by the service. */
  readonly secretHash: string;
  readonly scopes: readonly KeyScope[];
  readonly label: string;
  readonly status: "active" | "revoked";
  readonly rotatingUntil: number | null;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly revokedAt: number | null;
}

/** What callers see: no hash, never the secret. */
export type ApiKeyView = Omit<ApiKeyRecord, "secretHash" | "orgId">;

export interface RuleRecord {
  readonly orgId: string;
  readonly projectId: string;
  readonly key: string;
  readonly version: number;
  readonly spec: Rule;
  readonly updatedBy: string;
  readonly updatedAt: number;
}

export interface RuleVersionRecord {
  readonly version: number;
  readonly spec: Rule;
  readonly createdBy: string;
  readonly createdAt: number;
}

export interface Lists {
  readonly allowlist: readonly ListEntry[];
  readonly denylist: readonly ListEntry[];
}

export interface AuditEntry {
  readonly id: number;
  readonly orgId: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly diff: unknown;
  readonly ip: string | null;
  readonly at: number;
}

export type OutboxKind = "config_snapshot" | "key_projection" | "key_revoked";
export interface OutboxEntry {
  readonly id: number;
  readonly orgId: string;
  readonly projectId: string;
  readonly kind: OutboxKind;
  readonly payload: unknown;
  readonly delivered: boolean;
}

export class NotFoundError extends Error {}
export class ForbiddenError extends Error {}
export class ConflictError extends Error {}
/** 403: this feature is switched off in a guest organization (members, rotation, live keys). */
export class GuestBlockedError extends Error {}
/** 403: a guest organization is at one of its fixed limits (projects, rules, keys, list entries). */
export class GuestLimitError extends Error {}
export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("rate limited");
  }
}
export class ValidationFailedError extends Error {
  constructor(readonly issues: readonly { path: string; message: string }[]) {
    super("validation failed");
  }
}
/** 428: the client must say which version it is editing. */
export class PreconditionRequiredError extends Error {}
/** 412: someone else changed the rule since the client loaded it. */
export class PreconditionFailedError extends Error {
  constructor(readonly currentVersion: number) {
    super("version mismatch");
  }
}
/** 422: the same Idempotency-Key was reused with a different request. */
export class IdempotencyConflictError extends Error {}
