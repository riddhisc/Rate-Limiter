import { describe, expect, it } from "vitest";
import {
  HttpNotifier,
  MemoryFiredStore,
  evaluate,
  runAlerts,
  signWebhook,
  verifyWebhook,
  type AlertChannel,
  type AlertRule,
  type Notifier,
} from "./alerts.js";
import { emptyHist } from "./histogram.js";
import type { RollupRow } from "./rollup.js";

const NOW = Date.UTC(2026, 11, 3, 10, 5, 0);
const row = (o: Partial<RollupRow>): RollupRow => ({
  bucket: NOW - 60_000,
  projectId: "p1",
  route: "/login",
  ruleKey: "login",
  decision: "allow",
  count: 1,
  latencyHist: emptyHist(),
  ...o,
});
const rule = (o: Partial<AlertRule> = {}): AlertRule => ({
  id: "a1",
  projectId: "p1",
  name: "Login attack",
  minBlocked: 50,
  windowMinutes: 5,
  cooldownMs: 600_000,
  channels: [{ type: "slack", url: "https://hooks.example/x" }],
  ...o,
});

describe("evaluate", () => {
  it("fires on count and ratio, ignores other projects and old buckets", () => {
    const rows = [
      row({ decision: "deny", count: 60 }),
      row({ count: 40 }),
      row({ projectId: "p2", decision: "deny", count: 999 }),
      row({ bucket: NOW - 3_600_000, decision: "deny", count: 999 }),
    ];
    expect(evaluate(rule(), rows, NOW)).toMatchObject({ blocked: 60, total: 100 });
    expect(evaluate(rule({ minBlockedRatio: 0.7 }), rows, NOW)).toBeNull();
    expect(evaluate(rule({ minBlocked: 61 }), rows, NOW)).toBeNull();
  });
});

describe("webhook signing", () => {
  it("verifies, rejects tampering, wrong secret and stale timestamps", () => {
    const h = signWebhook("s", '{"a":1}', 1000);
    expect(verifyWebhook("s", '{"a":1}', h, 1100)).toBe(true);
    expect(verifyWebhook("s", '{"a":2}', h, 1100)).toBe(false);
    expect(verifyWebhook("x", '{"a":1}', h, 1100)).toBe(false);
    expect(verifyWebhook("s", '{"a":1}', h, 5000)).toBe(false);
    expect(verifyWebhook("s", '{"a":1}', "garbage", 1100)).toBe(false);
  });
  it("HttpNotifier posts a signed body to webhooks and a text body to Slack", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const n = new HttpNotifier({
      clock: () => 2_000_000,
      urlGuard: () => Promise.resolve(),
      fetch: (u, init) => {
        calls.push({
          url: String(u),
          headers: init?.headers as Record<string, string>,
          body: String(init?.body),
        });
        return Promise.resolve(new Response("ok"));
      },
    });
    const event = {
      ruleId: "a1",
      projectId: "p1",
      name: "n",
      blocked: 5,
      total: 9,
      windowMinutes: 5,
      firedAt: 1,
    };
    await n.send({ type: "webhook", url: "https://w", secret: "sec" }, event);
    await n.send({ type: "slack", url: "https://s" }, event);
    expect(
      verifyWebhook(
        "sec",
        calls[0]?.body ?? "",
        calls[0]?.headers["gatekeeper-signature"] ?? "",
        2000,
      ),
    ).toBe(true);
    expect(typeof (JSON.parse(calls[1]?.body ?? "{}") as { text?: unknown }).text).toBe("string");
  });
});

describe("runAlerts", () => {
  const rows = [row({ decision: "deny", count: 80 })];
  const recording = (failFor?: AlertChannel["type"]): Notifier & { sent: string[] } => {
    const sent: string[] = [];
    return {
      sent,
      send: (c) =>
        c.type === failFor
          ? Promise.reject(new Error("boom"))
          : (sent.push(c.type), Promise.resolve()),
    };
  };
  it("fires once, then respects the cooldown, then fires again", async () => {
    const fired = new MemoryFiredStore();
    const notifier = recording();
    expect((await runAlerts([rule()], rows, { notifier, fired, nowMs: NOW })).fired).toHaveLength(
      1,
    );
    expect(
      (await runAlerts([rule()], rows, { notifier, fired, nowMs: NOW + 60_000 })).fired,
    ).toHaveLength(0);
    expect(
      (
        await runAlerts([rule()], [row({ bucket: NOW + 600_000, decision: "deny", count: 80 })], {
          notifier,
          fired,
          nowMs: NOW + 660_000,
        })
      ).fired,
    ).toHaveLength(1);
    expect(notifier.sent).toEqual(["slack", "slack"]);
  });
  it("one failing channel does not block the others; all failing means retry next tick", async () => {
    const r = rule({
      channels: [
        { type: "slack", url: "u" },
        { type: "email", to: "a@b.c" },
      ],
    });
    const fired = new MemoryFiredStore();
    const partial = await runAlerts([r], rows, { notifier: recording("slack"), fired, nowMs: NOW });
    expect(partial.fired).toHaveLength(1);
    expect(partial.failures).toEqual([{ ruleId: "a1", channel: "slack", error: "boom" }]);

    const none = new MemoryFiredStore();
    const allFail: Notifier = { send: () => Promise.reject(new Error("down")) };
    expect(
      (await runAlerts([r], rows, { notifier: allFail, fired: none, nowMs: NOW })).fired,
    ).toHaveLength(0);
    expect(await none.lastFired("a1")).toBeUndefined();
  });
});
