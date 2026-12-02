/** The narrow surface of Redis that Gatekeeper uses. Adapters wrap ioredis (prod) or a RESP client (tests). */
export interface RedisClient {
  evalsha(sha: string, keys: readonly string[], args: readonly string[]): Promise<unknown>;
  scriptLoad(source: string): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, pxMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  xadd(stream: string, maxLen: number, fields: Readonly<Record<string, string>>): Promise<void>;
  ping(): Promise<void>;
  publish(channel: string, message: string): Promise<void>;
  /** Returns an unsubscribe function. Delivery is best effort: always pair with polling. */
  subscribe(channel: string, handler: (message: string) => void): Promise<() => void>;
}

export class StoreUnavailableError extends Error {
  constructor(cause: unknown) {
    super("store_unavailable", { cause });
  }
}
