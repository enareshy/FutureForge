# Asynchronous database access (data model phase 1, step 4)

## Layers
- `server/db-async.js` — the request path: a `pg` pool (`PG_POOL_MAX`, default 5), `queryAllAsync`, `queryOneAsync`, `runAsync`,
  `execAsync`, `transactionAsync` (client held in AsyncLocalStorage, savepoints for nesting).
- `server/db.js` — the synchronous bridge (worker thread + SharedArrayBuffer; it blocks the event loop). It stays for scripts,
  seeders, the migration runner and tests, and as a compatibility wrapper for service areas not yet converted.

## Tenant context
`applyTenantContext(client, { local })` in `db-async.js` is the only place `app.tenant_id` is set. `transactionAsync` calls it right
after BEGIN on every transaction (transaction-local, so a pooled connection never leaks it); the pooler path and the session-wall
path use the same function. `tenantContextStats` counts transactions and context settings; the tests require them to be equal.

## Finding synchronous calls inside requests
`DB_SYNC_BRIDGE=trace` prints, at exit, every bridge call made inside a request with its caller stack (`SYNC_BRIDGE_TRACE {json}`).
`DB_SYNC_BRIDGE=forbid` (or `setSyncBridgeMode("forbid")`) makes such a call throw `SYNC_BRIDGE_IN_REQUEST`.

## Pilot flows (run with the bridge forbidden, `server/tests/async-pilot.test.js`)
sign-in, current user, customer switch (and the audit record of an ignored customer hint), my work, sign-out, and the audit
capture of 401/5xx responses (now written after the response, asynchronously).

## Remaining callers
Full per-file inventory: `docs/SYNC_BRIDGE_CALLERS.md` (generated; `server/tests/sync-bridge-callers.test.js` allows it only to shrink).

In-request callers found by requesting all 163 parameterless `GET /api/...` routes as admin: 144 never touch the bridge. The 19
that do are behind routes still using the synchronous `auth` middleware or synchronous scope helpers
(`getSessionByToken`, `checkPermission`, `isPlatformAdmin`, `computeEffectiveAccess`, `groupsForUser`):
`/api/delivery/*` (alerts, escalations, metrics, provider-failures, provider-health, providers, reminders, requests, stats, timeseries),
`/api/files/events`, `/api/files/meta`, `/api/job-execution/{audit,dead-letter,metrics}`, `/api/job-queues/meta`, `/api/jobs/meta`,
`/api/notification-templates/variables`, `/api/v1/security/vocabulary`. Next service areas to convert, one at a time: delivery
(`deliveryScope`), files (`filePlatformAll`), job execution (`execScope`), then the remaining sync `auth` routes.
