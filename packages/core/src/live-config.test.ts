import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisDataPlanePublisher } from "./data-plane-publisher.js";
import { snapshotKey, versionKey, type ProjectConfig } from "./config.js";
import { LiveConfig } from "./live-config.js";
import { connect, startRedis, type RedisHarness } from "./test-support/redis-harness.js";
import type { RespClient } from "./test-support/resp-client.js";
import { NO_PENALTY } from "./test-support/specs.js";

let harness: RedisHarness;
let redis: RespClient;
const RUN = Date.now().toString(36);

beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
});
afterAll(async () => {
  redis.close();
  await harness.stop();
});

const config = (id: string, version: number, limit: number): ProjectConfig => ({
  id,
  name: id,
  version,
  failMode: "open",
  trustedProxyDepth: 0,
  allowlist: [],
  denylist: [],
  rules: [
    {
      id: "r",
      routes: ["/x"],
      algorithm: "fixed_window",
      limit,
      windowMs: 60_000,
      burst: 0,
      leaseTtlMs: 1000,
      penalty: NO_PENALTY,
    },
  ],
});
const limitOf = async (live: LiveConfig, id: string): Promise<number | undefined> =>
  (await live.get(id))?.rules[0]?.limit;
const until = async (fn: () => Promise<boolean>, timeoutMs: number): Promise<number> => {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs)
      throw new Error(`condition not met within ${String(timeoutMs)}ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return Date.now() - start;
};

describe("LiveConfig propagation", () => {
  it("loads lazily and returns undefined for unknown projects", async () => {
    const live = new LiveConfig({ redis, pollMs: 60_000 });
    await live.start();
    try {
      expect(await live.get(`nope-${RUN}`)).toBeUndefined();
      await new RedisDataPlanePublisher(redis).publishSnapshot(config(`lazy-${RUN}`, 1, 5));
      expect(await limitOf(live, `lazy-${RUN}`)).toBe(5);
    } finally {
      live.stop();
    }
  });

  it("pub/sub delivers a new version in milliseconds, with a slow poll that could not have done it", async () => {
    const id = `ps-${RUN}`;
    const pub = new RedisDataPlanePublisher(redis);
    const live = new LiveConfig({ redis, pollMs: 60_000 });
    await live.start();
    try {
      await pub.publishSnapshot(config(id, 1, 2));
      expect(await limitOf(live, id)).toBe(2);
      await pub.publishSnapshot(config(id, 2, 10));
      const ms = await until(async () => (await limitOf(live, id)) === 10, 2000);
      expect(ms).toBeLessThan(500);
    } finally {
      live.stop();
    }
  });

  it("a lost pub/sub message is recovered by the version poll", async () => {
    const id = `poll-${RUN}`;
    const live = new LiveConfig({ redis, pollMs: 100 });
    await live.start();
    try {
      await new RedisDataPlanePublisher(redis).publishSnapshot(config(id, 1, 2));
      expect(await limitOf(live, id)).toBe(2);
      // Write v2 directly, with NO notification: simulates a dropped message or a subscriber reconnect gap.
      await redis.set(snapshotKey(id), JSON.stringify(config(id, 2, 99)));
      await redis.set(versionKey(id), "2");
      const ms = await until(async () => (await limitOf(live, id)) === 99, 3000);
      expect(ms).toBeLessThan(1000);
    } finally {
      live.stop();
    }
  });

  it("never moves backwards on stale or reordered messages", async () => {
    const id = `ord-${RUN}`;
    const pub = new RedisDataPlanePublisher(redis);
    const live = new LiveConfig({ redis, pollMs: 60_000 });
    await live.start();
    try {
      await pub.publishSnapshot(config(id, 5, 50));
      expect(await limitOf(live, id)).toBe(50);
      await redis.set(snapshotKey(id), JSON.stringify(config(id, 4, 40))); // an older snapshot arrives late
      await redis.publish("gk:events:config", JSON.stringify({ projectId: id, version: 6 }));
      await new Promise((r) => setTimeout(r, 100));
      expect(await limitOf(live, id)).toBe(50);
    } finally {
      live.stop();
    }
  });

  it("keeps serving the last known config when Redis errors, and reports it", async () => {
    const id = `err-${RUN}`;
    let broken = false;
    const flaky = new Proxy(redis, {
      get(target, prop, receiver) {
        const v: unknown = Reflect.get(target, prop, receiver);
        if (prop === "get" && broken) return () => Promise.reject(new Error("redis down"));
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const errors: unknown[] = [];
    const live = new LiveConfig({ redis: flaky, pollMs: 50, onError: (e) => errors.push(e) });
    await live.start();
    try {
      await new RedisDataPlanePublisher(redis).publishSnapshot(config(id, 1, 3));
      expect(await limitOf(live, id)).toBe(3);
      broken = true;
      await new Promise((r) => setTimeout(r, 200));
      expect(await limitOf(live, id)).toBe(3);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      live.stop();
    }
  });
});
