#!/bin/sh
# One-shot database preparation for the AI platform in the Compose install (service ai-init). Safe to run on every start:
#   1. first run: create the ai schema, apply migrations 0001-0018 as the database superuser (they create the extensions and roles' prerequisites),
#      then create the least-privilege roles (provision_roles.sql);
#   2. every run: set the role passwords from the secret files, apply any newer migration as ai_migrate (acting as ai_owner), refresh the grants.
set -eu
export PGHOST=ai-db PGPORT=5432 PGDATABASE=helix
SUPER="-w -q -v ON_ERROR_STOP=1 -U helix"
read_secret() { tr -d '\r\n' < "/run/secrets/$1"; }
super() { PGPASSWORD="$(read_secret ai_pg_password)" psql $SUPER "$@"; }
migrate() { PGPASSWORD="$(read_secret ai_migrate_pw)" PGOPTIONS="-c ai.system_access=on -c role=ai_owner" psql -w -q -v ON_ERROR_STOP=1 -U ai_migrate "$@"; }
version_applied() { [ -n "$(super -tAc "SELECT 1 FROM ai.schema_migrations WHERE version='$1'")" ]; }
record() { super -c "INSERT INTO ai.schema_migrations(version, checksum) VALUES ('$1','$(sha256sum "$2" | cut -d' ' -f1)')"; }

if [ -z "$(super -tAc "SELECT 1 FROM pg_roles WHERE rolname='ai_migrate'")" ]; then
  echo "ai-init: first run, creating the schema and the roles"
  super -c "CREATE SCHEMA IF NOT EXISTS ai;" -c "CREATE TABLE IF NOT EXISTS ai.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum text NOT NULL, description text);"
  for f in /migrations/0*.sql; do
    v=$(basename "$f")
    case "$v" in 0001_*|0002_*|0003_*|0004_*|0005_*|0006_*|0007_*|0008_*|0009_*|0010_*|0011_*|0012_*|0013_*|0014_*|0015_*|0016_*|0017_*|0018_*) ;; *) continue ;; esac
    version_applied "$v" && continue
    PGPASSWORD="$(read_secret ai_pg_password)" PGOPTIONS="-c ai.system_access=on" psql $SUPER --single-transaction -f "$f" >/dev/null
    record "$v" "$f"
  done
  super --single-transaction -f /roles/provision_roles.sql >/dev/null
fi

for role in ai_api ai_worker ai_migrate; do
  case "$role" in ai_api) secret=ai_api_pw ;; ai_worker) secret=ai_worker_pw ;; *) secret=ai_migrate_pw ;; esac
  super -c "ALTER ROLE $role PASSWORD '$(read_secret $secret)'"
done

for f in /migrations/0*.sql; do
  v=$(basename "$f")
  version_applied "$v" && continue
  echo "ai-init: applying $v"
  migrate --single-transaction -f "$f" >/dev/null
  record "$v" "$f"
  super --single-transaction -f /roles/provision_roles.sql >/dev/null
done
echo "ai-init: the AI database is ready"
