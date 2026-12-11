-- Email verification and password reset.
-- Accounts that exist before this migration are treated as verified (they were created when no
-- verification existed). The app role may now change two columns of an account, nothing else.
-- Only a hash of each emailed token is stored; a token is valid once (used_at) and until expires_at.

ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
UPDATE users SET email_verified_at = created_at;

CREATE TABLE email_tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('verify', 'reset')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE INDEX email_tokens_user_idx ON email_tokens (user_id, purpose);
CREATE INDEX email_tokens_expiry_idx ON email_tokens (expires_at);

GRANT UPDATE (password_hash, email_verified_at) ON users TO gatekeeper_app;
GRANT SELECT, INSERT, DELETE ON email_tokens TO gatekeeper_app;
GRANT UPDATE (used_at) ON email_tokens TO gatekeeper_app;
-- Sessions can be ended for a user after a password reset (DELETE was already granted).
