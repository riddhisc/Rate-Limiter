import type {
  ApiKeyRecord,
  AuditEntry,
  Lists,
  OutboxEntry,
  OutboxKind,
  Organization,
  Project,
  Role,
  RuleRecord,
  RuleVersionRecord,
} from "./types.js";

/**
 * Persistence port. EVERY method takes the org id, and implementations must scope to it: the
 * Postgres implementation additionally sets `app.org_id` so Row Level Security backs this up.
 * There is deliberately no update or delete for audit entries.
 */
export interface ControlStore {
  transaction<T>(orgId: string, fn: (tx: ControlStore) => Promise<T>): Promise<T>;

  createOrg(userId: string, org: Organization): Promise<void>;
  listOrgsForUser(userId: string): Promise<Organization[]>;
  getRole(orgId: string, userId: string): Promise<Role | null>;
  setMember(orgId: string, userId: string, role: Role): Promise<void>;
  removeMember(orgId: string, userId: string): Promise<void>;
  listMembers(orgId: string): Promise<{ userId: string; role: Role }[]>;
  /** True for a guest organization. Read from the database, never from anything the caller sends. */
  isGuestOrg(orgId: string): Promise<boolean>;
  /** Background job (cross-tenant): the guest organizations these users own. */
  systemGuestOrgsOf(userIds: readonly string[]): Promise<{ orgId: string; userId: string }[]>;
  /**
   * Background job (cross-tenant): deletes a guest organization and everything in it. Refuses (false)
   * for an organization that is not a guest, so a bug in the caller can never delete a real one.
   */
  systemDeleteGuestOrg(orgId: string): Promise<boolean>;
  /** Background job: how many guest organizations exist right now. */
  systemCountGuestOrgs(): Promise<number>;

  insertProject(project: Project): Promise<void>;
  getProject(orgId: string, projectId: string): Promise<Project | null>;
  listProjects(orgId: string): Promise<Project[]>;
  saveProject(project: Project): Promise<void>;
  deleteProject(orgId: string, projectId: string): Promise<void>;

  insertApiKey(key: ApiKeyRecord): Promise<void>;
  getApiKey(orgId: string, keyId: string): Promise<ApiKeyRecord | null>;
  listApiKeys(orgId: string, projectId: string): Promise<ApiKeyRecord[]>;
  listExpiredRotations(nowMs: number): Promise<ApiKeyRecord[]>;
  saveApiKey(key: ApiKeyRecord): Promise<void>;
  prefixExists(prefix: string): Promise<boolean>;

  getRule(orgId: string, projectId: string, key: string): Promise<RuleRecord | null>;
  listRules(orgId: string, projectId: string): Promise<RuleRecord[]>;
  /** Inserts version 1, or version expected+1. Throws if the stored version != expected (optimistic lock). */
  writeRuleVersion(record: RuleRecord, expectedVersion: number): Promise<void>;
  listRuleVersions(orgId: string, projectId: string, key: string): Promise<RuleVersionRecord[]>;

  getLists(orgId: string, projectId: string): Promise<Lists>;
  setLists(orgId: string, projectId: string, lists: Lists): Promise<void>;

  getIdempotent(
    orgId: string,
    key: string,
  ): Promise<{ requestHash: string; response: unknown } | null>;
  putIdempotent(orgId: string, key: string, requestHash: string, response: unknown): Promise<void>;

  appendAudit(entry: Omit<AuditEntry, "id">): Promise<void>;
  listAudit(orgId: string, limit: number): Promise<AuditEntry[]>;

  enqueueOutbox(
    orgId: string,
    projectId: string,
    kind: OutboxKind,
    payload: unknown,
  ): Promise<void>;
  pendingOutbox(orgId: string | null): Promise<OutboxEntry[]>;
  markDelivered(ids: readonly number[]): Promise<void>;
}
