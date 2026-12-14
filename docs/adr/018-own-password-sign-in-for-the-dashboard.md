# ADR-018: Email and password sign-in built into the dashboard server

Status: Accepted (2026-12-10). Changes the identity part of ADR-012.

## Context
ADR-012 planned to use Better Auth for identity only. The dashboard server needs sign-in now, and it has to be testable without outside services: the control plane only needs a stable user id per person, and everything else about accounts is replaceable.

## Decision
The dashboard server has its own small email-and-password sign-in (`apps/dashboard/src/auth.ts`), behind an `AuthStore` interface with in-memory and Postgres versions.

- **Passwords** are hashed with scrypt (N=65536, r=8, p=1, random 16-byte salt; it was 32768 until 2026-12-14). The parameters are stored with each hash, and a hash made with weaker parameters is replaced with a current one the next time its owner signs in. N=131072 is OWASP's first choice but needs 128 MiB per hash and Node runs four at once, which does not fit the free Render plan's 512 MiB. Passwords on a list of the 10,000 most common ones (bundled in `apps/dashboard/data`, no network lookup), and a password equal to the email address or its part before the @, are refused. Passwords are Unicode-normalised, 10 to 128 characters.
- **Sessions** are a random 32-byte token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` over https). Only the SHA-256 of the token is stored, so a database leak does not hand out live sessions. Sessions last 14 days and are deleted on logout and by an hourly sweep.
- **Login** gives the same answer for an unknown email and a wrong password, and hashes against a dummy value for unknown emails so both take similar time.
- **Guessing is slowed down** per address (30 attempts in 10 minutes) and per account (10 failed logins in 10 minutes). The counts are in memory, per process.
- **Writes are checked for origin.** A state-changing request is refused when `Sec-Fetch-Site` says cross-site or when `Origin` is not the dashboard's own, and bodies must be `application/json`.
- **The user id is the link.** Memberships already hold a text user id, so a different identity provider can replace this later without touching the control plane.

## Consequences
- **Email verification and password reset were added in ADR-019.**
- **Sign-up says when an email is taken.** That lets someone check whether an address has an account. Closing it needs email verification.
- **We own the security of this code.** It is small and tested, but a maintained library would also get fixes we would otherwise have to write. If Better Auth or an OIDC provider is adopted later, only `auth.ts` and `auth-store.ts` change.
- **The per-account limit can be used to lock someone out for ten minutes.** It is the usual trade for slowing down guessing, and the per-address limit does not help against that.
