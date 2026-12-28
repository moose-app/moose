-- The two accounts (docs/database.md): moose_owner runs the migrations and owns the tables, moose_app (the bot) reads
-- and writes rows. Run once as a database administrator, connected to Moose's database, then give each a password
-- (psql: \password moose_owner). Running it again changes nothing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_owner') THEN CREATE ROLE moose_owner LOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'moose_app') THEN CREATE ROLE moose_app LOGIN; END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO moose_owner, moose_app', current_database());
END $$;
-- The administrator's own membership: what follows, backups and restores act on moose_owner's objects, and an
-- administrator that is no superuser does not get that by creating the role (PostgreSQL 16 on).
GRANT moose_owner TO CURRENT_USER;
GRANT USAGE, CREATE ON SCHEMA public TO moose_owner;
GRANT USAGE ON SCHEMA public TO moose_app;
ALTER DEFAULT PRIVILEGES FOR ROLE moose_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO moose_app;
ALTER DEFAULT PRIVILEGES FOR ROLE moose_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO moose_app;
