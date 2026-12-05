-- TaxDesk database roles (TD-015). Gives the app and the backup service their
-- own login roles, so neither connects as the role that owns the database.
--
--   owner   the role running this file: POSTGRES_USER of the install's postgres
--           container. Owns the database and every object in it. Runs the
--           migrations, auth:bootstrap, auth:recover and restores.
--   app     what the API connects as. Not a superuser, owns nothing, cannot
--           create databases or roles, and may only read and write rows:
--           SELECT, INSERT, UPDATE and DELETE on the application tables,
--           USAGE and SELECT on sequences. No TRUNCATE (it skips row
--           triggers), no TRIGGER, no REFERENCES, no access to the migration
--           ledger. Because it owns no table it cannot drop or disable a
--           trigger, so the append-only guarantees hold.
--   backup  what the backup service connects as. A member of pg_read_all_data
--           and nothing else, so pg_dump, the recovery snapshot and doctor can
--           read every table but write none.
--
-- `taxdesk` runs this through the postgres container after every migration run
-- and every restore (a restore recreates the database, and pg_restore runs with
-- --no-privileges). It does not depend on the TaxDesk image, so a rollback to
-- an older release is covered too. It is idempotent and runs in one
-- transaction. Settings, set with SET LOCAL in the same transaction:
--
--   taxdesk.app_role         required, e.g. taxdesk_app
--   taxdesk.app_password     empty keeps the role's current password
--   taxdesk.backup_role      required, e.g. taxdesk_backup
--   taxdesk.backup_password  empty keeps the role's current password
--   taxdesk.schema           default public
--
-- The passwords never appear in a command line: `taxdesk` sends them on psql's
-- standard input.

DO $taxdesk_roles$
DECLARE
  owner_role text := current_user;
  app_role text := coalesce(current_setting('taxdesk.app_role', true), '');
  app_password text := coalesce(current_setting('taxdesk.app_password', true), '');
  backup_role text := coalesce(current_setting('taxdesk.backup_role', true), '');
  backup_password text := coalesce(current_setting('taxdesk.backup_password', true), '');
  target_schema text := coalesce(nullif(current_setting('taxdesk.schema', true), ''), 'public');
  login_role text;
  membership record;
BEGIN
  -- Two runs at once (parallel test suites) would race on CREATE ROLE.
  PERFORM pg_advisory_xact_lock(hashtext('taxdesk.database_roles'));

  IF app_role !~ '^[a-z_][a-z0-9_]{0,62}$' OR backup_role !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'taxdesk.app_role and taxdesk.backup_role must be lower-case role names';
  END IF;
  IF app_role IN (owner_role, backup_role) OR backup_role = owner_role THEN
    RAISE EXCEPTION 'the app, backup and owning roles must be three different roles';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = target_schema) THEN
    RAISE EXCEPTION 'schema % does not exist; run the migrations first', target_schema;
  END IF;

  FOREACH login_role IN ARRAY ARRAY[app_role, backup_role] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = login_role) THEN
      EXECUTE format('CREATE ROLE %I', login_role);
    END IF;
    EXECUTE format(
      'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT',
      login_role
    );
    -- Neither role may inherit anything it was given by hand.
    FOR membership IN
      SELECT granted.rolname
      FROM pg_auth_members m
      JOIN pg_roles granted ON granted.oid = m.roleid
      JOIN pg_roles member ON member.oid = m.member
      WHERE member.rolname = login_role
        AND NOT (login_role = backup_role AND granted.rolname = 'pg_read_all_data')
    LOOP
      EXECUTE format('REVOKE %I FROM %I', membership.rolname, login_role);
    END LOOP;
  END LOOP;

  IF app_password <> '' THEN
    EXECUTE format('ALTER ROLE %I WITH PASSWORD %L', app_role, app_password);
  END IF;
  IF backup_password <> '' THEN
    EXECUTE format('ALTER ROLE %I WITH PASSWORD %L', backup_role, backup_password);
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I, %I', current_database(), app_role, backup_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', target_schema);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', target_schema, app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I, %I', target_schema, app_role, backup_role);

  -- The app: rows only. Reset first so a privilege granted by hand is removed.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', target_schema, app_role);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', target_schema, app_role);
  EXECUTE format(
    'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I',
    target_schema,
    app_role
  );
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', target_schema, app_role);
  EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO %I', target_schema, app_role);
  IF to_regclass(format('%I.taxdesk_migration_ledger', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.taxdesk_migration_ledger FROM %I', target_schema, app_role);
  END IF;

  -- Tables a later migration creates get the same row privileges.
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
    owner_role,
    target_schema,
    app_role
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I',
    owner_role,
    target_schema,
    app_role
  );

  -- The backup service: read everything, write nothing.
  EXECUTE format('GRANT pg_read_all_data TO %I', backup_role);

  -- The app must own nothing, or it could drop or disable a trigger.
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
    WHERE r.rolname IN (app_role, backup_role)
    UNION ALL
    SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner
    WHERE r.rolname IN (app_role, backup_role)
    UNION ALL
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE r.rolname IN (app_role, backup_role)
    UNION ALL
    SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
    WHERE d.datname = current_database() AND r.rolname IN (app_role, backup_role)
  ) THEN
    RAISE EXCEPTION 'the app or backup role owns a database object; reassign it to % first', owner_role;
  END IF;
END
$taxdesk_roles$;
