-- Gatekeeper control-plane schema.
-- Tenant isolation is enforced twice: org-scoped repositories in the application, and
-- Row Level Security here, so a missing WHERE clause cannot leak another tenant's rows.
-- Users/sessions/accounts are owned by Better Auth; user_id columns hold its text ids.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN CREATE ROLE gatekeeper_app NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

CREATE TYPE member_role AS ENUM ('owner', 'admin', 'viewer');

CREATE TABLE organizations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  slug       text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id    text NOT NULL,
  role       member_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

CREATE TABLE projects (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug                text NOT NULL CHECK (slug ~ '^[A-Za-z0-9_-]{1,64}$'),
  name                text NOT NULL,
  fail_mode           text NOT NULL DEFAULT 'open' CHECK (fail_mode IN ('open', 'closed')),
  trusted_proxy_depth integer NOT NULL DEFAULT 0 CHECK (trusted_proxy_depth BETWEEN 0 AND 10),
  config_version      bigint NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug),
  UNIQUE (id, org_id)           -- target for composite foreign keys below
);

-- Composite (project_id, org_id) foreign keys make it impossible for a child row to name a
-- project from a different org, even with a buggy query.
CREATE TABLE api_keys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  project_id     uuid NOT NULL,
  prefix         text NOT NULL UNIQUE,
  secret_hash    text NOT NULL UNIQUE,            -- HMAC-SHA256(key, pepper), hex. The key itself is never stored.
  scopes         text[] NOT NULL CHECK (cardinality(scopes) > 0),
  label          text NOT NULL DEFAULT '',
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  rotating_until timestamptz,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  last_used_at   timestamptz,
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);

CREATE TABLE rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  rule_key        text NOT NULL CHECK (rule_key ~ '^[A-Za-z0-9_-]{1,64}$'),
  current_version integer NOT NULL CHECK (current_version >= 1),
  enabled         boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, rule_key),
  UNIQUE (id, org_id),
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);

CREATE TABLE rule_versions (
  rule_id    uuid NOT NULL,
  org_id     uuid NOT NULL,
  version    integer NOT NULL CHECK (version >= 1),
  spec       jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rule_id, version),
  FOREIGN KEY (rule_id, org_id) REFERENCES rules (id, org_id) ON DELETE CASCADE
);

CREATE TABLE list_entries (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  project_id uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('allow', 'deny')),
  subject_type text NOT NULL CHECK (subject_type IN ('ip', 'api_key', 'user')),
  value      text NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, kind, subject_type, value),
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);

-- Idempotency-Key support for unsafe writes: same key + same body replays the stored response.
CREATE TABLE idempotency_keys (
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key          text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash text NOT NULL,
  response     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, key)
);

-- Transactional outbox: a config change and its "publish to Redis" intent commit together, so a Redis
-- outage delays propagation but can never lose it.
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id   uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('config_snapshot', 'key_projection', 'key_revoked')),
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (id) WHERE delivered_at IS NULL;

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_id    text NOT NULL,
  action      text NOT NULL,
  target_type text NOT NULL,
  target_id   text NOT NULL,
  diff        jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          inet,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_org_at_idx ON audit_log (org_id, at DESC);

-- Append-only: enforced by triggers (applies to every role, including the owner) and by privileges.
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'restrict_violation'; END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- Time-series rollups, partitioned by day so retention is an instant DROP of a partition.
-- latency_hist is a jsonb array of bucket counts (bounds documented in docs/adr/004).
CREATE TABLE rollup_1m (
  bucket       timestamptz NOT NULL,
  project_id   uuid NOT NULL,
  org_id       uuid NOT NULL,
  route        text NOT NULL,
  rule_key     text NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('allow', 'deny', 'challenge')),
  count        bigint NOT NULL DEFAULT 0,
  latency_hist jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (bucket, project_id, route, rule_key, decision)
) PARTITION BY RANGE (bucket);

CREATE FUNCTION ensure_rollup_partition(day date) RETURNS text LANGUAGE plpgsql AS $$
DECLARE name text := 'rollup_1m_' || to_char(day, 'YYYYMMDD');
BEGIN
  EXECUTE format('CREATE TABLE IF NOT EXISTS %I PARTITION OF rollup_1m FOR VALUES FROM (%L) TO (%L)',
                 name, day::timestamptz, (day + 1)::timestamptz);
  RETURN name;
END $$;

CREATE FUNCTION drop_rollup_partitions_before(cutoff date) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE r record; dropped integer := 0;
BEGIN
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
           WHERE i.inhparent = 'rollup_1m'::regclass AND c.relname < 'rollup_1m_' || to_char(cutoff, 'YYYYMMDD')
  LOOP EXECUTE format('DROP TABLE %I', r.relname); dropped := dropped + 1; END LOOP;
  RETURN dropped;
END $$;

-- ---- Row Level Security ------------------------------------------------------------------------
-- The application sets `app.org_id` (and `app.user_id`) with SET LOCAL at the start of every
-- transaction. When unset, current_setting(..., true) is NULL and every policy matches nothing:
-- the default is "see nothing", not "see everything".
CREATE FUNCTION app_org() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;
CREATE FUNCTION app_user() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.user_id', true), '') $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['memberships','projects','api_keys','rules','rule_versions','list_entries',
                           'idempotency_keys','outbox','audit_log','rollup_1m'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
  END LOOP;
END $$;

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations USING (id = app_org()) WITH CHECK (id = app_org());
-- Lets a signed-in user list the organizations they belong to before choosing one.
CREATE POLICY own_memberships ON memberships FOR SELECT USING (user_id = app_user());
CREATE POLICY own_orgs ON organizations FOR SELECT
  USING (id IN (SELECT org_id FROM memberships WHERE user_id = app_user()));

-- ---- Privileges --------------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO gatekeeper_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON organizations, memberships, projects, api_keys, rules,
  list_entries, idempotency_keys, outbox, rollup_1m TO gatekeeper_app;
GRANT SELECT, INSERT ON rule_versions, audit_log TO gatekeeper_app;      -- no UPDATE/DELETE
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO gatekeeper_app;
GRANT EXECUTE ON FUNCTION ensure_rollup_partition(date), drop_rollup_partitions_before(date) TO gatekeeper_app;
