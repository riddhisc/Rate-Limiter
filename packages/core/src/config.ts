import type { AlgorithmKind, PenaltyPolicy } from "./types.js";

export interface ListEntry {
  readonly type: "ip" | "api_key" | "user";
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
  /**
   * `dry_run` evaluates the rule but never blocks: the caller is always allowed and the response
   * reports what would have happened. Defaults to `enforce`.
   */
  readonly mode?: "enforce" | "dry_run";
  readonly monthlyQuota?: number;
  readonly plans?: Readonly<
    Record<string, { readonly limit?: number; readonly monthlyQuota?: number }>
  >;
  /** Present when a solved challenge raises the limit by `multiplier`. */
  readonly challenge?: { readonly multiplier: number };
}

/** The immutable, versioned document the data plane enforces. Postgres is the source of truth. */
export interface ProjectConfig {
  readonly id: string;
  readonly name: string;
  /** Monotonically increasing; the data plane only ever moves forward. */
  readonly version: number;
  readonly failMode: "open" | "closed";
  readonly trustedProxyDepth: number;
  readonly allowlist: readonly ListEntry[];
  readonly denylist: readonly ListEntry[];
  readonly rules: readonly Rule[];
  /** Set for projects of guest organizations. The data plane applies a shared traffic ceiling to them. */
  readonly guest?: boolean;
}

export const CHANNELS = { config: "gk:events:config", keys: "gk:events:keys" } as const;
export const snapshotKey = (projectId: string): string => `gk:cfg:${projectId}`;
export const versionKey = (projectId: string): string => `gk:cfgver:${projectId}`;

/** Set by the data plane when a project's key is first seen working; read by the onboarding wizard. */
export const seenKey = (projectId: string): string => `gk:seen:${projectId}`;
