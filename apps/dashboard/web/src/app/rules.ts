// Shared rule types, presets and text helpers used by both Preact and remaining screens.

export interface Penalty {
  challengeAfter: number;
  banAfter: number;
  decayMs: number;
  banLadderMs: number[];
}

/** A rule as the server stores it. Fields the editor has no box for are sent back unchanged. */
export interface RuleSpec {
  id: string;
  routes: string[];
  methods?: string[];
  algorithm: string;
  limit: number;
  windowMs: number;
  burst?: number;
  monthlyQuota?: number;
  leaseTtlMs?: number;
  mode: string;
  penalty?: Penalty;
}

export interface Rule {
  key: string;
  version: number;
  spec: RuleSpec;
}

export const PRESETS: { none: undefined; repeat: Penalty } = {
  none: undefined,
  repeat: {
    challengeAfter: 2,
    banAfter: 5,
    decayMs: 600000,
    banLadderMs: [60000, 600000, 3600000],
  },
};

export const describeRule = (r: RuleSpec): string =>
  `${String(r.limit)} per ${String(r.windowMs / 1000)}s${r.burst ? `, burst ${String(r.burst)}` : ""}`;
