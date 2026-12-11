import type { KeyProjection, RedisClient } from "@riddhisc/gatekeeper-core";
import { CHANNELS, hashApiKey, parseApiKey, readKeyProjection } from "@riddhisc/gatekeeper-core";

export type AuthResult =
  | { readonly ok: true; readonly projection: KeyProjection }
  | { readonly ok: false; readonly reason: "missing" | "malformed" | "unknown" | "revoked" };

interface CacheEntry {
  readonly projection: KeyProjection;
  readonly expiresAt: number;
}

export interface KeyAuthenticatorOptions {
  readonly redis: RedisClient;
  readonly pepper: string;
  /** How long a positive lookup is trusted. This bounds revocation latency. Default 30s. */
  readonly ttlMs?: number;
  /** How long an unknown key is remembered, so junk keys cannot hammer Redis. Default 5s. */
  readonly negativeTtlMs?: number;
  readonly maxEntries?: number;
  /** Cap on remembered unknown keys. Kept apart so junk keys can never push real keys out. */
  readonly maxNegativeEntries?: number;
  readonly clock?: () => number;
}

export class KeyAuthenticator {
  private readonly cache = new Map<string, CacheEntry>();
  /** Unknown-key hashes and when to forget them. Separate from `cache` on purpose. */
  private readonly negative = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;
  private readonly maxEntries: number;
  private readonly maxNegativeEntries: number;
  private readonly clock: () => number;

  constructor(private readonly options: KeyAuthenticatorOptions) {
    this.ttlMs = options.ttlMs ?? 30_000;
    this.negativeTtlMs = options.negativeTtlMs ?? 5000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.maxNegativeEntries = options.maxNegativeEntries ?? 1000;
    this.clock = options.clock ?? Date.now;
  }

  async authenticate(authorization: string | undefined): Promise<AuthResult> {
    if (authorization === undefined || authorization === "")
      return { ok: false, reason: "missing" };
    const match = /^Bearer\s+(\S+)$/i.exec(authorization);
    const raw = match?.[1];
    if (raw === undefined || parseApiKey(raw) === null) return { ok: false, reason: "malformed" };

    const hash = hashApiKey(raw, this.options.pepper);
    const now = this.clock();
    const forgetAt = this.negative.get(hash);
    if (forgetAt !== undefined) {
      if (forgetAt > now) return { ok: false, reason: "unknown" };
      this.negative.delete(hash);
    }
    let entry = this.cache.get(hash);
    if (entry === undefined || entry.expiresAt <= now) {
      const projection = await readKeyProjection(this.options.redis, hash);
      if (projection === null) {
        this.rememberUnknown(hash, now + this.negativeTtlMs);
        return { ok: false, reason: "unknown" };
      }
      entry = { projection, expiresAt: now + this.ttlMs };
      this.remember(hash, entry);
    }
    if (entry.projection.status === "revoked") return { ok: false, reason: "revoked" };
    return { ok: true, projection: entry.projection };
  }

  /** Called when a pub/sub invalidation arrives so revocation is near-instant instead of TTL-bound. */
  invalidate(hash: string): void {
    this.cache.delete(hash);
    this.negative.delete(hash);
  }

  invalidateAll(): void {
    this.cache.clear();
    this.negative.clear();
  }

  private remember(hash: string, entry: CacheEntry): void {
    this.cache.delete(hash);
    this.cache.set(hash, entry);
    if (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private rememberUnknown(hash: string, forgetAt: number): void {
    this.negative.delete(hash);
    this.negative.set(hash, forgetAt);
    if (this.negative.size > this.maxNegativeEntries) {
      const oldest = this.negative.keys().next().value;
      if (oldest !== undefined) this.negative.delete(oldest);
    }
  }

  /**
   * Subscribes to key revocation notices so a revoked key stops working in milliseconds instead of
   * after the cache TTL. Delivery is best effort; the TTL remains the guaranteed upper bound.
   */
  subscribeToInvalidations(onError?: (error: unknown) => void): Promise<() => void> {
    return this.options.redis.subscribe(CHANNELS.keys, (message) => {
      try {
        const { hash } = JSON.parse(message) as { hash?: unknown };
        if (typeof hash === "string") this.invalidate(hash);
      } catch (error) {
        onError?.(error);
      }
    });
  }
}
