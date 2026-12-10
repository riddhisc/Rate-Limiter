export interface FetchResponse {
  readonly status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<FetchResponse>;

/** Everything the commands touch outside their own arguments, so tests can replace it. */
export interface Io {
  out(line: string): void;
  err(line: string): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: FetchLike;
  now(): number;
}

/** A mistake in how the tool was called. Exit code 2. */
export class UsageError extends Error {}
