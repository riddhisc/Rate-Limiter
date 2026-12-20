import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUDGET_MS,
  SERVICES,
  SLOW_AFTER_MS,
  backoffMs,
  chipView,
  describe,
  probe,
} from "../../site/assets/warmup-core.js";

/** A fake clock: sleeping advances it, so a 90 second budget takes no real time. */
function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

test("backoff grows 1, 2, 3, 5, 8 seconds and then stays at 10", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 20].map(backoffMs),
    [1000, 2000, 3000, 5000, 8000, 10000, 10000, 10000],
  );
});

test("a service that answers at once is online and is asked only once", async () => {
  const c = clock();
  let calls = 0;
  const urls = [];
  const result = await probe("https://x.example", {
    fetchFn: (url, init) => {
      calls += 1;
      urls.push([url, init.mode, init.credentials]);
      return Promise.resolve({ type: "opaque" });
    },
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.state, "online");
  assert.equal(calls, 1);
  assert.deepEqual(urls[0], ["https://x.example/healthz", "no-cors", "omit"]);
});

test("a sleeping service that wakes after a few failures is online, with the waiting counted", async () => {
  const c = clock();
  let calls = 0;
  const result = await probe("https://x.example", {
    fetchFn: () => {
      calls += 1;
      return calls < 4 ? Promise.reject(new TypeError("network")) : Promise.resolve({});
    },
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.state, "online");
  assert.equal(calls, 4);
  assert.equal(result.elapsedMs, 1000 + 2000 + 3000);
});

test("a service that never answers is unreachable once the budget is spent, never earlier", async () => {
  const c = clock();
  let calls = 0;
  const result = await probe("https://x.example", {
    fetchFn: () => {
      calls += 1;
      return Promise.reject(new TypeError("network"));
    },
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.state, "unreachable");
  assert.ok(result.elapsedMs <= BUDGET_MS, "does not run past the budget");
  assert.ok(result.elapsedMs >= BUDGET_MS - 10000, "uses nearly all of it");
  assert.ok(calls > 5);
});

test("a hung request is cut off by the attempt timeout and retried", async () => {
  const c = clock();
  let calls = 0;
  const result = await probe("https://x.example", {
    attemptTimeoutMs: 5,
    fetchFn: (_url, init) => {
      calls += 1;
      if (calls === 1)
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      return Promise.resolve({});
    },
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.state, "online");
  assert.equal(calls, 2);
});

test("labels: checking, then waking with the elapsed seconds, then online or unreachable", () => {
  assert.deepEqual(describe("API", "pending", 0), { kind: "checking", text: "API checking" });
  assert.deepEqual(describe("API", "pending", SLOW_AFTER_MS - 1).kind, "checking");
  assert.deepEqual(describe("API", "pending", 23400), {
    kind: "waking",
    text: "API waking up (about a minute) · 23 s",
  });
  assert.deepEqual(describe("Dashboard", "online", 99999), {
    kind: "online",
    text: "Dashboard online",
  });
  assert.deepEqual(describe("Dashboard", "unreachable", 99999), {
    kind: "down",
    text: "Dashboard unreachable",
  });
});

test("the two services are the API and the dashboard, on https", () => {
  assert.deepEqual(
    SERVICES.map((s) => s.id),
    ["api", "dashboard"],
  );
  for (const s of SERVICES) assert.match(s.origin, /^https:\/\/[a-z0-9.-]+$/);
});

test("the header chip is hidden while a service is online or just being checked", () => {
  assert.equal(chipView("API", "online", 500).visible, false);
  assert.equal(chipView("API", "online", 60000).visible, false);
  assert.equal(chipView("Dashboard", "pending", 0).visible, false);
  assert.equal(chipView("Dashboard", "pending", SLOW_AFTER_MS - 1).visible, false);
});

test("the header chip appears when a service is waking up, with no running seconds in its text", () => {
  const early = chipView("API", "pending", SLOW_AFTER_MS);
  const late = chipView("API", "pending", 41000);
  assert.deepEqual([early.visible, early.kind, early.text], [true, "waking", "API waking up"]);
  assert.equal(late.text, early.text, "text must not change every second (it is a live region)");
  assert.match(late.title, /41 s/);
  assert.match(late.title, /about a minute/);
});

test("the header chip names the service that did not answer", () => {
  const view = chipView("Dashboard", "unreachable", 90000);
  assert.deepEqual([view.visible, view.kind, view.text], [true, "down", "Dashboard unreachable"]);
  assert.match(view.title, /Try again in a minute/);
});
