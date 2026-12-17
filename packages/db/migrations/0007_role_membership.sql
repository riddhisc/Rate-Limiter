-- Let the role that runs the migrations switch to the application roles.
-- The account code and the control plane run `SET LOCAL ROLE gatekeeper_auth` / `gatekeeper_app`.
-- That needs membership in the role. On a managed Postgres the migration user is not a superuser:
-- since PostgreSQL 16 a user who creates a role gets admin rights over it but cannot switch to it,
-- so the first sign-up failed with "permission denied to set role".
-- Granting membership fixes that. It is harmless for a superuser and when the grant already exists.
-- If the roles were created by someone else and this user may not grant them, the migration warns
-- and carries on instead of failing: the operator then has to grant membership by hand.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['gatekeeper_app', 'gatekeeper_auth'] LOOP
    BEGIN
      IF current_setting('server_version_num')::int >= 160000 THEN
        EXECUTE format('GRANT %I TO CURRENT_USER WITH SET TRUE', r);
      ELSE
        EXECUTE format('GRANT %I TO CURRENT_USER', r);
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'could not grant % to %: grant it manually if SET ROLE fails', r, current_user;
    END;
  END LOOP;
END $$;
