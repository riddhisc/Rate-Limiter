export const ALGORITHM_KINDS = [
  "fixed_window",
  "sliding_window_counter",
  "token_bucket",
  "concurrency",
] as const;

export type AlgorithmKind = (typeof ALGORITHM_KINDS)[number];
