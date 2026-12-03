import { aggregate, parseEvent, type RawEvent, type RollupRow } from "./rollup.js";

export interface StreamEntry {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface EventSource {
  /** Entries strictly after `afterId`, oldest first. */
  readAfter(afterId: string, count: number): Promise<readonly StreamEntry[]>;
}

export interface RollupStore {
  cursor(): Promise<string>;
  /**
   * Atomically adds `rows` to the rollups AND moves the cursor. Because both happen in one
   * transaction, a crash can neither lose nor double-count a batch: that is the idempotency guarantee.
   */
  apply(newCursor: string, rows: readonly RollupRow[], seen: readonly RawEvent[]): Promise<void>;
}

export interface RollupResult {
  readonly read: number;
  readonly skippedMalformed: number;
  readonly cursor: string;
}

export async function runRollupOnce(
  source: EventSource,
  store: RollupStore,
  batchSize = 1000,
): Promise<RollupResult> {
  const cursor = await store.cursor();
  const entries = await source.readAfter(cursor, batchSize);
  if (entries.length === 0) return { read: 0, skippedMalformed: 0, cursor };
  const events: RawEvent[] = [];
  let bad = 0;
  for (const e of entries) {
    const parsed = parseEvent(e.fields);
    if (parsed === null) bad += 1;
    else events.push(parsed);
  }
  const last = entries[entries.length - 1]?.id ?? cursor;
  await store.apply(last, aggregate(events), events);
  return { read: entries.length, skippedMalformed: bad, cursor: last };
}

/** Drains the stream; returns total entries consumed. */
export async function drain(
  source: EventSource,
  store: RollupStore,
  batchSize = 1000,
): Promise<number> {
  let total = 0;
  for (;;) {
    const r = await runRollupOnce(source, store, batchSize);
    if (r.read === 0) return total;
    total += r.read;
  }
}
