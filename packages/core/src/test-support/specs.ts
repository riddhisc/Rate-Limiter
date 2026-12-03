import type { LimitSpec, PenaltyPolicy } from "../types.js";

export const NO_PENALTY: PenaltyPolicy = {
  challengeAfter: 0,
  banAfter: 0,
  decayMs: 1000,
  banLadderMs: [],
};

export function makeSpec(overrides: Partial<LimitSpec> = {}): LimitSpec {
  return {
    algorithm: "fixed_window",
    limit: 3,
    windowMs: 1000,
    burst: 0,
    leaseTtlMs: 1000,
    penalty: NO_PENALTY,
    ...overrides,
  };
}

export function makeKeys(prefix: string): {
  state: string;
  ban: string;
  viol: string;
  quota: string;
} {
  const tag = `{${prefix}}`;
  return {
    state: `gk:${tag}:rl:r`,
    ban: `gk:${tag}:ban`,
    viol: `gk:${tag}:viol`,
    quota: `gk:${tag}:quota:r:202612`,
  };
}
