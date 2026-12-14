import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ConflictError, ValidationFailedError } from "@gatekeeper/control-plane";
import type { AuthStore, TokenPurpose } from "./auth-store.js";
import type { Mailer } from "./mailer.js";
import { isCommonPassword } from "./common-passwords.js";
import { hashPassword, needsRehash, verifyPassword } from "./passwords.js";

export interface UserView {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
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
export const RESET_TTL_MS = 30 * 60_000;
export const VERIFY_TTL_MS = 24 * 3_600_000;

export const normaliseEmail = (email: string): string => email.trim().toLowerCase();
export const sessionHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** True when both are hex strings of the same value, compared without an early exit. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The address itself, or the part before the @, in any case or unicode spelling. */
function isEmailLike(email: string, password: string): boolean {
  const p = password.normalize("NFKC").toLowerCase();
  return p === email || p === email.slice(0, email.indexOf("@"));
}

function checkPassword(
  email: string | null,
  password: string,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX)
    issues.push({
      path: "password",
      message: `must be ${String(PASSWORD_MIN)}-${String(PASSWORD_MAX)} characters`,
    });
  else if (email !== null && isEmailLike(email, password))
    issues.push({ path: "password", message: "must not be your email address" });
  else if (isCommonPassword(password))
    issues.push({ path: "password", message: "is too common, choose one that is harder to guess" });
  return issues;
}

/** What sign-up did. The HTTP answer is the same for both, so nobody can learn which it was. */
export type RegisterResult =
  | { readonly created: true; readonly userId: string; readonly email: string }
  | { readonly created: false; readonly email: string };

export interface AuthOptions {
  readonly store: AuthStore;
  /** Sends verification and reset emails. Without it those emails are simply not sent. */
  readonly mailer?: Mailer;
  /** Public address of the dashboard, used in emailed links (for example https://dash.example.com). */
  readonly baseUrl?: string;
  readonly clock?: () => number;
  /** Absolute session lifetime. Default 14 days. */
  readonly sessionTtlMs?: number;
  /** Where non-fatal problems go, such as a failed password upgrade. Default: the console. */
  readonly log?: (message: string, error: unknown) => void;
}

export class AuthService {
  private readonly clock: () => number;
  private readonly ttl: number;
  private readonly log: (message: string, error: unknown) => void;
  private dummyHash: Promise<string> | undefined;

  constructor(private readonly options: AuthOptions) {
    this.log =
      options.log ??
      ((message, error): void => {
        console.error(message, error);
      });
    this.clock = options.clock ?? Date.now;
    this.ttl = options.sessionTtlMs ?? 14 * DAY_MS;
  }

  /**
   * Creates an account. It does not sign anyone in: a session here would tell the caller that the
   * address was new. The password is hashed before the store is asked, so a taken address costs
   * the same time as a free one. Throws ValidationFailedError for a bad address or weak password
   * (that says nothing about which addresses exist).
   */
  async register(emailInput: string, password: string): Promise<RegisterResult> {
    const email = normaliseEmail(emailInput);
    const issues: { path: string; message: string }[] = [];
    if (email.length > 254 || !EMAIL.test(email))
      issues.push({ path: "email", message: "must be a valid email address" });
    issues.push(...checkPassword(email, password));
    if (issues.length > 0) throw new ValidationFailedError(issues);
    const user = {
      id: randomUUID(),
      email,
      passwordHash: await hashPassword(password),
      createdAt: this.clock(),
      emailVerifiedAt: null,
    };
    try {
      await this.options.store.createUser(user);
    } catch (error) {
      if (error instanceof ConflictError) return { created: false, email };
      throw error;
    }
    return { created: true, userId: user.id, email };
  }

  /** Tells the owner of an address that someone tried to register it again. Creates nothing. */
  async notifyAlreadyRegistered(emailInput: string): Promise<void> {
    const email = normaliseEmail(emailInput);
    const base = (this.options.baseUrl ?? "http://localhost:3002").replace(/\/+$/, "");
    await this.sendMail(email, "You already have a Gatekeeper account", [
      "Someone tried to create a Gatekeeper account with this email address, but it already has one.",
      "",
      `If it was you, sign in here: ${base}/#/login`,
      `If you forgot your password, choose "Forgot your password?" on that page.`,
      "",
      "If it was not you, you can ignore this email: nothing has changed.",
    ]);
  }

  async login(emailInput: string, password: string): Promise<NewSession> {
    const email = normaliseEmail(emailInput);
    const user = await this.options.store.findUserByEmail(email);
    // Hash against a dummy when the account is unknown so both cases take about as long.
    const ok = await verifyPassword(password, user?.passwordHash ?? (await this.dummy()));
    if (user === null || !ok) throw new InvalidCredentialsError();
    const session = await this.openSession({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
    });
    await this.upgradeHash(user.id, user.passwordHash, password);
    return session;
  }

  /**
   * An account hashed with older, weaker settings is hashed again now that the password is in hand.
   * It runs after the session exists and can never fail the login: a problem is logged and the old
   * hash stays valid. It only replaces the exact hash that was just checked.
   */
  private async upgradeHash(userId: string, oldHash: string, password: string): Promise<void> {
    if (!needsRehash(oldHash)) return;
    try {
      await this.options.store.upgradePasswordHash(userId, oldHash, await hashPassword(password));
    } catch (error) {
      this.log("password upgrade failed", error);
    }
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
    return user === null
      ? null
      : { id: user.id, email: user.email, emailVerified: user.emailVerifiedAt !== null };
  }

  async logout(token: string): Promise<void> {
    if (token !== "") await this.options.store.deleteSession(sessionHash(token));
  }

  /** Removes expired sessions (the count returned) and expired emailed tokens. */
  async sweepExpired(): Promise<number> {
    const now = this.clock();
    await this.options.store.deleteExpiredEmailTokens(now);
    return this.options.store.deleteExpiredSessions(now);
  }

  /** Emails a fresh confirmation link to a signed-in user. Older unused links stop working. */
  async requestEmailVerification(userId: string): Promise<void> {
    const user = await this.options.store.findUserById(userId);
    if (user === null || user.emailVerifiedAt !== null) return;
    const token = await this.issueToken(user.id, "verify", VERIFY_TTL_MS);
    await this.sendMail(user.email, "Confirm your email address", [
      "Confirm your email address for Gatekeeper by opening this link:",
      "",
      this.link("verify", token),
      "",
      "The link works once and expires in 24 hours. If you did not create an account, ignore this email.",
    ]);
  }

  /**
   * Emails a reset link when the address has an account. Callers answer the same way either way,
   * so this reveals nothing about which addresses are registered.
   */
  async requestPasswordReset(emailInput: string): Promise<void> {
    const user = await this.options.store.findUserByEmail(normaliseEmail(emailInput));
    if (user === null) return;
    const token = await this.issueToken(user.id, "reset", RESET_TTL_MS);
    await this.sendMail(user.email, "Reset your Gatekeeper password", [
      "Someone asked to reset the password for this account. To choose a new one, open this link:",
      "",
      this.link("reset", token),
      "",
      "The link works once and expires in 30 minutes. If you did not ask for this, ignore this email: your password has not changed.",
    ]);
  }

  /** True when the token was valid. A token works once; unknown, used and expired all give false. */
  async verifyEmail(token: string): Promise<boolean> {
    const userId = await this.consume(token, "verify");
    if (userId === null) return false;
    await this.options.store.markEmailVerified(userId, this.clock());
    return true;
  }

  /**
   * Sets a new password with a reset token. Ends every session of the account and cancels all other
   * emailed links. Following the link also proves the address, so it is marked verified.
   * Throws ValidationFailedError for a weak password without using up the token.
   */
  async resetPassword(token: string, newPassword: string): Promise<boolean> {
    // Look the account up without using the link up, so a refused password (too common, or the
    // address itself) leaves the link working.
    const owner =
      token === "" || token.length > 256
        ? null
        : await this.options.store.peekEmailToken(sessionHash(token), "reset", this.clock());
    const ownerEmail =
      owner === null ? null : ((await this.options.store.findUserById(owner))?.email ?? null);
    const weak = checkPassword(ownerEmail, newPassword);
    if (weak.length > 0) throw new ValidationFailedError(weak);
    const userId = await this.consume(token, "reset");
    if (userId === null) return false;
    const user = await this.options.store.findUserById(userId);
    if (user === null) return false;
    await this.options.store.setPassword(userId, await hashPassword(newPassword));
    await this.options.store.deleteSessionsForUser(userId);
    await this.options.store.deleteEmailTokens(userId);
    await this.options.store.markEmailVerified(userId, this.clock());
    return true;
  }

  private async consume(token: string, purpose: TokenPurpose): Promise<string | null> {
    if (token === "" || token.length > 256) return null;
    const expected = sessionHash(token);
    const record = await this.options.store.consumeEmailToken(expected, purpose, this.clock());
    // The lookup is by hash; this equality check is the constant-time comparison of the token.
    return record !== null && sameHash(record.tokenHash, expected) ? record.userId : null;
  }

  private async issueToken(userId: string, purpose: TokenPurpose, ttlMs: number): Promise<string> {
    await this.options.store.deleteEmailTokens(userId, purpose);
    const token = randomBytes(32).toString("base64url");
    const now = this.clock();
    await this.options.store.createEmailToken({
      tokenHash: sessionHash(token),
      userId,
      purpose,
      createdAt: now,
      expiresAt: now + ttlMs,
    });
    return token;
  }

  /** The page is a hash route so the token never reaches server logs or Referer headers. */
  private link(page: "verify" | "reset", token: string): string {
    const base = (this.options.baseUrl ?? "http://localhost:3002").replace(/\/+$/, "");
    return `${base}/#/${page}?token=${token}`;
  }

  private async sendMail(to: string, subject: string, lines: string[]): Promise<void> {
    await this.options.mailer?.send({ to, subject, text: lines.join("\n") });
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
