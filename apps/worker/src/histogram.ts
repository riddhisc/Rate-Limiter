/** Upper bounds in ms; the last bucket is "everything slower". Fixed so histograms can be summed. */
export const LATENCY_BOUNDS_MS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000] as const;
export const HIST_LEN = LATENCY_BOUNDS_MS.length + 1;

export function emptyHist(): number[] {
  return new Array<number>(HIST_LEN).fill(0);
}

export function bucketIndex(latencyMs: number): number {
  const i = LATENCY_BOUNDS_MS.findIndex((b) => latencyMs <= b);
  return i === -1 ? HIST_LEN - 1 : i;
}

export function mergeHist(a: readonly number[], b: readonly number[]): number[] {
  return Array.from({ length: HIST_LEN }, (_, i) => (a[i] ?? 0) + (b[i] ?? 0));
}

/** Approximate quantile: the upper bound of the bucket containing it (last bucket reports 2x the final bound). */
export function quantile(hist: readonly number[], q: number): number {
  const total = hist.reduce((s, n) => s + n, 0);
  if (total === 0) return 0;
  const target = Math.ceil(total * q);
  let seen = 0;
  for (let i = 0; i < HIST_LEN; i++) {
    seen += hist[i] ?? 0;
    if (seen >= target)
      return LATENCY_BOUNDS_MS[i] ?? (LATENCY_BOUNDS_MS[HIST_LEN - 2] ?? 1000) * 2;
  }
  return 0;
}
