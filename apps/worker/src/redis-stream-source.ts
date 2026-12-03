import type { EventSource, StreamEntry } from "./rollup-job.js";

export interface RawRedis {
  command(...args: readonly (string | number)[]): Promise<unknown>;
}

/** XRANGE with an exclusive start. Works with any client exposing a raw command (RespClient, ioredis `call`). */
export class RedisStreamSource implements EventSource {
  constructor(
    private readonly redis: RawRedis,
    private readonly stream = "gk:events",
  ) {}

  async readAfter(afterId: string, count: number): Promise<readonly StreamEntry[]> {
    const start = afterId === "0-0" ? "-" : `(${afterId}`;
    const reply = await this.redis.command("XRANGE", this.stream, start, "+", "COUNT", count);
    if (!Array.isArray(reply)) return [];
    return reply.flatMap((item): StreamEntry[] => {
      if (!Array.isArray(item)) return [];
      const [id, flat] = item as [unknown, unknown];
      if (typeof id !== "string" || !Array.isArray(flat)) return [];
      const fields: Record<string, string> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) fields[String(flat[i])] = String(flat[i + 1]);
      return [{ id, fields }];
    });
  }
}
