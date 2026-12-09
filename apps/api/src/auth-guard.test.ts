import { describe, expect, it } from "vitest";
import { AuthFailureGuard } from "./auth-guard.js";

describe("AuthFailureGuard", () => {
  const make = (over: Partial<ConstructorParameters<typeof AuthFailureGuard>[0]> = {}) => {
    let now = 1_000_000;
    const guard = new AuthFailureGuard({ limit: 3, windowMs: 60_000, clock: () => now, ...over });
    return {
      guard,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };

  it("lets an address through until it has failed `limit` times, then blocks until the window ends", () => {
    const { guard, advance } = make();
    for (let i = 0; i < 3; i++) {
      expect(guard.blockedFor("1.1.1.1")).toBe(0);
      guard.recordFailure("1.1.1.1");
    }
    expect(guard.blockedFor("1.1.1.1")).toBe(60_000);
    advance(45_000);
    expect(guard.blockedFor("1.1.1.1")).toBe(15_000);
    advance(15_000);
    expect(guard.blockedFor("1.1.1.1")).toBe(0);
  });

  it("tracks addresses independently and starts a fresh window after expiry", () => {
    const { guard, advance } = make();
    for (let i = 0; i < 3; i++) guard.recordFailure("1.1.1.1");
    expect(guard.blockedFor("2.2.2.2")).toBe(0);
    advance(60_001);
    guard.recordFailure("1.1.1.1");
    expect(guard.blockedFor("1.1.1.1")).toBe(0);
  });

  it("is off when the limit is 0", () => {
    const { guard } = make({ limit: 0 });
    for (let i = 0; i < 50; i++) guard.recordFailure("1.1.1.1");
    expect(guard.blockedFor("1.1.1.1")).toBe(0);
  });

  it("caps how many addresses it tracks", () => {
    const { guard } = make({ limit: 1, maxKeys: 3 });
    for (const ip of ["a", "b", "c", "d"]) guard.recordFailure(ip);
    expect(guard.blockedFor("a")).toBe(0); // evicted
    expect(guard.blockedFor("d")).toBeGreaterThan(0);
  });
});
