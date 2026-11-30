#!/usr/bin/env bash
# One command to run the whole dev stack with enterprise -> AI sync switched on. Idempotent: it starts only what is
# not already listening. Needs Docker, Node, and ai-platform/.venv. State (secret, logs) lives in .dev-sync/ (git-ignored).
#
# It uses its own pgvector container on port 5433 and never touches another Postgres on 5432.
# First run on an empty database also provisions roles and applies the AI migrations; see docs/AI_SYNC_DESIGN.md.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
STATE="$ROOT/.dev-sync"; mkdir -p "$STATE"
PG=futureforge-sync-dev-pg
PY="$ROOT/ai-platform/.venv/Scripts/python.exe"; [ -x "$PY" ] || PY="$ROOT/ai-platform/.venv/bin/python"
[ -f "$STATE/secret" ] || node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" > "$STATE/secret"
SECRET="$(cat "$STATE/secret")"
up() { (echo > "/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1; }
wait_port() { for _ in $(seq 1 90); do up "$1" && return 0; sleep 2; done; echo "timeout waiting for :$1" >&2; return 1; }
psqlc() { docker exec -i -e "PGOPTIONS=-c ai.system_access=on -c role=ai_owner" -e PGPASSWORD=dev-ai_migrate-pw "$PG" psql -w -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ai_migrate -d helix "$@"; }

# 1. Database
if ! docker inspect "$PG" >/dev/null 2>&1; then
  docker run -d --name "$PG" -p 127.0.0.1:5433:5432 -e POSTGRES_USER=helix -e POSTGRES_PASSWORD=helix -e POSTGRES_DB=helix \
    -v futureforge_sync_dev_pgdata:/var/lib/postgresql/data pgvector/pgvector:pg16 >/dev/null
else docker start "$PG" >/dev/null; fi
wait_port 5433; sleep 3

export PGHOST=127.0.0.1 PGPORT=5433 PGUSER=helix PGPASSWORD=helix PGDATABASE=helix PORT=3001
export AI_SYNC_ENABLED=true AI_SYNC_SECRET="$SECRET" AI_SYNC_URL=http://127.0.0.1:8011/api/v1/ai/sync/events

# 2. Enterprise API (migrates + seeds on first start) and job worker.
#    With the tenant wall on (scripts/dev-tenant-wall.sh writes .dev-sync/wall) they run as an ordinary database role
#    with DB_TENANT_RLS=on; schema changes and grants are applied first with the admin role.
APP_ENV=()
if [ -f "$STATE/wall" ]; then
  node -e "import('./server/db.js').then(async (m) => { const db = m.openDatabase(); m.migrate(db); db.close(); })"
  as_super_pre() { docker exec -i "$PG" psql -w -q -v ON_ERROR_STOP=1 -U helix -d helix "$@"; }
  as_super_pre < scripts/dev-app-role.sql
  node scripts/tenant-wall.js enable >/dev/null
  APP_ENV=(PGUSER=helix_app PGPASSWORD=dev-helix_app-pw DB_TENANT_RLS=on)
fi
up 3001 || { env "${APP_ENV[@]}" nohup node server/index.js > "$STATE/api.log" 2>&1 & }
wait_port 3001
[ -f "$STATE/worker.pid" ] && kill -0 "$(cat "$STATE/worker.pid")" 2>/dev/null || { env "${APP_ENV[@]}" nohup node scripts/job-worker.js > "$STATE/worker.log" 2>&1 & echo $! > "$STATE/worker.pid"; }

# 3. AI roles + migrations (only when something is pending)
as_super() { docker exec -i "$PG" psql -w -q -v ON_ERROR_STOP=1 -U helix -d helix "$@"; }
if ! as_super -tAc "SELECT 1 FROM pg_roles WHERE rolname='ai_migrate'" | grep -q 1; then
  as_super -c "CREATE SCHEMA IF NOT EXISTS ai;" -c "CREATE TABLE IF NOT EXISTS ai.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum text NOT NULL, description text);"
  for f in ai-platform/migrations/00{01..18}_*.sql; do
    v=$(basename "$f"); as_super -tAc "SELECT 1 FROM ai.schema_migrations WHERE version='$v'" | grep -q 1 && continue
    docker exec -i -e "PGOPTIONS=-c ai.system_access=on" "$PG" psql -w -q -v ON_ERROR_STOP=1 --single-transaction -U helix -d helix < "$f" >/dev/null
    as_super -c "INSERT INTO ai.schema_migrations(version, checksum) VALUES ('$v','$(sha256sum "$f" | cut -d' ' -f1)')"
  done
  as_super --single-transaction < ai-platform/infrastructure/db/roles/provision_roles.sql >/dev/null
  for r in ai_api ai_worker ai_migrate; do as_super -c "ALTER ROLE $r PASSWORD 'dev-$r-pw'"; done
fi
for f in ai-platform/migrations/*.sql; do
  v=$(basename "$f"); psqlc -tAc "SELECT 1 FROM ai.schema_migrations WHERE version='$v'" | grep -q 1 && continue
  echo "applying $v"; psqlc --single-transaction < "$f" >/dev/null
  psqlc -c "INSERT INTO ai.schema_migrations(version, checksum) VALUES ('$v','$(sha256sum "$f" | cut -d' ' -f1)')"
  as_super --single-transaction < ai-platform/infrastructure/db/roles/provision_roles.sql >/dev/null   # grants for new objects
done

# 4. AI API (as ai_api) and the projector in watch mode (as ai_worker)
AI_ENV_COMMON=(PYTHONPATH=src AI_MAX_REQUEST_BYTES=30000000 POSTGRES_PORT=5433 AI_SYNC_ENABLED=true AI_SYNC_SECRET="$SECRET" AI_ENV=development)
cd ai-platform/apps/ai-api
up 8011 || { env "${AI_ENV_COMMON[@]}" POSTGRES_USER=ai_api POSTGRES_PASSWORD=dev-ai_api-pw \
  nohup "$PY" -m uvicorn ai_api.main:app --app-dir src --host 127.0.0.1 --port 8011 > "$STATE/ai-api.log" 2>&1 & }
up 9105 || { env "${AI_ENV_COMMON[@]}" POSTGRES_USER=ai_worker POSTGRES_PASSWORD=dev-ai_worker-pw \
  nohup "$PY" -m ai_api.workers.sync_projector --watch --metrics-port 9105 > "$STATE/projector.log" 2>&1 & }
up 9106 || { env "${AI_ENV_COMMON[@]}" POSTGRES_USER=ai_worker POSTGRES_PASSWORD=dev-ai_worker-pw \
  AI_PROPOSAL_SCANNER_ENABLED=true AI_PROPOSAL_SCAN_INTERVAL_SECONDS=60 \
  nohup "$PY" -m ai_api.workers.proposal_scanner --watch --metrics-port 9106 > "$STATE/scanner.log" 2>&1 & }
cd "$ROOT"; wait_port 8011

# 5. Subscriptions and backfill for every tenant (including ones created later) are handled automatically by the job
#    worker started above; nothing to run here. Then the web console.
up 5173 || { AI_API_PROXY_TARGET=http://127.0.0.1:8011 API_PROXY_TARGET=http://127.0.0.1:3001 nohup node node_modules/vite/bin/vite.js > "$STATE/vite.log" 2>&1 & }
wait_port 5173
echo "Console http://127.0.0.1:5173  (admin / HelixAdmin!42)   logs: .dev-sync/"
