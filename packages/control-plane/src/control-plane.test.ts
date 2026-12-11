import { describe, expect, it } from "vitest";
import { hashApiKey } from "@riddhisc/gatekeeper-core";
import {
  ConflictError,
  ForbiddenError,
  IdempotencyConflictError,
  NotFoundError,
  PreconditionFailedError,
  PreconditionRequiredError,
  RateLimitedError,
  ValidationFailedError,
} from "./types.js";
import { makeWorld, RULE } from "./test-support.js";

describe("roles", () => {
  it("viewer reads, admin writes, owner manages members and deletes", async () => {
    const w = await makeWorld();
    expect((await w.cp.listProjects(w.viewerA)).length).toBe(1);
    await expect(w.cp.createProject(w.viewerA, { slug: "x", name: "X" })).rejects.toThrow(
      ForbiddenError,
    );
    await expect(
      w.cp.createApiKey(w.viewerA, w.projectA.id, { label: "k", scopes: ["check"] }),
    ).rejects.toThrow(ForbiddenError);
    await expect(w.cp.deleteProject(w.adminA, w.projectA.id)).rejects.toThrow(ForbiddenError);
    await expect(w.cp.setMember(w.adminA, "someone", "owner")).rejects.toThrow(ForbiddenError);
    await expect(w.cp.listAudit(w.viewerA)).rejects.toThrow(ForbiddenError);
    expect((await w.cp.listAudit(w.adminA)).length).toBeGreaterThan(0);
    await w.cp.setMember(w.ownerA, "newbie", "viewer");
    await w.cp.deleteProject(w.ownerA, w.projectA.id);
    await expect(w.cp.getProject(w.ownerA, w.projectA.id)).rejects.toThrow(NotFoundError);
  });

  it("the caller cannot claim a role: membership is re-read from the store", async () => {
    const w = await makeWorld();
    const sneaky = { ...w.viewerA, role: "owner" } as typeof w.viewerA;
    await expect(w.cp.deleteProject(sneaky, w.projectA.id)).rejects.toThrow(ForbiddenError);
    await w.cp.removeMember(w.ownerA, "viewerA");
    await expect(w.cp.listProjects(w.viewerA)).rejects.toThrow(ForbiddenError); // removed members lose access immediately
  });

  it("an organization always keeps one owner", async () => {
    const w = await makeWorld();
    await expect(w.cp.setMember(w.ownerA, "ownerA", "admin")).rejects.toThrow(ConflictError);
    await expect(w.cp.removeMember(w.ownerA, "ownerA")).rejects.toThrow(ConflictError);
  });
});

describe("API keys", () => {
  it("shows the key once, stores only an HMAC, and publishes the projection by hash", async () => {
    const w = await makeWorld();
    const { key, apiKey, propagation } = await w.cp.createApiKey(w.adminA, w.projectA.id, {
      label: "prod",
      scopes: ["check"],
    });
    expect(key).toMatch(/^gk_live_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    expect(propagation).toBe("published");
    const hash = hashApiKey(key, "pepper");
    expect(w.publisher.projections).toEqual([
      {
        hash,
        projection: {
          keyId: apiKey.id,
          projectId: w.projectA.id,
          scopes: ["check"],
          status: "active",
        },
      },
    ]);
    const listed = JSON.stringify(await w.cp.listApiKeys(w.viewerA, w.projectA.id));
    expect(listed).not.toContain(key);
    expect(listed).not.toContain(hash);
    const everything = JSON.stringify([await w.cp.listAudit(w.ownerA, 200), w.publisher.snapshots]);
    expect(everything).not.toContain(key);
    expect(everything).not.toContain(hash);
    expect(everything).toContain(apiKey.prefix);
  });

  it("validates scopes and label, and limits active keys", async () => {
    const w = await makeWorld();
    await expect(
      w.cp.createApiKey(w.adminA, w.projectA.id, { label: "k", scopes: [] }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      w.cp.createApiKey(w.adminA, w.projectA.id, { label: "k", scopes: ["admin"] }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      w.cp.createApiKey(w.adminA, w.projectA.id, { label: "x".repeat(81), scopes: ["check"] }),
    ).rejects.toThrow(ValidationFailedError);
    for (let i = 0; i < 20; i++)
      await w.cp.createApiKey(w.adminA, w.projectA.id, {
        label: `k${String(i)}`,
        scopes: ["check"],
      });
    await expect(
      w.cp.createApiKey(w.adminA, w.projectA.id, { label: "21st", scopes: ["check"] }),
    ).rejects.toThrow(ConflictError);
  });

  it("revoking removes the key from the data plane", async () => {
    const w = await makeWorld();
    const { key, apiKey } = await w.cp.createApiKey(w.adminA, w.projectA.id, {
      label: "k",
      scopes: ["check"],
    });
    await w.cp.revokeApiKey(w.adminA, w.projectA.id, apiKey.id);
    expect(w.publisher.revoked).toEqual([hashApiKey(key, "pepper")]);
    expect((await w.cp.listApiKeys(w.adminA, w.projectA.id))[0]?.status).toBe("revoked");
    await w.cp.revokeApiKey(w.adminA, w.projectA.id, apiKey.id); // idempotent
    expect(w.publisher.revoked).toHaveLength(1);
  });

  it("rotation: both keys work during the grace period, then the old one is revoked automatically", async () => {
    const w = await makeWorld();
    const first = await w.cp.createApiKey(w.adminA, w.projectA.id, {
      label: "prod",
      scopes: ["check"],
    });
    const rotated = await w.cp.rotateApiKey(w.adminA, w.projectA.id, first.apiKey.id);
    expect(rotated.key).not.toBe(first.key);
    expect(rotated.oldKeyValidUntil).toBe(w.clock.now + 1000);
    expect(w.publisher.projections).toHaveLength(2);
    expect(w.publisher.revoked).toHaveLength(0);
    await expect(w.cp.rotateApiKey(w.adminA, w.projectA.id, first.apiKey.id)).rejects.toThrow(
      ConflictError,
    );
    expect(await w.cp.systemFinalizeRotations()).toBe(0); // grace period not over
    w.clock.now += 1001;
    expect(await w.cp.systemFinalizeRotations()).toBe(1);
    expect(w.publisher.revoked).toEqual([hashApiKey(first.key, "pepper")]);
    const states = Object.fromEntries(
      (await w.cp.listApiKeys(w.adminA, w.projectA.id)).map((k) => [k.id, k.status]),
    );
    expect(states).toEqual({ [first.apiKey.id]: "revoked", [rotated.apiKey.id]: "active" });
    const audit = await w.cp.listAudit(w.adminA, 5);
    expect(audit.some((a) => a.actorId === "system" && a.action === "key.revoke")).toBe(true);
  });
});

describe("versioned, idempotent rule updates", () => {
  it("create then update with If-Match produces versions and an audit diff", async () => {
    const w = await makeWorld();
    const created = await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    expect(created.rule.version).toBe(1);
    const updated = await w.cp.updateRule(
      w.adminA,
      w.projectA.id,
      "login",
      { ...RULE, limit: 10 },
      { ifMatch: 1 },
    );
    expect(updated.rule.version).toBe(2);
    expect(updated.configVersion).toBeGreaterThan(created.configVersion);
    expect(
      (await w.cp.listRuleVersions(w.viewerA, w.projectA.id, "login")).map((v) => v.spec.limit),
    ).toEqual([5, 10]);
    const entry = (await w.cp.listAudit(w.adminA, 1))[0];
    expect(entry).toMatchObject({ action: "rule.update", actorId: "adminA" });
    expect(JSON.stringify(entry?.diff)).toContain('"limit":10');
  });

  it("requires If-Match (428) and rejects stale versions (412) with the current version", async () => {
    const w = await makeWorld();
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    await expect(
      w.cp.updateRule(w.adminA, w.projectA.id, "login", { ...RULE, limit: 9 }, {}),
    ).rejects.toThrow(PreconditionRequiredError);
    await w.cp.updateRule(w.adminA, w.projectA.id, "login", { ...RULE, limit: 9 }, { ifMatch: 1 });
    const err = await w.cp
      .updateRule(w.adminA, w.projectA.id, "login", { ...RULE, limit: 7 }, { ifMatch: 1 })
      .catch((e: unknown) => e);
    expect(err instanceof PreconditionFailedError).toBe(true);
    expect((err as PreconditionFailedError).currentVersion).toBe(2);
  });

  it("two concurrent edits of the same version: exactly one wins", async () => {
    const w = await makeWorld();
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    const results = await Promise.allSettled([
      w.cp.updateRule(w.adminA, w.projectA.id, "login", { ...RULE, limit: 11 }, { ifMatch: 1 }),
      w.cp.updateRule(w.ownerA, w.projectA.id, "login", { ...RULE, limit: 12 }, { ifMatch: 1 }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect((await w.cp.getRule(w.adminA, w.projectA.id, "login")).version).toBe(2);
  });

  it("an Idempotency-Key replays the original result without a new version, and rejects a different body", async () => {
    const w = await makeWorld();
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    const first = await w.cp.updateRule(
      w.adminA,
      w.projectA.id,
      "login",
      { ...RULE, limit: 8 },
      { ifMatch: 1, idempotencyKey: "req-1" },
    );
    const auditCount = (await w.cp.listAudit(w.adminA, 200)).length;
    const snapshots = w.publisher.snapshots.length;
    const replay = await w.cp.updateRule(
      w.adminA,
      w.projectA.id,
      "login",
      { ...RULE, limit: 8 },
      { ifMatch: 1, idempotencyKey: "req-1" },
    ); // If-Match is stale now, replay still succeeds
    expect(replay).toMatchObject({
      replayed: true,
      rule: { version: first.rule.version },
      configVersion: first.configVersion,
    });
    expect((await w.cp.listAudit(w.adminA, 200)).length).toBe(auditCount);
    expect(w.publisher.snapshots.length).toBe(snapshots);
    await expect(
      w.cp.updateRule(
        w.adminA,
        w.projectA.id,
        "login",
        { ...RULE, limit: 99 },
        { ifMatch: 1, idempotencyKey: "req-1" },
      ),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  it("saving an unchanged rule creates no version and does not propagate", async () => {
    const w = await makeWorld();
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    const before = w.publisher.snapshots.length;
    const same = await w.cp.updateRule(
      w.adminA,
      w.projectA.id,
      "login",
      { ...RULE },
      { ifMatch: 1 },
    );
    expect(same.rule.version).toBe(1);
    expect(w.publisher.snapshots.length).toBe(before);
  });

  it("rejects invalid rules with field paths, mismatched ids, duplicates and unknown rules", async () => {
    const w = await makeWorld();
    const err = await w.cp
      .createRule(w.adminA, w.projectA.id, { ...RULE, limit: -1, algoritm: "x" })
      .catch((e: unknown) => e);
    expect(err instanceof ValidationFailedError).toBe(true);
    expect((err as ValidationFailedError).issues.map((i) => i.path)).toContain("limit");
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    await expect(w.cp.createRule(w.adminA, w.projectA.id, RULE)).rejects.toThrow(ConflictError);
    await expect(
      w.cp.updateRule(w.adminA, w.projectA.id, "other", RULE, { ifMatch: 1 }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      w.cp.updateRule(w.adminA, w.projectA.id, "ghost", { ...RULE, id: "ghost" }, { ifMatch: 1 }),
    ).rejects.toThrow(NotFoundError);
  });
});

describe("propagation to the data plane (transactional outbox)", () => {
  it("publishes the full versioned snapshot after each change", async () => {
    const w = await makeWorld();
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    await w.cp.setLists(w.adminA, w.projectA.id, {
      allowlist: [{ type: "ip", value: "10.0.0.0/8" }],
      denylist: [],
    });
    const last = w.publisher.snapshots.at(-1);
    expect(last).toMatchObject({
      id: w.projectA.id,
      failMode: "open",
      allowlist: [{ type: "ip", value: "10.0.0.0/8" }],
    });
    expect(last?.rules.map((r) => r.id)).toEqual(["login"]);
    const versions = w.publisher.snapshots.map((s) => s.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it("a Redis outage delays propagation but never loses the change; the latest snapshot wins on retry", async () => {
    const w = await makeWorld();
    w.publisher.failing = true;
    const a = await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    const b = await w.cp.updateRule(
      w.adminA,
      w.projectA.id,
      "login",
      { ...RULE, limit: 50 },
      { ifMatch: 1 },
    );
    expect([a.propagation, b.propagation]).toEqual(["pending", "pending"]); // saved in Postgres, just not delivered yet
    expect((await w.cp.getRule(w.adminA, w.projectA.id, "login")).spec.limit).toBe(50);
    w.publisher.failing = false;
    const snapshotsBefore = w.publisher.snapshots.length;
    expect(await w.cp.flush(null)).toBe("published");
    expect(w.publisher.snapshots).toHaveLength(snapshotsBefore + 1); // superseded snapshots are skipped
    expect(w.publisher.snapshots.at(-1)?.rules[0]?.limit).toBe(50);
    expect(await w.cp.flush(null)).toBe("published");
    expect(w.publisher.snapshots).toHaveLength(snapshotsBefore + 1); // nothing is delivered twice
  });

  it("deleting a project revokes its keys and empties its snapshot", async () => {
    const w = await makeWorld();
    const { key } = await w.cp.createApiKey(w.adminA, w.projectA.id, {
      label: "k",
      scopes: ["check"],
    });
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    await w.cp.deleteProject(w.ownerA, w.projectA.id);
    expect(w.publisher.revoked).toContain(hashApiKey(key, "pepper"));
    expect(w.publisher.snapshots.at(-1)?.rules).toEqual([]);
  });
});

describe("lists, simulation, onboarding, rate limiting", () => {
  it("validates list entries", async () => {
    const w = await makeWorld();
    const bad = {
      allowlist: [
        { type: "ip" as const, value: "999.1.1.1" },
        { type: "ip" as const, value: "10.0.0.0/40" },
      ],
      denylist: [],
    };
    await expect(w.cp.setLists(w.adminA, w.projectA.id, bad)).rejects.toThrow(
      ValidationFailedError,
    );
    await w.cp.setLists(w.adminA, w.projectA.id, {
      allowlist: [{ type: "ip", value: "2001:db8::/32" }],
      denylist: [{ type: "user", value: "u_bad" }],
    });
  });

  it("'test this rule' simulates without saving or publishing, and is available to viewers", async () => {
    const w = await makeWorld();
    const published = w.publisher.calls;
    const r = await w.cp.simulate(w.viewerA, w.projectA.id, RULE, {
      pattern: "attack",
      subjects: 3,
      durationMs: 60_000,
      ratePerSecond: 0.05,
    });
    expect(r.summary.blocked).toBeGreaterThan(0);
    expect(r.summary.perSubject["user-1"]?.blocked).toBe(0);
    expect(w.publisher.calls).toBe(published);
    expect(await w.store.listRules(w.orgA.id, w.projectA.id)).toEqual([]);
    await expect(w.cp.simulate(w.viewerA, w.projectA.id, { ...RULE, limit: 0 })).rejects.toThrow(
      ValidationFailedError,
    );
  });

  it("onboarding status reflects key, rule and first check seen", async () => {
    const w = await makeWorld();
    let seen: number | null = null;
    const probe = { firstCheckSeenAt: () => Promise.resolve(seen) };
    expect(await w.cp.getOnboardingStatus(w.viewerA, w.projectA.id, probe)).toEqual({
      hasActiveKey: false,
      hasRule: false,
      firstCheckSeenAt: null,
    });
    await w.cp.createApiKey(w.adminA, w.projectA.id, { label: "k", scopes: ["check"] });
    await w.cp.createRule(w.adminA, w.projectA.id, RULE);
    seen = 123;
    expect(await w.cp.getOnboardingStatus(w.viewerA, w.projectA.id, probe)).toEqual({
      hasActiveKey: true,
      hasRule: true,
      firstCheckSeenAt: 123,
    });
  });

  it("the control plane is itself rate limited and does nothing when denied", async () => {
    let allow = true;
    const w = await makeWorld({
      rateLimit: () => Promise.resolve({ allowed: allow, retryAfterSeconds: 7 }),
    });
    allow = false;
    const err = await w.cp
      .createProject(w.adminA, { slug: "blocked", name: "B" })
      .catch((e: unknown) => e);
    expect(err instanceof RateLimitedError).toBe(true);
    expect((err as RateLimitedError).retryAfterSeconds).toBe(7);
    allow = true;
    expect((await w.cp.listProjects(w.adminA)).map((p) => p.slug)).toEqual(["shop"]);
  });

  it("every change is audited with actor, action and target", async () => {
    const w = await makeWorld();
    await w.cp.updateProject(w.adminA, w.projectA.id, { failMode: "closed", trustedProxyDepth: 2 });
    const actions = (await w.cp.listAudit(w.adminA, 200)).map((a) => a.action);
    for (const a of ["org.create", "member.set", "project.create", "project.update"])
      expect(actions).toContain(a);
    expect((await w.cp.listAudit(w.adminA, 1))[0]).toMatchObject({
      actorId: "adminA",
      targetType: "project",
      targetId: w.projectA.id,
    });
  });
});
