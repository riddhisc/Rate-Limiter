import { describe, expect, it } from "vitest";
import { ControlPlane } from "./control-plane.js";
import { ForbiddenError, NotFoundError, type Actor } from "./types.js";
import { makeWorld, RULE, type World } from "./test-support.js";

/**
 * Org B's user attacks org A's resources through EVERY actor-taking method, in two ways:
 *  - "foreign ids":  acts as their own org but names org A's project/key/rule ids
 *  - "spoofed org":  claims org A as their org although they are not a member
 * Both must be rejected, and org A's state (and the data plane) must be untouched.
 */
interface Ctx {
  w: World;
  keyId: string;
}
type Call = (cp: ControlPlane, actor: Actor, c: Ctx) => Promise<unknown>;

const ACTOR_METHODS: Record<string, { kind: "resource" | "org"; call: Call }> = {
  listMembers: { kind: "org", call: (cp, a) => cp.listMembers(a) },
  setMember: { kind: "org", call: (cp, a) => cp.setMember(a, "evil", "owner") },
  removeMember: { kind: "org", call: (cp, a) => cp.removeMember(a, "ownerA") },
  createProject: {
    kind: "org",
    call: (cp, a) => cp.createProject(a, { slug: "evil", name: "Evil" }),
  },
  listProjects: { kind: "org", call: (cp, a) => cp.listProjects(a) },
  getProject: { kind: "resource", call: (cp, a, c) => cp.getProject(a, c.w.projectA.id) },
  updateProject: {
    kind: "resource",
    call: (cp, a, c) => cp.updateProject(a, c.w.projectA.id, { failMode: "closed" }),
  },
  deleteProject: { kind: "resource", call: (cp, a, c) => cp.deleteProject(a, c.w.projectA.id) },
  createApiKey: {
    kind: "resource",
    call: (cp, a, c) => cp.createApiKey(a, c.w.projectA.id, { label: "evil", scopes: ["check"] }),
  },
  listApiKeys: { kind: "resource", call: (cp, a, c) => cp.listApiKeys(a, c.w.projectA.id) },
  rotateApiKey: {
    kind: "resource",
    call: (cp, a, c) => cp.rotateApiKey(a, c.w.projectA.id, c.keyId),
  },
  revokeApiKey: {
    kind: "resource",
    call: (cp, a, c) => cp.revokeApiKey(a, c.w.projectA.id, c.keyId),
  },
  listRules: { kind: "resource", call: (cp, a, c) => cp.listRules(a, c.w.projectA.id) },
  getRule: { kind: "resource", call: (cp, a, c) => cp.getRule(a, c.w.projectA.id, "login") },
  listRuleVersions: {
    kind: "resource",
    call: (cp, a, c) => cp.listRuleVersions(a, c.w.projectA.id, "login"),
  },
  createRule: {
    kind: "resource",
    call: (cp, a, c) => cp.createRule(a, c.w.projectA.id, { ...RULE, id: "evil" }),
  },
  updateRule: {
    kind: "resource",
    call: (cp, a, c) =>
      cp.updateRule(a, c.w.projectA.id, "login", { ...RULE, limit: 1_000_000 }, { ifMatch: 1 }),
  },
  simulate: { kind: "resource", call: (cp, a, c) => cp.simulate(a, c.w.projectA.id, RULE) },
  getLists: { kind: "resource", call: (cp, a, c) => cp.getLists(a, c.w.projectA.id) },
  setLists: {
    kind: "resource",
    call: (cp, a, c) =>
      cp.setLists(a, c.w.projectA.id, {
        allowlist: [{ type: "ip", value: "0.0.0.0/0" }],
        denylist: [],
      }),
  },
  listAudit: { kind: "org", call: (cp, a) => cp.listAudit(a, 200) },
  getOnboardingStatus: {
    kind: "resource",
    call: (cp, a, c) =>
      cp.getOnboardingStatus(a, c.w.projectA.id, { firstCheckSeenAt: () => Promise.resolve(null) }),
  },
};

// Not callable by an end user with an Actor: org bootstrap, background jobs, and private helpers.
const NOT_ACTOR_METHODS = new Set([
  "constructor",
  "createOrg",
  "listOrgs",
  "flush",
  "systemFinalizeRotations",
  "systemGuestOrgsOf",
  "systemCountGuestOrgs",
  "systemDeleteGuestOrg",
  "refuseInGuest",
  "assertGuestKeyRoom",
  "assertGuestListRoom",
  "checkGuestRule",
  "limit",
  "begin",
  "audit",
  "mustProject",
  "mustKey",
  "assertNotLastOwner",
  "validated",
  "validateScopes",
  "validateLists",
  "snapshot",
  "bump",
  "issueKey",
  "revokeInTx",
  "writeRule",
]);

async function setup(): Promise<{ w: World; ctx: Ctx }> {
  const w = await makeWorld();
  const { apiKey } = await w.cp.createApiKey(w.adminA, w.projectA.id, {
    label: "prod",
    scopes: ["check"],
  });
  await w.cp.createRule(w.adminA, w.projectA.id, RULE);
  return { w, ctx: { w, keyId: apiKey.id } };
}

const state = async (w: World, keyId: string) => ({
  project: await w.store.getProject(w.orgA.id, w.projectA.id),
  keys: await w.store.listApiKeys(w.orgA.id, w.projectA.id),
  rule: await w.store.getRule(w.orgA.id, w.projectA.id, "login"),
  rules: (await w.store.listRules(w.orgA.id, w.projectA.id)).length,
  lists: await w.store.getLists(w.orgA.id, w.projectA.id),
  members: await w.store.listMembers(w.orgA.id),
  audit: (await w.store.listAudit(w.orgA.id, 1000)).length,
  // only org A's data-plane traffic: org B legitimately publishes its own changes
  dataPlaneForA:
    w.publisher.snapshots.filter((s) => s.id === w.projectA.id).length +
    w.publisher.projections.filter((p) => p.projection.projectId === w.projectA.id).length +
    w.publisher.revoked.length,
  keyId,
});

describe("cross-tenant access", () => {
  it("every actor method is covered by this test (new methods must be added here)", () => {
    const methods = Object.getOwnPropertyNames(ControlPlane.prototype).filter(
      (n) => !NOT_ACTOR_METHODS.has(n),
    );
    expect(methods.sort()).toEqual(Object.keys(ACTOR_METHODS).sort());
  });

  for (const [name, { kind, call }] of Object.entries(ACTOR_METHODS)) {
    it(`${name}: spoofing another org is forbidden and changes nothing`, async () => {
      const { w, ctx } = await setup();
      const before = await state(w, ctx.keyId);
      const spoof: Actor = { userId: w.ownerB.userId, orgId: w.orgA.id };
      await expect(call(w.cp, spoof, ctx)).rejects.toThrow(ForbiddenError);
      expect(await state(w, ctx.keyId)).toEqual(before);
    });

    it(`${name}: ${kind === "resource" ? "naming org A's ids from org B is not found" : "acting in own org exposes none of org A's data"}`, async () => {
      const { w, ctx } = await setup();
      const before = await state(w, ctx.keyId);
      if (kind === "resource") {
        await expect(call(w.cp, w.ownerB, ctx)).rejects.toThrow(NotFoundError);
      } else {
        const result = await call(w.cp, w.ownerB, ctx).catch(() => undefined);
        const text = JSON.stringify(result ?? null);
        for (const secret of [w.orgA.id, w.projectA.id, ctx.keyId, "ownerA", "adminA", "viewerA"])
          expect(text).not.toContain(secret);
      }
      expect(await state(w, ctx.keyId)).toEqual(before);
    });
  }

  it("org B's own audit log and project list contain nothing of org A's", async () => {
    const { w } = await setup();
    expect(await w.cp.listProjects(w.ownerB)).toEqual([]);
    const audit = JSON.stringify(await w.cp.listAudit(w.ownerB, 200));
    expect(audit).not.toContain(w.orgA.id);
    expect(audit).not.toContain(w.projectA.id);
  });

  it("the same project/key/rule names can exist independently in both orgs", async () => {
    const { w } = await setup();
    const b = await w.cp.createProject(w.ownerB, { slug: "shop", name: "Shop B" });
    await w.cp.createRule(w.ownerB, b.project.id, RULE);
    expect((await w.cp.getRule(w.ownerB, b.project.id, "login")).version).toBe(1);
    expect((await w.cp.getRule(w.adminA, w.projectA.id, "login")).version).toBe(1);
  });
});
