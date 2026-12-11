import type { RedisClient } from "@riddhisc/gatekeeper-core";
import type { Redis } from "ioredis";

/** Adapts ioredis to the narrow RedisClient interface. Kept tiny on purpose. */
export class IoRedisClient implements RedisClient {
  constructor(private readonly redis: Redis) {}

  evalsha(sha: string, keys: readonly string[], args: readonly string[]): Promise<unknown> {
    return this.redis.evalsha(sha, keys.length, ...keys, ...args);
  }
  async scriptLoad(source: string): Promise<string> {
    return String(await this.redis.script("LOAD", source));
  }
  get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }
  async set(key: string, value: string, pxMs?: number): Promise<void> {
    await (pxMs === undefined
      ? this.redis.set(key, value)
      : this.redis.set(key, value, "PX", pxMs));
  }
  async del(key: string): Promise<void> {
    await this.redis.del(key);
  }
  async xadd(
    stream: string,
    maxLen: number,
    fields: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.redis.xadd(stream, "MAXLEN", "~", maxLen, "*", ...Object.entries(fields).flat());
  }
  async ping(): Promise<void> {
    await this.redis.ping();
  }
  async publish(channel: string, message: string): Promise<void> {
    await this.redis.publish(channel, message);
  }
  async subscribe(channel: string, handler: (message: string) => void): Promise<() => void> {
    const sub = this.redis.duplicate({ enableOfflineQueue: true, maxRetriesPerRequest: null }); // a connection in subscriber mode cannot run other commands
    sub.on("message", (_channel: string, message: string) => {
      handler(message);
    });
    await sub.subscribe(channel);
    return () => {
      sub.disconnect();
    };
  }
}
