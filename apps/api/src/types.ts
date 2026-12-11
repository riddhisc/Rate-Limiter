import type { DecisionKind, DecisionReason, SubjectType } from "@riddhisc/gatekeeper-core";

export type { ListEntry, Rule, ProjectConfig } from "@riddhisc/gatekeeper-core";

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
  /**
   * Present only for a rule in `dry_run` mode. `decision` and `reason` above are then always
   * allow / ok; this is what the rule would have answered if it were enforced.
   */
  readonly dryRun?: { readonly decision: DecisionKind; readonly reason: DecisionReason };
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
