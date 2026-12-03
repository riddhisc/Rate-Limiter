import net from "node:net";
import type { RedisClient } from "../redis-client.js";

export type RespValue = string | number | null | RespError | RespValue[];
export class RespError extends Error {}

interface Pending {
  resolve: (v: RespValue) => void;
  reject: (e: Error) => void;
}

/** Minimal dependency-free RESP2 client used only by tests so they can run without ioredis. */
export class RespClient implements RedisClient {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending: Pending[] = [];

  private constructor(
    private readonly socket: net.Socket,
    private readonly host: string,
    private readonly port: number,
  ) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    socket.on("error", (e) => {
      for (const p of this.pending.splice(0)) p.reject(e);
    });
  }

  static connect(host: string, port: number): Promise<RespClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port }, () => {
        socket.setNoDelay(true);
        resolve(new RespClient(socket, host, port));
      });
      socket.once("error", reject);
    });
  }

  command(...args: readonly (string | number)[]): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      const parts = args.map((a) => {
        const s = String(a);
        return `$${String(Buffer.byteLength(s))}\r\n${s}\r\n`;
      });
      this.socket.write(`*${String(args.length)}\r\n${parts.join("")}`);
    });
  }

  async evalsha(sha: string, keys: readonly string[], args: readonly string[]): Promise<unknown> {
    return this.command("EVALSHA", sha, keys.length, ...keys, ...args);
  }
  async scriptLoad(source: string): Promise<string> {
    return String(await this.command("SCRIPT", "LOAD", source));
  }
  async get(key: string): Promise<string | null> {
    const v = await this.command("GET", key);
    return v === null ? null : String(v);
  }
  async set(key: string, value: string, pxMs?: number): Promise<void> {
    await (pxMs === undefined
      ? this.command("SET", key, value)
      : this.command("SET", key, value, "PX", pxMs));
  }
  async del(key: string): Promise<void> {
    await this.command("DEL", key);
  }
  async xadd(
    stream: string,
    maxLen: number,
    fields: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.command(
      "XADD",
      stream,
      "MAXLEN",
      "~",
      maxLen,
      "*",
      ...Object.entries(fields).flat(),
    );
  }
  async ping(): Promise<void> {
    await this.command("PING");
  }
  async publish(channel: string, message: string): Promise<void> {
    await this.command("PUBLISH", channel, message);
  }
  /** Opens a dedicated connection in subscriber mode (a RESP connection cannot do both). */
  subscribe(channel: string, handler: (message: string) => void): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port }, () => {
        socket.write(
          `*2\r\n$9\r\nSUBSCRIBE\r\n$${String(Buffer.byteLength(channel))}\r\n${channel}\r\n`,
        );
      });
      let buf: Buffer = Buffer.alloc(0);
      let confirmed = false;
      socket.on("error", reject);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          const parsed = parse(buf, 0);
          if (parsed === null) return;
          buf = buf.subarray(parsed.next);
          const v = parsed.value;
          if (Array.isArray(v) && v[0] === "subscribe" && !confirmed) {
            confirmed = true;
            resolve(() => {
              socket.destroy();
            });
          } else if (Array.isArray(v) && v[0] === "message" && typeof v[2] === "string") {
            handler(v[2]);
          }
        }
      });
    });
  }
  async flushAll(): Promise<void> {
    await this.command("FLUSHALL");
  }
  close(): void {
    this.socket.destroy();
  }

  private drain(): void {
    for (;;) {
      const parsed = parse(this.buffer, 0);
      if (parsed === null) return;
      this.buffer = this.buffer.subarray(parsed.next);
      const waiter = this.pending.shift();
      if (waiter === undefined) return;
      if (parsed.value instanceof RespError) waiter.reject(parsed.value);
      else waiter.resolve(parsed.value);
    }
  }
}

function lineEnd(buf: Buffer, from: number): number {
  return buf.indexOf("\r\n", from, "utf8");
}

function parse(buf: Buffer, at: number): { value: RespValue; next: number } | null {
  if (at >= buf.length) return null;
  const end = lineEnd(buf, at);
  if (end === -1) return null;
  const type = String.fromCharCode(buf[at] ?? 0);
  const line = buf.toString("utf8", at + 1, end);
  const after = end + 2;
  switch (type) {
    case "+":
      return { value: line, next: after };
    case "-":
      return { value: new RespError(line), next: after };
    case ":":
      return { value: Number(line), next: after };
    case "$": {
      const len = Number(line);
      if (len === -1) return { value: null, next: after };
      if (buf.length < after + len + 2) return null;
      return { value: buf.toString("utf8", after, after + len), next: after + len + 2 };
    }
    case "*": {
      const count = Number(line);
      if (count === -1) return { value: null, next: after };
      const items: RespValue[] = [];
      let cursor = after;
      for (let i = 0; i < count; i++) {
        const item = parse(buf, cursor);
        if (item === null) return null;
        items.push(item.value);
        cursor = item.next;
      }
      return { value: items, next: cursor };
    }
    default:
      throw new Error(`bad RESP type ${type}`);
  }
}
