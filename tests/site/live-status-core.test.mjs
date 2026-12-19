import assert from "node:assert/strict";
import { test } from "node:test";
import { agoText, stripView, summarize } from "../../site/assets/live-status-core.js";

const NOW = 1_000_000;
const row = (ageSeconds, decision) => ({ ts: NOW - ageSeconds * 1000, decision });

test("counts allowed, denied and challenged, and the age of the newest check", () => {
  const s = summarize(
    [row(2, "allow"), row(10, "allow"), row(30, "deny"), row(60, "challenge")],
    NOW,
  );
  assert.equal(s.count, 4);
  assert.equal(s.allowed, 2);
  assert.equal(s.denied, 1);
  assert.equal(s.challenged, 1);
  assert.equal(s.latestAgoSeconds, 2);
  assert.equal(s.windowSeconds, 58);
});

test("an empty or malformed window gives zero, never made-up numbers", () => {
  const empty = {
    count: 0,
    allowed: 0,
    denied: 0,
    challenged: 0,
    latestAgoSeconds: null,
    windowSeconds: 0,
  };
  assert.deepEqual(summarize([], NOW), empty);
  assert.deepEqual(summarize(undefined, NOW), empty);
  assert.deepEqual(summarize("nope", NOW), empty);
  assert.equal(summarize([null, 5, { decision: "allow" }, row(1, "allow")], NOW).count, 1);
});

test("a check dated in the future does not show a negative age", () => {
  assert.equal(summarize([{ ts: NOW + 5000, decision: "allow" }], NOW).latestAgoSeconds, 0);
});

test("ages read naturally", () => {
  assert.equal(agoText(0), "just now");
  assert.equal(agoText(4), "just now");
  assert.equal(agoText(12.9), "12 s ago");
  assert.equal(agoText(125), "2 min ago");
  assert.equal(agoText(7300), "2 h ago");
  assert.equal(agoText(Number.NaN), "just now");
});

test("while the API sleeps the strip says so and shows no numbers", () => {
  assert.equal(stripView("pending", undefined).kind, "waking");
  assert.equal(stripView("pending", { summary: summarize([row(1, "allow")], NOW) }).kind, "waking");
  assert.equal(stripView("unreachable", undefined).kind, "down");
});

test("once online: loading, busy, failed, empty and numbers are all different", () => {
  assert.equal(stripView("online", undefined).kind, "loading");
  assert.equal(stripView("online", { error: "busy" }).kind, "busy");
  assert.equal(stripView("online", { error: "failed" }).kind, "down");
  assert.equal(stripView("online", { summary: summarize([], NOW) }).kind, "empty");
  const view = stripView("online", { summary: summarize([row(1, "allow")], NOW) });
  assert.equal(view.kind, "numbers");
  assert.equal(view.summary.count, 1);
});
