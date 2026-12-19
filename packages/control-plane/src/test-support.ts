import type { DataPlanePublisher, KeyProjection, ProjectConfig } from "@riddhisc/gatekeeper-core";
import { ControlPlane } from "./control-plane.js";
import { MemoryControlStore } from "./memory-store.js";
import type { ControlStore } from "./store.js";
import type { Actor, Organization, Project } from "./types.js";

export class FakePublisher implements DataPlanePublisher {
  snapshots: ProjectConfig[] = [];
  projections: { hash: string; projection: KeyProjection }[] = [];
  revoked: string[] = [];
  purged: string[] = [];
  failing = false;
  private check(): void {
    if (this.failing) throw new Error("redis down");
  }
  publishSnapshot(config: ProjectConfig): Promise<void> {
    try {
      this.check();
    } catch (e) {
      return Promise.reject(e as Error);
    }
    this.snapshots.push(config);
    return Promise.resolve();
  }
  setKeyProjection(hash: string, projection: KeyProjection): Promise<void> {
    try {
      this.check();
    } catch (e) {
      return Promise.reject(e as Error);
    }
    this.projections.push({ hash, projection });
    return Promise.resolve();
  }
  revokeKey(hash: string): Promise<void> {
    try {
      this.check();
    } catch (e) {
      return Promise.reject(e as Error);
    }
    this.revoked.push(hash);
    return Promise.resolve();
  }
  purgeProject(projectId: string): Promise<void> {
    try {
      this.check();
    } catch (e) {
      return Promise.reject(e as Error);
    }
    this.purged.push(projectId);
    return Promise.resolve();
  }
  get calls(): number {
    return this.snapshots.length + this.projections.length + this.revoked.length;
  }
}

/** Tests build their store through this, so the same suites can run against Postgres. */
let storeFactory: () => Promise<ControlStore> = () => Promise.resolve(new MemoryControlStore());
export function useStoreFactory(factory: () => Promise<ControlStore>): void {
  storeFactory = factory;
}

export interface World {
  readonly cp: ControlPlane;
  readonly store: ControlStore;
  readonly publisher: FakePublisher;
  readonly clock: { now: number };
  readonly orgA: Organization;
  readonly orgB: Organization;
  readonly ownerA: Actor;
  readonly adminA: Actor;
  readonly viewerA: Actor;
  readonly ownerB: Actor;
  readonly projectA: Project;
}

export const RULE = {
  id: "login",
  routes: ["/api/login"],
  algorithm: "fixed_window",
  limit: 5,
  windowMs: 60_000,
} as const;

export async function makeWorld(
  options: { rateLimit?: ConstructorParameters<typeof ControlPlane>[0]["rateLimit"] } = {},
): Promise<World> {
  const store = await storeFactory();
  const publisher = new FakePublisher();
  const clock = { now: 1_700_000_000_000 };
  const cp = new ControlPlane({
    store,
    publisher,
    pepper: "pepper",
    clock: () => clock.now,
    rotationGraceMs: 1000,
    ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
  });
  const orgA = await cp.createOrg("ownerA", "Org A", "org-a");
  const orgB = await cp.createOrg("ownerB", "Org B", "org-b");
  const ownerA: Actor = { userId: "ownerA", orgId: orgA.id };
  const ownerB: Actor = { userId: "ownerB", orgId: orgB.id };
  await cp.setMember(ownerA, "adminA", "admin");
  await cp.setMember(ownerA, "viewerA", "viewer");
  const adminA: Actor = { userId: "adminA", orgId: orgA.id };
  const viewerA: Actor = { userId: "viewerA", orgId: orgA.id };
  const { project: projectA } = await cp.createProject(adminA, { slug: "shop", name: "Shop" });
  return { cp, store, publisher, clock, orgA, orgB, ownerA, adminA, viewerA, ownerB, projectA };
}

export interface GuestWorld {
  readonly cp: ControlPlane;
  readonly store: ControlStore;
  readonly publisher: FakePublisher;
  readonly clock: { now: number };
  readonly guestOrg: Organization;
  readonly guest: Actor;
  readonly normalOrg: Organization;
  readonly normal: Actor;
}

/** A guest organization next to a normal one, on whichever store the suite runs against. */
export async function makeGuestWorld(): Promise<GuestWorld> {
  const store = await storeFactory();
  const publisher = new FakePublisher();
  const clock = { now: 1_700_000_000_000 };
  const cp = new ControlPlane({ store, publisher, pepper: "pepper", clock: () => clock.now });
  const guestOrg = await cp.createOrg("guest-1", "Guest workspace", "guest-aaaa1111", {
    guest: true,
  });
  const normalOrg = await cp.createOrg("owner-n", "Real org", "real-org");
  return {
    cp,
    store,
    publisher,
    clock,
    guestOrg,
    guest: { userId: "guest-1", orgId: guestOrg.id },
    normalOrg,
    normal: { userId: "owner-n", orgId: normalOrg.id },
  };
}
