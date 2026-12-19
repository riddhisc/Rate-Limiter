/**
 * The fixed limits of a guest organization (ADR-022). They are constants on purpose: a guest cannot
 * ask for more, and the numbers in the documentation are read from here by scripts/check-docs-facts.mjs.
 */
export const GUEST_LIMITS = {
  /** Projects per guest organization. */
  projects: 3,
  /** Rules per guest organization, across its projects. */
  rules: 10,
  /** Active API keys per guest organization, across its projects. */
  keys: 5,
  /** Allow list plus deny list entries per guest organization, across its projects. */
  listEntries: 50,
  /** Longest rule window a guest may set: counters then expire on their own within this time. */
  maxWindowMs: 3_600_000,
  /** Highest per-window limit a guest rule may set. */
  maxRuleLimit: 1000,
  /** How long a guest session and everything it owns lives. */
  sessionMs: 3_600_000,
} as const;
