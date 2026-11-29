# FutureForge PostgreSQL integration-test environment: infrastructure handover

Status: **proposal for approval. Nothing here has been run.** No SQL, service or container was started while preparing this document, and the application-side guards (INC-18B.3C.1, 1A, 1B) have only been exercised with scripted, database-free tests.

Audience: the infrastructure owner and DBA (sections 1-4, 7), and the FutureForge engineering team (sections 5-6, 8).

## 0. Why this exists
The FutureForge integration tests create, drop and clone whole databases on whatever server they are pointed at. The application now refuses to do that unless:
1. every database it touches is named `helix_test_*` (never the maintenance database or a system database); and
2. the server's **maintenance database** contains a protected table, `futureforge_guard.environment_identity`, with exactly one row, `futureforge_test`, and the guard can read it.

The guards cannot tell whether a server is *also* used by other projects. That is established by the provisioning below and the sign-offs in section 8. **Do not reuse `mes-postgres-dev` or any server that hosts other data.**

## 1. Instance requirements (infrastructure owner)
| Item | Requirement |
|---|---|
| Version | PostgreSQL 16 (13+ is the functional minimum: `DROP DATABASE ... WITH (FORCE)`) |
| Cluster | Its own cluster and its own data directory, created for this purpose only |
| Binding | `listen_addresses = '127.0.0.1'` (not `*`) |
| Port | `55432` (not 5432, so nothing defaults to it) |
| Contents | No MES or other project databases, now or later. Only `postgres`, `template0`, `template1` and `helix_test_*` |
| Packages | The `contrib` modules: the schema runs `CREATE EXTENSION citext` and `pg_trgm`, which are *trusted* extensions in PostgreSQL 13+, so `helix_test_admin` can create them without being a superuser |
| Auth | Password authentication (scram-sha-256) in `pg_hba.conf` for `127.0.0.1` only |
| Disposable | The contents can be thrown away and rebuilt at any time |

## 2. Roles (DBA)
The harness uses **one** credential for both the maintenance connection (creating/dropping databases) and the connection into each test database. That is a current limitation, not a design goal: it is why `helix_test_admin` must hold `CREATEDB`. A future change could split the credential (an application role with no `CREATEDB`); this handover does not depend on it.

| Role | Login | Attributes | Purpose |
|---|---|---|---|
| `helix_test_marker_owner` | **NOLOGIN** | not superuser, no CREATEDB, no CREATEROLE | Owns the marker schema and table. Nobody logs in as it |
| `helix_test_admin` | LOGIN | **CREATEDB** only. NOSUPERUSER, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS. **Not a member of `helix_test_marker_owner`**, nor of any role that can modify the marker | The harness credential |

## 3. Provisioning SQL (DBA)
Run as the cluster's superuser, connected to the **maintenance database**. Use `postgres` unless `PGMAINTENANCE_DB` will be set to something else, and then use that database consistently in every step and in section 5. Choose the password out of band; do not commit it.

```sql
-- 3.1 Roles
CREATE ROLE helix_test_marker_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE helix_test_admin LOGIN PASSWORD '<supplied out of band>'
  NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- 3.2 Protected marker (in the maintenance database)
CREATE SCHEMA futureforge_guard AUTHORIZATION helix_test_marker_owner;
CREATE TABLE futureforge_guard.environment_identity (
  environment_name text PRIMARY KEY CHECK (environment_name = 'futureforge_test')
);
ALTER TABLE futureforge_guard.environment_identity OWNER TO helix_test_marker_owner;
INSERT INTO futureforge_guard.environment_identity VALUES ('futureforge_test');

-- 3.3 Lock the marker down
REVOKE ALL ON SCHEMA futureforge_guard FROM PUBLIC;
REVOKE ALL ON futureforge_guard.environment_identity FROM PUBLIC;
REVOKE CREATE ON DATABASE postgres FROM PUBLIC;   -- no one can add a look-alike schema
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 3.4 What the test role may do with the marker: read it, nothing else
GRANT CONNECT ON DATABASE postgres TO helix_test_admin;
GRANT USAGE ON SCHEMA futureforge_guard TO helix_test_admin;
GRANT SELECT ON futureforge_guard.environment_identity TO helix_test_admin;
```
Notes for the DBA:
- Do **not** grant `helix_test_admin` any other privilege on `futureforge_guard`, and do not make it a member of `helix_test_marker_owner`, `pg_database_owner` for the maintenance database, or any superuser role.
- Leave `template1` connectable as PostgreSQL's defaults have it: new test databases are created from it.
- Do not create any `helix_test_*` databases by hand. The harness creates and recreates them.
- The marker table's `PRIMARY KEY` and `CHECK` make a second row or a different value impossible to insert even by its owner.

## 4. Database namespace (explanation for both teams)
`HELIX_TEST_DB=helix_test_wf` is the base name. From it the harness derives, and will create or drop only:

| Purpose | Name | Notes |
|---|---|---|
| Schema template | `helix_test_wf__schema_postgres_010` | Built once from `schema.sql`; the trailing part is the code's schema version |
| Seed template | `helix_test_wf__seed_postgres_010` | A clone of the schema template plus demo data |
| Per-test clones | `helix_test_wf_c0` ... `helix_test_wf_c11` | Twelve slots; each test gets a fresh clone, reusing slots in turn |

The base must start with `helix_test_`, use only letters, digits and underscores, and be at most 32 characters. Anything else makes the harness stop before it opens a connection.

**One test process per base name at a time.** Clones are re-created with `DROP DATABASE ... WITH (FORCE)`, which disconnects any session using that name, and a template cannot be cloned while someone is connected to it. Two concurrent runs on the same base would destroy each other's clones. `npm test` already runs files serially (`--test-concurrency=1`); do not start a second run on the same base. If two people must share the server, give each a different base (`helix_test_alice`, `helix_test_bob`).

## 5. Environment variables (engineering team)
Set in the shell that runs the tests. Do not put the password in the repository.

```
PGHOST=127.0.0.1
PGPORT=55432
PGUSER=helix_test_admin
PGPASSWORD=<supplied out of band>
PGMAINTENANCE_DB=postgres          # must be the database that holds futureforge_guard
HELIX_TEST_DB=helix_test_wf
# DATABASE_URL: leave UNSET
```
Why `DATABASE_URL` stays unset: when set, it takes precedence over every `PG*` variable and also turns SSL on unless the URL says `sslmode=disable`. A stray `DATABASE_URL` from another project would silently redirect the tests to a different server. Set it only if it points to this same dedicated instance (`postgresql://helix_test_admin:...@127.0.0.1:55432/postgres?sslmode=disable`), and then it must agree with the `PG*` values.

The expected marker (schema `futureforge_guard`, table `environment_identity`, value `futureforge_test`) is fixed in application code and cannot be set by an environment variable.

## 6. Read-only verification checklist
### 6.1 For the DBA, as a superuser (read-only queries)
```sql
SELECT inet_server_port();                              -- expect 55432
SHOW listen_addresses;                                  -- expect 127.0.0.1
SHOW data_directory;                                    -- expect a directory used by nothing else
SELECT datname FROM pg_database ORDER BY 1;             -- only postgres, template0, template1 (before first run)
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
  FROM pg_roles WHERE rolname LIKE 'helix_test_%';      -- admin: f,t,f,f,f,t(login); marker owner: f,f,f,f,f,f(nologin)
SELECT r.rolname AS member, g.rolname AS member_of
  FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member JOIN pg_roles g ON g.oid = m.roleid
 WHERE r.rolname = 'helix_test_admin';                  -- expect no rows
SELECT * FROM futureforge_guard.environment_identity;   -- expect one row: futureforge_test
SELECT grantee, privilege_type FROM information_schema.table_privileges
 WHERE table_schema = 'futureforge_guard';              -- expect only helix_test_admin / SELECT (and the owner)
SELECT rolname FROM pg_roles
 WHERE rolname !~ '^(pg_|postgres$|helix_test_)';       -- expect no rows (no other project roles)
```
### 6.2 For the DBA, connected as `helix_test_admin` to the maintenance database
```sql
SELECT current_user, session_user;
SELECT rolsuper FROM pg_roles WHERE rolname = current_user;   -- expect f
SELECT environment_name FROM futureforge_guard.environment_identity;   -- one row
-- Each of these must FAIL with "permission denied"; if any succeeds, stop and report:
INSERT INTO futureforge_guard.environment_identity VALUES ('futureforge_test');
UPDATE futureforge_guard.environment_identity SET environment_name = 'x';
DELETE FROM futureforge_guard.environment_identity;
TRUNCATE futureforge_guard.environment_identity;
ALTER TABLE futureforge_guard.environment_identity RENAME TO t;
DROP TABLE futureforge_guard.environment_identity;
CREATE TABLE futureforge_guard.x (a int);
```
The mutation statements are expected to be refused; run them only in a throw-away session, and expect every one to error.

### 6.3 Dedicated-cluster confirmation (infrastructure owner, in writing)
- The cluster, its data directory and its port are used only by FutureForge tests.
- No other project's databases, roles or applications connect to it.
- It is not the container or server called `mes-postgres-dev`, and does not share a volume or host Postgres instance with it.
- The results of 6.1 and 6.2 are attached.

## 7. What the engineering team checks before the first run
Read-only, from the repository checkout, with the variables in section 5 set:
```
cd server
node --test tests/db-guard.test.js        # DB-free; must pass (30 tests)
```
Then, and only after the approvals in section 8, the first destructive run:
```
node --test tests/workflow-approval-authz.test.js tests/workflow-api.test.js tests/workflow-async.test.js tests/mywork-api.test.js tests/lifecycle-api.test.js tests/lifecycle.test.js tests/workflow.test.js
```
Expected behaviours of the guard on this setup: a missing or altered marker, a base name outside `helix_test_*`, or a role that cannot read the marker makes the run stop with "The PostgreSQL server is not verified as a FutureForge test environment" or a "Refusing to use ..." message, before any database is created or dropped.

## 8. Approval gates
| # | Gate | Who | Evidence |
|---|---|---|---|
| 1 | Provisioning of a dedicated PostgreSQL 16 cluster on 127.0.0.1:55432 | Infrastructure owner | Written approval and section 6.3 |
| 2 | Roles, marker and privileges match sections 2-3 and pass 6.1 and 6.2 | DBA | Output of 6.1 and 6.2 |
| 3 | First destructive integration-test run | Engineering owner | Confirms gates 1 and 2, the environment variables in section 5, and that no other run uses the same `HELIX_TEST_DB` |

No test may be run against the new server until all three gates are signed.

## 9. Known limitations
- One credential serves both the maintenance and the test connections, so the test role holds `CREATEDB`. Splitting it needs a harness change.
- The marker proves what the DBA configured. It is only meaningful if the role cannot modify it, which is what section 3.4 and checks 6.2 establish.
- The marker is in the maintenance database; it identifies the server that database belongs to, not the host. Section 6.3 covers host/volume sharing.
- None of the SQL above has been executed. Expect small adjustments (for example, the exact `pg_hba.conf` entry or the shell used) when the DBA applies it.
- The application-side guards have no execution evidence against a real PostgreSQL server yet.
