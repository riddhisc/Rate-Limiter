import { ConflictError, type SqlClient, type SqlPool } from "@gatekeeper/control-plane";

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly createdAt: number;
  /** When the address was confirmed, or null while it is not. */
  readonly emailVerifiedAt: number | null;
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
}

export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, UserRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tokens = new Map<string, EmailTokenRecord & { usedAt: number | null }>();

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
  deleteSessionsForUser(userId: string): Promise<number> {
    let removed = 0;
    for (const [hash, s] of this.sessions)
      if (s.userId === userId) {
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
          `INSERT INTO users (id, email, password_hash, created_at)
           VALUES ($1, $2, $3, to_timestamp($4::float8 / 1000.0))`,
          [user.id, user.email, user.passwordHash, user.createdAt],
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
                CASE WHEN email_verified_at IS NULL THEN NULL ELSE ${ms("email_verified_at")} END AS email_verified_at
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

  async deleteSessionsForUser(userId: string): Promise<number> {
    const { rows } = await this.run((q) =>
      q.query("DELETE FROM sessions WHERE user_id = $1 RETURNING 1 AS gone", [userId]),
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
}
