import { describe, expect, it } from "vitest";
import { CircuitBreaker } from "./breaker.js";

describe("CircuitBreaker", () => {
  it("opens after the threshold, probes once after resetMs, closes on success", () => {
    let now = 0;
    const b = new CircuitBreaker({ failureThreshold: 3, resetMs: 1000, clock: () => now });
    for (let i = 0; i < 2; i++) b.recordFailure();
    expect(b.state).toBe("closed");
    b.recordFailure();
    expect(b.state).toBe("open");
    expect(b.canAttempt()).toBe(false);
    now = 999;
    expect(b.canAttempt()).toBe(false);
    now = 1000;
    expect(b.canAttempt()).toBe(true); // the probe
    expect(b.state).toBe("half_open");
    expect(b.canAttempt()).toBe(false); // everyone else keeps skipping
    b.recordSuccess();
    expect(b.state).toBe("closed");
    expect(b.canAttempt()).toBe(true);
  });

  it("a failed probe re-opens immediately", () => {
    let now = 0;
    const b = new CircuitBreaker({ failureThreshold: 1, resetMs: 100, clock: () => now });
    b.recordFailure();
    now = 100;
    expect(b.canAttempt()).toBe(true);
    b.recordFailure();
    expect(b.state).toBe("open");
    now = 150;
    expect(b.canAttempt()).toBe(false);
  });

  it("success resets the consecutive-failure count", () => {
    const b = new CircuitBreaker({ failureThreshold: 3 });
    b.recordFailure();
    b.recordFailure();
    b.recordSuccess();
    b.recordFailure();
    b.recordFailure();
    expect(b.state).toBe("closed");
  });
});
