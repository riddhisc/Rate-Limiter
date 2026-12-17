-- Separate the sign-in tables from tenant work.
-- Until now the role that runs every tenant transaction (gatekeeper_app) could also read
-- users.password_hash. A query bug or injection in tenant code could then leak every password hash.
-- Sign-in data now belongs to its own role, gatekeeper_auth, which the account code switches to.
-- The control plane never reads these tables (members are listed by user id only), so the app role
-- loses all access to them rather than keeping a column-level subset.

DO $$ BEGIN CREATE ROLE gatekeeper_auth NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

GRANT USAGE ON SCHEMA public TO gatekeeper_auth;
GRANT SELECT, INSERT ON users TO gatekeeper_auth;
GRANT UPDATE (password_hash, email_verified_at) ON users TO gatekeeper_auth;
GRANT SELECT, INSERT, DELETE ON sessions TO gatekeeper_auth;
GRANT SELECT, INSERT, DELETE ON email_tokens TO gatekeeper_auth;
GRANT UPDATE (used_at) ON email_tokens TO gatekeeper_auth;

-- Revoking on a table also removes any column-level grants made on it earlier (0004).
REVOKE ALL ON users, sessions, email_tokens FROM gatekeeper_app;
