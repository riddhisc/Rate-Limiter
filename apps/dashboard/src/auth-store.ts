import { randomUUID } from "node:crypto";
import { ConflictError, type SqlClient, type SqlPool } from "@gatekeeper/control-plane";

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly createdAt: number;
  /** When the address was confirmed, or null while it is not. */
  readonly emailVerifiedAt: number | null;
  /** Set only for a guest account (ADR-022): when it and everything it owns is deleted. */
  readonly demoExpiresAt?: number | null;
}

export type TokenPurpose = "verify" | "reset";

export interface EmailTokenRecord {
  readonly tokenHash: string;
  readonly userId: string;
  readonly purpose: TokenPurpose;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface SessionRecord {
  readonly tokenHash: string;
  readonly userId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** A user's second factor. The secret is only ever held encrypted (see mfa-crypto.ts). */
export interface MfaRecord {
  readonly userId: string;
  readonly secretCiphertext: string;
  /** Which encryption key sealed the secret, so keys can be rotated. */
  readonly keyVersion: number;
  /** When the user proved they can use the secret, or null while set-up is still pending. */
  readonly enabledAt: number | null;
  /** The last 30 second time step accepted, so a code cannot be used twice. */
  readonly lastUsedStep: number | null;
  readonly createdAt: number;
}

/** Accounts and sessions. Sessions are keyed by a hash of the token, never the token itself. */
export interface AuthStore {
  /** Throws ConflictError when the email is already registered. */
  createUser(user: UserRecord): Promise<void>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  createSession(session: SessionRecord): Promise<void>;
  findSession(tokenHash: string): Promise<SessionRecord | null>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteExpiredSessions(nowMs: number): Promise<number>;
  deleteSessionsForUser(userId: string): Promise<number>;
  /** Guest accounts whose hour is up, oldest first. */
  listExpiredGuests(nowMs: number, limit: number): Promise<string[]>;
  /** Guest accounts that are still inside their hour. */
  countActiveGuests(nowMs: number): Promise<number>;
  /**
   * Deletes guest accounts (and with them their sessions). Only guests whose hour is up are ever
   * deleted: an id that belongs to anyone else is left alone. Returns how many were deleted.
   */
  deleteExpiredGuests(userIds: readonly string[], nowMs: number): Promise<number>;
  /** Ends every session of the account except the one with this token hash. Returns how many. */
  deleteOtherSessions(userId: string, keepTokenHash: string): Promise<number>;
  setPassword(userId: string, passwordHash: string): Promise<void>;
  /**
   * Replaces a stored hash with a stronger hash of the same password, but only while the stored
   * hash is still `oldHash`. A password changed in the meantime (a reset) is never overwritten.
   */
  upgradePasswordHash(userId: string, oldHash: string, newHash: string): Promise<boolean>;
  markEmailVerified(userId: string, nowMs: number): Promise<void>;
  createEmailToken(token: EmailTokenRecord): Promise<void>;
  /**
   * Atomically marks a token used and returns it, or null when it is unknown, of another purpose,
   * already used or expired. Two requests with the same token cannot both succeed.
   */
  consumeEmailToken(
    tokenHash: string,
    purpose: TokenPurpose,
    nowMs: number,
  ): Promise<EmailTokenRecord | null>;
  /** The user a valid, unused token belongs to, without using it up. Null when it is not valid. */
  peekEmailToken(tokenHash: string, purpose: TokenPurpose, nowMs: number): Promise<string | null>;
  /** Removes a user's tokens (of one purpose, or all) so that older links stop working. */
  deleteEmailTokens(userId: string, purpose?: TokenPurpose): Promise<void>;
  deleteExpiredEmailTokens(nowMs: number): Promise<number>;

  /**
   * Stores a pending secret, replacing an earlier pending one. Returns false and changes nothing
   * when MFA is already enabled for the user: an enabled secret is never replaced this way.
   */
  savePendingMfa(
    record: Pick<MfaRecord, "userId" | "secretCiphertext" | "keyVersion" | "createdAt">,
  ): Promise<boolean>;
  getMfa(userId: string): Promise<MfaRecord | null>;
  /** Turns a pending secret on and records the step of the code that proved it. False if not pending. */
  enableMfa(userId: string, nowMs: number, step: number): Promise<boolean>;
  /**
   * Compare-and-swap: records `step` as used only when it is newer than the last accepted step,
   * and only for an enabled secret. Two requests with the same code cannot both succeed.
   */
  advanceMfaStep(userId: string, step: number): Promise<boolean>;
  /** Re-seals a secret under a newer key, only while it is still the ciphertext that was read. */
  resealMfa(
    userId: string,
    oldCiphertext: string,
    newCiphertext: string,
    newKeyVersion: number,
  ): Promise<boolean>;
  /** Replaces all recovery codes of a user with these hashes (all unused). */
  replaceRecoveryCodes(userId: string, codeHashes: readonly string[]): Promise<void>;
  /** Marks one unused recovery code used in a single atomic step. False if unknown or used. */
  consumeRecoveryCode(userId: string, codeHash: string, nowMs: number): Promise<boolean>;
  /** How many recovery codes are still unused. */
  countRecoveryCodes(userId: string): Promise<number>;
  /** Removes the second factor and all recovery codes of a user. */
  deleteMfa(userId: string): Promise<void>;
}

export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, UserRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tokens = new Map<string, EmailTokenRecord & { usedAt: number | null }>();
  private readonly mfa = new Map<string, MfaRecord>();
  private readonly recovery = new Map<string, Map<string, number | null>>();

  createUser(user: UserRecord): Promise<void> {
    if ([...this.users.values()].some((u) => u.email === user.email))
      return Promise.reject(new ConflictError("email taken"));
    this.users.set(user.id, { ...user });
    return Promise.resolve();
  }
  findUserByEmail(email: string): Promise<UserRecord | null> {
    return Promise.resolve([...this.users.values()].find((u) => u.email === email) ?? null);
  }
  findUserById(id: string): Promise<UserRecord | null> {
    return Promise.resolve(this.users.get(id) ?? null);
  }
  createSession(session: SessionRecord): Promise<void> {
    this.sessions.set(session.tokenHash, { ...session });
    return Promise.resolve();
  }
  findSession(tokenHash: string): Promise<SessionRecord | null> {
    return Promise.resolve(this.sessions.get(tokenHash) ?? null);
  }
  deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
    return Promise.resolve();
  }
  listExpiredGuests(nowMs: number, limit: number): Promise<string[]> {
    return Promise.resolve(
      [...this.users.values()]
        .filter((u) => u.demoExpiresAt != null && u.demoExpiresAt <= nowMs)
        .sort((a, b) => (a.demoExpiresAt ?? 0) - (b.demoExpiresAt ?? 0))
        .slice(0, limit)
        .map((u) => u.id),
    );
  }
  countActiveGuests(nowMs: number): Promise<number> {
    return Promise.resolve(
      [...this.users.values()].filter((u) => u.demoExpiresAt != null && u.demoExpiresAt > nowMs)
        .length,
    );
  }
  deleteExpiredGuests(userIds: readonly string[], nowMs: number): Promise<number> {
    let removed = 0;
    for (const id of userIds) {
      const u = this.users.get(id);
      if (u === undefined || u.demoExpiresAt == null || u.demoExpiresAt > nowMs) continue;
      this.users.delete(id);
      this.mfa.delete(id);
      this.recovery.delete(id);
      for (const [hash, s] of this.sessions) if (s.userId === id) this.sessions.delete(hash);
      for (const [hash, t] of this.tokens) if (t.userId === id) this.tokens.delete(hash);
      removed += 1;
    }
    return Promise.resolve(removed);
  }
  deleteSessionsForUser(userId: string): Promise<number> {
    let removed = 0;
    for (const [hash, s] of this.sessions)
      if (s.userId === userId) {
        this.sessions.delete(hash);
        removed += 1;
      }
    return Promise.resolve(removed);
  }
  deleteOtherSessions(userId: string, keepTokenHash: string): Promise<number> {
    let removed = 0;
    for (const [hash, s] of this.sessions)
      if (s.userId === userId && hash !== keepTokenHash) {
        this.sessions.delete(hash);
        removed += 1;
      }
    return Promise.resolve(removed);
  }
  setPassword(userId: string, passwordHash: string): Promise<void> {
    const user = this.users.get(userId);
    if (user !== undefined) this.users.set(userId, { ...user, passwordHash });
    return Promise.resolve();
  }
  upgradePasswordHash(userId: string, oldHash: string, newHash: string): Promise<boolean> {
    const user = this.users.get(userId);
    if (user === undefined || user.passwordHash !== oldHash) return Promise.resolve(false);
    this.users.set(userId, { ...user, passwordHash: newHash });
    return Promise.resolve(true);
  }
  peekEmailToken(tokenHash: string, purpose: TokenPurpose, nowMs: number): Promise<string | null> {
    const t = this.tokens.get(tokenHash);
    const valid =
      t !== undefined && t.purpose === purpose && t.usedAt === null && t.expiresAt > nowMs;
    return Promise.resolve(valid ? t.userId : null);
  }
  markEmailVerified(userId: string, nowMs: number): Promise<void> {
    const user = this.users.get(userId);
    if (user !== undefined && user.emailVerifiedAt === null)
      this.users.set(userId, { ...user, emailVerifiedAt: nowMs });
    return Promise.resolve();
  }
  createEmailToken(token: EmailTokenRecord): Promise<void> {
    this.tokens.set(token.tokenHash, { ...token, usedAt: null });
    return Promise.resolve();
  }
  consumeEmailToken(
    tokenHash: string,
    purpose: TokenPurpose,
    nowMs: number,
  ): Promise<EmailTokenRecord | null> {
    const t = this.tokens.get(tokenHash);
    if (t === undefined || t.purpose !== purpose || t.usedAt !== null || t.expiresAt <= nowMs)
      return Promise.resolve(null);
    t.usedAt = nowMs; // no await between the check and this line, so it is atomic here
    return Promise.resolve({
      tokenHash: t.tokenHash,
      userId: t.userId,
      purpose: t.purpose,
      createdAt: t.createdAt,
      expiresAt: t.expiresAt,
    });
  }
  deleteEmailTokens(userId: string, purpose?: TokenPurpose): Promise<void> {
    for (const [hash, t] of this.tokens)
      if (t.userId === userId && (purpose === undefined || t.purpose === purpose))
        this.tokens.delete(hash);
    return Promise.resolve();
  }
  deleteExpiredEmailTokens(nowMs: number): Promise<number> {
    let removed = 0;
    for (const [hash, t] of this.tokens)
      if (t.expiresAt <= nowMs) {
        this.tokens.delete(hash);
        removed += 1;
      }
    return Promise.resolve(removed);
  }
  savePendingMfa(
    record: Pick<MfaRecord, "userId" | "secretCiphertext" | "keyVersion" | "createdAt">,
  ): Promise<boolean> {
    const existing = this.mfa.get(record.userId);
    if (existing?.enabledAt !== undefined && existing.enabledAt !== null)
      return Promise.resolve(false);
    this.mfa.set(record.userId, { ...record, enabledAt: null, lastUsedStep: null });
    return Promise.resolve(true);
  }
  getMfa(userId: string): Promise<MfaRecord | null> {
    return Promise.resolve(this.mfa.get(userId) ?? null);
  }
  enableMfa(userId: string, nowMs: number, step: number): Promise<boolean> {
    const m = this.mfa.get(userId);
    if (m === undefined || m.enabledAt !== null) return Promise.resolve(false);
    this.mfa.set(userId, { ...m, enabledAt: nowMs, lastUsedStep: step });
    return Promise.resolve(true);
  }
  advanceMfaStep(userId: string, step: number): Promise<boolean> {
    const m = this.mfa.get(userId);
    if (m === undefined || m.enabledAt === null) return Promise.resolve(false);
    if (m.lastUsedStep !== null && m.lastUsedStep >= step) return Promise.resolve(false);
    this.mfa.set(userId, { ...m, lastUsedStep: step }); // no await in between: atomic here
    return Promise.resolve(true);
  }
  resealMfa(
    userId: string,
    oldCiphertext: string,
    newCiphertext: string,
    newKeyVersion: number,
  ): Promise<boolean> {
    const m = this.mfa.get(userId);
    if (m?.secretCiphertext !== oldCiphertext) return Promise.resolve(false);
    this.mfa.set(userId, { ...m, secretCiphertext: newCiphertext, keyVersion: newKeyVersion });
    return Promise.resolve(true);
  }
  replaceRecoveryCodes(userId: string, codeHashes: readonly string[]): Promise<void> {
    this.recovery.set(userId, new Map(codeHashes.map((h) => [h, null])));
    return Promise.resolve();
  }
  consumeRecoveryCode(userId: string, codeHash: string, nowMs: number): Promise<boolean> {
    const codes = this.recovery.get(userId);
    if (codes === undefined || codes.get(codeHash) !== null) return Promise.resolve(false);
    codes.set(codeHash, nowMs);
    return Promise.resolve(true);
  }
  countRecoveryCodes(userId: string): Promise<number> {
    const codes = this.recovery.get(userId);
    return Promise.resolve(
      codes === undefined ? 0 : [...codes.values()].filter((used) => used === null).length,
    );
  }
  deleteMfa(userId: string): Promise<void> {
    this.mfa.delete(userId);
    this.recovery.delete(userId);
    return Promise.resolve();
  }
  deleteExpiredSessions(nowMs: number): Promise<number> {
    let removed = 0;
    for (const [hash, s] of this.sessions)
      if (s.expiresAt <= nowMs) {
        this.sessions.delete(hash);
        removed += 1;
      }
    return Promise.resolve(removed);
  }
}

const ms = (column: string): string => `round(extract(epoch FROM ${column}) * 1000)::float8`;
const num = (row: Readonly<Record<string, unknown>>, key: string): number => {
  const v = row[key];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) throw new Error(`column ${key} is not a number`);
  return n;
};
const text = (row: Readonly<Record<string, unknown>>, key: string): string => {
  const v = row[key];
  if (typeof v !== "string") throw new Error(`column ${key} is not text`);
  return v;
};

/**
 * Runs every statement as `gatekeeper_auth`, a role that can touch only the sign-in tables
 * (migration 0005). The tenant role cannot read them, so password hashes stay out of reach of
 * tenant queries.
 */
export class PostgresAuthStore implements AuthStore {
  private readonly role: string;

  constructor(
    private readonly pool: SqlPool,
    role = "gatekeeper_auth",
  ) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("invalid database role name");
    this.role = role;
  }

  private async run<T>(work: (q: SqlClient) => Promise<T>): Promise<T> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query(`SET LOCAL ROLE "${this.role}"`);
      const result = await work(connection);
      await connection.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        // connection already gone
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async createUser(user: UserRecord): Promise<void> {
    try {
      await this.run((q) =>
        q.query(
          `INSERT INTO users (id, email, password_hash, created_at, is_demo, demo_expires_at)
           VALUES ($1, $2, $3, to_timestamp($4::float8 / 1000.0), $5,
                   CASE WHEN $6::float8 IS NULL THEN NULL ELSE to_timestamp($6::float8 / 1000.0) END)`,
          [
            user.id,
            user.email,
            user.passwordHash,
            user.createdAt,
            user.demoExpiresAt != null,
            user.demoExpiresAt ?? null,
          ],
        ),
      );
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "23505") throw new ConflictError("email taken");
      throw error;
    }
  }

  private async findUser(column: "id" | "email", value: string): Promise<UserRecord | null> {
    const { rows } = await this.run((q) =>
      q.query(
        `SELECT id, email, password_hash, ${ms("created_at")} AS created_at,
                CASE WHEN email_verified_at IS NULL THEN NULL ELSE ${ms("email_verified_at")} END AS email_verified_at,
                CASE WHEN demo_expires_at IS NULL THEN NULL ELSE ${ms("demo_expires_at")} END AS demo_expires_at
         FROM users WHERE ${column} = $1`,
        [value],
      ),
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          id: text(row, "id"),
          email: text(row, "email"),
          passwordHash: text(row, "password_hash"),
          createdAt: num(row, "created_at"),
          emailVerifiedAt: row.email_verified_at === null ? null : num(row, "email_verified_at"),
          ...(row.demo_expires_at === null ? {} : { demoExpiresAt: num(row, "demo_expires_at") }),
        };
  }
  findUserByEmail(email: string): Promise<UserRecord | null> {
    return this.findUser("email", email);
  }
  findUserById(id: string): Promise<UserRecord | null> {
    return this.findUser("id", id);
  }

  async createSession(s: SessionRecord): Promise<void> {
    await this.run((q) =>
      q.query(
        `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
         VALUES ($1, $2, to_timestamp($3::float8 / 1000.0), to_timestamp($4::float8 / 1000.0))`,
        [s.tokenHash, s.userId, s.createdAt, s.expiresAt],
      ),
    );
  }

  async findSession(tokenHash: string): Promise<SessionRecord | null> {
    const { rows } = await this.run((q) =>
      q.query(
        `SELECT token_hash, user_id, ${ms("created_at")} AS created_at, ${ms("expires_at")} AS expires_at
         FROM sessions WHERE token_hash = $1`,
        [tokenHash],
      ),
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          tokenHash: text(row, "token_hash"),
          userId: text(row, "user_id"),
          createdAt: num(row, "created_at"),
          expiresAt: num(row, "expires_at"),
        };
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.run((q) => q.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]));
  }

  async deleteExpiredSessions(nowMs: number): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query(
        "DELETE FROM sessions WHERE expires_at <= to_timestamp($1::float8 / 1000.0) RETURNING 1 AS gone",
        [nowMs],
      ),
    );
    return rows.length;
  }

  async listExpiredGuests(nowMs: number, limit: number): Promise<string[]> {
    const { rows } = await this.run((q) =>
      q.query(
        `SELECT id FROM users
         WHERE is_demo AND demo_expires_at <= to_timestamp($1::float8 / 1000.0)
         ORDER BY demo_expires_at, id LIMIT $2`,
        [nowMs, limit],
      ),
    );
    return rows.map((r) => text(r, "id"));
  }

  async countActiveGuests(nowMs: number): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query(
        "SELECT count(*)::int AS n FROM users WHERE is_demo AND demo_expires_at > to_timestamp($1::float8 / 1000.0)",
        [nowMs],
      ),
    );
    return rows[0] === undefined ? 0 : num(rows[0], "n");
  }

  async deleteExpiredGuests(userIds: readonly string[], nowMs: number): Promise<number> {
    if (userIds.length === 0) return 0;
    // The database enforces the same rule (row level security on users), so this stays true even
    // if this statement is changed by mistake.
    const { rows } = await this.run((q) =>
      q.query(
        `DELETE FROM users
         WHERE id = ANY($1::text[]) AND is_demo AND demo_expires_at <= to_timestamp($2::float8 / 1000.0)
         RETURNING 1 AS gone`,
        [userIds, nowMs],
      ),
    );
    return rows.length;
  }

  async deleteSessionsForUser(userId: string): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query("DELETE FROM sessions WHERE user_id = $1 RETURNING 1 AS gone", [userId]),
    );
    return rows.length;
  }

  async deleteOtherSessions(userId: string, keepTokenHash: string): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2 RETURNING 1 AS gone", [
        userId,
        keepTokenHash,
      ]),
    );
    return rows.length;
  }

  async setPassword(userId: string, passwordHash: string): Promise<void> {
    await this.run((q) =>
      q.query("UPDATE users SET password_hash = $2 WHERE id = $1", [userId, passwordHash]),
    );
  }

  async upgradePasswordHash(userId: string, oldHash: string, newHash: string): Promise<boolean> {
    const { rows } = await this.run((q) =>
      q.query(
        "UPDATE users SET password_hash = $3 WHERE id = $1 AND password_hash = $2 RETURNING 1 AS done",
        [userId, oldHash, newHash],
      ),
    );
    return rows.length > 0;
  }

  async peekEmailToken(
    tokenHash: string,
    purpose: TokenPurpose,
    nowMs: number,
  ): Promise<string | null> {
    const { rows } = await this.run((q) =>
      q.query(
        `SELECT user_id FROM email_tokens
         WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL
           AND expires_at > to_timestamp($3::float8 / 1000.0)`,
        [tokenHash, purpose, nowMs],
      ),
    );
    const row = rows[0];
    return row === undefined ? null : text(row, "user_id");
  }

  async markEmailVerified(userId: string, nowMs: number): Promise<void> {
    await this.run((q) =>
      q.query(
        `UPDATE users SET email_verified_at = to_timestamp($2::float8 / 1000.0)
         WHERE id = $1 AND email_verified_at IS NULL`,
        [userId, nowMs],
      ),
    );
  }

  async createEmailToken(t: EmailTokenRecord): Promise<void> {
    await this.run((q) =>
      q.query(
        `INSERT INTO email_tokens (token_hash, user_id, purpose, created_at, expires_at)
         VALUES ($1, $2, $3, to_timestamp($4::float8 / 1000.0), to_timestamp($5::float8 / 1000.0))`,
        [t.tokenHash, t.userId, t.purpose, t.createdAt, t.expiresAt],
      ),
    );
  }

  async consumeEmailToken(
    tokenHash: string,
    purpose: TokenPurpose,
    nowMs: number,
  ): Promise<EmailTokenRecord | null> {
    // One statement: the row is claimed and read back together, so a second request finds nothing.
    const { rows } = await this.run((q) =>
      q.query(
        `UPDATE email_tokens SET used_at = to_timestamp($3::float8 / 1000.0)
         WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL
           AND expires_at > to_timestamp($3::float8 / 1000.0)
         RETURNING token_hash, user_id, purpose, ${ms("created_at")} AS created_at,
                   ${ms("expires_at")} AS expires_at`,
        [tokenHash, purpose, nowMs],
      ),
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          tokenHash: text(row, "token_hash"),
          userId: text(row, "user_id"),
          purpose,
          createdAt: num(row, "created_at"),
          expiresAt: num(row, "expires_at"),
        };
  }

  async deleteEmailTokens(userId: string, purpose?: TokenPurpose): Promise<void> {
    await this.run((q) =>
      purpose === undefined
        ? q.query("DELETE FROM email_tokens WHERE user_id = $1", [userId])
        : q.query("DELETE FROM email_tokens WHERE user_id = $1 AND purpose = $2", [
            userId,
            purpose,
          ]),
    );
  }

  async deleteExpiredEmailTokens(nowMs: number): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query(
        "DELETE FROM email_tokens WHERE expires_at <= to_timestamp($1::float8 / 1000.0) RETURNING 1 AS gone",
        [nowMs],
      ),
    );
    return rows.length;
  }

  async savePendingMfa(
    r: Pick<MfaRecord, "userId" | "secretCiphertext" | "keyVersion" | "createdAt">,
  ): Promise<boolean> {
    // Inserts, or replaces a pending row; an enabled row matches no WHERE and is left alone.
    const { rows } = await this.run((q) =>
      q.query(
        `INSERT INTO user_mfa (user_id, secret_ciphertext, key_version, created_at)
         VALUES ($1, $2, $3, to_timestamp($4::float8 / 1000.0))
         ON CONFLICT (user_id) DO UPDATE
           SET secret_ciphertext = EXCLUDED.secret_ciphertext, key_version = EXCLUDED.key_version,
               created_at = EXCLUDED.created_at, last_used_step = NULL
           WHERE user_mfa.enabled_at IS NULL
         RETURNING 1 AS done`,
        [r.userId, r.secretCiphertext, r.keyVersion, r.createdAt],
      ),
    );
    return rows.length > 0;
  }

  async getMfa(userId: string): Promise<MfaRecord | null> {
    const { rows } = await this.run((q) =>
      q.query(
        `SELECT user_id, secret_ciphertext, key_version, ${ms("created_at")} AS created_at,
                CASE WHEN enabled_at IS NULL THEN NULL ELSE ${ms("enabled_at")} END AS enabled_at,
                last_used_step::float8 AS last_used_step
         FROM user_mfa WHERE user_id = $1`,
        [userId],
      ),
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          userId: text(row, "user_id"),
          secretCiphertext: text(row, "secret_ciphertext"),
          keyVersion: num(row, "key_version"),
          enabledAt: row.enabled_at === null ? null : num(row, "enabled_at"),
          lastUsedStep: row.last_used_step === null ? null : num(row, "last_used_step"),
          createdAt: num(row, "created_at"),
        };
  }

  async enableMfa(userId: string, nowMs: number, step: number): Promise<boolean> {
    const { rows } = await this.run((q) =>
      q.query(
        `UPDATE user_mfa SET enabled_at = to_timestamp($2::float8 / 1000.0), last_used_step = $3
         WHERE user_id = $1 AND enabled_at IS NULL RETURNING 1 AS done`,
        [userId, nowMs, step],
      ),
    );
    return rows.length > 0;
  }

  async advanceMfaStep(userId: string, step: number): Promise<boolean> {
    const { rows } = await this.run((q) =>
      q.query(
        `UPDATE user_mfa SET last_used_step = $2
         WHERE user_id = $1 AND enabled_at IS NOT NULL
           AND (last_used_step IS NULL OR last_used_step < $2)
         RETURNING 1 AS done`,
        [userId, step],
      ),
    );
    return rows.length > 0;
  }

  async resealMfa(
    userId: string,
    oldCiphertext: string,
    newCiphertext: string,
    newKeyVersion: number,
  ): Promise<boolean> {
    const { rows } = await this.run((q) =>
      q.query(
        `UPDATE user_mfa SET secret_ciphertext = $3, key_version = $4
         WHERE user_id = $1 AND secret_ciphertext = $2 RETURNING 1 AS done`,
        [userId, oldCiphertext, newCiphertext, newKeyVersion],
      ),
    );
    return rows.length > 0;
  }

  async replaceRecoveryCodes(userId: string, codeHashes: readonly string[]): Promise<void> {
    // One transaction (see run), so the old codes are never gone without the new ones in place.
    await this.run(async (q) => {
      await q.query("DELETE FROM mfa_recovery_codes WHERE user_id = $1", [userId]);
      for (const hash of codeHashes)
        await q.query(
          "INSERT INTO mfa_recovery_codes (id, user_id, code_hash) VALUES ($1, $2, $3)",
          [randomUUID(), userId, hash],
        );
    });
  }

  async consumeRecoveryCode(userId: string, codeHash: string, nowMs: number): Promise<boolean> {
    const { rows } = await this.run((q) =>
      q.query(
        `UPDATE mfa_recovery_codes SET used_at = to_timestamp($3::float8 / 1000.0)
         WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING 1 AS done`,
        [userId, codeHash, nowMs],
      ),
    );
    return rows.length > 0;
  }

  async countRecoveryCodes(userId: string): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query(
        "SELECT count(*)::float8 AS n FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL",
        [userId],
      ),
    );
    const row = rows[0];
    return row === undefined ? 0 : num(row, "n");
  }

  async deleteMfa(userId: string): Promise<void> {
    await this.run(async (q) => {
      await q.query("DELETE FROM mfa_recovery_codes WHERE user_id = $1", [userId]);
      await q.query("DELETE FROM user_mfa WHERE user_id = $1", [userId]);
    });
  }
}
