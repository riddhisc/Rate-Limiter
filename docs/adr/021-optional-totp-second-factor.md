# ADR-021: Optional TOTP second factor

Status: Accepted (2026-12-16). Builds on ADR-018 and ADR-020.

## Context
A guessed or stolen dashboard password was enough to sign in (the threat model listed this as the main known gap). Abuse controls make guessing slow but cannot help once a password is stolen or reused from another site.

## Decision
- **Authenticator-app codes (TOTP, RFC 6238):** HMAC-SHA1, 6 digits, 30 second steps, written with `node:crypto` (no new dependency) and checked against the RFC test vectors. One step of clock drift either side is accepted. The matching step is stored, and a code for that step or an earlier one is refused, so a code works once. The store does this as a compare-and-swap, so two parallel requests with one code cannot both succeed.
- **Secret at rest:** AES-256-GCM with a key from `MFA_ENCRYPTION_KEY` (32 bytes, base64), never in the database. The user id and key version are bound in as associated data, so a ciphertext cannot be moved to another account. Each secret stores its `key_version`; a previous key can stay readable (`MFA_ENCRYPTION_KEY_PREVIOUS`) and a secret sealed under it is re-sealed at the next successful second step. In production the server refuses to start without a valid key; outside production a fixed development key is used and a warning is logged.
- **Recovery codes:** 10 codes of 10 characters from a 31-character alphabet without look-alikes (about 49 bits each), shown once, stored only as SHA-256 hashes, each usable once through a single atomic `UPDATE ... WHERE used_at IS NULL`. Because they are hashes they do not need the encryption key.
- **Two-step sign-in:** with a correct password and MFA on, `POST /api/auth/login` returns `{ mfaRequired: true, challenge }` and no session. The challenge is a random one-time token, kept hashed in memory, valid 5 minutes, bound to the account and the client address key, and used up after 5 attempts. `POST /api/auth/login/mfa` takes the challenge and a code or recovery code. Every failure (wrong code, unknown, expired, used or foreign challenge) gets the same `401 invalid_code`. A wrong password and an unknown account answer exactly as before, and an account without MFA gets exactly the old response.
- **Abuse controls:** failed codes are counted per account and address in a counter of their own (10 per 10 minutes), so a correct password cannot reset it. They also count toward the all-addresses per-account cap and go through the same one-at-a-time gate as password guesses.
- **Changing the setting** (enable, disable, new recovery codes) needs the session, the current password and a code (disable also accepts a recovery code), so a stolen session cookie cannot switch the factor off. Wrong answers are limited per account. Enabling and disabling end every other session.
- **Reset:** a password reset ends all sessions and leaves MFA as it was; the next sign-in still asks for a code. There is no email route around the second factor.
- **Storage:** `user_mfa` and `mfa_recovery_codes` (migration 0006) are reachable only through `gatekeeper_auth`; `gatekeeper_app` has no access (ADR-020).
- **Optional:** nobody is forced to enrol.

## Consequences
- Challenges and throttles are in memory per process like the other dashboard throttles: a restart drops open challenges (the person signs in again), and several instances would each count on their own.
- Losing `MFA_ENCRYPTION_KEY` makes every authenticator code unreadable. Recovery codes still work, and with one a person can sign in and turn MFA off; anyone without their codes is locked out. The key must be backed up (runbook).
- Whoever can read both the database and the key can compute codes. A database leak alone cannot.
- The set-up step shows the secret and an `otpauth://` link, not a QR code, to avoid a new dependency.
- Not built: forced enrolment (for example for organization owners), a QR code, WebAuthn or passkeys, and asking for a fresh code before sensitive changes such as keys and members.
