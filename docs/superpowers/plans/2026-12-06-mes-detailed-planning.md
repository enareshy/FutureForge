# MES Detailed Planning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an automatic, explainable, propose-review-commit scheduler to MES core, and a material outlook that counts purchase orders, outside processing and requisitions, with customer-editable scheduling profiles.

**Architecture:** A pure rule-based list solver sits behind `solve(problem, profile)` (hybrid: a future optimiser registers through `registerSolver`). A problem builder reads the database (operations, calendars, bookings, material dates) into plain JSON; a runs service stores proposals as what-if runs and applies them through the existing `scheduleOperation` booking path. The material outlook reads Procurement tables only when that module is on.

**Tech Stack:** Node ESM, PostgreSQL through `db-async.js`, `node:test` for the server, React + Vitest for the web, as in `server/services/mes-core`.

**Spec:** `docs/superpowers/specs/2026-12-06-mes-detailed-planning-design.md`

## Global Constraints
- Times are UTC text `YYYY-MM-DD HH24:MI:SS` in the database and ISO `...Z` in JSON (`toStore`, `toIso`, `fromStore`, `parseInstant` in `server/services/mes-core/time.js`); working time is consumed with `addWorkingMinutes(start, minutes, shifts, zone, closed)` and `effectiveCalendar(db, tenant, nodeId)`.
- Applying a proposal must go through `scheduleOperation` (same booking conflict, routing-order, out-of-service rules, audit and `MesOperationScheduled` event); nothing here may do what a person could not do by hand.
- Late, unscheduled and short-material outcomes are warnings, never refusals. Only calendar, booking, routing and out-of-service rules refuse.
- MES must work with Procurement off: the outlook says "purchasing not available" and uses stock only.
- New permission resource `iam.mes-core.planning` (read, create, update, delete, execute); department rules apply to work orders and resources (`listFilter` / `guardRecord` as in `scheduling.js`).
- English only; Docker/dev-stack verification only; no secrets; one branch and one PR for the whole plan (`feat/mes-detailed-planning`, from `origin/main`); commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Server tests run with `PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres PGPASSWORD=postgres PGDATABASE=postgres FILE_STORAGE_PROVIDER=memory node --test --test-concurrency=1 <file>` (never two DB test processes at once). Bump `SCHEMA_VERSION` in `server/db.js` when `schema.sql` changes.
- Starter targets: 500 operations over 50 resources proposed in under 5 s; outlook for 200 operations under 2 s.

## Review Focus
1. A work centre with no shifts defined (always working) and an operation with no work centre: placed on the 24-hour default or reported unplaced with a reason, never a crash.
2. A work order with no due date: ordered last by due-date rules, never reported late, never an invalid-date error.
3. Purchase order lines part-received or over-received, cancelled orders, and a purchase order for an item the work order does not consume: supply counts only the open remainder of sent orders for that item.
4. Someone books or moves something between Run and Apply: the run becomes `STALE` and nothing is applied; a work order cancelled in between is skipped with the reason while the rest apply.
5. Horizon exhausted, overnight shifts, daylight-saving changes, closed dates and a resource in maintenance inside the horizon: operations either fit through the calendar or are reported unplaced with "no capacity inside the horizon".

---

### Task 1: Foundation (schema, permission, event, settings)

**Files:**
- Modify: `server/schema.sql` (append), `server/db.js` (bump `SCHEMA_VERSION`), `server/services/mes-core/constants.js` (add `planning: "iam.mes-core.planning"` to `MES_CORE_RESOURCES`; add `SCHEDULE_RUN_APPLIED: "MesScheduleRunApplied"` to `EVENT_CODES` and its description entry), `server/modules/manifests/mes-core.js` if it lists resources explicitly.
- Test: `server/tests/mes-planner-foundation.test.js`

**Interfaces:**
- Produces tables `mes_schedule_profiles(id, tenant_id, organization_id, name, rule, direction, horizon_days, mode, material, scope_json, options_json, is_starter, created_at, updated_at, UNIQUE(tenant_id,name))`, `mes_schedule_runs(id, tenant_id, profile_name, profile_json, scope_json, status, proposal_json, kpis_json, fingerprint, created_by, created_at, applied_at, applied_by, apply_result_json)` with status check `PROPOSED|APPLIED|DISCARDED|STALE`, `mes_planning_settings(tenant_id PK, no_date_buffer_days int default 3, count_requisitions boolean default false, updated_at)`. Operation column `locked boolean not null default false` on `mes_work_order_operations`.
- Produces `MES_CORE_RESOURCES.planning`.

- [ ] **Step 1: Write the failing test** `foundation: planning tables, the locked column, the permission resource and the event code exist` asserting the three tables and `locked` column exist (`information_schema`), `MES_CORE_RESOURCES.planning === "iam.mes-core.planning"`, `EVENT_CODES.SCHEDULE_RUN_APPLIED === "MesScheduleRunApplied"`, and that a harness role granted `iam.mes-core.planning` can `GET /api/v1/mes-core/planning/profiles` is NOT asserted yet (route comes in Task 6).
- [ ] **Step 2: Run it; expect FAIL** (missing tables/constants).
- [ ] **Step 3: Implement** the schema (idempotent `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`, UTF-8 safe write), constants, version bump, and register the resource wherever `iam.mes-core.*` resources are enumerated for grants (search `iam.mes-core.dispatch` for each place).
- [ ] **Step 4: Run it; expect PASS.** Also run `server/tests/mes-core-configuration.test.js` to confirm resource enumeration did not break.
- [ ] **Step 5: Commit** `feat(mes): planning tables, permission and event`.

### Task 2: Material outlook

**Files:**
- Create: `server/services/mes-core/planner/material.js`, `server/services/mes-core/planner/settings.js`
- Modify: `server/services/mes-core/scheduling.js` (`readinessOf` adds `material.outlook` and, for blockers, reports "expected on DATE (PO-…)" for lines not yet issued but covered; Start enforcement on issued material stays as is in `execution.js`)
- Test: `server/tests/mes-planner-material.test.js`

**Interfaces:**
- Produces `getPlanningSettings(db, tenantId) -> { no_date_buffer_days:number, count_requisitions:boolean }`, `updatePlanningSettings(db, tenantId, body, actor, ip)`.
- Produces `createAllocationLedger() -> { take(itemId, quantity, needDateIso) }` (stock allocated in need-date order, calculated per run, never stored).
- Produces `materialOutlook(db, tenantId, workOrder, op, { asOf = new Date(), ledger = null }) -> { status: "ready"|"expected"|"at_risk"|"short"|"not_checked", availableBy: string|null, purchasingAvailable: boolean, lines: [{ item, required, issued, onHand, allocated, shortfall, availableBy, status, supply: [{ source: "PURCHASE_ORDER"|"OUTSIDE_PROCESSING"|"REQUISITION", ref, quantity, expectedDate, dateBasis: "confirmed"|"due"|"buffered"|"none", risks: string[] }], risks: string[] }] }`.
- Consumes `materialReadiness` shape in `inventory.js` (same BOM-line join for consumed stock-controlled items).

- [ ] **Step 1: Write failing tests** (named, with these assertions):
  - `a line covered by issued stock is ready`; `on-hand stock not yet issued reads ready with allocated > 0`; `two work orders share one lot: the earlier need date is allocated, the later is short` (ledger).
  - `a sent purchase order with a confirmed date gives expected with availableBy = that date, dateBasis confirmed`; `no confirmed date uses the due date plus the buffer, dateBasis buffered`; `a part-received order counts only the open remainder`; `a cancelled or unsent order counts nothing`; `an order for another item counts nothing`.
  - `an order late against its own date, an unconfirmed order and a vendor on hold add risks and the line is at_risk`; `outside processing returning the item counts as supply`; `an approved requisition counts only when count_requisitions is on and has dateBasis none`; `nothing on order or requested is short with risk "nothing on order"`; `lots in quarantine or on hold are not on hand`.
  - `with procurement off for the tenant the outlook is stock-only and purchasingAvailable is false`.
  - `readinessOf includes material.outlook and a blocker text naming the purchase order and date`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `planner/settings.js` (upsert into `mes_planning_settings`, audit `mes.planning.settings`) and `planner/material.js`. Purchasing reads: `proc_orders`/`proc_order_lines`/`proc_order_schedules` (sent, not cancelled/closed; open qty = quantity - received_quantity; date = `confirmed_date` else `due_date` + buffer), `proc_requisitions` lines approved and not ordered, outside-processing links from `proc_order_lines.kind` / `outside-processing.js` returns; module-on check via the tenant module flag used by `server/services/procurement` routes (`requireFeature`/module licence lookup helper). Quarantine/hold from `mes_lots` status. Risks as strings, fixed vocabulary: `late`, `unconfirmed`, `vendor on hold`, `requisition not approved`, `nothing on order`, `in inspection`.
- [ ] **Step 4: Run; expect PASS**, plus `mes-core-scheduling*.test.js` unchanged.
- [ ] **Step 5: Commit** `feat(mes): material outlook that counts purchasing`.

### Task 3: Problem builder

**Files:**
- Create: `server/services/mes-core/planner/problem.js`
- Test: `server/tests/mes-planner-problem.test.js`

**Interfaces:**
- Produces `buildProblem(db, tenantId, { scope, profile, now = new Date() }) -> Problem` and `fingerprintOf(problem) -> string` (sha256 hex of operations' `id/status/plannedStart/plannedEnd` and bookings' `id/start/end`, sorted).
- `Problem = { now, horizon: { from, to }, profile, operations: Op[], resources: Resource[], calendars: { [nodeId]: { shifts, zone, closed: string[] } }, bookings: [{ id, resourceId, start, end, kind, operationId|null }] }`; `Op = { id, workOrderId, workOrderNumber, sequence, code, plannedMinutes, nodeId, needs: [{ type, resourceId|null, skill|null, quantity }], dueDate|null, priority, releaseAt, frozen, plannedStart|null, plannedEnd|null, materialReadyAt|null, materialNote }`; `Resource = { id, code, type, skills, nodeId }`. All instants ISO strings.
- Consumes `materialOutlook` (Task 2) for `materialReadyAt`, `effectiveCalendar`, `listFilter` access as in `unscheduledQueue`.

- [ ] **Step 1: Write failing tests:** `released work orders in scope become operations ordered by work order then sequence`; `in-progress and completed operations are frozen and their bookings are fixed`; `an operation with locked = true is frozen`; `scope filters by plant node, priority and work order list`; `closed dates and shifts are carried per node`; `resources out of service or in maintenance are excluded, maintenance bookings are kept as bookings`; `materialReadyAt is the latest availableBy of the operation's lines (null when ready or not checked)`; `a work order the caller may not read is left out`; `fingerprintOf changes when a booking moves and is stable otherwise`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `buildProblem`/`fingerprintOf` in `planner/problem.js`; horizon is `now` to `now + profile.horizon_days`; expand nothing: calendars stay as shift definitions.
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** `feat(mes): scheduling problem builder`.

### Task 4: List solver

**Files:**
- Create: `server/services/mes-core/planner/index.js`, `server/services/mes-core/planner/solvers/list.js`
- Test: `server/tests/mes-planner-solver.test.js` (pure, no database)

**Interfaces:**
- Produces `registerSolver(name: string, fn: (problem, profile) => Proposal)`, `solve(problem, profile = problem.profile) -> Proposal` (profile `solver` default `"list"`).
- `Proposal = { placements: [{ operationId, workOrder, operation, start, end, resourceIds: number[], reasons: string[], late: boolean }], unplaced: [{ operationId, workOrder, operation, reason }], workOrders: [{ number, plannedEnd|null, dueDate|null, latenessMinutes }], kpis: { ordersOnTime, ordersLate, totalLatenessMinutes, maxLatenessMinutes, moved, utilisation: [{ resource, percent }] } }`.
- Profile fields used: `rule` in `EDD|PRIORITY|CRITICAL_RATIO|SPT|LPT|FIFO`, `direction` in `FORWARD|BACKWARD|BACKWARD_THEN_FORWARD`, `mode` in `KEEP|REPLAN`, `material` in `IGNORE|WARN|WAIT`.
- Consumes `addWorkingMinutes`, `toStore`/`fromStore` from `time.js`.

- [ ] **Step 1: Write failing tests** (synthetic problems): `forward placement finishes through the shift calendar and continues Monday`; `each rule orders as defined (EDD, PRIORITY then due date, CRITICAL_RATIO smallest first, SPT, LPT, FIFO by releaseAt)`; `the same input always gives the same output`; `an operation never starts before its predecessor ends`; `a named resource is used, a typed need picks the resource that finishes earliest`; `all needs of an operation share one interval`; `a booking or maintenance block pushes the operation after it`; `frozen operations and (mode KEEP) scheduled operations stay and others fill around them; REPLAN moves them`; `BACKWARD places at the latest start that meets the due date and moves forward when that is in the past, with a reason`; `material WAIT starts no earlier than materialReadyAt, WARN places and adds a reason, IGNORE does nothing`; `unplaced reasons: no eligible resource, no work centre, no capacity inside the horizon`; `no due date: ordered last, never late`; `kpis: late counts, total and max lateness, utilisation per resource`; `a calendar with no shifts is treated as always working`; `an overnight shift and a closed date are respected`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** the solver: sort by rule; for each operation compute earliest start = max(predecessor end, work order release, `now`, material date when WAIT); for each need set choose the resource whose first free slot (no overlap with bookings and already-placed operations) yields the earliest end; time consumed by `addWorkingMinutes` on the operation's node calendar; backward mode places from the due date minus the remaining minutes of the routing, then forward-clamps. Each placement carries human reasons (`"waited for MACHINE M2 until 10:30"`, `"waited for material on PO-000123, due 2027-01-12"`).
- [ ] **Step 4: Run; expect PASS** (should run in well under a second).
- [ ] **Step 5: Commit** `feat(mes): rule-based finite-capacity solver`.

### Task 5: Runs service (run, compare, discard, apply)

**Files:**
- Create: `server/services/mes-core/planner/runs.js`
- Test: `server/tests/mes-planner-runs.test.js`

**Interfaces:**
- Produces `createRun(db, tenantId, { profileId|profile, scope, name }, actor, ip) -> Run`, `getRun(db, tenantId, id)`, `listRuns(db, tenantId, { status, limit })`, `compareRuns(db, tenantId, ids) -> { runs: [{ id, name, kpis }] }`, `discardRun(db, tenantId, id, actor, ip)`, `applyRun(db, tenantId, id, actor, ip) -> { status, applied: [workOrderNumber], skipped: [{ workOrder, reason }] }`.
- `Run = { id, name, status, profile, scope, kpis, proposal, createdBy, createdAt, appliedAt }`.
- Consumes `buildProblem`, `fingerprintOf`, `solve`, `scheduleOperation(db, tenantId, woRef, opRef, { start, end, resource_ids, allow_overlap }, actor, ip)`, `publishMesEvent`.

- [ ] **Step 1: Write failing tests (database):** `a run stores a proposal and changes nothing in the schedule`; `two runs with different rules can be compared by KPIs`; `apply schedules each work order through scheduleOperation (bookings, planned start and end, audit, MesOperationScheduled) and records MesScheduleRunApplied`; `apply refuses a stale run (a booking moved after the run) and marks it STALE`; `a work order cancelled between run and apply is skipped with the reason and the rest apply`; `apply twice is refused (409)`; `discard keeps the record`; `the planner needs iam.mes-core.planning and access to the work order; one without it is refused`; `unplaced operations stay unscheduled after apply`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `planner/runs.js`; apply order: per work order inside its own `transactionAsync`, operations in sequence, passing the solver's `start`, `end` and `resource_ids` (and `allow_overlap` from the profile); on a refusal record `skipped` with the error message and continue; final status `APPLIED` (or `STALE` before any change).
- [ ] **Step 4: Run; expect PASS**; also run `mes-core-scheduling*.test.js`.
- [ ] **Step 5: Commit** `feat(mes): schedule runs, compare, apply`.

### Task 6: Profiles, settings and API

**Files:**
- Create: `server/services/mes-core/planner/profiles.js`
- Modify: `server/services/mes-core/router-mes-core.js` (routes below, gated by `scoped(R.planning, undefined, action)`), `server/services/mes-core/events.js` if events need registration.
- Test: `server/tests/mes-planner-api.test.js`

**Interfaces:**
- Produces `listProfiles(db, tenantId)`, `createProfile(db, tenantId, body, actor, ip)`, `updateProfile(db, tenantId, id, body, actor, ip)`, `deleteProfile(db, tenantId, id, actor, ip)`, `ensureStarterProfiles(db, tenantId)` (called on first `listProfiles`): "Due date, forward" (EDD, FORWARD, KEEP, WARN), "Due date, backward" (EDD, BACKWARD_THEN_FORWARD, KEEP, WARN), "Priority first" (PRIORITY, FORWARD, KEEP, WARN), "Full replan, wait for material" (EDD, FORWARD, REPLAN, WAIT).
- Produces routes under `/api/v1/mes-core/planning`: `GET/POST /profiles`, `PUT/DELETE /profiles/:id`, `GET/PUT /settings`, `POST /runs`, `GET /runs`, `GET /runs/compare?ids=`, `GET /runs/:id`, `POST /runs/:id/apply`, `POST /runs/:id/discard`, `GET /operations/:id/material` (the outlook for one operation), `PATCH /operations/:id/lock` (`{ locked }`).
- Validation: rule, direction, mode, material from the closed sets above; `horizon_days` 1 to 365; names unique per tenant; 422 with plain messages.

- [ ] **Step 1: Write failing tests:** `starter profiles exist and can be edited or deleted by an administrator`; `an invalid rule, direction or horizon is a 422`; `a duplicate name is a 409`; `run, read, compare, apply and discard work over HTTP`; `GET settings and PUT settings change the buffer days and the requisition switch and are audited`; `GET /operations/:id/material returns the outlook`; `locking an operation makes the next run keep it`; `permissions: no planning grant is 403 on every route; read-only can list but not run or apply`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** profiles and wire routes; audit entries `mes.planning.profile.*`, `mes.planning.run.*`.
- [ ] **Step 4: Run; expect PASS** plus the whole `mes-core-*` suite as regression (sequentially, one process).
- [ ] **Step 5: Commit** `feat(mes): planning profiles, settings and API`.

### Task 7: Web (Auto schedule panel, runs, profiles, material badges)

**Files:**
- Create: `web/src/pages/schedule/AutoSchedulePanel.jsx`, `web/src/pages/schedule/PlanningSettings.jsx`, `web/src/pages/schedule/MaterialBadge.jsx`, tests `AutoSchedulePanel.test.jsx`, `PlanningSettings.test.jsx`, `MaterialBadge.test.jsx` beside them.
- Modify: `web/src/api.js` (a `mesPlanning` object with `profiles`, `saveProfile`, `deleteProfile`, `settings`, `saveSettings`, `run`, `runs`, `compare`, `getRun`, `apply`, `discard`, `material`, `lock`), `web/src/pages/SchedulePage.jsx` (panel, overlay of proposed bars in a distinct class, badge per operation), `web/src/pages/DispatchPage.jsx` (badge column), `web/src/App.jsx` / nav only if a separate "Planning settings" route is needed.

**Interfaces:**
- `AutoSchedulePanel({ onApplied })`: profile select, scope (work-order list, priority, from date), rule override, Run; shows KPI strip, issues (unplaced, late, material risks) and proposed bars; Apply and Discard; Runs list with Compare.
- `MaterialBadge({ outlook })` renders text `Ready`, `Expected 12 Jan (PO-000123)`, `At risk: late`, `Short: nothing on order`, `Purchasing not available`.

- [ ] **Step 1: Write failing tests:** `run shows the KPIs, the unplaced and late lists and the reasons, and changes nothing until Apply`; `Apply calls apply and refreshes the schedule, a stale run says to run again`; `Discard`; `Compare shows two runs side by side`; `profiles can be created, edited and deleted and the buffer and requisition switches saved`; `MaterialBadge renders each state in plain words`; `Schedule page shows proposed bars with a distinct label and a badge per operation`.
- [ ] **Step 2: Run** `npx vitest run AutoSchedulePanel PlanningSettings MaterialBadge SchedulePage DispatchPage` from the repo root; expect FAIL.
- [ ] **Step 3: Implement** the components and wiring; follow the existing dark-panel classes (`panel`, `row`, `btn`, `pb-tabs`).
- [ ] **Step 4: Run** the same command plus `npx vitest run` (whole web suite); expect PASS.
- [ ] **Step 5: Commit** `feat(web): auto schedule panel, runs and material badges`.

### Task 8: Volume test, docs and verification

**Files:**
- Create: `server/tests/mes-planner-volume.test.js` (opt-in `PLAN_VOLUME=1`; seeds 500 operations over 50 resources and purchase orders; asserts proposal under 5 s and outlook for 200 operations under 2 s), `docs/MES_PLANNING.md`
- Modify: `docs/MES_CORE.md` (link), `docs/MES_PARITY_CHECKLIST.md` (add the new rows), `docs/PENDING_ITEMS.md` (what remains: optimiser solver, changeover matrix, Advanced Planning module)

- [ ] **Step 1: Write the volume test**, run with `PLAN_VOLUME=1`; expect PASS under the budgets (fix queries or add indexes if not; add indexes to `schema.sql` and bump the version).
- [ ] **Step 2: Write `docs/MES_PLANNING.md`**: how a planner runs, reviews and applies; profiles; the outlook and its risk vocabulary; settings; permissions; limits (no optimiser, no changeover matrix); the solver interface for a future optimiser.
- [ ] **Step 3: Regression:** run `server/tests/mes-*.test.js` and `server/tests/procurement-*.test.js` sequentially (one process), and the full web suite; expect all pass.
- [ ] **Step 4: Rebuild the dev stack** (`cd deploy/compose && docker compose -p futureforge --profile ai build api web worker && docker compose -p futureforge --profile ai up -d`), then in a browser as a temporary planner user (temporary role with `iam.mes-core.*`), run an auto schedule on seeded work orders, check the proposal overlay, Apply, and the badges; clean up QA data and switch modules back off.
- [ ] **Step 5: Open the PR** (`feat/mes-detailed-planning`), wait for CI green, merge.
