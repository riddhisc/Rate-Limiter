import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ValidationFailedError } from "@gatekeeper/control-plane";
import type { AuthStore } from "./auth-store.js";
import { hashPassword, verifyPassword } from "./passwords.js";

export interface UserView {
  readonly id: string;
  readonly email: string;
}

export interface NewSession {
  readonly user: UserView;
  /** The secret to put in the cookie. Only its hash is stored. */
  readonly token: string;
  readonly expiresAt: number;
}

/** 401. The same error for an unknown email and a wrong password. */
export class InvalidCredentialsError extends Error {
  constructor() {
    super("invalid email or password");
  }
}

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_MS = 86_400_000;

export const normaliseEmail = (email: string): string => email.trim().toLowerCase();
export const sessionHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

export interface AuthOptions {
  readonly store: AuthStore;
  readonly clock?: () => number;
  /** Absolute session lifetime. Default 14 days. */
  readonly sessionTtlMs?: number;
}

export class AuthService {
  private readonly clock: () => number;
  private readonly ttl: number;
  private dummyHash: Promise<string> | undefined;

  constructor(private readonly options: AuthOptions) {
    this.clock = options.clock ?? Date.now;
    this.ttl = options.sessionTtlMs ?? 14 * DAY_MS;
  }

  async signUp(emailInput: string, password: string): Promise<NewSession> {
    const email = normaliseEmail(emailInput);
    const issues: { path: string; message: string }[] = [];
    if (email.length > 254 || !EMAIL.test(email))
      issues.push({ path: "email", message: "must be a valid email address" });
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX)
      issues.push({
        path: "password",
        message: `must be ${String(PASSWORD_MIN)}-${String(PASSWORD_MAX)} characters`,
      });
    else if (password.toLowerCase() === email)
      issues.push({ path: "password", message: "must not be your email address" });
    if (issues.length > 0) throw new ValidationFailedError(issues);
    const user = {
      id: randomUUID(),
      email,
      passwordHash: await hashPassword(password),
      createdAt: this.clock(),
    };
    await this.options.store.createUser(user); // ConflictError when the email is registered
    return this.openSession({ id: user.id, email });
  }

  async login(emailInput: string, password: string): Promise<NewSession> {
    const email = normaliseEmail(emailInput);
    const user = await this.options.store.findUserByEmail(email);
    // Hash against a dummy when the account is unknown so both cases take about as long.
    const ok = await verifyPassword(password, user?.passwordHash ?? (await this.dummy()));
    if (user === null || !ok) throw new InvalidCredentialsError();
    return this.openSession({ id: user.id, email: user.email });
  }

  /** The signed-in user for a session token, or null when it is unknown or expired. */
  async authenticate(token: string): Promise<UserView | null> {
    if (token === "" || token.length > 256) return null;
    const hash = sessionHash(token);
    const session = await this.options.store.findSession(hash);
    if (session === null) return null;
    if (session.expiresAt <= this.clock()) {
      await this.options.store.deleteSession(hash);
      return null;
    }
    const user = await this.options.store.findUserById(session.userId);
    return user === null ? null : { id: user.id, email: user.email };
  }

  async logout(token: string): Promise<void> {
    if (token !== "") await this.options.store.deleteSession(sessionHash(token));
  }

  sweepExpired(): Promise<number> {
    return this.options.store.deleteExpiredSessions(this.clock());
  }

  private async openSession(user: UserView): Promise<NewSession> {
    const token = randomBytes(32).toString("base64url");
    const now = this.clock();
    const expiresAt = now + this.ttl;
    await this.options.store.createSession({
      tokenHash: sessionHash(token),
      userId: user.id,
      createdAt: now,
      expiresAt,
    });
    return { user, token, expiresAt };
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
    return this.dummyHash;
  }
}
