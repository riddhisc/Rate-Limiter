import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ConflictError, ValidationFailedError } from "@gatekeeper/control-plane";
import type { AuthStore, MfaRecord, TokenPurpose } from "./auth-store.js";
import type { Mailer } from "./mailer.js";
import { isCommonPassword } from "./common-passwords.js";
import { hashPassword, needsRehash, verifyPassword } from "./passwords.js";
import { ChallengeBook } from "./mfa-challenges.js";
import type { SealedSecret, SecretBox } from "./mfa-crypto.js";
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normaliseRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "./totp.js";

export interface UserView {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
  /** Present only for a guest session (ADR-022): when the guest and all its data are deleted. */
  readonly guest?: { readonly expiresAt: number };
}

/** Guest accounts get an address in this reserved domain (RFC 2606): it can never receive mail. */
export const GUEST_EMAIL_DOMAIN = "guest.invalid";
/** Not a valid hash, so no password can ever match it. */
const UNUSABLE_PASSWORD = "!";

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

/** 401. The second sign-in step failed. One error for a wrong code, a used-up challenge and an expired one. */
export class MfaFailedError extends Error {
  constructor() {
    super("that code is not valid, or the sign-in expired: start again");
  }
}

/** 403. A password or code asked for to change two-step settings was wrong. Says nothing about which. */
export class StepUpFailedError extends Error {
  constructor() {
    super("the password or code is not correct");
  }
}

/** 503. Two-step sign-in needs MFA_ENCRYPTION_KEY and this service has none. */
export class MfaUnavailableError extends Error {
  constructor() {
    super("two-step sign-in is not available on this server");
  }
}

/** Thrown by login() for an account that has a second factor: use beginLogin and the second step. */
export class MfaRequiredError extends Error {
  constructor() {
    super("this account needs a second step to sign in");
  }
}

const isOn = (record: MfaRecord | null): record is MfaRecord & { enabledAt: number } =>
  record !== null && record.enabledAt !== null;
const sealedOf = (record: MfaRecord): SealedSecret => ({
  ciphertext: record.secretCiphertext,
  keyVersion: record.keyVersion,
});

/** What the first sign-in step gave: a session, or a challenge for the second step. */
export type LoginOutcome =
  | { readonly mfaRequired: false; readonly session: NewSession }
  | { readonly mfaRequired: true; readonly challenge: string };

/** A code from the authenticator app, or one of the saved recovery codes. */
export type SecondFactor = { readonly code: string } | { readonly recoveryCode: string };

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
  /** Encrypts second-factor secrets. Without it two-step sign-in cannot be set up or used. */
  readonly mfa?: SecretBox;
}

export class AuthService {
  private readonly challenges: ChallengeBook;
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
    this.challenges = new ChallengeBook(this.clock);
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
    if (email.length > 254 || !EMAIL.test(email) || email.endsWith(`@${GUEST_EMAIL_DOMAIN}`))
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
      `If it was you, sign in here: ${base}/sign-in`,
      `If you forgot your password, choose "Forgot your password?" on that page.`,
      "",
      "If it was not you, you can ignore this email: nothing has changed.",
    ]);
  }

  /** Signs in an account without a second factor. An account with one needs beginLogin. */
  async login(emailInput: string, password: string): Promise<NewSession> {
    const outcome = await this.beginLogin(emailInput, password, "");
    if (outcome.mfaRequired) throw new MfaRequiredError();
    return outcome.session;
  }

  /**
   * The first sign-in step. A wrong password and an unknown account fail the same way as before.
   * With the right password an account that has two-step sign-in on gets a challenge and no
   * session; every other account gets its session as ever. `ipKey` binds the challenge to the
   * client address.
   */
  async beginLogin(emailInput: string, password: string, ipKey: string): Promise<LoginOutcome> {
    const email = normaliseEmail(emailInput);
    const user = await this.options.store.findUserByEmail(email);
    // Hash against a dummy when the account is unknown so both cases take about as long.
    const ok = await verifyPassword(password, user?.passwordHash ?? (await this.dummy()));
    // A guest account has no password at all: the only way in is "Try the live dashboard".
    if (user === null || !ok || user.demoExpiresAt != null) throw new InvalidCredentialsError();
    const view = { id: user.id, email: user.email, emailVerified: user.emailVerifiedAt !== null };
    const mfa = await this.options.store.getMfa(user.id);
    if (isOn(mfa)) {
      // Fail closed: with no key the second factor cannot be checked, so nobody gets in on the
      // password alone.
      if (this.options.mfa === undefined) throw new MfaUnavailableError();
      await this.upgradeHash(user.id, user.passwordHash, password);
      return { mfaRequired: true, challenge: this.challenges.issue(user.id, user.email, ipKey) };
    }
    const session = await this.openSession(view);
    await this.upgradeHash(user.id, user.passwordHash, password);
    return { mfaRequired: false, session };
  }

  /** The email a live challenge belongs to, for the caller's rate limits. Null for any bad one. */
  challengeAccount(challenge: string, ipKey: string): string | null {
    return this.challenges.find(challenge, ipKey)?.email ?? null;
  }

  /**
   * The second sign-in step. Throws MfaFailedError for every failure: a wrong code, a challenge
   * that is unknown, expired, used or from another address, and one with too many wrong codes.
   */
  async completeLogin(challenge: string, ipKey: string, factor: SecondFactor): Promise<NewSession> {
    this.requireBox();
    const found = this.challenges.find(challenge, ipKey);
    if (found === null || !this.challenges.reserveAttempt(challenge, ipKey))
      throw new MfaFailedError();
    const user = await this.options.store.findUserById(found.userId);
    const record = await this.options.store.getMfa(found.userId);
    if (user === null || !isOn(record)) throw new MfaFailedError();
    if (!(await this.checkFactor(found.userId, record, factor))) throw new MfaFailedError();
    this.challenges.consume(challenge);
    await this.reseal(found.userId, record);
    return this.openSession({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
    });
  }

  /** True when the code (or recovery code) is right. A TOTP code works once; so does a recovery code. */
  private async checkFactor(
    userId: string,
    record: MfaRecord,
    factor: SecondFactor,
  ): Promise<boolean> {
    const store = this.options.store;
    if ("recoveryCode" in factor) {
      const normalised = normaliseRecoveryCode(factor.recoveryCode);
      return (
        normalised !== null &&
        store.consumeRecoveryCode(userId, hashRecoveryCode(normalised), this.clock())
      );
    }
    const box = this.options.mfa;
    if (box === undefined) return false;
    let secret: string;
    try {
      secret = box.open(sealedOf(record), userId);
    } catch (error) {
      this.log("could not open a second-factor secret", error);
      return false;
    }
    const result = verifyTotp(secret, factor.code, this.clock(), record.lastUsedStep);
    return result.ok && (await store.advanceMfaStep(userId, result.step));
  }

  /** Re-encrypts a secret that was sealed under an older key. Never fails a sign-in. */
  private async reseal(userId: string, record: MfaRecord): Promise<void> {
    const box = this.options.mfa;
    if (box === undefined || !box.isStale(sealedOf(record))) return;
    try {
      const sealed = box.seal(box.open(sealedOf(record), userId), userId);
      await this.options.store.resealMfa(
        userId,
        record.secretCiphertext,
        sealed.ciphertext,
        sealed.keyVersion,
      );
    } catch (error) {
      this.log("could not re-encrypt a second-factor secret", error);
    }
  }

  // ---- two-step settings: each asks for the password again, and a code where it matters -------

  /** Whether two-step sign-in is on for the account. */
  async mfaEnabled(userId: string): Promise<boolean> {
    return isOn(await this.options.store.getMfa(userId));
  }

  private requireBox(): SecretBox {
    if (this.options.mfa === undefined) throw new MfaUnavailableError();
    return this.options.mfa;
  }

  private async requirePassword(userId: string, password: string): Promise<void> {
    const user = await this.options.store.findUserById(userId);
    // Always spend the hashing time, so a wrong password and a right one look alike.
    const ok = await verifyPassword(password, user?.passwordHash ?? (await this.dummy()));
    if (user === null || !ok) throw new StepUpFailedError();
  }

  /** Starts set-up: a new secret that does nothing until a code from it is confirmed. */
  async mfaSetup(user: UserView): Promise<{ secret: string; otpauthUri: string }> {
    const box = this.requireBox();
    const secret = generateTotpSecret();
    const sealed = box.seal(secret, user.id);
    const saved = await this.options.store.savePendingMfa({
      userId: user.id,
      secretCiphertext: sealed.ciphertext,
      keyVersion: sealed.keyVersion,
      createdAt: this.clock(),
    });
    if (!saved) throw new ConflictError("two-step sign-in is already on");
    return { secret, otpauthUri: otpauthUri(secret, user.email) };
  }

  /** Confirms set-up. Returns the recovery codes, shown once. Ends every other session. */
  async mfaEnable(
    user: UserView,
    password: string,
    code: string,
    currentToken: string,
  ): Promise<readonly string[]> {
    const box = this.requireBox();
    await this.requirePassword(user.id, password);
    const record = await this.options.store.getMfa(user.id);
    if (record === null || record.enabledAt !== null)
      throw new ConflictError("set up two-step sign-in first");
    let secret: string;
    try {
      secret = box.open(sealedOf(record), user.id);
    } catch (error) {
      this.log("could not open a second-factor secret", error);
      throw new StepUpFailedError();
    }
    const result = verifyTotp(secret, code, this.clock(), null);
    if (!result.ok) throw new StepUpFailedError();
    if (!(await this.options.store.enableMfa(user.id, this.clock(), result.step)))
      throw new ConflictError("set up two-step sign-in first");
    const codes = generateRecoveryCodes();
    await this.options.store.replaceRecoveryCodes(user.id, codes.hashes);
    await this.options.store.deleteOtherSessions(user.id, sessionHash(currentToken));
    return codes.display;
  }

  /** Turns two-step sign-in off. Needs the password and a code or a recovery code. */
  async mfaDisable(
    user: UserView,
    password: string,
    factor: SecondFactor,
    currentToken: string,
  ): Promise<void> {
    this.requireBox();
    await this.requirePassword(user.id, password);
    const record = await this.options.store.getMfa(user.id);
    if (!isOn(record)) throw new ConflictError("two-step sign-in is not on");
    if (!(await this.checkFactor(user.id, record, factor))) throw new StepUpFailedError();
    await this.options.store.deleteMfa(user.id);
    await this.options.store.deleteOtherSessions(user.id, sessionHash(currentToken));
  }

  /** Replaces the recovery codes. Needs the password and a current code. */
  async mfaRegenerateCodes(
    user: UserView,
    password: string,
    code: string,
  ): Promise<readonly string[]> {
    this.requireBox();
    await this.requirePassword(user.id, password);
    const record = await this.options.store.getMfa(user.id);
    if (!isOn(record)) throw new ConflictError("two-step sign-in is not on");
    if (!(await this.checkFactor(user.id, record, { code }))) throw new StepUpFailedError();
    const codes = generateRecoveryCodes();
    await this.options.store.replaceRecoveryCodes(user.id, codes.hashes);
    return codes.display;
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
    if (user === null) return null;
    if (user.demoExpiresAt != null && user.demoExpiresAt <= this.clock()) {
      await this.options.store.deleteSession(hash);
      return null;
    }
    return {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
      ...(user.demoExpiresAt == null ? {} : { guest: { expiresAt: user.demoExpiresAt } }),
    };
  }

  // ---- guest sessions (ADR-022) ---------------------------------------------------------------
  /**
   * Creates a guest account and its session. The account has no password and no deliverable email
   * address, is never verified, and is deleted at `expiresAt` together with its session.
   */
  async startGuest(lifetimeMs: number): Promise<NewSession> {
    const now = this.clock();
    const expiresAt = now + lifetimeMs;
    const id = randomUUID();
    const user = {
      id,
      email: `guest-${id.replaceAll("-", "").slice(0, 16)}@${GUEST_EMAIL_DOMAIN}`,
      passwordHash: UNUSABLE_PASSWORD,
      createdAt: now,
      emailVerifiedAt: null,
      demoExpiresAt: expiresAt,
    };
    await this.options.store.createUser(user);
    return this.openSession(
      { id, email: user.email, emailVerified: false, guest: { expiresAt } },
      expiresAt,
    );
  }

  /** Guests whose hour is up, for the clean-up job. */
  expiredGuestIds(limit: number): Promise<string[]> {
    return this.options.store.listExpiredGuests(this.clock(), limit);
  }

  /** Deletes guest accounts that are past their hour. Anyone else in the list is left alone. */
  deleteExpiredGuests(userIds: readonly string[]): Promise<number> {
    return this.options.store.deleteExpiredGuests(userIds, this.clock());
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
    if (user === null || user.emailVerifiedAt !== null || user.demoExpiresAt != null) return;
    const token = await this.issueToken(user.id, "verify", VERIFY_TTL_MS);
    await this.sendMail(user.email, "Confirm your email address", [
      "Confirm your email address for Gatekeeper by opening this link:",
      "",
      this.link("verify-email", token),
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
    if (user === null || user.demoExpiresAt != null) return;
    const token = await this.issueToken(user.id, "reset", RESET_TTL_MS);
    await this.sendMail(user.email, "Reset your Gatekeeper password", [
      "Someone asked to reset the password for this account. To choose a new one, open this link:",
      "",
      this.link("reset-password", token),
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

  /**
   * The token goes in the URL fragment (after the #), never in the path or the query: a browser does
   * not send the fragment to the server or in a Referer header, so it cannot reach a log.
   */
  private link(page: "verify-email" | "reset-password", token: string): string {
    const base = (this.options.baseUrl ?? "http://localhost:3002").replace(/\/+$/, "");
    return `${base}/${page}#token=${token}`;
  }

  private async sendMail(to: string, subject: string, lines: string[]): Promise<void> {
    if (to.endsWith(`@${GUEST_EMAIL_DOMAIN}`)) return; // never mail a guest address, whatever the caller did
    await this.options.mailer?.send({ to, subject, text: lines.join("\n") });
  }

  private async openSession(user: UserView, endsAt?: number): Promise<NewSession> {
    const token = randomBytes(32).toString("base64url");
    const now = this.clock();
    const expiresAt = endsAt ?? now + this.ttl;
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
