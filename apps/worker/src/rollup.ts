import { bucketIndex, emptyHist, mergeHist } from "./histogram.js";

export interface RawEvent {
  readonly ts: number;
  readonly projectId: string;
  readonly ruleId: string;
  readonly route: string;
  readonly decision: "allow" | "deny" | "challenge";
  readonly latencyMs: number;
  readonly subject: string;
  readonly reason: string;
}

export interface RollupRow {
  readonly bucket: number; // start of the minute, epoch ms
  readonly projectId: string;
  readonly route: string;
  readonly ruleKey: string;
  readonly decision: RawEvent["decision"];
  readonly count: number;
  readonly latencyHist: readonly number[];
}

const DECISIONS = new Set(["allow", "deny", "challenge"]);

/** Parses stream fields. Returns null for malformed entries so one bad event cannot wedge the worker. */
export function parseEvent(fields: Readonly<Record<string, string>>): RawEvent | null {
  const ts = Number(fields.ts);
  const latencyMs = Number(fields.latencyMs);
  const { projectId, ruleId, route, decision, subject, reason } = fields;
  if (!Number.isFinite(ts) || !Number.isFinite(latencyMs)) return null;
  if (
    projectId === undefined ||
    ruleId === undefined ||
    route === undefined ||
    decision === undefined
  )
    return null;
  if (!DECISIONS.has(decision)) return null;
  return {
    ts,
    projectId,
    ruleId,
    route,
    decision: decision as RawEvent["decision"],
    latencyMs,
    subject: subject ?? "",
    reason: reason ?? "",
  };
}

export function minuteOf(ts: number): number {
  return Math.floor(ts / 60_000) * 60_000;
}

export function aggregate(events: readonly RawEvent[]): RollupRow[] {
  const rows = new Map<string, { row: RollupRow }>();
  for (const e of events) {
    const bucket = minuteOf(e.ts);
    const key = JSON.stringify([bucket, e.projectId, e.route, e.ruleId, e.decision]);
    const hist = emptyHist();
    hist[bucketIndex(e.latencyMs)] = 1;
    const existing = rows.get(key);
    rows.set(key, {
      row:
        existing === undefined
          ? {
              bucket,
              projectId: e.projectId,
              route: e.route,
              ruleKey: e.ruleId,
              decision: e.decision,
              count: 1,
              latencyHist: hist,
            }
          : {
              ...existing.row,
              count: existing.row.count + 1,
              latencyHist: mergeHist(existing.row.latencyHist, hist),
            },
    });
  }
  return [...rows.values()].map((v) => v.row);
}
