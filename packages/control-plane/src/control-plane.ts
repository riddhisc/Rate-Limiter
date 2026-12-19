import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { DataPlanePublisher, ListEntry, ProjectConfig, Rule } from "@riddhisc/gatekeeper-core";
import {
  hashApiKey,
  simulateRule,
  syntheticTraffic,
  validateRule,
  type TrafficPattern,
} from "@riddhisc/gatekeeper-core";
import { GUEST_LIMITS } from "./guest-policy.js";
import type { ControlStore } from "./store.js";
import type {
  Actor,
  ApiKeyRecord,
  ApiKeyView,
  AuditEntry,
  KeyScope,
  Lists,
  Organization,
  Project,
  Role,
  RuleRecord,
  RuleVersionRecord,
} from "./types.js";
import {
  ConflictError,
  ForbiddenError,
  GuestBlockedError,
  GuestLimitError,
  IdempotencyConflictError,
  KEY_SCOPES,
  NotFoundError,
  PreconditionFailedError,
  PreconditionRequiredError,
  RateLimitedError,
  ValidationFailedError,
} from "./types.js";

export interface ControlPlaneOptions {
  readonly store: ControlStore;
  readonly publisher: DataPlanePublisher;
  /** Secret mixed into API key hashes (server-side only). */
  readonly pepper: string;
  readonly clock?: () => number;
  /** Rotation overlap: the old key keeps working this long. Default 24h. */
  readonly rotationGraceMs?: number;
  /** Rate limits the control plane itself. The dashboard wires this to Gatekeeper (dogfooding). */
  readonly rateLimit?: (
    actor: Actor,
    action: string,
  ) => Promise<{ allowed: boolean; retryAfterSeconds: number }>;
}

export type Propagation = "published" | "pending";
const LEVEL: Record<Role, number> = { viewer: 1, admin: 2, owner: 3 };
const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const PROJECT_SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ACTIVE_KEYS = 20;

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, val: unknown) =>
    val !== null && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : val,
  );
const sha = (v: unknown): string => createHash("sha256").update(canonical(v)).digest("hex");
const view = ({ secretHash: _h, orgId: _o, ...rest }: ApiKeyRecord): ApiKeyView => rest;

/**
 * All control-plane business logic, framework-free. Every method that takes an Actor:
 *  1. rate limits the caller, 2. re-reads their role from the store (never trusts the caller),
 *  3. only touches data through org-scoped store calls, 4. writes an audit entry in the same
 *  transaction as the change, 5. enqueues data-plane propagation in the same transaction (outbox).
 * Methods starting with `system` are for background jobs and take no actor.
 */
export class ControlPlane {
  private readonly store: ControlStore;
  private readonly clock: () => number;

  constructor(private readonly options: ControlPlaneOptions) {
    this.store = options.store;
    this.clock = options.clock ?? Date.now;
  }

  // ---- organizations and members ------------------------------------------------------------
  async createOrg(
    userId: string,
    name: string,
    slug: string,
    opts: { guest?: boolean } = {},
  ): Promise<Organization> {
    await this.limit({ userId, orgId: "" }, "org.create");
    if (name.trim() === "" || name.length > 120)
      throw new ValidationFailedError([{ path: "name", message: "1-120 characters" }]);
    if (!SLUG.test(slug))
      throw new ValidationFailedError([
        { path: "slug", message: "lowercase letters, digits and dashes, 2-63 chars" },
      ]);
    const org: Organization = {
      id: randomUUID(),
      name: name.trim(),
      slug,
      ...(opts.guest === true ? { guest: true } : {}),
    };
    await this.store.createOrg(userId, org);
    await this.store.appendAudit({
      orgId: org.id,
      actorId: userId,
      action: "org.create",
      targetType: "org",
      targetId: org.id,
      diff: { name, slug },
      ip: null,
      at: this.clock(),
    });
    return org;
  }

  listOrgs(userId: string): Promise<Organization[]> {
    return this.store.listOrgsForUser(userId);
  }

  async listMembers(actor: Actor): Promise<{ userId: string; role: Role }[]> {
    await this.begin(actor, "member.list", "admin");
    return this.store.listMembers(actor.orgId);
  }

  async setMember(actor: Actor, userId: string, role: Role): Promise<void> {
    await this.begin(actor, "member.set", "owner");
    await this.refuseInGuest(actor.orgId, "adding or changing members");
    await this.store.transaction(actor.orgId, async (tx) => {
      const current = await tx.getRole(actor.orgId, userId);
      if (current === "owner" && role !== "owner") await this.assertNotLastOwner(tx, actor.orgId);
      await tx.setMember(actor.orgId, userId, role);
      await this.audit(tx, actor, "member.set", "user", userId, { before: current, after: role });
    });
  }

  async removeMember(actor: Actor, userId: string): Promise<void> {
    await this.begin(actor, "member.remove", "owner");
    await this.refuseInGuest(actor.orgId, "removing members");
    await this.store.transaction(actor.orgId, async (tx) => {
      const current = await tx.getRole(actor.orgId, userId);
      if (current === null) throw new NotFoundError("member not found");
      if (current === "owner") await this.assertNotLastOwner(tx, actor.orgId);
      await tx.removeMember(actor.orgId, userId);
      await this.audit(tx, actor, "member.remove", "user", userId, { before: current });
    });
  }

  // ---- projects ------------------------------------------------------------------------------
  async createProject(
    actor: Actor,
    input: { slug: string; name: string; failMode?: "open" | "closed"; trustedProxyDepth?: number },
  ): Promise<{ project: Project; propagation: Propagation }> {
    await this.begin(actor, "project.create", "admin");
    const issues: { path: string; message: string }[] = [];
    if (!PROJECT_SLUG.test(input.slug))
      issues.push({ path: "slug", message: "must match [A-Za-z0-9_-]{1,64}" });
    if (input.name.trim() === "" || input.name.length > 120)
      issues.push({ path: "name", message: "1-120 characters" });
    const depth = input.trustedProxyDepth ?? 0;
    if (!Number.isInteger(depth) || depth < 0 || depth > 10)
      issues.push({ path: "trustedProxyDepth", message: "integer 0-10" });
    if (issues.length > 0) throw new ValidationFailedError(issues);
    const guest = await this.store.isGuestOrg(actor.orgId);
    const project: Project = {
      id: randomUUID(),
      orgId: actor.orgId,
      ...(guest ? { guest: true } : {}),
      slug: input.slug,
      name: input.name.trim(),
      failMode: input.failMode ?? "open",
      trustedProxyDepth: depth,
      configVersion: 1,
    };
    await this.store.transaction(actor.orgId, async (tx) => {
      if (guest && (await tx.listProjects(actor.orgId)).length >= GUEST_LIMITS.projects)
        throw new GuestLimitError(
          `a guest organization has at most ${String(GUEST_LIMITS.projects)} projects`,
        );
      await tx.insertProject(project);
      await this.audit(tx, actor, "project.create", "project", project.id, { after: project });
      await tx.enqueueOutbox(
        actor.orgId,
        project.id,
        "config_snapshot",
        await this.snapshot(tx, project),
      );
    });
    return { project, propagation: await this.flush(actor.orgId) };
  }

  async listProjects(actor: Actor): Promise<Project[]> {
    await this.begin(actor, "project.list", "viewer");
    return this.store.listProjects(actor.orgId);
  }

  async getProject(actor: Actor, projectId: string): Promise<Project> {
    await this.begin(actor, "project.get", "viewer");
    return this.mustProject(this.store, actor.orgId, projectId);
  }

  async updateProject(
    actor: Actor,
    projectId: string,
    patch: { name?: string; failMode?: "open" | "closed"; trustedProxyDepth?: number },
  ): Promise<{ project: Project; propagation: Propagation }> {
    await this.begin(actor, "project.update", "admin");
    const issues: { path: string; message: string }[] = [];
    if (patch.name !== undefined && (patch.name.trim() === "" || patch.name.length > 120))
      issues.push({ path: "name", message: "1-120 characters" });
    if (
      patch.trustedProxyDepth !== undefined &&
      (!Number.isInteger(patch.trustedProxyDepth) ||
        patch.trustedProxyDepth < 0 ||
        patch.trustedProxyDepth > 10)
    )
      issues.push({ path: "trustedProxyDepth", message: "integer 0-10" });
    if (issues.length > 0) throw new ValidationFailedError(issues);
    const project = await this.store.transaction(actor.orgId, async (tx) => {
      const before = await this.mustProject(tx, actor.orgId, projectId);
      const next: Project = {
        ...before,
        ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
        ...(patch.failMode === undefined ? {} : { failMode: patch.failMode }),
        ...(patch.trustedProxyDepth === undefined
          ? {}
          : { trustedProxyDepth: patch.trustedProxyDepth }),
      };
      const bumped = await this.bump(tx, next);
      await this.audit(tx, actor, "project.update", "project", projectId, {
        before,
        after: bumped,
      });
      return bumped;
    });
    return { project, propagation: await this.flush(actor.orgId) };
  }

  async deleteProject(actor: Actor, projectId: string): Promise<{ propagation: Propagation }> {
    await this.begin(actor, "project.delete", "owner");
    await this.store.transaction(actor.orgId, async (tx) => {
      const project = await this.mustProject(tx, actor.orgId, projectId);
      for (const k of await tx.listApiKeys(actor.orgId, projectId)) {
        if (k.status === "active")
          await tx.enqueueOutbox(actor.orgId, projectId, "key_revoked", { hash: k.secretHash });
      }
      await tx.deleteProject(actor.orgId, projectId);
      const empty: ProjectConfig = {
        id: projectId,
        name: project.name,
        version: project.configVersion + 1,
        failMode: project.failMode,
        trustedProxyDepth: project.trustedProxyDepth,
        allowlist: [],
        denylist: [],
        rules: [],
      };
      await tx.enqueueOutbox(actor.orgId, projectId, "config_snapshot", empty);
      await this.audit(tx, actor, "project.delete", "project", projectId, { before: project });
    });
    return { propagation: await this.flush(actor.orgId) };
  }

  // ---- API keys ------------------------------------------------------------------------------
  async createApiKey(
    actor: Actor,
    projectId: string,
    input: { label: string; scopes: readonly string[]; env?: "live" | "test" },
  ): Promise<{ key: string; apiKey: ApiKeyView; propagation: Propagation }> {
    await this.begin(actor, "key.create", "admin");
    const scopes = this.validateScopes(input.scopes);
    if (input.label.length > 80)
      throw new ValidationFailedError([{ path: "label", message: "at most 80 characters" }]);
    const guest = await this.store.isGuestOrg(actor.orgId);
    if (guest && input.env === "live")
      throw new GuestBlockedError("guest organizations can only create test keys");
    const result = await this.store.transaction(actor.orgId, async (tx) => {
      await this.mustProject(tx, actor.orgId, projectId);
      if (guest) await this.assertGuestKeyRoom(tx, actor.orgId);
      const existing = await tx.listApiKeys(actor.orgId, projectId);
      if (existing.filter((k) => k.status === "active").length >= MAX_ACTIVE_KEYS)
        throw new ConflictError(`at most ${String(MAX_ACTIVE_KEYS)} active keys per project`);
      return this.issueKey(
        tx,
        actor,
        projectId,
        input.label,
        scopes,
        input.env ?? (guest ? "test" : "live"),
        "key.create",
      );
    });
    return { ...result, propagation: await this.flush(actor.orgId) };
  }

  async listApiKeys(actor: Actor, projectId: string): Promise<ApiKeyView[]> {
    await this.begin(actor, "key.list", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    return (await this.store.listApiKeys(actor.orgId, projectId)).map(view);
  }

  /** Issues a replacement key; the old one keeps working for the grace period, then is revoked automatically. */
  async rotateApiKey(
    actor: Actor,
    projectId: string,
    keyId: string,
  ): Promise<{
    key: string;
    apiKey: ApiKeyView;
    oldKeyValidUntil: number;
    propagation: Propagation;
  }> {
    await this.begin(actor, "key.rotate", "admin");
    await this.refuseInGuest(
      actor.orgId,
      "rotating keys (revoke the key and create a new one instead)",
    );
    const out = await this.store.transaction(actor.orgId, async (tx) => {
      const old = await this.mustKey(tx, actor.orgId, projectId, keyId);
      if (old.status !== "active") throw new ConflictError("key is revoked");
      if (old.rotatingUntil !== null) throw new ConflictError("key is already being rotated");
      const until = this.clock() + (this.options.rotationGraceMs ?? 24 * 3_600_000);
      await tx.saveApiKey({ ...old, rotatingUntil: until });
      const issued = await this.issueKey(
        tx,
        actor,
        projectId,
        old.label === "" ? "rotated" : `${old.label} (rotated)`,
        old.scopes,
        "live",
        "key.rotate",
        { replaces: keyId, oldKeyValidUntil: until },
      );
      return { ...issued, oldKeyValidUntil: until };
    });
    return { ...out, propagation: await this.flush(actor.orgId) };
  }

  async revokeApiKey(
    actor: Actor,
    projectId: string,
    keyId: string,
  ): Promise<{ propagation: Propagation }> {
    await this.begin(actor, "key.revoke", "admin");
    await this.store.transaction(actor.orgId, async (tx) => {
      const k = await this.mustKey(tx, actor.orgId, projectId, keyId);
      await this.revokeInTx(tx, actor, k);
    });
    return { propagation: await this.flush(actor.orgId) };
  }

  /** Background job: revokes keys whose rotation grace period has ended. */
  async systemFinalizeRotations(): Promise<number> {
    const due = await this.store.listExpiredRotations(this.clock());
    for (const k of due) {
      await this.store.transaction(k.orgId, (tx) =>
        this.revokeInTx(tx, { userId: "system", orgId: k.orgId }, k, "rotation_expired"),
      );
    }
    await this.flush(null);
    return due.length;
  }

  // ---- rules ---------------------------------------------------------------------------------
  async listRules(actor: Actor, projectId: string): Promise<RuleRecord[]> {
    await this.begin(actor, "rule.list", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    return this.store.listRules(actor.orgId, projectId);
  }

  async getRule(actor: Actor, projectId: string, ruleKey: string): Promise<RuleRecord> {
    await this.begin(actor, "rule.get", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    const r = await this.store.getRule(actor.orgId, projectId, ruleKey);
    if (r === null) throw new NotFoundError("rule not found");
    return r;
  }

  async listRuleVersions(
    actor: Actor,
    projectId: string,
    ruleKey: string,
  ): Promise<RuleVersionRecord[]> {
    await this.begin(actor, "rule.versions", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    return this.store.listRuleVersions(actor.orgId, projectId, ruleKey);
  }

  async createRule(
    actor: Actor,
    projectId: string,
    input: unknown,
    opts: { idempotencyKey?: string } = {},
  ): Promise<RuleWriteResult> {
    await this.begin(actor, "rule.create", "admin");
    const spec = this.validated(input);
    await this.checkGuestRule(actor.orgId, spec, true);
    return this.writeRule(actor, "rule.create", projectId, spec, 0, opts.idempotencyKey);
  }

  /** `ifMatch` is the rule version the client loaded (HTTP If-Match). Required: no blind overwrites. */
  async updateRule(
    actor: Actor,
    projectId: string,
    ruleKey: string,
    input: unknown,
    opts: { ifMatch?: number; idempotencyKey?: string },
  ): Promise<RuleWriteResult> {
    await this.begin(actor, "rule.update", "admin");
    const spec = this.validated(input);
    await this.checkGuestRule(actor.orgId, spec, false);
    if (spec.id !== ruleKey)
      throw new ValidationFailedError([
        { path: "id", message: "must equal the rule key in the URL" },
      ]);
    if (opts.ifMatch === undefined) throw new PreconditionRequiredError("If-Match is required");
    return this.writeRule(actor, "rule.update", projectId, spec, opts.ifMatch, opts.idempotencyKey);
  }

  /** "Test this rule": replays synthetic traffic against a draft without saving or publishing anything. */
  async simulate(
    actor: Actor,
    projectId: string,
    input: unknown,
    options: {
      pattern?: TrafficPattern;
      subjects?: number;
      ratePerSecond?: number;
      durationMs?: number;
    } = {},
  ) {
    await this.begin(actor, "rule.simulate", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    const spec = this.validated(input);
    const traffic = syntheticTraffic(options.pattern ?? "attack", {
      subjects: Math.min(options.subjects ?? 3, 50),
      ratePerSecond: Math.min(options.ratePerSecond ?? 1, 100),
      durationMs: Math.min(options.durationMs ?? 60_000, 3_600_000),
    });
    const { decisions, summary } = simulateRule(spec, traffic);
    return { summary, sample: decisions.slice(0, 200) };
  }

  // ---- allow / deny lists --------------------------------------------------------------------
  async getLists(actor: Actor, projectId: string): Promise<Lists> {
    await this.begin(actor, "lists.get", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    return this.store.getLists(actor.orgId, projectId);
  }

  async setLists(
    actor: Actor,
    projectId: string,
    lists: Lists,
  ): Promise<{ propagation: Propagation }> {
    await this.begin(actor, "lists.set", "admin");
    this.validateLists(lists);
    const guest = await this.store.isGuestOrg(actor.orgId);
    await this.store.transaction(actor.orgId, async (tx) => {
      const project = await this.mustProject(tx, actor.orgId, projectId);
      if (guest) await this.assertGuestListRoom(tx, actor.orgId, projectId, lists);
      const before = await tx.getLists(actor.orgId, projectId);
      await tx.setLists(actor.orgId, projectId, lists);
      await this.bump(tx, project);
      await this.audit(tx, actor, "lists.set", "project", projectId, { before, after: lists });
    });
    return { propagation: await this.flush(actor.orgId) };
  }

  // ---- audit and onboarding ------------------------------------------------------------------
  async listAudit(actor: Actor, limit = 50): Promise<AuditEntry[]> {
    await this.begin(actor, "audit.list", "admin");
    return this.store.listAudit(actor.orgId, Math.min(Math.max(1, limit), 200));
  }

  async getOnboardingStatus(
    actor: Actor,
    projectId: string,
    probe: { firstCheckSeenAt(projectId: string): Promise<number | null> },
  ): Promise<{ hasActiveKey: boolean; hasRule: boolean; firstCheckSeenAt: number | null }> {
    await this.begin(actor, "onboarding.status", "viewer");
    await this.mustProject(this.store, actor.orgId, projectId);
    const [keys, rules, seen] = await Promise.all([
      this.store.listApiKeys(actor.orgId, projectId),
      this.store.listRules(actor.orgId, projectId),
      probe.firstCheckSeenAt(projectId),
    ]);
    return {
      hasActiveKey: keys.some((k) => k.status === "active"),
      hasRule: rules.length > 0,
      firstCheckSeenAt: seen,
    };
  }

  // ---- propagation ---------------------------------------------------------------------------
  /**
   * Delivers pending outbox entries to the data plane in order. A Redis failure leaves them pending
   * (propagation delayed, never lost) until the next flush: call this from the worker on a timer.
   */
  async flush(orgId: string | null): Promise<Propagation> {
    const pending = await this.store.pendingOutbox(orgId);
    const newest = new Map<string, number>();
    for (const e of pending) if (e.kind === "config_snapshot") newest.set(e.projectId, e.id);
    const done: number[] = [];
    try {
      for (const e of pending) {
        if (e.kind === "config_snapshot") {
          if (newest.get(e.projectId) === e.id)
            await this.options.publisher.publishSnapshot(e.payload as ProjectConfig);
        } else if (e.kind === "key_projection") {
          const p = e.payload as {
            hash: string;
            projection: Parameters<DataPlanePublisher["setKeyProjection"]>[1];
          };
          await this.options.publisher.setKeyProjection(p.hash, p.projection);
        } else {
          await this.options.publisher.revokeKey((e.payload as { hash: string }).hash);
        }
        done.push(e.id);
      }
    } catch {
      await this.store.markDelivered(done);
      return "pending";
    }
    await this.store.markDelivered(done);
    return "published";
  }

  // ---- guest organizations (ADR-022) ---------------------------------------------------------
  /** Throws GuestBlockedError when the organization is a guest one. The flag comes from the database. */
  private async refuseInGuest(orgId: string, what: string): Promise<void> {
    if (await this.store.isGuestOrg(orgId))
      throw new GuestBlockedError(`${what} is not available in a guest session`);
  }

  private async assertGuestKeyRoom(tx: ControlStore, orgId: string): Promise<void> {
    let active = 0;
    for (const p of await tx.listProjects(orgId))
      active += (await tx.listApiKeys(orgId, p.id)).filter((k) => k.status === "active").length;
    if (active >= GUEST_LIMITS.keys)
      throw new GuestLimitError(
        `a guest organization has at most ${String(GUEST_LIMITS.keys)} active keys`,
      );
  }

  private async assertGuestListRoom(
    tx: ControlStore,
    orgId: string,
    projectId: string,
    next: Lists,
  ): Promise<void> {
    let others = 0;
    for (const p of await tx.listProjects(orgId)) {
      if (p.id === projectId) continue;
      const l = await tx.getLists(orgId, p.id);
      others += l.allowlist.length + l.denylist.length;
    }
    if (others + next.allowlist.length + next.denylist.length > GUEST_LIMITS.listEntries)
      throw new GuestLimitError(
        `a guest organization has at most ${String(GUEST_LIMITS.listEntries)} allow and deny list entries`,
      );
  }

  /** The fixed limits for rules in a guest organization. A normal organization passes straight through. */
  private async checkGuestRule(orgId: string, spec: Rule, creating: boolean): Promise<void> {
    if (!(await this.store.isGuestOrg(orgId))) return;
    const issues: { path: string; message: string }[] = [];
    if (spec.windowMs > GUEST_LIMITS.maxWindowMs)
      issues.push({ path: "windowMs", message: "at most 1 hour in a guest session" });
    if (spec.limit > GUEST_LIMITS.maxRuleLimit)
      issues.push({
        path: "limit",
        message: `at most ${String(GUEST_LIMITS.maxRuleLimit)} in a guest session`,
      });
    if (spec.monthlyQuota !== undefined)
      issues.push({
        path: "monthlyQuota",
        message: "monthly quotas are not available in a guest session",
      });
    if (spec.plans !== undefined && Object.keys(spec.plans).length > 0)
      issues.push({ path: "plans", message: "plans are not available in a guest session" });
    if (issues.length > 0) throw new ValidationFailedError(issues);
    if (!creating) return;
    let total = 0;
    for (const p of await this.store.listProjects(orgId))
      total += (await this.store.listRules(orgId, p.id)).length;
    if (total >= GUEST_LIMITS.rules)
      throw new GuestLimitError(
        `a guest organization has at most ${String(GUEST_LIMITS.rules)} rules`,
      );
  }

  /** Background job: the guest organizations these users own. */
  systemGuestOrgsOf(userIds: readonly string[]): Promise<{ orgId: string; userId: string }[]> {
    return this.store.systemGuestOrgsOf(userIds);
  }

  /** Background job: how many guest organizations exist. */
  systemCountGuestOrgs(): Promise<number> {
    return this.store.systemCountGuestOrgs();
  }

  /**
   * Background job: removes one guest organization and what it left in Redis. In order: revoke
   * every key and publish an empty configuration for every project, then delete the Redis keys of
   * those projects, then delete the organization (which takes its projects, rules, keys, lists,
   * audit log and membership with it). Any failure leaves the organization in place for the next
   * sweep, so nothing is half deleted. Returns false for an organization that is not a guest.
   */
  async systemDeleteGuestOrg(orgId: string): Promise<boolean> {
    if (!(await this.store.isGuestOrg(orgId))) return false;
    const projectIds: string[] = [];
    await this.store.transaction(orgId, async (tx) => {
      for (const project of await tx.listProjects(orgId)) {
        projectIds.push(project.id);
        for (const k of await tx.listApiKeys(orgId, project.id))
          if (k.status === "active")
            await tx.enqueueOutbox(orgId, project.id, "key_revoked", { hash: k.secretHash });
        await tx.enqueueOutbox(orgId, project.id, "config_snapshot", {
          id: project.id,
          name: project.name,
          version: project.configVersion + 1,
          failMode: project.failMode,
          trustedProxyDepth: project.trustedProxyDepth,
          allowlist: [],
          denylist: [],
          rules: [],
          guest: true,
        } satisfies ProjectConfig);
      }
    });
    if ((await this.flush(orgId)) !== "published") return false;
    for (const id of projectIds) await this.options.publisher.purgeProject?.(id);
    return this.store.systemDeleteGuestOrg(orgId);
  }

  // ---- internals -----------------------------------------------------------------------------
  private async limit(actor: Actor, action: string): Promise<void> {
    const r = await this.options.rateLimit?.(actor, action);
    if (r !== undefined && !r.allowed) throw new RateLimitedError(r.retryAfterSeconds);
  }

  private async begin(actor: Actor, action: string, need: Role): Promise<void> {
    await this.limit(actor, action);
    const role = await this.store.getRole(actor.orgId, actor.userId);
    if (role === null || LEVEL[role] < LEVEL[need]) throw new ForbiddenError("forbidden");
  }

  private async audit(
    tx: ControlStore,
    actor: Actor,
    action: string,
    targetType: string,
    targetId: string,
    diff: unknown,
  ): Promise<void> {
    await tx.appendAudit({
      orgId: actor.orgId,
      actorId: actor.userId,
      action,
      targetType,
      targetId,
      diff,
      ip: actor.ip ?? null,
      at: this.clock(),
    });
  }

  private async mustProject(s: ControlStore, orgId: string, projectId: string): Promise<Project> {
    const p = await s.getProject(orgId, projectId);
    if (p === null) throw new NotFoundError("project not found");
    return p;
  }

  private async mustKey(
    s: ControlStore,
    orgId: string,
    projectId: string,
    keyId: string,
  ): Promise<ApiKeyRecord> {
    const k = await s.getApiKey(orgId, keyId);
    if (k === null || k.projectId !== projectId) throw new NotFoundError("key not found");
    return k;
  }

  private async assertNotLastOwner(tx: ControlStore, orgId: string): Promise<void> {
    if ((await tx.listMembers(orgId)).filter((m) => m.role === "owner").length <= 1)
      throw new ConflictError("an organization must keep at least one owner");
  }

  private validated(input: unknown): Rule {
    const r = validateRule(input);
    if (!r.ok) throw new ValidationFailedError(r.errors);
    return r.value;
  }

  private validateScopes(scopes: readonly string[]): KeyScope[] {
    const bad = scopes.filter((s) => !KEY_SCOPES.includes(s as KeyScope));
    if (scopes.length === 0 || bad.length > 0)
      throw new ValidationFailedError([
        {
          path: "scopes",
          message: `choose from ${KEY_SCOPES.join(", ")}${bad.length > 0 ? `; unknown: ${bad.join(", ")}` : ""}`,
        },
      ]);
    return [...new Set(scopes)] as KeyScope[];
  }

  private validateLists(lists: Lists): void {
    const issues: { path: string; message: string }[] = [];
    const check = (entries: readonly ListEntry[], name: string): void => {
      if (entries.length > 1000) issues.push({ path: name, message: "at most 1000 entries" });
      entries.forEach((e, i) => {
        const path = `${name}[${String(i)}]`;
        if (!["ip", "api_key", "user"].includes(e.type) || e.value === "" || e.value.length > 256) {
          issues.push({ path, message: "invalid entry" });
          return;
        }
        if (e.type !== "ip") return;
        const [addr = "", prefix] = e.value.split("/");
        const family = isIP(addr);
        const max = family === 4 ? 32 : 128;
        if (
          family === 0 ||
          (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) <= max))
        )
          issues.push({ path, message: "not a valid IP or CIDR" });
      });
    };
    check(lists.allowlist, "allowlist");
    check(lists.denylist, "denylist");
    if (issues.length > 0) throw new ValidationFailedError(issues);
  }

  private async snapshot(tx: ControlStore, project: Project): Promise<ProjectConfig> {
    const [rules, lists] = await Promise.all([
      tx.listRules(project.orgId, project.id),
      tx.getLists(project.orgId, project.id),
    ]);
    return {
      id: project.id,
      name: project.name,
      version: project.configVersion,
      failMode: project.failMode,
      trustedProxyDepth: project.trustedProxyDepth,
      allowlist: lists.allowlist,
      denylist: lists.denylist,
      rules: rules.sort((a, b) => a.key.localeCompare(b.key)).map((r) => r.spec),
      ...(project.guest === true ? { guest: true } : {}),
    };
  }

  /** Increments the project's config version and queues the new snapshot, inside the caller's transaction. */
  private async bump(tx: ControlStore, project: Project): Promise<Project> {
    const next = { ...project, configVersion: project.configVersion + 1 };
    await tx.saveProject(next);
    await tx.enqueueOutbox(
      project.orgId,
      project.id,
      "config_snapshot",
      await this.snapshot(tx, next),
    );
    return next;
  }

  private async issueKey(
    tx: ControlStore,
    actor: Actor,
    projectId: string,
    label: string,
    scopes: readonly KeyScope[],
    env: "live" | "test",
    action: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ key: string; apiKey: ApiKeyView }> {
    let prefix = "";
    do prefix = randomBytes(6).toString("hex").slice(0, 8);
    while (await tx.prefixExists(prefix));
    const key = `gk_${env}_${prefix}_${randomBytes(32).toString("base64url")}`;
    const record: ApiKeyRecord = {
      id: randomUUID(),
      orgId: actor.orgId,
      projectId,
      prefix,
      secretHash: hashApiKey(key, this.options.pepper),
      scopes,
      label,
      status: "active",
      rotatingUntil: null,
      createdBy: actor.userId,
      createdAt: this.clock(),
      revokedAt: null,
    };
    await tx.insertApiKey(record);
    await tx.enqueueOutbox(actor.orgId, projectId, "key_projection", {
      hash: record.secretHash,
      projection: { keyId: record.id, projectId, scopes, status: "active" },
    });
    // The audit diff deliberately excludes the secret and its hash.
    await this.audit(tx, actor, action, "api_key", record.id, {
      after: { prefix, label, scopes, env },
      ...extra,
    });
    return { key, apiKey: view(record) };
  }

  private async revokeInTx(
    tx: ControlStore,
    actor: Actor,
    k: ApiKeyRecord,
    reason?: string,
  ): Promise<void> {
    if (k.status === "revoked") return;
    await tx.saveApiKey({ ...k, status: "revoked", revokedAt: this.clock() });
    await tx.enqueueOutbox(k.orgId, k.projectId, "key_revoked", { hash: k.secretHash });
    await this.audit(tx, actor, "key.revoke", "api_key", k.id, {
      before: { prefix: k.prefix, status: k.status },
      ...(reason === undefined ? {} : { reason }),
    });
  }

  private async writeRule(
    actor: Actor,
    action: string,
    projectId: string,
    spec: Rule,
    expected: number,
    idempotencyKey: string | undefined,
  ): Promise<RuleWriteResult> {
    const requestHash = sha({ action, projectId, expected, spec });
    const result = await this.store.transaction(
      actor.orgId,
      async (tx): Promise<Omit<RuleWriteResult, "propagation">> => {
        if (idempotencyKey !== undefined) {
          const prior = await tx.getIdempotent(actor.orgId, idempotencyKey);
          if (prior !== null) {
            if (prior.requestHash !== requestHash)
              throw new IdempotencyConflictError(
                "Idempotency-Key was already used with a different request",
              );
            return { ...(prior.response as Omit<RuleWriteResult, "propagation">), replayed: true };
          }
        }
        const project = await this.mustProject(tx, actor.orgId, projectId);
        const existing = await tx.getRule(actor.orgId, projectId, spec.id);
        if (expected === 0 && existing !== null) throw new ConflictError("rule already exists");
        if (expected > 0 && existing === null) throw new NotFoundError("rule not found");
        if (existing !== null && existing.version !== expected)
          throw new PreconditionFailedError(existing.version);

        let record: RuleRecord;
        let configVersion = project.configVersion;
        if (existing !== null && canonical(existing.spec) === canonical(spec)) {
          record = existing; // saving an unchanged rule creates no version and propagates nothing
        } else {
          record = {
            orgId: actor.orgId,
            projectId,
            key: spec.id,
            version: expected + 1,
            spec,
            updatedBy: actor.userId,
            updatedAt: this.clock(),
          };
          try {
            await tx.writeRuleVersion(record, expected);
          } catch (error) {
            if (error instanceof ConflictError)
              throw new PreconditionFailedError(
                (await tx.getRule(actor.orgId, projectId, spec.id))?.version ?? 0,
              );
            throw error;
          }
          configVersion = (await this.bump(tx, project)).configVersion;
          await this.audit(tx, actor, action, "rule", `${projectId}/${spec.id}`, {
            before: existing?.spec ?? null,
            after: spec,
            version: record.version,
          });
        }
        const response = { rule: record, configVersion, replayed: false };
        if (idempotencyKey !== undefined)
          await tx.putIdempotent(actor.orgId, idempotencyKey, requestHash, response);
        return response;
      },
    );
    return { ...result, propagation: await this.flush(actor.orgId) };
  }
}

export interface RuleWriteResult {
  readonly rule: RuleRecord;
  readonly configVersion: number;
  readonly propagation: Propagation;
  /** True when an Idempotency-Key replay returned the original result without doing anything. */
  readonly replayed: boolean;
}
