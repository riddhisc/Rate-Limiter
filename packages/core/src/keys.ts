import { createHash } from "node:crypto";
import type { LimiterKeys } from "./types.js";

export type SubjectType = "ip" | "api_key" | "user" | "composite";

/** Hash tag content: all keys of one subject land in the same Redis Cluster slot. */
export function subjectTag(projectId: string, type: SubjectType, value: string): string {
  const digest = createHash("sha256").update(`${type}\u0000${value}`).digest("hex").slice(0, 32);
  return `${projectId}:${digest}`;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function buildKeys(tag: string, ruleId: string, quotaPeriod: string): LimiterKeys {
  if (!SAFE_ID.test(ruleId)) throw new Error(`unsafe rule id: ${ruleId}`);
  if (!SAFE_ID.test(quotaPeriod)) throw new Error(`unsafe quota period: ${quotaPeriod}`);
  return {
    state: `gk:{${tag}}:rl:${ruleId}`,
    ban: `gk:{${tag}}:ban`,
    viol: `gk:{${tag}}:viol`,
    quota: `gk:{${tag}}:quota:${ruleId}:${quotaPeriod}`,
  };
}

/** UTC calendar-month quota period, e.g. "202612", and the instant it resets. */
export function monthlyPeriod(nowMs: number): { key: string; resetsAtMs: number } {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  return {
    key: `${String(year)}${String(month + 1).padStart(2, "0")}`,
    resetsAtMs: Date.UTC(year, month + 1, 1),
  };
}
