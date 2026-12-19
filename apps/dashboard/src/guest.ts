import { randomBytes } from "node:crypto";
import {
  GUEST_LIMITS,
  type Actor,
  type ControlPlane,
  type Organization,
  type Project,
} from "@gatekeeper/control-plane";
import type { AuthService } from "./auth.js";

/** The rules every guest project starts with. They show enforcing, burst and trial (dry run) modes. */
export const SAMPLE_RULES: readonly Record<string, unknown>[] = [
  {
    id: "login-limit",
    routes: ["/api/login"],
    methods: ["POST"],
    algorithm: "sliding_window_counter",
    limit: 5,
    windowMs: 60_000,
    burst: 0,
    mode: "enforce",
  },
  {
    id: "search-burst",
    routes: ["/api/search"],
    methods: ["GET"],
    algorithm: "token_bucket",
    limit: 30,
    windowMs: 60_000,
    burst: 10,
    mode: "enforce",
  },
  {
    id: "signup-trial",
    routes: ["/api/signup"],
    methods: ["POST"],
    algorithm: "fixed_window",
    limit: 3,
    windowMs: 3_600_000,
    burst: 0,
    mode: "dry_run",
  },
];

export interface GuestWorkspace {
  readonly org: Organization;
  readonly project: Project;
}

/**
 * One organization with one project and three sample rules, owned by the guest. It goes through the
 * normal control-plane methods, so the same validation, audit log and propagation apply.
 */
export async function seedGuestWorkspace(
  cp: ControlPlane,
  userId: string,
  ip: string,
): Promise<GuestWorkspace> {
  const org = await cp.createOrg(
    userId,
    "Guest workspace",
    `guest-${randomBytes(5).toString("hex")}`,
    {
      guest: true,
    },
  );
  const actor: Actor = { userId, orgId: org.id, ip };
  const { project } = await cp.createProject(actor, { slug: "sample-app", name: "Sample app" });
  for (const rule of SAMPLE_RULES) await cp.createRule(actor, project.id, rule);
  return { org, project };
}

export interface ReapResult {
  /** Guest accounts deleted. */
  readonly users: number;
  /** Guest organizations deleted. */
  readonly orgs: number;
}

/**
 * Deletes guests whose hour is up: for each, its organizations (keys revoked, Redis keys purged,
 * then all rows), then the account and its sessions. If anything fails for one guest it is left for
 * the next run and the others carry on. Safe to run at any time and from several processes.
 */
export async function reapGuests(
  deps: {
    readonly auth: AuthService;
    readonly cp: ControlPlane;
    readonly log?: (message: string, error: unknown) => void;
  },
  batch = 25,
): Promise<ReapResult> {
  const log =
    deps.log ??
    ((message, error): void => {
      console.warn(message, error);
    });
  const ids = await deps.auth.expiredGuestIds(batch);
  if (ids.length === 0) return { users: 0, orgs: 0 };
  const orgs = await deps.cp.systemGuestOrgsOf(ids);
  let orgsDeleted = 0;
  const failed = new Set<string>();
  for (const { orgId, userId } of orgs) {
    try {
      if (await deps.cp.systemDeleteGuestOrg(orgId)) orgsDeleted += 1;
      else failed.add(userId);
    } catch (error) {
      failed.add(userId);
      log(`removing guest organization ${orgId} failed`, error);
    }
  }
  const done = ids.filter((id) => !failed.has(id));
  return { users: await deps.auth.deleteExpiredGuests(done), orgs: orgsDeleted };
}

export { GUEST_LIMITS };
