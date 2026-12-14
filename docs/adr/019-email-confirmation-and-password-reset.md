# ADR-019: Email confirmation and password reset

Status: Accepted (2026-12-11). Follows ADR-018.

## Context
ADR-018 left two gaps: anyone could register any address, and a forgotten password could not be recovered. Both need outgoing email.

## Decision
- **Links, not codes.** Confirmation and reset use a random 32-byte token in an emailed link. Only the SHA-256 of the token is stored (`email_tokens`), so a database leak does not hand out live links. The link is `https://<origin>/#/verify?token=...` or `#/reset?token=...`: the token sits in the URL fragment, so it is not sent to the server in a request line, logged, or put in a Referer header, and the page removes it from the address bar.
- **Single use, short life.** Confirmation links last 24 hours, reset links 30 minutes. A token is claimed with one `UPDATE ... WHERE used_at IS NULL AND expires_at > now RETURNING`, so two simultaneous requests cannot both succeed. A token only works for its own purpose. Asking for a new link deletes the older unused one.
- **Constant-time comparison.** The lookup is by hash, and the service then compares the stored hash with the hash of the presented token using `timingSafeEqual`.
- **Confirming is a POST.** The link opens a page that POSTs the token, so a mail scanner that fetches the link cannot use it up.
- **Same answer every time.** `POST /api/auth/forgot` returns 202 for any well-formed request, whether or not the address has an account. The mail is sent after the response is written, so mail latency does not show. Sign-up used to reveal a taken address (409); since the hardening round of 2026-12-14 it answers 202 for new and taken addresses alike and opens no session (see THREAT-MODEL.md, Dashboard sign-in).
- **Limits** (in memory, per process): forgot and resend, 10 requests per address per hour and 3 emails per mailbox per hour (over the mailbox limit the answer is still 202 and nothing is sent, so nobody can tell and a victim is not flooded); token submissions, 20 per address per 10 minutes. These count requests whether or not the account exists.
- **After a reset** the password changes, every session of the account ends, all other emailed links are deleted, and the address counts as confirmed (the person just proved they own it). A weak new password is refused before the token is used.
- **What unconfirmed means.** An unconfirmed account can sign in but cannot create an organization (`403 email_not_verified`). `REQUIRE_VERIFIED_EMAIL=false` turns that off. Accounts that existed before migration 0004 are marked confirmed.
- **Sending.** `ResendMailer` calls the Resend HTTP API (`RESEND_API_KEY`, `EMAIL_FROM`). Without a key, `ConsoleMailer` prints each email, links included, to the log. That is refused when `NODE_ENV=production` or `RENDER=true`: the server will not start without `RESEND_API_KEY` (and `DASHBOARD_ORIGIN`). Errors from Resend carry only the HTTP status, never the address or link.
- **Database.** The app role may now update only `users.password_hash`, `users.email_verified_at` and `email_tokens.used_at`.

## Consequences
- The sender domain must be verified in Resend before mail reaches anyone but the account owner.
- Limits are per process, like the login limits; several instances multiply them.
- A reset locks out an attacker's sessions but, as usual, anyone who controls the mailbox controls the account.
- Resend, a third party, sees each address and link. Switching provider only means another `Mailer`.
