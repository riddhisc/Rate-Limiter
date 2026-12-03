import { mergeHist } from "./histogram.js";
import type { RollupStore } from "./rollup-job.js";
import type { RawEvent, RollupRow } from "./rollup.js";

export class MemoryRollupStore implements RollupStore {
  readonly rows = new Map<string, RollupRow>();
  readonly events: RawEvent[] = [];
  private current = "0-0";
  failNextApply = false;

  cursor(): Promise<string> {
    return Promise.resolve(this.current);
  }

  apply(newCursor: string, rows: readonly RollupRow[], seen: readonly RawEvent[]): Promise<void> {
    if (this.failNextApply) {
      this.failNextApply = false;
      return Promise.reject(new Error("db down")); // nothing is changed: all-or-nothing
    }
    for (const r of rows) {
      const key = JSON.stringify([r.bucket, r.projectId, r.route, r.ruleKey, r.decision]);
      const prev = this.rows.get(key);
      this.rows.set(
        key,
        prev === undefined
          ? r
          : {
              ...r,
              count: prev.count + r.count,
              latencyHist: mergeHist(prev.latencyHist, r.latencyHist),
            },
      );
    }
    this.events.push(...seen);
    this.current = newCursor;
    return Promise.resolve();
  }
}
