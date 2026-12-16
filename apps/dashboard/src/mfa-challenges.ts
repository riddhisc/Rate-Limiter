import { createHash, randomBytes } from "node:crypto";

/** What a sign-in challenge is bound to. */
interface Challenge {
  readonly userId: string;
  readonly email: string;
  readonly ipKey: string;
  readonly expiresAt: number;
  /** Code attempts used so far. Counted before the check runs, so parallel guesses cannot beat the cap. */
  attempts: number;
}

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const CHALLENGE_MAX_ATTEMPTS = 5;
const MAX_OPEN = 10_000;

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * One-time sign-in challenges for the second step. The token is random; only its hash is kept, in
 * memory, bound to the account and the client address key. Like the other throttles this is per
 * process: a restart drops open challenges and the person simply signs in again.
 */
export class ChallengeBook {
  private readonly open = new Map<string, Challenge>();

  constructor(private readonly clock: () => number) {}

  issue(userId: string, email: string, ipKey: string): string {
    const now = this.clock();
    if (this.open.size >= MAX_OPEN) {
      for (const [key, c] of this.open) if (c.expiresAt <= now) this.open.delete(key);
      // Still full: drop the oldest. Opening one needs the correct password, so this is not a lever.
      while (this.open.size >= MAX_OPEN) {
        const oldest = this.open.keys().next();
        if (oldest.done === true) break;
        this.open.delete(oldest.value);
      }
    }
    const token = randomBytes(32).toString("base64url");
    this.open.set(hash(token), {
      userId,
      email,
      ipKey,
      expiresAt: now + CHALLENGE_TTL_MS,
      attempts: 0,
    });
    return token;
  }

  /** The challenge, or null when it is unknown, expired or was issued to another address. */
  find(token: string, ipKey: string): { userId: string; email: string } | null {
    if (token === "" || token.length > 256) return null;
    const key = hash(token);
    const c = this.open.get(key);
    if (c === undefined) return null;
    if (c.expiresAt <= this.clock()) {
      this.open.delete(key);
      return null;
    }
    return c.ipKey === ipKey ? { userId: c.userId, email: c.email } : null;
  }

  /**
   * Uses one attempt. False when the challenge is not usable. The fifth attempt is the last: after
   * it the challenge is gone whatever the outcome.
   */
  reserveAttempt(token: string, ipKey: string): boolean {
    if (this.find(token, ipKey) === null) return false;
    const key = hash(token);
    const c = this.open.get(key);
    if (c === undefined) return false;
    c.attempts += 1;
    if (c.attempts >= CHALLENGE_MAX_ATTEMPTS) this.open.delete(key);
    return true;
  }

  /** Removes a challenge, for example once it has been used. */
  consume(token: string): void {
    this.open.delete(hash(token));
  }
}
