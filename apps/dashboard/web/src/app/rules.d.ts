// Types for public/app/rules.js (still JavaScript): only what the TypeScript modules use.
export interface RuleSpec {
  algorithm: string;
  mode: string;
  limit: number;
  windowMs: number;
  burst?: number;
}
export function describeRule(spec: RuleSpec): string;
export function rulesSection(base: string, canWrite: boolean): Promise<HTMLElement>;
export const PRESETS: {
  repeat: { challengeAfter: number; banAfter: number; decayMs: number; banLadderMs: number[] };
};
