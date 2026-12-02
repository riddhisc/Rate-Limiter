import type { AlgorithmKind, DecisionKind, DecisionReason, PenaltyPolicy, SubjectType } from "@gatekeeper/core";

export interface ListEntry {
  readonly type: Exclude<SubjectType, "composite">;
  /** For type "ip" a CIDR such as 10.0.0.0/8 is allowed. */
  readonly value: string;
}

export interface Rule {
  readonly id: string;
  /** Route templates: "/api/login", "/api/users/:id", "/api/ai/*". Most specific match wins. */
  readonly routes: readonly string[];
  readonly methods?: readonly string[];
  readonly algorithm: AlgorithmKind;
  readonly limit: number;
  readonly windowMs: number;
  readonly burst: number;
  readonly leaseTtlMs: number;
  readonly penalty: PenaltyPolicy;
  readonly monthlyQuota?: number;
  readonly plans?: Readonly<Record<string, { readonly limit?: number; readonly monthlyQuota?: number }>>;
  /** Present when a solved challenge raises the limit by `multiplier`. */
  readonly challenge?: { readonly multiplier: number };
}

export interface ProjectConfig {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly failMode: "open" | "closed";
  readonly trustedProxyDepth: number;
  readonly allowlist: readonly ListEntry[];
  readonly denylist: readonly ListEntry[];
  readonly rules: readonly Rule[];
}

export interface Subject {
  readonly type: SubjectType;
  readonly value: string;
  readonly parts?: Readonly<Record<string, string>>;
}

export interface CheckRequest {
  readonly subject: Subject;
  readonly route: string;
  readonly method: string;
  readonly plan?: string;
  readonly cost?: number;
  readonly challengeToken?: string;
}

export interface CheckResponse {
  readonly decision: DecisionKind;
  readonly reason: DecisionReason;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly limit: number;
  readonly remaining: number;
  readonly resetMs: number;
  readonly retryAfterMs: number;
  readonly policy?: string;
  readonly banUntil?: string;
  readonly lease?: string;
  readonly quota?: { readonly used: number; readonly limit: number; readonly resetsAt: string };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
  ) {
    super(detail);
  }
}
