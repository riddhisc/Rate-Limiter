import { describe, expect, it } from "vitest";
import { GUEST_LIMITS } from "./guest-policy.js";
import { makeGuestWorld, RULE } from "./test-support.js";
import {
  ForbiddenError,
  GuestBlockedError,
  GuestLimitError,
  NotFoundError,
  ValidationFailedError,
} from "./types.js";

/** Guest organizations (ADR-022): fixed limits, blocked features, and removal of everything. */
describe("guest organization limits", () => {
  it("is flagged in the store and the flag shows on its projects and snapshots", async () => {
    const w = await makeGuestWorld();
    expect(await w.store.isGuestOrg(w.guestOrg.id)).toBe(true);
    expect(await w.store.isGuestOrg(w.normalOrg.id)).toBe(false);
    const { project } = await w.cp.createProject(w.guest, { slug: "demo-app", name: "Demo" });
    expect(project.guest).toBe(true);
    expect(w.publisher.snapshots.at(-1)?.guest).toBe(true);
    const real = await w.cp.createProject(w.normal, { slug: "shop", name: "Shop" });
    expect(real.project.guest).toBeUndefined();
    expect(w.publisher.snapshots.at(-1)?.guest).toBeUndefined();
  });

  it("allows at most 3 projects, and a normal organization is not limited", async () => {
    const w = await makeGuestWorld();
    for (let i = 0; i < GUEST_LIMITS.projects; i++)
      await w.cp.createProject(w.guest, { slug: `p${String(i)}`, name: "P" });
    await expect(w.cp.createProject(w.guest, { slug: "p9", name: "P" })).rejects.toThrow(
      GuestLimitError,
    );
    for (let i = 0; i < 5; i++)
      await w.cp.createProject(w.normal, { slug: `p${String(i)}`, name: "P" });
  });

  it("allows at most 10 rules across projects", async () => {
    const w = await makeGuestWorld();
    const a = (await w.cp.createProject(w.guest, { slug: "a", name: "A" })).project;
    const b = (await w.cp.createProject(w.guest, { slug: "b", name: "B" })).project;
    for (let i = 0; i < GUEST_LIMITS.rules; i++)
      await w.cp.createRule(w.guest, i % 2 === 0 ? a.id : b.id, { ...RULE, id: `r${String(i)}` });
    await expect(w.cp.createRule(w.guest, a.id, { ...RULE, id: "one-too-many" })).rejects.toThrow(
      GuestLimitError,
    );
  });

  it("keeps rules small: window up to an hour, no quotas or plans, limit up to 1000", async () => {
    const w = await makeGuestWorld();
    const { project } = await w.cp.createProject(w.guest, { slug: "a", name: "A" });
    for (const bad of [
      { ...RULE, id: "w", windowMs: GUEST_LIMITS.maxWindowMs + 1 },
      { ...RULE, id: "l", limit: GUEST_LIMITS.maxRuleLimit + 1 },
      { ...RULE, id: "q", monthlyQuota: 100 },
      { ...RULE, id: "p", plans: { pro: { limit: 10 } } },
    ])
      await expect(w.cp.createRule(w.guest, project.id, bad)).rejects.toThrow(
        ValidationFailedError,
      );
    await w.cp.createRule(w.guest, project.id, {
      ...RULE,
      id: "edge",
      windowMs: GUEST_LIMITS.maxWindowMs,
      limit: GUEST_LIMITS.maxRuleLimit,
    });
    // The same rule is fine in a normal organization.
    const real = (await w.cp.createProject(w.normal, { slug: "a", name: "A" })).project;
    await w.cp.createRule(w.normal, real.id, { ...RULE, id: "big", monthlyQuota: 100_000 });
  });

  it("allows at most 5 active keys, only test keys, and revoking frees a place", async () => {
    const w = await makeGuestWorld();
    const { project } = await w.cp.createProject(w.guest, { slug: "a", name: "A" });
    await expect(
      w.cp.createApiKey(w.guest, project.id, { label: "x", scopes: ["check"], env: "live" }),
    ).rejects.toThrow(GuestBlockedError);
    const made = [];
    for (let i = 0; i < GUEST_LIMITS.keys; i++)
      made.push(await w.cp.createApiKey(w.guest, project.id, { label: "k", scopes: ["check"] }));
    expect(made[0]?.key.startsWith("gk_test_")).toBe(true);
    await expect(
      w.cp.createApiKey(w.guest, project.id, { label: "x", scopes: ["check"] }),
    ).rejects.toThrow(GuestLimitError);
    const first = made[0];
    if (first === undefined) throw new Error("no key");
    await w.cp.revokeApiKey(w.guest, project.id, first.apiKey.id);
    await w.cp.createApiKey(w.guest, project.id, { label: "again", scopes: ["check"] });
  });

  it("allows at most 50 list entries in total", async () => {
    const w = await makeGuestWorld();
    const a = (await w.cp.createProject(w.guest, { slug: "a", name: "A" })).project;
    const b = (await w.cp.createProject(w.guest, { slug: "b", name: "B" })).project;
    const entries = (n: number, base: number) =>
      Array.from({ length: n }, (_, i) => ({
        type: "ip" as const,
        value: `10.0.${String(base)}.${String(i)}`,
      }));
    await w.cp.setLists(w.guest, a.id, { allowlist: entries(30, 1), denylist: [] });
    await w.cp.setLists(w.guest, b.id, { allowlist: [], denylist: entries(20, 2) });
    await expect(
      w.cp.setLists(w.guest, b.id, { allowlist: [], denylist: entries(21, 2) }),
    ).rejects.toThrow(GuestLimitError);
    // Replacing a list counts the new list, not the old one.
    await w.cp.setLists(w.guest, a.id, { allowlist: entries(5, 1), denylist: [] });
  });
});

describe("features that are off in a guest organization", () => {
  it("blocks adding, changing and removing members, even for the owner", async () => {
    const w = await makeGuestWorld();
    await expect(w.cp.setMember(w.guest, "friend", "viewer")).rejects.toThrow(GuestBlockedError);
    await expect(w.cp.removeMember(w.guest, "guest-1")).rejects.toThrow(GuestBlockedError);
    expect(await w.cp.listMembers(w.guest)).toEqual([{ userId: "guest-1", role: "owner" }]);
    // normal organizations are unchanged
    await w.cp.setMember(w.normal, "friend", "viewer");
  });

  it("blocks key rotation (a rotated key would outlive the session)", async () => {
    const w = await makeGuestWorld();
    const { project } = await w.cp.createProject(w.guest, { slug: "a", name: "A" });
    const { apiKey } = await w.cp.createApiKey(w.guest, project.id, {
      label: "k",
      scopes: ["check"],
    });
    await expect(w.cp.rotateApiKey(w.guest, project.id, apiKey.id)).rejects.toThrow(
      GuestBlockedError,
    );
  });

  it("does not let one guest touch another guest's organization or a real one", async () => {
    const w = await makeGuestWorld();
    const other = await w.cp.createOrg("guest-2", "Guest workspace", "guest-bbbb2222", {
      guest: true,
    });
    const spoof = { userId: "guest-2", orgId: w.guestOrg.id };
    await expect(w.cp.listProjects(spoof)).rejects.toThrow(ForbiddenError);
    await expect(w.cp.listProjects({ userId: "guest-1", orgId: other.id })).rejects.toThrow(
      ForbiddenError,
    );
    await expect(w.cp.listProjects({ userId: "guest-1", orgId: w.normalOrg.id })).rejects.toThrow(
      ForbiddenError,
    );
  });
});

describe("removing a guest organization", () => {
  it("revokes keys, publishes an empty config, purges Redis keys, then deletes everything", async () => {
    const w = await makeGuestWorld();
    const { project } = await w.cp.createProject(w.guest, { slug: "a", name: "A" });
    await w.cp.createRule(w.guest, project.id, { ...RULE, id: "r1" });
    const { key } = await w.cp.createApiKey(w.guest, project.id, { label: "k", scopes: ["check"] });
    expect(key).toBeTruthy();
    expect(await w.cp.systemCountGuestOrgs()).toBe(1);
    expect(await w.cp.systemGuestOrgsOf(["guest-1", "owner-n"])).toEqual([
      { orgId: w.guestOrg.id, userId: "guest-1" },
    ]);

    expect(await w.cp.systemDeleteGuestOrg(w.guestOrg.id)).toBe(true);

    expect(w.publisher.revoked).toHaveLength(1);
    const last = w.publisher.snapshots.at(-1);
    expect(last?.id).toBe(project.id);
    expect(last?.rules).toEqual([]);
    expect(w.publisher.purged).toEqual([project.id]);
    expect(await w.cp.systemCountGuestOrgs()).toBe(0);
    expect(await w.cp.listOrgs("guest-1")).toEqual([]);
    await expect(w.cp.listProjects(w.guest)).rejects.toThrow(ForbiddenError);
  });

  it("leaves the organization in place when Redis is down, so the next sweep can finish", async () => {
    const w = await makeGuestWorld();
    await w.cp.createProject(w.guest, { slug: "a", name: "A" });
    w.publisher.failing = true;
    expect(await w.cp.systemDeleteGuestOrg(w.guestOrg.id)).toBe(false);
    expect(await w.cp.systemCountGuestOrgs()).toBe(1);
    w.publisher.failing = false;
    expect(await w.cp.systemDeleteGuestOrg(w.guestOrg.id)).toBe(true);
    expect(await w.cp.systemCountGuestOrgs()).toBe(0);
  });

  it("never deletes a normal organization, whatever it is asked", async () => {
    const w = await makeGuestWorld();
    await w.cp.createProject(w.normal, { slug: "shop", name: "Shop" });
    expect(await w.cp.systemDeleteGuestOrg(w.normalOrg.id)).toBe(false);
    expect(await w.store.systemDeleteGuestOrg(w.normalOrg.id)).toBe(false);
    expect((await w.cp.listProjects(w.normal)).length).toBe(1);
    await expect(w.cp.getProject(w.normal, "00000000-0000-4000-8000-000000000000")).rejects.toThrow(
      NotFoundError,
    );
  });
});
