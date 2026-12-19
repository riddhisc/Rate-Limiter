import { isIP } from "node:net";
import type { ListEntry, Rule } from "@riddhisc/gatekeeper-core";
import type { ControlStore } from "./store.js";
import type {
  ApiKeyRecord,
  AuditEntry,
  KeyScope,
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

export type SqlRow = Readonly<Record<string, unknown>>;

/** The slice of a node-postgres client this store needs. `pg.Pool` and `pg.PoolClient` fit it. */
export interface SqlClient {
  query(text: string, params?: readonly unknown[]): Promise<{ rows: readonly SqlRow[] }>;
}
export interface SqlConnection extends SqlClient {
  release(): void;
}
export interface SqlPool extends SqlClient {
  connect(): Promise<SqlConnection>;
}

export interface PostgresStoreOptions {
  /** Serves tenant work. Row Level Security applies: every transaction switches to `role`. */
  readonly pool: SqlPool;
  /**
   * Serves the few jobs that span tenants (key prefix check, rotation sweep, outbox delivery).
   * Connect it as a role that bypasses Row Level Security, and keep it out of request handlers.
   */
  readonly system: SqlClient;
  /** Role every tenant transaction switches to. Default `gatekeeper_app`. */
  readonly role?: string;
}

type Row = SqlRow;

interface Bound {
  readonly client: SqlClient;
  readonly orgId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

const str = (r: Row, k: string): string => {
  const v = r[k];
  if (typeof v !== "string") throw new Error(`column ${k} is not text`);
  return v;
};
const num = (r: Row, k: string): number => {
  const v = r[k];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) throw new Error(`column ${k} is not a number`);
  return n;
};
const numOrNull = (r: Row, k: string): number | null => (r[k] == null ? null : num(r, k));

/** Milliseconds since the epoch as a JS number (never a string, never a Date). */
const ms = (column: string): string => `round(extract(epoch FROM ${column}) * 1000)::float8`;
/** A timestamptz from a millisecond parameter. NULL stays NULL. */
const at = (param: number): string => `to_timestamp($${String(param)}::float8 / 1000.0)`;

const PROJECT_COLUMNS =
  "id, org_id, slug, name, fail_mode, trusted_proxy_depth, config_version::float8 AS config_version, is_demo";
const KEY_COLUMNS = `id, org_id, project_id, prefix, secret_hash, to_jsonb(scopes) AS scopes, label, status,
  ${ms("rotating_until")} AS rotating_until, created_by, ${ms("created_at")} AS created_at,
  ${ms("revoked_at")} AS revoked_at`;
const RULE_SELECT = `SELECT r.org_id, r.project_id, r.rule_key, r.current_version AS version, v.spec,
  v.created_by AS updated_by, ${ms("v.created_at")} AS updated_at
  FROM rules r JOIN rule_versions v ON v.rule_id = r.id AND v.version = r.current_version`;

const toProject = (r: Row): Project => ({
  id: str(r, "id"),
  orgId: str(r, "org_id"),
  slug: str(r, "slug"),
  name: str(r, "name"),
  failMode: str(r, "fail_mode") === "closed" ? "closed" : "open",
  trustedProxyDepth: num(r, "trusted_proxy_depth"),
  configVersion: num(r, "config_version"),
  ...(r.is_demo === true ? { guest: true } : {}),
});

const toKey = (r: Row): ApiKeyRecord => ({
  id: str(r, "id"),
  orgId: str(r, "org_id"),
  projectId: str(r, "project_id"),
  prefix: str(r, "prefix"),
  secretHash: str(r, "secret_hash"),
  scopes: r.scopes as KeyScope[],
  label: str(r, "label"),
  status: str(r, "status") === "revoked" ? "revoked" : "active",
  rotatingUntil: numOrNull(r, "rotating_until"),
  createdBy: str(r, "created_by"),
  createdAt: num(r, "created_at"),
  revokedAt: numOrNull(r, "revoked_at"),
});

const toRule = (r: Row): RuleRecord => ({
  orgId: str(r, "org_id"),
  projectId: str(r, "project_id"),
  key: str(r, "rule_key"),
  version: num(r, "version"),
  spec: r.spec as Rule,
  updatedBy: str(r, "updated_by"),
  updatedAt: num(r, "updated_at"),
});

function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Turns "that name is taken" from the database into the error the control plane understands. */
async function orConflict<T>(work: Promise<T>, message: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (sqlState(error) === "23505") throw new ConflictError(message);
    throw error;
  }
}

/**
 * Postgres implementation of the ControlStore contract. Isolation is enforced twice, like the
 * schema says: every query names its org, and every tenant transaction sets `app.org_id` and drops
 * to the restricted role, so Row Level Security stops a query that forgot its WHERE clause.
 */
export class PostgresControlStore implements ControlStore {
  private readonly role: string;

  /** `bound` is set only for the store handed to a `transaction` callback. */
  constructor(
    private readonly options: PostgresStoreOptions,
    private readonly bound: Bound | null = null,
  ) {
    const role = options.role ?? "gatekeeper_app";
    if (!ROLE.test(role)) throw new Error("invalid database role name");
    this.role = role;
  }

  // ---- transactions ------------------------------------------------------------------------
  private async scoped<T>(
    orgId: string | null,
    userId: string | null,
    work: (q: SqlClient) => Promise<T>,
  ): Promise<T> {
    if (orgId !== null && !UUID.test(orgId)) throw new Error("invalid organization id");
    if (this.bound !== null) {
      if (orgId !== null && orgId !== this.bound.orgId)
        throw new Error("a transaction is limited to the organization it was opened for");
      if (userId !== null)
        await this.bound.client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      return work(this.bound.client);
    }
    return this.withConnection(orgId, userId, work);
  }

  private async withConnection<T>(
    orgId: string | null,
    userId: string | null,
    work: (q: SqlClient) => Promise<T>,
  ): Promise<T> {
    const connection = await this.options.pool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query(`SET LOCAL ROLE "${this.role}"`);
      await connection.query(
        "SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)",
        [orgId ?? "", userId ?? ""],
      );
      const result = await work(connection);
      await connection.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        // the connection is already gone; the original error is the one that matters
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  transaction<T>(orgId: string, fn: (tx: ControlStore) => Promise<T>): Promise<T> {
    if (this.bound !== null) {
      if (orgId !== this.bound.orgId)
        return Promise.reject(new Error("a transaction is limited to its own organization"));
      return fn(this);
    }
    return this.scoped(orgId, null, (client) =>
      fn(new PostgresControlStore(this.options, { client, orgId })),
    );
  }

  // ---- organizations and members -----------------------------------------------------------
  async createOrg(userId: string, org: Organization): Promise<void> {
    await orConflict(
      this.scoped(org.id, userId, async (q) => {
        await q.query(
          "INSERT INTO organizations (id, name, slug, is_demo) VALUES ($1::uuid, $2, $3, $4)",
          [org.id, org.name, org.slug, org.guest === true],
        );
        await q.query(
          "INSERT INTO memberships (org_id, user_id, role, created_at) VALUES ($1::uuid, $2, 'owner', clock_timestamp())",
          [org.id, userId],
        );
      }),
      "slug taken",
    );
  }

  listOrgsForUser(userId: string): Promise<Organization[]> {
    return this.scoped(null, userId, async (q) => {
      const { rows } = await q.query(
        "SELECT id, name, slug, is_demo FROM organizations ORDER BY created_at, id",
      );
      return rows.map((r) => ({
        id: str(r, "id"),
        name: str(r, "name"),
        slug: str(r, "slug"),
        ...(r.is_demo === true ? { guest: true } : {}),
      }));
    });
  }

  getRole(orgId: string, userId: string): Promise<Role | null> {
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query(
        "SELECT role::text AS role FROM memberships WHERE org_id = $1::uuid AND user_id = $2",
        [orgId, userId],
      );
      const role = rows[0] === undefined ? null : str(rows[0], "role");
      return role === "owner" || role === "admin" || role === "viewer" ? role : null;
    });
  }

  setMember(orgId: string, userId: string, role: Role): Promise<void> {
    return this.scoped(orgId, null, async (q) => {
      await q.query(
        `INSERT INTO memberships (org_id, user_id, role, created_at)
         VALUES ($1::uuid, $2, $3::member_role, clock_timestamp())
         ON CONFLICT (org_id, user_id) DO UPDATE SET role = excluded.role`,
        [orgId, userId, role],
      );
    });
  }

  removeMember(orgId: string, userId: string): Promise<void> {
    return this.scoped(orgId, null, async (q) => {
      await q.query("DELETE FROM memberships WHERE org_id = $1::uuid AND user_id = $2", [
        orgId,
        userId,
      ]);
    });
  }

  isGuestOrg(orgId: string): Promise<boolean> {
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query("SELECT is_demo FROM organizations WHERE id = $1::uuid", [
        orgId,
      ]);
      return rows[0]?.is_demo === true;
    });
  }

  async systemGuestOrgsOf(
    userIds: readonly string[],
  ): Promise<{ orgId: string; userId: string }[]> {
    if (userIds.length === 0) return [];
    const { rows } = await this.options.system.query(
      `SELECT m.org_id, m.user_id FROM memberships m
       JOIN organizations o ON o.id = m.org_id
       WHERE o.is_demo AND m.user_id = ANY($1::text[])`,
      [userIds],
    );
    return rows.map((r) => ({ orgId: str(r, "org_id"), userId: str(r, "user_id") }));
  }

  async systemDeleteGuestOrg(orgId: string): Promise<boolean> {
    if (!UUID.test(orgId)) return false;
    // delete_guest_org() is the safety catch: it refuses (false) for an organization that is not a guest.
    const { rows } = await this.options.system.query("SELECT delete_guest_org($1::uuid) AS gone", [
      orgId,
    ]);
    return rows[0]?.gone === true;
  }

  async systemCountGuestOrgs(): Promise<number> {
    const { rows } = await this.options.system.query(
      "SELECT count(*)::int AS n FROM organizations WHERE is_demo",
      [],
    );
    return rows[0] === undefined ? 0 : num(rows[0], "n");
  }

  listMembers(orgId: string): Promise<{ userId: string; role: Role }[]> {
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query(
        "SELECT user_id, role::text AS role FROM memberships WHERE org_id = $1::uuid ORDER BY created_at, user_id",
        [orgId],
      );
      return rows.map((r) => ({ userId: str(r, "user_id"), role: str(r, "role") as Role }));
    });
  }

  // ---- projects ----------------------------------------------------------------------------
  insertProject(p: Project): Promise<void> {
    return orConflict(
      this.scoped(p.orgId, null, async (q) => {
        await q.query(
          `INSERT INTO projects (id, org_id, slug, name, fail_mode, trusted_proxy_depth, config_version, created_at, is_demo)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, clock_timestamp(), $8)`,
          [
            p.id,
            p.orgId,
            p.slug,
            p.name,
            p.failMode,
            p.trustedProxyDepth,
            p.configVersion,
            p.guest === true,
          ],
        );
      }),
      "project slug taken",
    );
  }

  getProject(orgId: string, projectId: string): Promise<Project | null> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(projectId)) return null;
      const { rows } = await q.query(
        `SELECT ${PROJECT_COLUMNS} FROM projects WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, projectId],
      );
      return rows[0] === undefined ? null : toProject(rows[0]);
    });
  }

  listProjects(orgId: string): Promise<Project[]> {
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query(
        `SELECT ${PROJECT_COLUMNS} FROM projects WHERE org_id = $1::uuid ORDER BY created_at, id`,
        [orgId],
      );
      return rows.map(toProject);
    });
  }

  saveProject(p: Project): Promise<void> {
    return this.scoped(p.orgId, null, async (q) => {
      await q.query(
        `UPDATE projects SET name = $3, fail_mode = $4, trusted_proxy_depth = $5, config_version = $6
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [p.orgId, p.id, p.name, p.failMode, p.trustedProxyDepth, p.configVersion],
      );
    });
  }

  deleteProject(orgId: string, projectId: string): Promise<void> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(projectId)) return;
      await q.query("DELETE FROM projects WHERE org_id = $1::uuid AND id = $2::uuid", [
        orgId,
        projectId,
      ]);
    });
  }

  // ---- API keys ----------------------------------------------------------------------------
  insertApiKey(k: ApiKeyRecord): Promise<void> {
    return orConflict(
      this.scoped(k.orgId, null, async (q) => {
        await q.query(
          `INSERT INTO api_keys (id, org_id, project_id, prefix, secret_hash, scopes, label, status,
                                 rotating_until, created_by, created_at, revoked_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, ARRAY(SELECT jsonb_array_elements_text($6::jsonb)),
                   $7, $8, ${at(9)}, $10, ${at(11)}, ${at(12)})`,
          [
            k.id,
            k.orgId,
            k.projectId,
            k.prefix,
            k.secretHash,
            JSON.stringify(k.scopes),
            k.label,
            k.status,
            k.rotatingUntil,
            k.createdBy,
            k.createdAt,
            k.revokedAt,
          ],
        );
      }),
      "api key already exists",
    );
  }

  getApiKey(orgId: string, keyId: string): Promise<ApiKeyRecord | null> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(keyId)) return null;
      const { rows } = await q.query(
        `SELECT ${KEY_COLUMNS} FROM api_keys WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, keyId],
      );
      return rows[0] === undefined ? null : toKey(rows[0]);
    });
  }

  listApiKeys(orgId: string, projectId: string): Promise<ApiKeyRecord[]> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(projectId)) return [];
      const { rows } = await q.query(
        `SELECT ${KEY_COLUMNS} FROM api_keys WHERE org_id = $1::uuid AND project_id = $2::uuid
         ORDER BY created_at, id`,
        [orgId, projectId],
      );
      return rows.map(toKey);
    });
  }

  async listExpiredRotations(nowMs: number): Promise<ApiKeyRecord[]> {
    const { rows } = await this.options.system.query(
      `SELECT ${KEY_COLUMNS} FROM api_keys
       WHERE status = 'active' AND rotating_until IS NOT NULL AND rotating_until <= ${at(1)}
       ORDER BY created_at, id`,
      [nowMs],
    );
    return rows.map(toKey);
  }

  saveApiKey(k: ApiKeyRecord): Promise<void> {
    return this.scoped(k.orgId, null, async (q) => {
      await q.query(
        `UPDATE api_keys SET label = $3, status = $4, rotating_until = ${at(5)}, revoked_at = ${at(6)},
                scopes = ARRAY(SELECT jsonb_array_elements_text($7::jsonb))
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [k.orgId, k.id, k.label, k.status, k.rotatingUntil, k.revokedAt, JSON.stringify(k.scopes)],
      );
    });
  }

  async prefixExists(prefix: string): Promise<boolean> {
    const { rows } = await this.options.system.query(
      "SELECT 1 AS found FROM api_keys WHERE prefix = $1 LIMIT 1",
      [prefix],
    );
    return rows.length > 0;
  }

  // ---- rules -------------------------------------------------------------------------------
  getRule(orgId: string, projectId: string, key: string): Promise<RuleRecord | null> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(projectId)) return null;
      const { rows } = await q.query(
        `${RULE_SELECT} WHERE r.org_id = $1::uuid AND r.project_id = $2::uuid AND r.rule_key = $3`,
        [orgId, projectId, key],
      );
      return rows[0] === undefined ? null : toRule(rows[0]);
    });
  }

  listRules(orgId: string, projectId: string): Promise<RuleRecord[]> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(projectId)) return [];
      const { rows } = await q.query(
        `${RULE_SELECT} WHERE r.org_id = $1::uuid AND r.project_id = $2::uuid ORDER BY r.created_at, r.id`,
        [orgId, projectId],
      );
      return rows.map(toRule);
    });
  }

  writeRuleVersion(record: RuleRecord, expectedVersion: number): Promise<void> {
    return this.scoped(record.orgId, null, async (q) => {
      // FOR UPDATE: a second writer waits here, then sees the new version and loses the check.
      const found = await q.query(
        `SELECT id, current_version FROM rules
         WHERE org_id = $1::uuid AND project_id = $2::uuid AND rule_key = $3 FOR UPDATE`,
        [record.orgId, record.projectId, record.key],
      );
      const existing = found.rows[0];
      const current = existing === undefined ? 0 : num(existing, "current_version");
      if (current !== expectedVersion)
        throw new ConflictError(`stored version is ${String(current)}`);
      let ruleId: string;
      if (existing === undefined) {
        const inserted = await orConflict(
          q.query(
            `INSERT INTO rules (org_id, project_id, rule_key, current_version, created_at)
             VALUES ($1::uuid, $2::uuid, $3, $4, clock_timestamp()) RETURNING id`,
            [record.orgId, record.projectId, record.key, record.version],
          ),
          "rule already exists",
        );
        const row = inserted.rows[0];
        if (row === undefined) throw new Error("rule insert returned no row");
        ruleId = str(row, "id");
      } else {
        ruleId = str(existing, "id");
        await q.query("UPDATE rules SET current_version = $2 WHERE id = $1::uuid", [
          ruleId,
          record.version,
        ]);
      }
      await q.query(
        `INSERT INTO rule_versions (rule_id, org_id, version, spec, created_by, created_at)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5, ${at(6)})`,
        [
          ruleId,
          record.orgId,
          record.version,
          JSON.stringify(record.spec),
          record.updatedBy,
          record.updatedAt,
        ],
      );
    });
  }

  listRuleVersions(orgId: string, projectId: string, key: string): Promise<RuleVersionRecord[]> {
    return this.scoped(orgId, null, async (q) => {
      if (!UUID.test(projectId)) return [];
      const { rows } = await q.query(
        `SELECT v.version, v.spec, v.created_by, ${ms("v.created_at")} AS created_at
         FROM rule_versions v JOIN rules r ON r.id = v.rule_id
         WHERE r.org_id = $1::uuid AND r.project_id = $2::uuid AND r.rule_key = $3
         ORDER BY v.version`,
        [orgId, projectId, key],
      );
      return rows.map((r) => ({
        version: num(r, "version"),
        spec: r.spec as Rule,
        createdBy: str(r, "created_by"),
        createdAt: num(r, "created_at"),
      }));
    });
  }

  // ---- allow and deny lists ----------------------------------------------------------------
  getLists(orgId: string, projectId: string): Promise<Lists> {
    return this.scoped(orgId, null, async (q) => {
      const allowlist: ListEntry[] = [];
      const denylist: ListEntry[] = [];
      if (!UUID.test(projectId)) return { allowlist, denylist };
      const { rows } = await q.query(
        `SELECT kind, subject_type, value FROM list_entries
         WHERE org_id = $1::uuid AND project_id = $2::uuid ORDER BY created_at, id`,
        [orgId, projectId],
      );
      for (const r of rows) {
        const entry = { type: str(r, "subject_type") as ListEntry["type"], value: str(r, "value") };
        (str(r, "kind") === "allow" ? allowlist : denylist).push(entry);
      }
      return { allowlist, denylist };
    });
  }

  setLists(orgId: string, projectId: string, lists: Lists): Promise<void> {
    return this.scoped(orgId, null, async (q) => {
      await q.query("DELETE FROM list_entries WHERE org_id = $1::uuid AND project_id = $2::uuid", [
        orgId,
        projectId,
      ]);
      const groups: [string, readonly ListEntry[]][] = [
        ["allow", lists.allowlist],
        ["deny", lists.denylist],
      ];
      for (const [kind, entries] of groups)
        for (const e of entries)
          await q.query(
            `INSERT INTO list_entries (org_id, project_id, kind, subject_type, value, created_at)
             VALUES ($1::uuid, $2::uuid, $3, $4, $5, clock_timestamp())
             ON CONFLICT (project_id, kind, subject_type, value) DO NOTHING`,
            [orgId, projectId, kind, e.type, e.value],
          );
    });
  }

  // ---- idempotency -------------------------------------------------------------------------
  getIdempotent(
    orgId: string,
    key: string,
  ): Promise<{ requestHash: string; response: unknown } | null> {
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query(
        "SELECT request_hash, response FROM idempotency_keys WHERE org_id = $1::uuid AND key = $2",
        [orgId, key],
      );
      const row = rows[0];
      return row === undefined
        ? null
        : { requestHash: str(row, "request_hash"), response: row.response };
    });
  }

  putIdempotent(orgId: string, key: string, requestHash: string, response: unknown): Promise<void> {
    return this.scoped(orgId, null, async (q) => {
      await q.query(
        `INSERT INTO idempotency_keys (org_id, key, request_hash, response)
         VALUES ($1::uuid, $2, $3, $4::jsonb)
         ON CONFLICT (org_id, key) DO UPDATE SET request_hash = excluded.request_hash, response = excluded.response`,
        [orgId, key, requestHash, JSON.stringify(response ?? null)],
      );
    });
  }

  // ---- audit log (append only) -------------------------------------------------------------
  appendAudit(entry: Omit<AuditEntry, "id">): Promise<void> {
    return this.scoped(entry.orgId, null, async (q) => {
      await q.query(
        `INSERT INTO audit_log (org_id, actor_id, action, target_type, target_id, diff, ip, at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7::inet, ${at(8)})`,
        [
          entry.orgId,
          entry.actorId,
          entry.action,
          entry.targetType,
          entry.targetId,
          JSON.stringify(entry.diff ?? {}),
          entry.ip !== null && isIP(entry.ip) !== 0 ? entry.ip : null,
          entry.at,
        ],
      );
    });
  }

  listAudit(orgId: string, limit: number): Promise<AuditEntry[]> {
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query(
        `SELECT id::float8 AS id, org_id, actor_id, action, target_type, target_id, diff,
                host(ip) AS ip, ${ms("at")} AS at
         FROM audit_log WHERE org_id = $1::uuid ORDER BY id DESC LIMIT $2::int`,
        [orgId, Math.max(0, Math.floor(limit))],
      );
      return rows.map((r) => ({
        id: num(r, "id"),
        orgId: str(r, "org_id"),
        actorId: str(r, "actor_id"),
        action: str(r, "action"),
        targetType: str(r, "target_type"),
        targetId: str(r, "target_id"),
        diff: r.diff,
        ip: r.ip == null ? null : str(r, "ip"),
        at: num(r, "at"),
      }));
    });
  }

  // ---- outbox ------------------------------------------------------------------------------
  enqueueOutbox(
    orgId: string,
    projectId: string,
    kind: OutboxKind,
    payload: unknown,
  ): Promise<void> {
    return this.scoped(orgId, null, async (q) => {
      await q.query(
        "INSERT INTO outbox (org_id, project_id, kind, payload) VALUES ($1::uuid, $2::uuid, $3, $4::jsonb)",
        [orgId, projectId, kind, JSON.stringify(payload ?? null)],
      );
    });
  }

  async pendingOutbox(orgId: string | null): Promise<OutboxEntry[]> {
    const columns = `SELECT id::float8 AS id, org_id, project_id, kind, payload FROM outbox
                     WHERE delivered_at IS NULL`;
    const toEntry = (r: Row): OutboxEntry => ({
      id: num(r, "id"),
      orgId: str(r, "org_id"),
      projectId: str(r, "project_id"),
      kind: str(r, "kind") as OutboxKind,
      payload: r.payload,
      delivered: false,
    });
    if (orgId === null) {
      const { rows } = await this.options.system.query(`${columns} ORDER BY id`);
      return rows.map(toEntry);
    }
    return this.scoped(orgId, null, async (q) => {
      const { rows } = await q.query(`${columns} AND org_id = $1::uuid ORDER BY id`, [orgId]);
      return rows.map(toEntry);
    });
  }

  async markDelivered(ids: readonly number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.options.system.query(
      `UPDATE outbox SET delivered_at = now()
       WHERE delivered_at IS NULL AND id IN (SELECT jsonb_array_elements_text($1::jsonb)::bigint)`,
      [JSON.stringify(ids)],
    );
  }
}
