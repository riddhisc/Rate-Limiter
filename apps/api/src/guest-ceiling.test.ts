import { describe, expect, it } from "vitest";
import { MemoryLimiter } from "@riddhisc/gatekeeper-core";
import { CheckService } from "./check-service.js";
import { Metrics } from "./metrics.js";
import { makeProject, makeRule } from "./test-support.js";
import type { CheckRequest } from "./types.js";

/** Guest projects share one traffic budget (ADR-022). Normal projects never touch it. */
const req = (value: string): CheckRequest => ({
  subject: { type: "ip", value },
  route: "/api/login",
  method: "POST",
});

function service(limit: number, now: { t: number }) {
  return new CheckService({
    limiter: new MemoryLimiter(() => now.t),
    challengeSecret: "s",
    metrics: new Metrics(),
    clock: () => now.t,
    guestCeiling: { limit, windowMs: 60_000 },
  });
}

describe("guest traffic ceiling", () => {
  it("is shared by all guest projects and refuses once the budget is spent", async () => {
    const now = { t: 1_700_000_000_000 };
    const svc = service(3, now);
    const a = makeProject({ id: "guest-a", guest: true, rules: [makeRule({ limit: 100 })] });
    const b = makeProject({ id: "guest-b", guest: true, rules: [makeRule({ limit: 100 })] });
    expect((await svc.check(a, req("1.1.1.1"))).decision).toBe("allow");
    expect((await svc.check(b, req("2.2.2.2"))).decision).toBe("allow");
    expect((await svc.check(a, req("3.3.3.3"))).decision).toBe("allow");
    const refused = await svc.check(b, req("4.4.4.4"));
    expect(refused.decision).toBe("deny");
    expect(refused.reason).toBe("rate_limited");
    expect(refused.ruleId).toBe("guest-ceiling");
    expect(refused.retryAfterMs).toBeGreaterThan(0);
  });

  it("recovers when the window ends", async () => {
    const now = { t: 1_700_000_000_000 };
    const svc = service(1, now);
    const g = makeProject({ id: "guest-a", guest: true, rules: [makeRule({ limit: 100 })] });
    expect((await svc.check(g, req("1.1.1.1"))).decision).toBe("allow");
    expect((await svc.check(g, req("1.1.1.2"))).decision).toBe("deny");
    now.t += 61_000;
    expect((await svc.check(g, req("1.1.1.3"))).decision).toBe("allow");
  });

  it("does not touch a normal project, and a normal project does not spend the guest budget", async () => {
    const now = { t: 1_700_000_000_000 };
    const svc = service(1, now);
    const normal = makeProject({ id: "real", rules: [makeRule({ limit: 100 })] });
    const guest = makeProject({ id: "guest-a", guest: true, rules: [makeRule({ limit: 100 })] });
    for (let i = 0; i < 20; i++)
      expect((await svc.check(normal, req(`9.9.9.${String(i)}`))).decision).toBe("allow");
    expect((await svc.check(guest, req("1.1.1.1"))).decision).toBe("allow");
  });

  it("still applies the project's own rule to a guest within the budget", async () => {
    const now = { t: 1_700_000_000_000 };
    const svc = service(100, now);
    const g = makeProject({ id: "guest-a", guest: true, rules: [makeRule({ limit: 2 })] });
    expect((await svc.check(g, req("1.1.1.1"))).decision).toBe("allow");
    expect((await svc.check(g, req("1.1.1.1"))).decision).toBe("allow");
    const third = await svc.check(g, req("1.1.1.1"));
    expect(third.decision).toBe("deny");
    expect(third.ruleId).toBe("default");
  });

  it("does not spend the budget on a request that matches no rule", async () => {
    const now = { t: 1_700_000_000_000 };
    const svc = service(1, now);
    const g = makeProject({ id: "guest-a", guest: true, rules: [makeRule({ limit: 100 })] });
    for (let i = 0; i < 5; i++)
      expect((await svc.check(g, { ...req("1.1.1.1"), route: "/other" })).decision).toBe("allow");
    expect((await svc.check(g, req("1.1.1.1"))).decision).toBe("allow");
  });
});
