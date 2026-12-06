# Advanced Planning, Stage 1 (demand and planning workbench) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new licensed module `advanced_planning` where a planning team enters or imports demand and sees, per demand line, whether stock, work in progress and purchase orders cover it, with a capacity view of the work centres.

**Architecture:** A module scaffolded with `scripts/new-module.js`, own `ap_` tables, services under `server/services/advanced-planning/`, a pure coverage engine behind a plain problem-in, answer-out interface (a database reader builds its problem), a capacity calculator over shift calendars and bookings, a router under `/api/v1/advanced-planning`, and React pages. Reads MES, PDM and (when on) Procurement; writes nothing outside its own tables in this stage.

**Tech Stack:** Node ESM, PostgreSQL via `db-async.js`, `node:test`; React + Vitest. Reuses `server/services/mes-core/planner/material.js` (stock and purchase supply), `time.js` calendar helpers, `calendar.js`, the procurement number counters pattern.

**Spec:** `docs/superpowers/specs/2026-12-06-advanced-planning-design.md` (stage 1: goals 1, 2, 5 and 6 as they apply to coverage; stages 2 and 3 are separate plans).

## Global Constraints
- Module code `advanced_planning`, resource prefix `iam.advanced-planning`, licensed per customer, depends on `mes_core` and `pdm`; Procurement is read only when its licence is on (`moduleLicenseDecision(db, tenant, "procurement")`). Tables prefixed `ap_`; bump `SCHEMA_VERSION` in `server/db.js` when `schema.sql` changes; write `schema.sql` as UTF-8.
- Stock, work orders, purchase orders and bookings are read from their modules, never copied. Shortages, lateness, overload and import row problems are reported, never refusals; only integrity rules refuse (unknown item, quantity not above zero, invalid date or priority, duplicate import key within one file).
- Times UTC text `YYYY-MM-DD HH24:MI:SS` in the database, ISO in JSON; dates `YYYY-MM-DD`. Department rules (`listFilter`) and permissions apply; audit entries `advanced_planning.*`; events `ApDemandChanged`, `ApRunCreated`.
- Starter targets: coverage over 2,000 demand lines in under 3 s; capacity view over 50 work centres and 26 weekly buckets in under 2 s.
- English only; dev-stack verification only; one branch and one PR (`feat/advanced-planning-stage1`); commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Server tests run as `PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres PGPASSWORD=postgres PGDATABASE=postgres FILE_STORAGE_PROVIDER=memory node --test --test-concurrency=1 <file>` (never two DB test processes at once).

## Review Focus
1. A demand line for an item with no planning parameters or no make route, or for an item nobody stocks or buys: coverage says SHORT with the reason, never an error.
2. A CSV import with a byte-order mark, a `;` delimiter, quoted commas, a blank row, a duplicate key inside the file, a huge file, or half the rows bad: each row is reported, good rows are saved once, a retry changes nothing.
3. A demand line due in the past, or with a priority or quantity outside its range: reported or refused with the field named.
4. A work order partly produced (finished lots exist for part of its quantity), cancelled, or planned for a different item: supply counts only the open remainder of released and in-progress work orders of the item's make route.
5. A work centre with no shifts, no machines, a closed date or a maintenance block in a bucket: capacity says so (zero available, flagged), never divides by zero.

---

### Task 1: Module scaffold, schema and settings

**Files:**
- Create by the scaffold: `server/services/advanced-planning/constants.js`, `router-advanced-planning.js`, `server/modules/manifests/advanced_planning.js`, `server/tests/advanced-planning-module.test.js`; Modify (scaffold markers): `server/modules/index.js`, `server/services/deployment/constants.js`, `server/app.js`.
- Modify: `server/schema.sql` (append), `server/db.js`; Create: `server/services/advanced-planning/settings.js`, test `server/tests/advanced-planning-foundation.test.js`.

**Interfaces:**
- Produces `AP_RESOURCES`: `overview, admin, demand, parameters, runs, release, settings` (all `iam.advanced-planning.<name>`), `AP_EVENT_TYPES` with `ApDemandChanged`, `ApRunCreated`.
- Produces tables `ap_demand(id, tenant_id, organization_id, number, source, external_ref, line_ref, customer, item_id, quantity, uom, due_date, priority, status, notes, created_by, created_at, updated_at)` with `UNIQUE (tenant_id, number)` and a partial unique index on `(tenant_id, external_ref, line_ref)` where `external_ref <> ''`; `ap_item_params(tenant_id, item_id, supply, make_plan_code, preferred_vendor_id, lead_time_days, min_lot, lot_multiple, safety_stock, yield_percent, updated_at, PRIMARY KEY (tenant_id, item_id))`; `ap_settings(tenant_id PK, horizon_days, bucket, number_prefix, number_digits, count_requisitions, updated_at)`; `ap_runs(id, tenant_id, name, kind, scope_json, settings_json, status, results_json, kpis_json, created_by, created_at)`; `ap_counters(tenant_id, kind, value, PRIMARY KEY (tenant_id, kind))`.
- Produces `getSettings(db, tenantId) -> { horizon_days: 90, bucket: "week", number_prefix: "DM", number_digits: 6, count_requisitions: false }` and `updateSettings(db, tenantId, body, actor, ip)` (bucket `day|week`, horizon 7 to 365, prefix 1 to 10 capital letters or digits starting with a letter, digits 3 to 10; audited `advanced_planning.settings`).

- [ ] **Step 1: Run the scaffold**: `node scripts/new-module.js advanced_planning "Advanced Planning" "Demand, planning workbench, planned orders and MRP"`; extend `AP_RESOURCES` and `dependsOn: ["mes_core", "pdm"]` in the manifest; run `node --test server/tests/advanced-planning-module.test.js`; fix the contract test until it passes.
- [ ] **Step 2: Write the failing test** `foundation: tables, defaults and validated settings`: the five tables exist; `getSettings` returns the defaults above; `updateSettings` rejects `bucket: "month"`, `horizon_days: 3`, `number_prefix: "9X"`, `number_digits: 2` with messages naming the field and saves a valid change; a second demand with the same non-empty `(external_ref, line_ref)` violates the unique index while two empty refs are allowed.
- [ ] **Step 3: Run it; expect FAIL** (tables and `settings.js` missing).
- [ ] **Step 4: Implement** the schema (idempotent) and `settings.js` (upsert like `mes-core/planner/settings.js`); bump the schema version.
- [ ] **Step 5: Run both tests; expect PASS.** Commit `feat(advanced-planning): module, schema and settings`.

### Task 2: Demand service

**Files:** Create `server/services/advanced-planning/demand.js`; Test `server/tests/advanced-planning-demand.test.js`.

**Interfaces:**
- Produces `createDemand(db, tenantId, body, actor, ip)`, `updateDemand(db, tenantId, ref, body, actor, ip)`, `cancelDemand(db, tenantId, ref, actor, ip)`, `getDemand(db, tenantId, ref)`, `listDemand(db, tenantId, { status, item, customer, from, to, q, page, pageSize }) -> { items, total, page, page_size }`, `nextDemandNumber(db, tenantId) -> "DM-000001"` (uses `ap_counters` and the settings prefix and digits).
- A demand body: `{ item: "ITEM-NO", quantity, due_date, priority?: 1-5 (default 3), customer?, external_ref?, line_ref?, uom?, notes? }`; output `{ number, source, external_ref, line_ref, customer, item, item_name, quantity, uom, due_date, priority, status, notes }`.
- Consumes `pdm_items` by item number, `listFilter` for department rules (resource `iam.advanced-planning.demand`).

- [ ] **Step 1: Write failing tests:** `a demand is created with the next number, the item's uom by default, and listed`; `numbers follow the customer's prefix and digits`; `an unknown item, a quantity of zero, a bad date, a priority of 9 and a past-only-warning due date`: the first four are 422 naming the field, a due date in the past is accepted with `warnings: ["due date is in the past"]`; `update changes fields but not number or source; a cancelled demand cannot be edited (409)`; `cancel keeps the record`; `list filters by status, item, customer, date range and text, and paginates`; `department rules: a user of another department sees none of them (404 on read)`; `audit entries and an ApDemandChanged event are recorded`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `demand.js` and register the event types in the module's event registration (follow `ensureProcurementEventTypes` at boot in `app.js`).
- [ ] **Step 4: Run; expect PASS.** Commit `feat(advanced-planning): demand records`.

### Task 3: Demand import (file and API)

**Files:** Create `server/services/advanced-planning/csv.js`, `import.js`; Test `server/tests/advanced-planning-import.test.js`.

**Interfaces:**
- Produces `parseCsv(text) -> { rows: string[][], delimiter }` (handles a byte-order mark, `,` `;` or tab, quotes, doubled quotes, CRLF, blank rows skipped; throws a 422 for an unterminated quote naming the line; at most 20,000 rows).
- Produces `importDemand(db, tenantId, { format: "csv"|"json", text?, rows?, mapping?, dryRun }, actor, ip) -> { dry_run, total, created, updated, unchanged, failed, rows: [{ row, status: "created"|"updated"|"unchanged"|"failed", number?, message? }] }`. A CSV maps columns by header name (case-insensitive, with `mapping` overriding: `{ item: "Part No", quantity: "Qty", due_date: "Required", external_ref: "SO", line_ref: "Line", customer: "Customer", priority: "Prio" }`); JSON rows are demand bodies. An external key `(external_ref, line_ref)` makes the import idempotent: an existing line is updated (unchanged when nothing differs), never duplicated; a line already `PLANNED` or `DONE` is reported, not changed. Two rows with the same key in one file: the second fails ("duplicate of row N"). A dry run saves nothing and reports exactly what a real run would.
- Consumes `createDemand`/`updateDemand` (Task 2).

- [ ] **Step 1: Write failing tests:** the five parse cases (BOM, `;`, quoted comma and quote, blank row, unterminated quote); `a dry run reports created, updated and failed rows and saves nothing`; `a real run saves the good rows and reports each bad one with the field`; `running the same file again creates nothing: every row is unchanged`; `a changed quantity updates the line`; `a duplicate key inside one file fails the second row`; `a PLANNED line is reported and not changed`; `a header mapping overrides the default column names`; `JSON rows work the same`; `more than 20,000 rows is a 422`; `an imported line records source IMPORT (or API when called as the API)`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `csv.js` (a small state machine, no dependency) and `import.js` (each row through `createDemand`/`updateDemand` inside one transaction per real run so a crash saves nothing; per-row failures are collected, not thrown).
- [ ] **Step 4: Run; expect PASS.** Commit `feat(advanced-planning): demand import with dry run`.

### Task 4: Item planning parameters

**Files:** Create `server/services/advanced-planning/params.js`; Test `server/tests/advanced-planning-params.test.js`.

**Interfaces:**
- Produces `getParams(db, tenantId, itemRef)`, `saveParams(db, tenantId, itemRef, body, actor, ip)`, `listParams(db, tenantId, { q, supply, missing, page, pageSize })` where `missing=true` lists items that have open demand and no parameters. Body `{ supply: "MAKE"|"BUY"|"STOCK", make_plan_code?, preferred_vendor?, lead_time_days?, min_lot?, lot_multiple?, safety_stock?, yield_percent? }`. `MAKE` needs `make_plan_code` naming an existing process plan (`mes_process_plans.code`); `yield_percent` 1 to 100; numbers not negative; unknown vendor code is a 422 (only checked when Procurement is on). Output uses the same names plus `item`, `item_name`.
- Consumes `pdm_items`, `mes_process_plans`, `mes_vendors`.

- [ ] **Step 1: Write failing tests:** `save and read parameters for an item (supply, route, lead time, lots)`; `MAKE without a plan code, or with an unknown plan, is a 422; BUY and STOCK need none`; `ranges: yield above 100, a negative lot and an unknown item are 422 naming the field`; `list filters by supply and text; missing=true lists items with open demand and no parameters`; `parameters are audited`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `params.js`.
- [ ] **Step 4: Run; expect PASS.** Commit `feat(advanced-planning): item planning parameters`.

### Task 5: Coverage engine and reader

**Files:** Create `server/services/advanced-planning/coverage.js` (pure), `coverage-data.js` (database reader); Modify `server/services/mes-core/planner/material.js` (export `purchaseSupply`, `onHandOf(db, tenant, itemId)` returning stock not in quarantine, and `heldOf`); Tests `server/tests/advanced-planning-coverage-engine.test.js` (pure), `advanced-planning-coverage.test.js` (database).

**Interfaces:**
- Produces `coverage(problem) -> { lines: [{ demandId, number, item, quantity, due_date, covered: [{ source: "STOCK"|"WORK_ORDER"|"PURCHASE_ORDER", ref|null, quantity, date|null, risks: string[] }], covered_quantity, shortfall, available_by: string|null, status: "COVERED"|"AT_RISK"|"SHORT", reasons: string[] }], kpis: { lines, covered, at_risk, short } }`.
- `problem = { today: "YYYY-MM-DD", demand: [{ id, number, item, quantity, due_date, priority }], supply: { [item]: { stock: number, workOrders: [{ ref, quantity, date|null, risks }], purchase: [{ uid, ref, quantity, date|null, risks }] } } }`. Allocation: demand in order of due date, then priority, then number; for each line stock first, then work orders by date, then purchase supply by date; each supply line is allocated once; a line is `COVERED` when fully covered by supply dated on or before its due date and with no risks, `AT_RISK` when covered but late, undated or risky, `SHORT` otherwise; `reasons` says why (for example "no planning parameters and nothing in stock", "PO-000123 arrives after the due date").
- Produces `buildCoverageProblem(db, tenantId, { scope, now }) -> problem` reading: open demand (`OPEN`, `PLANNED`) inside scope; per item stock via `onHandOf`; work orders of the item's make route (`ap_item_params.make_plan_code` = plan code) that are `RELEASED` or `IN_PROGRESS` with open quantity = quantity minus the produced finished lots of that work order (`mes_lots` source PRODUCED, `work_order_id`), dated by the last operation's planned end or the due date; purchase supply via `purchaseSupply` when Procurement is licensed (with `count_requisitions` from settings). Produces `runCoverage(db, tenantId, scope) -> coverage result` (reader then engine).

- [ ] **Step 1: Write the pure tests:** `stock covers a line fully, partly and not at all`; `allocation is by due date then priority: two lines compete for one lot`; `work orders and purchase orders cover the rest, each supply line is used once`; `status COVERED, AT_RISK (late, undated, risky) and SHORT with their reasons`; `an item with no supply at all is SHORT with "nothing in stock or on order"`; `a line due in the past with enough stock is COVERED`; `available_by is the date the last needed quantity arrives`; `kpis count the statuses`; `deterministic output for the same input`.
- [ ] **Step 2: Write the database tests:** `open demand is read with stock, work orders of the make route and purchase orders for the item`; `a partly produced work order counts only its open remainder; a cancelled one counts nothing; a work order of another plan counts nothing`; `quarantined lots are not stock`; `with Procurement off, purchase supply is absent and the result says purchasing is not available`; `an item with no parameters is SHORT with the reason, not an error`; `scope filters by item, customer and date range`; `department rules apply`.
- [ ] **Step 3: Run both; expect FAIL.**
- [ ] **Step 4: Implement** `coverage.js`, `coverage-data.js`, and the exports in `material.js` (move the SQL, keep behaviour; the existing `mes-planner-material` tests must stay green).
- [ ] **Step 5: Run both plus `server/tests/mes-planner-material.test.js`; expect PASS.** Commit `feat(advanced-planning): coverage engine and reader`.

### Task 6: Capacity view

**Files:** Create `server/services/advanced-planning/capacity.js`; Test `server/tests/advanced-planning-capacity.test.js`.

**Interfaces:**
- Produces `capacityView(db, tenantId, { from, to, bucket, nodeId }) -> { buckets: [{ start, end, label }], centres: [{ node_id, code, name, machines, buckets: [{ available_minutes, load_minutes, scheduled_minutes, demand_minutes, utilisation_percent: number|null, overloaded, notes: string[] }] }] }`.
- Available = working minutes of the work centre's calendar in the bucket (`effectiveCalendar` + `windowsBetween`) multiplied by the number of active MACHINE resources in the centre's subtree, minus their MAINTENANCE and UNAVAILABLE booking minutes inside working time. Load: `scheduled_minutes` = planned minutes of PENDING operations of released work orders placed in the bucket by `planned_start`; unscheduled operations by their work order's due date; `demand_minutes` = for each SHORT or AT_RISK demand line with a make route, the route's minutes (setup + run per unit x shortfall, from the plan's operations at that work centre) placed in the bucket of its due date. `utilisation_percent` is `null` with note "no working time" when available is 0; `overloaded` when load exceeds available.
- Consumes `runCoverage` (Task 5), `effectiveCalendar`, `windowsBetween`, `subtreeIds`.

- [ ] **Step 1: Write failing tests:** `available is working minutes times machines`; `a maintenance block and a closed date reduce it`; `a centre with no shifts is always available and a centre with no machines has zero available with a note, no division by zero`; `scheduled operations count in the bucket of their planned start, unscheduled ones in the bucket of the due date`; `a demand shortfall adds the route's minutes`; `an overloaded bucket is flagged`; `weekly and daily buckets cover the range exactly`; `an invalid range or bucket is a 422`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `capacity.js`.
- [ ] **Step 4: Run; expect PASS.** Commit `feat(advanced-planning): capacity view`.

### Task 7: Saved runs and the API

**Files:** Create `server/services/advanced-planning/runs.js`; Modify `server/services/advanced-planning/router-advanced-planning.js`; Test `server/tests/advanced-planning-api.test.js`.

**Interfaces:**
- Produces `createRun(db, tenantId, { name, scope }, actor, ip) -> { id, name, kind: "COVERAGE", status: "SAVED", results, kpis }`, `listRuns`, `getRun`, `discardRun`, `compareRuns(db, tenantId, ids)` (KPIs side by side).
- Produces routes under `/api/v1/advanced-planning` (gate `iam.advanced-planning.<resource>`; read, create, update, delete, execute as in other modules): `GET/POST /demand`, `GET/PATCH /demand/:ref`, `POST /demand/:ref/cancel`, `POST /demand/import` (body `{ format, text|rows, mapping, dry_run }`), `GET/PUT /item-params/:item`, `GET /item-params`, `GET /coverage?item=&customer=&from=&to=`, `GET /capacity?from=&to=&bucket=&node_id=`, `GET/PUT /settings`, `POST/GET /runs`, `GET /runs/compare?ids=`, `GET /runs/:id`, `POST /runs/:id/discard`.

- [ ] **Step 1: Write failing API tests:** `demand: create, read, list, update, cancel over HTTP with the right statuses`; `import: dry run then real run, and the same call as the API source`; `item parameters: save, read, list, missing`; `coverage and capacity answers have the documented shape`; `settings read and validated update`; `saved runs: create, list, get, compare two, discard`; `permissions: no grant is 403 on every route; a read-only user can read but not create, import, save or change settings`; `department rules: another department sees none of the demand and its coverage is empty`; `the module is off for a customer without the licence (404/403 as other modules)`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `runs.js` and the routes (follow the `wrap`/`scoped` pattern of `router-mes-core.js`).
- [ ] **Step 4: Run; expect PASS.** Run the whole `advanced-planning-*` set and `mes-planner-*`. Commit `feat(advanced-planning): runs and API`.

### Task 8: Web pages

**Files:** Create `web/src/pages/AdvancedPlanningDemandPage.jsx`, `AdvancedPlanningWorkbenchPage.jsx`, `AdvancedPlanningSettingsPage.jsx` (item parameters and settings in two panels), tests beside each; Modify `web/src/api.js` (an `advancedPlanning` object with every route above), `web/src/App.jsx` (lazy routes `/planning/demand`, `/planning/workbench`, `/planning/settings`; a navigation group "Advanced planning" gated by feature `advanced_planning`).

**Interfaces:** Pages call only the `advancedPlanning` api object. Workbench: coverage table (demand number, item, customer, quantity, due, status badge, covered by, available by, reasons) with a row drill-down to the supplying orders and risks; a capacity strip per work centre (bucket cells showing utilisation, overloaded cells marked); filters (item, customer, date range, status); Save run and Compare. Demand page: list with filters, add/edit form, cancel, and an Import panel (choose a file, header mapping, Dry run, then Import, with the per-row result table).

- [ ] **Step 1: Write failing web tests:** `demand list filters, adds and cancels a line and shows validation messages`; `import: a file is chosen, a dry run shows created, updated and failed rows, and Import saves; failed rows are listed with their reason`; `workbench shows coverage statuses and reasons, opens a line's supply, and flags an overloaded bucket`; `the workbench saves a run and compares two`; `item parameters and settings forms save and show errors`; `navigation entry appears only with the feature`.
- [ ] **Step 2: Run** `npx vitest run AdvancedPlanning` from the repo root; expect FAIL.
- [ ] **Step 3: Implement** the pages, api object and routes, following the dark panel styles (`panel`, `row`, `btn`, `badge`).
- [ ] **Step 4: Run the new tests and the whole web suite** (`npx vitest run`); expect PASS. Commit `feat(web): advanced planning demand and workbench`.

### Task 9: Volume test, docs, verification, merge

**Files:** Create `server/tests/advanced-planning-volume.test.js` (opt-in `AP_VOLUME=1`: 2,000 demand lines over 300 items with stock, work orders and purchase orders: coverage under 3 s; capacity over 50 centres and 26 weeks under 2 s), `docs/ADVANCED_PLANNING.md`; Modify `docs/PENDING_ITEMS.md`.

- [ ] **Step 1: Write the volume test**, run with `AP_VOLUME=1`; expect PASS inside the budgets (add indexes in `schema.sql` and bump the version if not).
- [ ] **Step 2: Write `docs/ADVANCED_PLANNING.md`** (what a planner does, the import format with an example file and the API call, coverage rules and statuses, the capacity view, parameters, settings, permissions, limits: no planned orders or MRP yet) and update `docs/PENDING_ITEMS.md` (stage 1 done; stages 2 and 3 open).
- [ ] **Step 3: Regression:** run all `server/tests/advanced-planning-*.test.js`, `mes-*.test.js`, `procurement-*.test.js` (one process at a time) and the whole web suite; expect all pass.
- [ ] **Step 4: Rebuild the dev stack** (`cd deploy/compose && docker compose -p futureforge --profile ai build api web worker && docker compose -p futureforge --profile ai up -d`), enable the module for the Helix tenant, and in a browser as a temporary planner (temporary role with `iam.advanced-planning.*` and MES read) import a demand file, open the workbench, check coverage and capacity; clean up the QA data and the module flag.
- [ ] **Step 5: Open the PR** (`feat/advanced-planning-stage1`), wait for CI green (rerun an infrastructure-only failure such as a registry pull), merge.
