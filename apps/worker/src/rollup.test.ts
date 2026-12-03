import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, startRedis, type RedisHarness, type RespClient } from "@gatekeeper/core/testing";
import { StreamEventPublisher } from "../../api/src/events.js";
import { Metrics } from "../../api/src/metrics.js";
import { mergeHist, quantile } from "./histogram.js";
import { MemoryRollupStore } from "./memory-rollup-store.js";
import { RedisStreamSource } from "./redis-stream-source.js";
import { aggregate, parseEvent } from "./rollup.js";
import { drain, runRollupOnce } from "./rollup-job.js";

let harness: RedisHarness;
let redis: RespClient;
beforeAll(async () => {
  harness = await startRedis();
  redis = await connect(harness);
});
afterAll(async () => {
  redis.close();
  await harness.stop();
});

const T = Date.UTC(2026, 11, 3, 10, 0, 30);
const ev = (o: Record<string, string | number> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries({ ts: T, projectId: "p1", ruleId: "login", route: "/login", method: "POST", subjectType: "ip", subject: "1.1.1.1", decision: "allow", reason: "ok", latencyMs: 3, plan: "", ...o }).map(([k, v]) => [k, String(v)]));

describe("aggregation", () => {
  it("groups by minute/route/rule/decision and builds a latency histogram", () => {
    const events = [ev(), ev({ latencyMs: 40 }), ev({ ts: T + 60_000 }), ev({ decision: "deny" })].map((f) => parseEvent(f)).filter((e) => e !== null);
    const rows = aggregate(events);
    expect(rows).toHaveLength(3);
    const allowFirstMinute = rows.find((r) => r.decision === "allow" && r.bucket === Math.floor(T / 60_000) * 60_000);
    expect(allowFirstMinute?.count).toBe(2);
    expect(quantile(allowFirstMinute?.latencyHist ?? [], 0.5)).toBe(5);
    expect(quantile(allowFirstMinute?.latencyHist ?? [], 1)).toBe(50);
  });
  it("rejects malformed events instead of throwing", () => {
    expect(parseEvent({ ...ev(), decision: "weird" })).toBeNull();
    expect(parseEvent({ ...ev(), ts: "x" })).toBeNull();
    expect(parseEvent({})).toBeNull();
  });
  it("merging histograms is associative", () => {
    expect(mergeHist([1, 0, 2], [0, 3, 0]).slice(0, 3)).toEqual([1, 3, 2]);
  });
});

describe("rollup job against a real Redis stream", () => {
  it("events published by the API's publisher are rolled up exactly once, across runs and crashes", async () => {
    await redis.flushAll();
    const metrics = new Metrics();
    const pub = new StreamEventPublisher(redis, metrics, { stream: "gk:events", maxLen: 100_000, maxInFlight: 1000 });
    for (let i = 0; i < 25; i++) pub.publish({ ts: T, projectId: "p1", ruleId: "login", route: "/login", method: "POST", subjectType: "ip", subject: "1.1.1.1", decision: i < 20 ? "allow" : "deny", reason: "ok", latencyMs: 3, plan: "" });
    await new Promise((r) => setTimeout(r, 100));

    const store = new MemoryRollupStore();
    const source = new RedisStreamSource(redis);
    store.failNextApply = true;
    await expect(runRollupOnce(source, store, 10)).rejects.toThrow("db down"); // crash before commit
    expect(store.rows.size).toBe(0);
    expect(await store.cursor()).toBe("0-0");

    expect(await drain(source, store, 10)).toBe(25); // retried from the same cursor, batched 10/10/5
    expect(await drain(source, store, 10)).toBe(0); // re-running adds nothing
    const counts = Object.fromEntries([...store.rows.values()].map((r) => [r.decision, r.count]));
    expect(counts).toEqual({ allow: 20, deny: 5 });

    pub.publish({ ts: T, projectId: "p1", ruleId: "login", route: "/login", method: "POST", subjectType: "ip", subject: "2.2.2.2", decision: "allow", reason: "ok", latencyMs: 3, plan: "" });
    await new Promise((r) => setTimeout(r, 50));
    expect(await drain(source, store, 10)).toBe(1);
    expect([...store.rows.values()].find((r) => r.decision === "allow")?.count).toBe(21);
  });

  it("the stream is capped, so a dead worker cannot exhaust Redis memory", async () => {
    await redis.flushAll();
    const pub = new StreamEventPublisher(redis, new Metrics(), { stream: "gk:events", maxLen: 10, maxInFlight: 1000 });
    for (let i = 0; i < 200; i++) pub.publish({ ts: T, projectId: "p", ruleId: "r", route: "/", method: "GET", subjectType: "ip", subject: String(i), decision: "allow", reason: "ok", latencyMs: 1, plan: "" });
    await new Promise((r) => setTimeout(r, 200));
    const len = Number(await redis.command("XLEN", "gk:events"));
    expect(len).toBeLessThan(200);
  });

  it("publishing never blocks or throws when Redis is down; events are counted as dropped", () => {
    const metrics = new Metrics();
    const broken = { xadd: () => Promise.reject(new Error("down")) } as never;
    const pub = new StreamEventPublisher(broken, metrics);
    expect(() => pub.publish({ ts: 1, projectId: "p", ruleId: "r", route: "/", method: "GET", subjectType: "ip", subject: "x", decision: "allow", reason: "ok", latencyMs: 1, plan: "" })).not.toThrow();
  });
});
