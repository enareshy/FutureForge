-- Database roles of a cell. Run once, as the administrator, after the database exists (the administrator password is in the
-- Secrets Manager secret named by the database_admin_secret_arn output). Replace the three placeholders with the passwords
-- you stored under PGPASSWORD, BACKUP_PGPASSWORD and RESTORE_PGPASSWORD in the cell's secret; do not commit real values.
--
--   psql "host=<database_endpoint> dbname=helix user=helix_admin sslmode=verify-full" -f ops/db/roles.sql

-- The application: an ordinary role (not a superuser, not BYPASSRLS) so the tenant wall applies to it.
CREATE ROLE helix_app LOGIN PASSWORD 'replace-with-PGPASSWORD' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE helix TO helix_app;
GRANT CREATE, USAGE ON SCHEMA public TO helix_app;
ALTER ROLE helix_app SET statement_timeout = '60s';
ALTER ROLE helix_app SET search_path = public;

-- Backups read everything and change nothing. BYPASSRLS is needed: with the tenant wall on, pg_dump cannot read a table whose
-- row-level policy could hide rows from its role, and a backup must see every customer's rows.
CREATE ROLE helix_backup LOGIN PASSWORD 'replace-with-BACKUP_PGPASSWORD' NOSUPERUSER BYPASSRLS;
GRANT CONNECT ON DATABASE helix TO helix_backup;
GRANT pg_read_all_data TO helix_backup;
ALTER ROLE helix_backup SET statement_timeout = 0;

-- The restore drill may create scratch databases and nothing else.
CREATE ROLE helix_restore LOGIN PASSWORD 'replace-with-RESTORE_PGPASSWORD' NOSUPERUSER NOBYPASSRLS CREATEDB;
GRANT CONNECT ON DATABASE helix TO helix_restore;
ALTER ROLE helix_restore SET statement_timeout = 0;

-- Objects created later by the application stay readable by the backup role.
ALTER DEFAULT PRIVILEGES FOR ROLE helix_app IN SCHEMA public GRANT SELECT ON TABLES TO helix_backup;
