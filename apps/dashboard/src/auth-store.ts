import { ConflictError, type SqlClient, type SqlPool } from "@gatekeeper/control-plane";

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly createdAt: number;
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
}

export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, UserRecord>();
  private readonly sessions = new Map<string, SessionRecord>();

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

/** Runs every statement as the restricted app role, like the control store does. */
export class PostgresAuthStore implements AuthStore {
  private readonly role: string;

  constructor(
    private readonly pool: SqlPool,
    role = "gatekeeper_app",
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
        `SELECT id, email, password_hash, ${ms("created_at")} AS created_at FROM users WHERE ${column} = $1`,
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
}
