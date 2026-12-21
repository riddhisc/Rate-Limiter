/** Makes an untrusted header value safe to put in one log line: printable ASCII only, cut short. */
export function sanitizeForLog(value: string | undefined, max = 100): string {
  if (value === undefined) return "(none)";
  // Control characters (new lines above all) would let a visitor forge log lines; anything outside
  // printable ASCII is replaced too, so the line is the same in every log viewer.
  const clean = value.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > max ? `${clean.slice(0, max)}...(${String(clean.length)} chars)` : clean;
}

/**
 * Logs a refused write origin at most once per interval for each distinct value, so a page full of
 * retries (or a scanner) cannot flood the log, and never writes anything but the two sanitised
 * header values: no cookies, no body, no address. The number of values it remembers is bounded.
 */
export class RefusalLog {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly write: (line: string) => void,
    private readonly clock: () => number,
    private readonly intervalMs = 60_000,
    private readonly maxValues = 100,
  ) {}

  /** Returns true when a line was written. */
  note(origin: string | undefined, fetchSite: string | undefined): boolean {
    const key = `origin=${sanitizeForLog(origin)} sec-fetch-site=${sanitizeForLog(fetchSite, 20)}`;
    const now = this.clock();
    const last = this.seen.get(key);
    if (last !== undefined && now - last < this.intervalMs) return false;
    this.seen.delete(key);
    if (this.seen.size >= this.maxValues) {
      for (const [k, at] of this.seen) if (now - at >= this.intervalMs) this.seen.delete(k);
      while (this.seen.size >= this.maxValues) {
        const oldest = this.seen.keys().next().value;
        if (oldest === undefined) break;
        this.seen.delete(oldest);
      }
    }
    this.seen.set(key, now);
    this.write(`refused a write: ${key}`);
    return true;
  }
}
