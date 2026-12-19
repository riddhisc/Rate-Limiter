-- Guest organizations (ADR-022): a visitor can try the dashboard for an hour without an account.
-- A guest is a real row in users with is_demo = true, an unusable password and no deliverable
-- email address, so every existing check (sessions, roles, row level security) applies unchanged.
-- Everything a guest owns is deleted when demo_expires_at passes.

ALTER TABLE users ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN demo_expires_at timestamptz;
-- A guest always has an expiry and a normal account never does.
ALTER TABLE users ADD CONSTRAINT users_demo_expiry CHECK (is_demo = (demo_expires_at IS NOT NULL));
CREATE INDEX users_demo_expiry_idx ON users (demo_expires_at) WHERE is_demo;

ALTER TABLE organizations ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
CREATE INDEX organizations_demo_idx ON organizations (created_at) WHERE is_demo;

-- Tenant code (gatekeeper_app) may update organizations and projects. It must never be able to
-- turn the guest flag off to dodge the guest limits, so the flag is frozen once a row exists.
CREATE FUNCTION forbid_demo_flag_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_demo IS DISTINCT FROM OLD.is_demo THEN
    RAISE EXCEPTION 'is_demo cannot be changed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER organizations_demo_frozen BEFORE UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION forbid_demo_flag_change();
CREATE TRIGGER projects_demo_frozen BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION forbid_demo_flag_change();

-- The account role may delete users, but only guests whose hour is up. Row level security makes
-- that a database rule rather than a promise in code. The table owner (migrations, the system
-- login) is not subject to it, and gatekeeper_app still has no access to users at all (ADR-020).
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY auth_select ON users FOR SELECT TO gatekeeper_auth USING (true);
CREATE POLICY auth_insert ON users FOR INSERT TO gatekeeper_auth WITH CHECK (true);
CREATE POLICY auth_update ON users FOR UPDATE TO gatekeeper_auth USING (true) WITH CHECK (true);
CREATE POLICY auth_delete_expired_guests ON users FOR DELETE TO gatekeeper_auth
  USING (is_demo AND demo_expires_at <= now());
GRANT DELETE ON users TO gatekeeper_auth;

-- The audit log stays append-only for every real organization (0001). The one exception: rows of
-- a guest organization may be deleted, so the guest's data can go when the hour is up. UPDATE and
-- TRUNCATE stay forbidden for everyone, and no application role has DELETE on audit_log at all:
-- only delete_guest_org() below (run by the system login) removes these rows.
CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_LEVEL = 'ROW'
     AND EXISTS (SELECT 1 FROM organizations o WHERE o.id = OLD.org_id AND o.is_demo) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'restrict_violation';
END $$;

-- Deletes one guest organization and everything in it. Returns false (and deletes nothing) for an
-- organization that is not a guest. The audit rows go first, while the organization still exists
-- to prove it is a guest; the rest follows by cascade.
CREATE FUNCTION delete_guest_org(p_org uuid) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = p_org AND is_demo) THEN
    RETURN false;
  END IF;
  DELETE FROM audit_log WHERE org_id = p_org;
  DELETE FROM organizations WHERE id = p_org AND is_demo;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION delete_guest_org(uuid) FROM PUBLIC;
