#!/usr/bin/env bash
# Turn the tenant wall (database row-level security) on in the dev stack and run the enterprise API as an ordinary
# database role, so the wall is actually enforced (superusers bypass row-level security).
#
#   scripts/dev-tenant-wall.sh          enable (idempotent): app role + grants + policies, restart API and worker with the wall on
#   scripts/dev-tenant-wall.sh off      disable: policies removed, API and worker back on the admin role
#
# Dev only: it uses the isolated sync database on 127.0.0.1:5433 (never another Postgres) and the passwords of that
# throwaway container. After this, scripts/dev-sync-stack.sh keeps starting the API and worker the same way.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
STATE="$ROOT/.dev-sync"; mkdir -p "$STATE"
PG=futureforge-sync-dev-pg
APP_ROLE=helix_app
as_super() { docker exec -i "$PG" psql -w -q -v ON_ERROR_STOP=1 -U helix -d helix "$@"; }
export PGHOST=127.0.0.1 PGPORT=5433 PGUSER=helix PGPASSWORD=helix PGDATABASE=helix

stop_enterprise() {
  powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { \$_.CommandLine -match 'server/index.js|scripts/job-worker.js' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force }" >/dev/null 2>&1 || true
  rm -f "$STATE/worker.pid"
  sleep 2
}

if [ "${1:-on}" = "off" ]; then
  node scripts/tenant-wall.js disable
  rm -f "$STATE/wall"
  stop_enterprise
  bash scripts/dev-sync-stack.sh
  exit 0
fi

# 1. An ordinary application role (no superuser, no BYPASSRLS) that owns the enterprise tables.
as_super -tAc "SELECT 1 FROM pg_roles WHERE rolname='$APP_ROLE'" | grep -q 1 || \
  as_super -c "CREATE ROLE $APP_ROLE LOGIN PASSWORD 'dev-$APP_ROLE-pw' NOSUPERUSER NOBYPASSRLS"
as_super -c "GRANT CONNECT ON DATABASE helix TO $APP_ROLE"
as_super < scripts/dev-app-role.sql   # the role owns the enterprise objects (see the file); it is still subject to the wall

# 2. The policies, then the marker the stack script reads.
node scripts/tenant-wall.js enable
echo on > "$STATE/wall"

# 3. Restart the enterprise processes so they run as the app role with the wall on.
stop_enterprise
bash scripts/dev-sync-stack.sh
node scripts/tenant-wall.js status
