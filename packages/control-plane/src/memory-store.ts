import type { ControlStore } from "./store.js";
import type {
  ApiKeyRecord,
  AuditEntry,
  Lists,
  Organization,
  OutboxEntry,
  OutboxKind,
  Project,
  Role,
  RuleRecord,
  RuleVersionRecord,
} from "./types.js";
import { ConflictError } from "./types.js";

interface OrgData {
  projects: Map<string, Project>;
  keys: Map<string, ApiKeyRecord>;
  rules: Map<string, RuleRecord>; // `${projectId}/${key}`
  versions: Map<string, RuleVersionRecord[]>;
  lists: Map<string, Lists>;
  idem: Map<string, { requestHash: string; response: unknown }>;
  audit: AuditEntry[];
  members: Map<string, Role>;
}

const clone = <T>(v: T): T => structuredClone(v);

/** In-memory ControlStore: same contract as the Postgres one, used by tests and local previews. */
export class MemoryControlStore implements ControlStore {
  private readonly orgs = new Map<string, Organization>();
  private readonly data = new Map<string, OrgData>();
  private readonly outbox: (OutboxEntry & { delivered: boolean })[] = [];
  private nextAudit = 1;
  private nextOutbox = 1;

  private org(orgId: string): OrgData | undefined {
    return this.data.get(orgId);
  }
  private must(orgId: string): OrgData {
    const d = this.data.get(orgId);
    if (d === undefined) throw new Error("unknown org");
    return d;
  }

  /** Transactions are serialised (like row locks would): a rollback must never clobber a concurrent commit. */
  private tail: Promise<unknown> = Promise.resolve();

  transaction<T>(orgId: string, fn: (tx: ControlStore) => Promise<T>): Promise<T> {
    const run = (): Promise<T> => this.runTransaction(orgId, fn);
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async runTransaction<T>(orgId: string, fn: (tx: ControlStore) => Promise<T>): Promise<T> {
    const d = this.org(orgId);
    const snapshot = d === undefined ? undefined : clone(d);
    const outboxLen = this.outbox.length;
    const auditLen = d?.audit.length ?? 0;
    try {
      return await fn(this);
    } catch (error) {
      if (snapshot !== undefined) this.data.set(orgId, snapshot); // roll back
      this.outbox.length = outboxLen;
      const after = this.org(orgId);
      if (after !== undefined) after.audit.length = Math.min(after.audit.length, auditLen);
      throw error;
    }
  }

  createOrg(userId: string, org: Organization): Promise<void> {
    if ([...this.orgs.values()].some((o) => o.slug === org.slug))
      return Promise.reject(new ConflictError("slug taken"));
    this.orgs.set(org.id, org);
    this.data.set(org.id, {
      projects: new Map(),
      keys: new Map(),
      rules: new Map(),
      versions: new Map(),
      lists: new Map(),
      idem: new Map(),
      audit: [],
      members: new Map([[userId, "owner"]]),
    });
    return Promise.resolve();
  }
  listOrgsForUser(userId: string): Promise<Organization[]> {
    return Promise.resolve(
      [...this.data]
        .filter(([, d]) => d.members.has(userId))
        .map(([id]) => this.orgs.get(id))
        .filter((o): o is Organization => o !== undefined),
    );
  }
  getRole(orgId: string, userId: string): Promise<Role | null> {
    return Promise.resolve(this.org(orgId)?.members.get(userId) ?? null);
  }
  setMember(orgId: string, userId: string, role: Role): Promise<void> {
    this.must(orgId).members.set(userId, role);
    return Promise.resolve();
  }
  removeMember(orgId: string, userId: string): Promise<void> {
    this.must(orgId).members.delete(userId);
    return Promise.resolve();
  }
  isGuestOrg(orgId: string): Promise<boolean> {
    return Promise.resolve(this.orgs.get(orgId)?.guest === true);
  }
  systemGuestOrgsOf(userIds: readonly string[]): Promise<{ orgId: string; userId: string }[]> {
    const out: { orgId: string; userId: string }[] = [];
    for (const [orgId, d] of this.data) {
      if (this.orgs.get(orgId)?.guest !== true) continue;
      for (const userId of userIds) if (d.members.has(userId)) out.push({ orgId, userId });
    }
    return Promise.resolve(out);
  }
  systemDeleteGuestOrg(orgId: string): Promise<boolean> {
    if (this.orgs.get(orgId)?.guest !== true) return Promise.resolve(false);
    this.orgs.delete(orgId);
    this.data.delete(orgId);
    for (let i = this.outbox.length - 1; i >= 0; i -= 1)
      if (this.outbox[i]?.orgId === orgId) this.outbox.splice(i, 1);
    return Promise.resolve(true);
  }
  systemCountGuestOrgs(): Promise<number> {
    return Promise.resolve([...this.orgs.values()].filter((o) => o.guest === true).length);
  }
  listMembers(orgId: string): Promise<{ userId: string; role: Role }[]> {
    return Promise.resolve(
      [...this.must(orgId).members].map(([userId, role]) => ({ userId, role })),
    );
  }

  insertProject(p: Project): Promise<void> {
    const d = this.must(p.orgId);
    if ([...d.projects.values()].some((x) => x.slug === p.slug))
      return Promise.reject(new ConflictError("project slug taken"));
    d.projects.set(p.id, clone(p));
    return Promise.resolve();
  }
  getProject(orgId: string, id: string): Promise<Project | null> {
    return Promise.resolve(clone(this.org(orgId)?.projects.get(id) ?? null));
  }
  listProjects(orgId: string): Promise<Project[]> {
    return Promise.resolve(clone([...(this.org(orgId)?.projects.values() ?? [])]));
  }
  saveProject(p: Project): Promise<void> {
    this.must(p.orgId).projects.set(p.id, clone(p));
    return Promise.resolve();
  }
  deleteProject(orgId: string, id: string): Promise<void> {
    const d = this.must(orgId);
    d.projects.delete(id);
    for (const [k, v] of d.keys) if (v.projectId === id) d.keys.delete(k);
    for (const [k, v] of d.rules)
      if (v.projectId === id) {
        d.rules.delete(k);
        d.versions.delete(k);
      }
    d.lists.delete(id);
    return Promise.resolve();
  }

  insertApiKey(k: ApiKeyRecord): Promise<void> {
    this.must(k.orgId).keys.set(k.id, clone(k));
    return Promise.resolve();
  }
  getApiKey(orgId: string, id: string): Promise<ApiKeyRecord | null> {
    return Promise.resolve(clone(this.org(orgId)?.keys.get(id) ?? null));
  }
  listApiKeys(orgId: string, projectId: string): Promise<ApiKeyRecord[]> {
    return Promise.resolve(
      clone([...(this.org(orgId)?.keys.values() ?? [])].filter((k) => k.projectId === projectId)),
    );
  }
  listExpiredRotations(nowMs: number): Promise<ApiKeyRecord[]> {
    const out: ApiKeyRecord[] = [];
    for (const d of this.data.values())
      for (const k of d.keys.values())
        if (k.status === "active" && k.rotatingUntil !== null && k.rotatingUntil <= nowMs)
          out.push(clone(k));
    return Promise.resolve(out);
  }
  saveApiKey(k: ApiKeyRecord): Promise<void> {
    this.must(k.orgId).keys.set(k.id, clone(k));
    return Promise.resolve();
  }
  prefixExists(prefix: string): Promise<boolean> {
    return Promise.resolve(
      [...this.data.values()].some((d) => [...d.keys.values()].some((k) => k.prefix === prefix)),
    );
  }

  getRule(orgId: string, projectId: string, key: string): Promise<RuleRecord | null> {
    return Promise.resolve(clone(this.org(orgId)?.rules.get(`${projectId}/${key}`) ?? null));
  }
  listRules(orgId: string, projectId: string): Promise<RuleRecord[]> {
    return Promise.resolve(
      clone([...(this.org(orgId)?.rules.values() ?? [])].filter((r) => r.projectId === projectId)),
    );
  }
  writeRuleVersion(r: RuleRecord, expected: number): Promise<void> {
    const d = this.must(r.orgId);
    const id = `${r.projectId}/${r.key}`;
    const current = d.rules.get(id)?.version ?? 0;
    if (current !== expected)
      return Promise.reject(new ConflictError(`stored version is ${String(current)}`));
    d.rules.set(id, clone(r));
    const history = d.versions.get(id) ?? [];
    history.push({
      version: r.version,
      spec: clone(r.spec),
      createdBy: r.updatedBy,
      createdAt: r.updatedAt,
    });
    d.versions.set(id, history);
    return Promise.resolve();
  }
  listRuleVersions(orgId: string, projectId: string, key: string): Promise<RuleVersionRecord[]> {
    return Promise.resolve(clone(this.org(orgId)?.versions.get(`${projectId}/${key}`) ?? []));
  }

  getLists(orgId: string, projectId: string): Promise<Lists> {
    return Promise.resolve(
      clone(this.org(orgId)?.lists.get(projectId) ?? { allowlist: [], denylist: [] }),
    );
  }
  setLists(orgId: string, projectId: string, lists: Lists): Promise<void> {
    this.must(orgId).lists.set(projectId, clone(lists));
    return Promise.resolve();
  }

  getIdempotent(
    orgId: string,
    key: string,
  ): Promise<{ requestHash: string; response: unknown } | null> {
    return Promise.resolve(clone(this.org(orgId)?.idem.get(key) ?? null));
  }
  putIdempotent(orgId: string, key: string, requestHash: string, response: unknown): Promise<void> {
    this.must(orgId).idem.set(key, clone({ requestHash, response }));
    return Promise.resolve();
  }

  appendAudit(e: Omit<AuditEntry, "id">): Promise<void> {
    this.must(e.orgId).audit.push({ ...clone(e), id: this.nextAudit++ });
    return Promise.resolve();
  }
  listAudit(orgId: string, limit: number): Promise<AuditEntry[]> {
    return Promise.resolve(clone([...(this.org(orgId)?.audit ?? [])].reverse().slice(0, limit)));
  }

  enqueueOutbox(
    orgId: string,
    projectId: string,
    kind: OutboxKind,
    payload: unknown,
  ): Promise<void> {
    this.outbox.push({
      id: this.nextOutbox++,
      orgId,
      projectId,
      kind,
      payload: clone(payload),
      delivered: false,
    });
    return Promise.resolve();
  }
  pendingOutbox(orgId: string | null): Promise<OutboxEntry[]> {
    return Promise.resolve(
      clone(this.outbox.filter((o) => !o.delivered && (orgId === null || o.orgId === orgId))),
    );
  }
  markDelivered(ids: readonly number[]): Promise<void> {
    for (const o of this.outbox) if (ids.includes(o.id)) o.delivered = true;
    return Promise.resolve();
  }
}
