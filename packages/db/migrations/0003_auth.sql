-- Dashboard sign-in: email and password accounts with server-side sessions.
-- These tables are not tenant data (no org_id), so Row Level Security does not apply. The app role
-- can read and create accounts and sessions but cannot change or delete an account.
-- Only a hash of the session token is stored, so a database leak does not hand out live sessions.

CREATE TABLE users (
  id            text PRIMARY KEY,
  email         text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expiry_idx ON sessions (expires_at);

GRANT SELECT, INSERT ON users TO gatekeeper_app;
GRANT SELECT, INSERT, DELETE ON sessions TO gatekeeper_app;
