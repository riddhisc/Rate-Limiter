-- Optional second factor (TOTP) for dashboard accounts (ADR-021).
-- Like the other sign-in tables (ADR-020) these belong to gatekeeper_auth only: the tenant role
-- gatekeeper_app gets no access, so a tenant query cannot read a user's second-factor secret.
--
-- user_mfa: one row per user. A row with enabled_at NULL is a pending set-up (the user has been
--   shown a secret but has not proved they can use it). The secret is stored encrypted by the
--   application (AES-256-GCM); key_version says which key made it, so the key can be rotated.
--   last_used_step is the last 30 second time step accepted, so a code cannot be used twice.
-- mfa_recovery_codes: single-use codes, stored only as SHA-256 hashes.

CREATE TABLE user_mfa (
  user_id           text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  secret_ciphertext text NOT NULL,
  key_version       integer NOT NULL CHECK (key_version > 0),
  enabled_at        timestamptz,
  last_used_step    bigint,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mfa_recovery_codes (
  id        text PRIMARY KEY,
  user_id   text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at   timestamptz,
  UNIQUE (user_id, code_hash)
);

-- Only what the account code needs. user_id never changes; the rows of a user are removed when
-- MFA is switched off (DELETE) or when the account itself is removed by the owner (cascade).
GRANT SELECT, INSERT, DELETE ON user_mfa TO gatekeeper_auth;
GRANT UPDATE (secret_ciphertext, key_version, enabled_at, last_used_step, created_at) ON user_mfa TO gatekeeper_auth;
GRANT SELECT, INSERT, DELETE ON mfa_recovery_codes TO gatekeeper_auth;
GRANT UPDATE (used_at) ON mfa_recovery_codes TO gatekeeper_auth;

-- New tables start with no grants for other roles; this makes the intent explicit and safe if a
-- default privilege is ever added.
REVOKE ALL ON user_mfa, mfa_recovery_codes FROM gatekeeper_app;
