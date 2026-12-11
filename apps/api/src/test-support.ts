import type { PenaltyPolicy } from "@riddhisc/gatekeeper-core";
import type { ProjectConfig, Rule } from "./types.js";

export const NO_PENALTY: PenaltyPolicy = {
  challengeAfter: 0,
  banAfter: 0,
  decayMs: 1000,
  banLadderMs: [],
};

export function makeRule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: "default",
    routes: ["/api/*"],
    algorithm: "fixed_window",
    limit: 5,
    windowMs: 3_600_000,
    burst: 0,
    leaseTtlMs: 30_000,
    penalty: NO_PENALTY,
    ...overrides,
  };
}

export function makeProject(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    id: "proj1",
    name: "Test project",
    version: 1,
    failMode: "open",
    trustedProxyDepth: 1,
    allowlist: [],
    denylist: [],
    rules: [makeRule()],
    ...overrides,
  };
}
