# Advanced Planning Stage 2 (planned orders) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (the owner chose native execution) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A planning run turns the shortfalls of the coverage view into proposed planned orders (make or buy) that a planner reviews, firms and releases into real MES work orders and Procurement requisitions; plus a batch of stage-1 clean-ups.

**Architecture:** A pure planning engine (`planning.js`) takes the coverage result, the item parameters and the existing firm planned orders and returns planned orders with pegging. A service (`planned-orders.js`) stores a run (`ap_runs` kind `MRP`) and its orders (`ap_planned_orders`), supports review (edit, firm, cancel) and release through `createWorkOrder` (MES) and `createRequisition` (Procurement, new source kind `PLANNING`). Firm planned orders count as supply in coverage. Web: a Planned orders page and a "Plan" action on the workbench.

**Tech Stack:** Node ESM, PostgreSQL (`schema.sql`, idempotent), `node:test`, React + Vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-advanced-planning-design.md` (section "Stage 2: planned orders"). Stage 1 is in `docs/ADVANCED_PLANNING.md`.

## Global Constraints
- Warnings, not blocks: late starts, no machine capacity and missing parameters are recorded as warnings on the planned order; only integrity rules refuse (unknown item, quantity zero, releasing twice, releasing a cancelled order, a make order with no released route).
- A person always releases; nothing outside the module changes before release; every release is audited and traceable (`released_ref`, pegging).
- Tenant scoping on every query; department rules via the existing `guardCreate/guardRecord/listFilter` pattern for `ap_planned_orders` (object type `ap_planned_order`, resource `iam.advanced-planning.runs`); release needs `iam.advanced-planning.release` `execute`.
- Schema changes are idempotent in `server/schema.sql`; `SCHEMA_VERSION` goes to `postgres_064`.
- Server tests run locally with `PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres PGPASSWORD=postgres PGDATABASE=postgres FILE_STORAGE_PROVIDER=memory node --test --test-concurrency=1 <files>`; web tests with `npx vitest run <name>` from the repo root.
- English only; no staging/production exist; stage commits with explicit paths (never `git add -A`; `.playwright-mcp/` is untracked).

## Review Focus
- A shortfall with no parameters (no lead time, no route/vendor): still proposes an order with a warning, never an exception.
- Lot rounding creates a surplus: the surplus must net against the next requirement of the same item, not be ordered twice.
- Re-running the plan replaces PROPOSED orders only; FIRM and RELEASED ones are kept and FIRM counts as supply (no double ordering).
- Releasing twice (two clicks, two users): exactly one work order or requisition exists.
- A MAKE order whose route is not released, or a BUY order when Procurement is not licensed: refused with a clear 409/422, order stays unreleased.
- Department rules: another department's planner neither sees nor releases the order.

---

### Task 1: Stage-1 clean-ups
**Files:** Modify `server/services/advanced-planning/{demand.js,runs.js,params.js,capacity.js,import.js}`, `server/services/advanced-planning/router-advanced-planning.js`, `web/src/pages/AdvancedPlanning{Demand,Settings}Page.jsx`; tests in the existing `advanced-planning-*.test.js` and page tests.
**Interfaces:** none new.
- [ ] **Step 1: failing tests**, one per item, in the matching existing test files:
  - demand/import: due date `2027-02-31` is refused 422 naming `due_date` (create, update, import row, run scope `from`/`to`).
  - runs: `ids=1,2,` ignores the empty entry (compare of 1 and 2 works); a single id is 422.
  - capacity API: `node_id=abc` is 422 `node_id must be a number`.
  - params: `missing=true` returns the true `total` (not the page length); a vendor code stored in lower case is found.
  - import: re-sending an unchanged line whose customer/notes/priority were edited on screen (file has no such columns) reports `unchanged`; a quantity with more than 4 decimals is compared after rounding to 4 decimals.
  - settings page: the Supply select offers Stock; clearing preferred vendor and make route sends `""`; the demand page has Previous/Next paging when `total` exceeds the page size and its status filter offers Planned and Done and Cancelled.
- [ ] **Step 2:** run them; expect the failures named above.
- [ ] **Step 3: implement.** A shared `validDate(text)` in `validation` use (round-trip `new Date(text+"T00:00:00Z").toISOString().slice(0,10) === text`). Capacity route validates `node_id` with `Number.isInteger`. `listParams` counts with a separate `COUNT(*)`. Import compares only the columns present in the file and rounds quantity to 4 decimals. Params vendor lookup case-insensitive (`upper(code) = upper(?)`). Pages: add the Stock option; send `""` for cleared text fields (server already treats `""` as clear for vendor/route — add that to `saveParams` if absent, with a test); paging controls and extra status options.
- [ ] **Step 4:** run `advanced-planning-*.test.js` and `npx vitest run AdvancedPlanning`; expect all pass.
- [ ] **Step 5: commit** `fix(advanced-planning): stage 1 clean-ups`.

### Task 2: Schema and the PLANNING source kind
**Files:** Modify `server/schema.sql`, `server/db.js` (`SCHEMA_VERSION = "postgres_064"`), `server/services/procurement/requisitions.js` (lines 36 and 143: add `"PLANNING"` to `CREATABLE_SOURCES` and the list filter's allowed values), `server/services/access-control/registry.js` (object type `ap_planned_order`, resource `iam.advanced-planning.runs`); Create `server/services/advanced-planning/constants.js` additions (`PLANNED_STATUSES`, event types `ApPlannedOrderChanged`, `ApPlannedOrderReleased`); Test `server/tests/advanced-planning-planned-schema.test.js`.
**Interfaces — Produces:** table `ap_planned_orders(id, tenant_id, organization_id, run_id → ap_runs ON DELETE CASCADE, number TEXT, kind MAKE|BUY, item_id → pdm_items, quantity numeric(18,4) > 0, uom TEXT DEFAULT 'EA', start_date TEXT, due_date TEXT, priority bigint 1..5 DEFAULT 3, status PROPOSED|FIRM|RELEASED|CANCELLED DEFAULT PROPOSED, pegging_json TEXT DEFAULT '[]', warnings_json TEXT DEFAULT '[]', plan_code TEXT, vendor_id → mes_vendors NULL, notes TEXT, released_ref TEXT DEFAULT '', released_at TEXT, released_by → users, created_at, updated_at, UNIQUE(tenant_id, number))`, index `(tenant_id, status, item_id)` and `(tenant_id, run_id)`. `proc_requisitions.source_kind` check gains `PLANNING` (`DROP CONSTRAINT IF EXISTS proc_requisitions_source_kind_check; ADD CONSTRAINT ... CHECK (source_kind IN ('MANUAL','SHORTAGE','REORDER','SERVICE','CHANGE','PLANNING'))`). Number prefix `PL`, via `ap_counters` kind `planned`.
- [ ] **Step 1: test:** the table and columns exist; a requisition can be created with `source_kind: "PLANNING"` and is listed by `?source_kind=PLANNING`; an unknown kind is still refused.
- [ ] **Step 2:** run, expect failures. **Step 3:** implement. **Step 4:** run plus `procurement-requisitions*.test.js` (existing) expect pass. **Step 5:** commit `feat(advanced-planning): planned orders table and PLANNING requisitions`.

### Task 3: The planning engine (pure)
**Files:** Create `server/services/advanced-planning/planning.js`; Test `server/tests/advanced-planning-planning-engine.test.js`.
**Interfaces — Produces:** `plan(problem) -> { orders: PlannedOrder[], kpis: { orders, make, buy, late_starts, warnings } }` where `problem = { today: "YYYY-MM-DD", bucket: "day"|"week", lines: [{ demandId, number, item, shortfall, due_date, priority }], params: { [item]: { supply: "MAKE"|"BUY"|"STOCK", lead_time_days, min_lot, lot_multiple, safety_stock, yield_percent, make_plan_code, vendor, on_hand, firm: [{ quantity, due_date }] } } }` and `PlannedOrder = { item, kind: "MAKE"|"BUY", quantity, start_date, due_date, priority, pegging: [{ demandId, number, quantity }], warnings: string[] }`. Consumes the stage-1 coverage lines (only `SHORT` lines with `shortfall > 0` become `lines`; AT_RISK lines are not re-ordered).
- [ ] **Step 1: tests** (name each; assertions use exact numbers):
  - one short line, no parameters → one `BUY` order for the shortfall, due the line's due date, start = due (lead 0), warning `no planning parameters`.
  - lead time 5 days: start = due − 5; start before `today` gives warning `starts in the past` and `kpis.late_starts = 1`.
  - min lot 100, multiple 25, shortfall 30 → quantity 100; shortfall 130 with min lot 100 multiple 25 → 150; surplus (100 − 30) nets against the next line of the same item (second shortfall 50 due later within the same run produces no extra order, pegging lists both demands).
  - yield 80%: need 40 → quantity 50.
  - safety stock 20 with on-hand 5 → the first order includes 15 extra (once per item, not per line).
  - supply `STOCK` → no order, warning on the kpis `item is stock-only: not planned`; supply `MAKE` without `make_plan_code` → order with warning `no make route`; `BUY` with no vendor → warning `no preferred vendor`.
  - two items are independent; lines of one item in the same bucket merge into one order with both in `pegging`; lines in different buckets make two orders (bucket = settings bucket).
  - firm planned orders in `params[item].firm` reduce the requirement before ordering (quantity and date ≤ line due date).
  - empty input → `{ orders: [], kpis: all zero }`; non-finite or negative shortfall ignored.
- [ ] **Step 2:** run, expect FAIL (module missing). **Step 3:** implement `plan(problem)` (sort lines by due date; per item carry a surplus; bucket key = start-of-bucket of the due date; `needed = (sum shortfalls + safetyGap − surplus) / (yield/100)`; round up to min lot then multiple; priority = the lowest number among pegged lines; dates as UTC `YYYY-MM-DD` minus `lead_time_days`). **Step 4:** run, expect pass. **Step 5:** commit `feat(advanced-planning): planning engine`.

### Task 4: Planning run and planned orders service
**Files:** Create `server/services/advanced-planning/planned-orders.js`; Modify `server/services/advanced-planning/coverage-data.js` (firm planned orders as supply), `server/services/advanced-planning/events.js` if needed; Test `server/tests/advanced-planning-planned-orders.test.js`.
**Interfaces — Produces** (all `(db, tenantId, ..., actor, ip)` like the other services):
`createPlanRun(db, tenant, { name, scope }, actor, ip) -> { run, orders }` (runs coverage, builds the problem, calls `plan`, cancels the tenant's PROPOSED planned orders of earlier runs with note `superseded by <run name>`, inserts the new ones PROPOSED with numbers `PL-000001`, stores an `ap_runs` row kind `MRP` status `PROPOSED` with kpis, audits `advanced_planning.plan.run`);
`listPlannedOrders(db, tenant, { status, kind, item, run, q, page, pageSize }) -> { items, total, page, page_size }`; `getPlannedOrder(db, tenant, ref)`; `updatePlannedOrder(db, tenant, ref, { quantity, start_date, due_date, priority, notes, status: "FIRM"|"PROPOSED" }, actor, ip)` (only PROPOSED/FIRM editable; 409 otherwise; 422 naming the field); `cancelPlannedOrder(db, tenant, ref, actor, ip)`.
Firm orders count as supply in `buildCoverageProblem`: MAKE firm → an extra `workOrders` entry (`ref` = planned number, `date` = due_date, no risks), BUY firm → a `purchase` entry (`uid: "PL<id>"`, `ref` = planned number); RELEASED/CANCELLED/PROPOSED are not counted (released ones are real records).
- [ ] **Step 1: tests:** run over a fixture (two short items) creates the expected orders with pegging to the demand numbers; a second run cancels the first run's PROPOSED orders but keeps a FIRM one; a FIRM order makes its demand line covered in `runCoverage` (and the same demand no longer produces an order in the next run); update validates (quantity 0, bad dates, due before start → 422 naming the field; RELEASED/CANCELLED → 409); cancel; department rules hide another department's orders (404 / empty list); audit rows written; a run with no shortfalls creates a run with zero orders.
- [ ] **Step 2:** run, expect FAIL. **Step 3:** implement; build `problem.params` from `ap_item_params` (batch queries, as in `coverage-data.js`), `on_hand` from the stock map already computed there (export a helper from `coverage-data.js` rather than re-querying per item). **Step 4:** run plus `advanced-planning-coverage.test.js`, expect pass. **Step 5:** commit `feat(advanced-planning): planning runs and planned orders`.

### Task 5: Release to MES and Procurement
**Files:** Modify `server/services/advanced-planning/planned-orders.js`; Test `server/tests/advanced-planning-release.test.js`.
**Interfaces:** Consumes `createWorkOrder(db, tenant, { plan: code, quantity, due_date, priority, reference, name? }, actor, ip)` from `mes-core/work-orders.js` and `createRequisition(db, tenant, { title, source_kind: "PLANNING", source_ref, need_by, lines: [{ item, quantity, suggested_vendor }] }, actor, ip)` from `procurement/requisitions.js`. Produces `releasePlannedOrder(db, tenant, ref, actor, ip) -> { order, created: { kind: "WORK_ORDER"|"REQUISITION", number } }`.
- Claim first: `UPDATE ap_planned_orders SET status = 'RELEASED' WHERE id = ? AND status IN ('PROPOSED','FIRM')` and refuse (409 `already released`) when no row changed; on any failure of the create call restore the previous status and rethrow. On success set `released_ref`, `released_at`, `released_by`; audit `advanced_planning.plan.release` with the created number; publish `ApPlannedOrderReleased`.
- MAKE: plan = the item's `make_plan_code` (422 `no make route` if empty; the work order service refuses a non-released plan with its own message — pass it through); reference = pegged demand numbers joined by `, ` (max 200 chars). BUY: needs Procurement licensed (`moduleLicenseDecision`; 409 `Procurement is not licensed` otherwise); title `Planned order PL-…`; `need_by` = due date; suggested vendor from the order's vendor.
- [ ] **Step 1: tests:** MAKE release creates a work order with the reference and returns its number, the order shows RELEASED with `released_ref`; BUY release creates a requisition with `source_kind` PLANNING and `source_ref` the planned number; releasing twice → 409 and exactly one work order; releasing in parallel (`Promise.all` of two) → one success, one 409, one work order; a MAKE order with an unreleased route → error passed through and the order is back to PROPOSED/FIRM; BUY without Procurement → 409 and unchanged; CANCELLED → 409; another department → 404.
- [ ] **Step 2:** run, expect FAIL. **Step 3:** implement. **Step 4:** run. **Step 5:** commit `feat(advanced-planning): release planned orders`.

### Task 5b: Merge, split and capacity warnings
**Files:** Modify `server/services/advanced-planning/planned-orders.js`, `server/services/advanced-planning/router-advanced-planning.js`, `server/services/advanced-planning/capacity.js` (export a helper); Test `server/tests/advanced-planning-merge-split.test.js` (+ API cases).
**Interfaces — Produces:** `mergePlannedOrders(db, tenant, refs: string[], actor, ip) -> order` (2+ orders of the same item and kind, all PROPOSED or FIRM; the survivor is the first ref's row: quantity summed, start/due the earliest, priority the lowest number, pegging concatenated by demand, notes joined; the others become CANCELLED with note `merged into <ref>`; status of the survivor PROPOSED); `splitPlannedOrder(db, tenant, ref, { quantity }, actor, ip) -> { original, created }` (0 < quantity < order quantity; the new order gets `quantity`, the original keeps the rest; pegging is divided in proportion and rounded to 4 decimals with the remainder on the original; the new order records `split from <ref>` in notes and both get the same run, dates, status PROPOSED); `capacityWarnings(db, tenant, orders) -> Map<orderId, string[]>` used by `createPlanRun` and by `updatePlannedOrder` when dates or quantity change: for a MAKE order, the minutes of the item's released route (setup + run per unit × quantity, by operation work centre) are added to that centre's load in the bucket of the order's start date from `capacityView`; where load exceeds available minutes the warning `<centre> would be overloaded in the week of <date> (<load> of <available> minutes)` is added (warning only; stored in `warnings_json`, recomputed on update). Routes: `POST /planned-orders/merge` {refs}, `POST /planned-orders/:ref/split` {quantity} [runs update].
- [ ] **Step 1: tests:** merge of three orders gives the summed quantity, earliest dates, combined pegging, cancelled siblings; merging different items or kinds, one order, or a RELEASED/CANCELLED order is refused (422/409 naming why); split 100 into 30 + 70 divides pegging (60 → 18 + 42) and totals are preserved; split quantity 0, equal to or above the total is 422; both operations respect department rules; the capacity warning appears for a make order that overloads a centre (fixture like the capacity test: one machine, 8-hour shift, order of 600 minutes in a week that is already loaded) and is absent when there is room; a buy order never has one; editing the quantity down removes the warning.
- [ ] **Step 2–5:** run (fail), implement, run, commit `feat(advanced-planning): merge, split and capacity warnings`.

### Task 6: API
**Files:** Modify `server/services/advanced-planning/router-advanced-planning.js`; Test `server/tests/advanced-planning-api.test.js` (extend).
**Interfaces — Produces routes** (gates in brackets): `POST /plan-runs` {name, scope} [runs create]; `GET /planned-orders` [runs read]; `GET /planned-orders/:ref` [runs read]; `PATCH /planned-orders/:ref` [runs update]; `POST /planned-orders/:ref/cancel` [runs update]; `POST /planned-orders/:ref/release` [release execute].
- [ ] **Step 1: tests over HTTP:** the full flow (demand → plan run → list → firm → release) returns the documented shapes; a user with `runs` but not `release` gets 403 on release and can plan; read-only user can list but not change; unauthenticated 401; module not licensed 404/403 as for the other routes.
- [ ] **Step 2–5:** run, implement, run, commit `feat(advanced-planning): planned order API`.

### Task 7: Web
**Files:** Modify `web/src/api.js` (`advancedPlanning.planRun(body)`, `plannedOrders(qs)`, `updatePlanned(ref, body)`, `cancelPlanned(ref)`, `releasePlanned(ref)`, `mergePlanned(refs)`, `splitPlanned(ref, quantity)`), `web/src/App.jsx` (lazy route `/planning/orders`, nav item "Planned orders" `feature: "advanced_planning"`), `web/src/pages/AdvancedPlanningWorkbenchPage.jsx` (a "Plan shortages" button calling `planRun({ name, scope })`, with a link to the orders); Create `web/src/pages/AdvancedPlanningOrdersPage.jsx`; Test `web/src/pages/AdvancedPlanningOrdersPage.test.jsx` (+ a case in the workbench test).
- [ ] **Step 1: tests:** list shows number, kind, item, quantity, start, due, status and warnings; the "Why" opens the pegging (demand numbers with quantities); editing quantity/dates saves and shows the server's message when refused; Firm and Cancel call the API; Release calls `releasePlanned` and shows `Released as <number>`; a RELEASED order shows its number and has no actions; selecting two proposed orders and pressing Merge calls the merge API; Split asks for a quantity and calls the split API; capacity warnings show with the order's other warnings; filters (status, kind, item) go to the server; the workbench "Plan shortages" button calls `planRun` and shows `Planned: N orders`.
- [ ] **Step 2–5:** run (fail), implement, run, then the whole web suite, commit `feat(web): planned orders`.

### Task 8: Volume, docs, regression, review, PR
- [ ] Extend `server/tests/advanced-planning-volume.test.js` (opt-in `AP_VOLUME=1`): a planning run over 2,000 short lines completes in under 5 s (`AP_VOLUME_PLAN_MS`).
- [ ] Update `docs/ADVANCED_PLANNING.md` (Planned orders, review, merge and split, capacity warnings, release, API) and `docs/PENDING_ITEMS.md` (stage 2 built; open: the scheduler's finite placement as an optional check, stage 3).
- [ ] Regression: `advanced-planning-*`, `mes-*`, `procurement-*`, `ai-sync-*` serially, and the whole web suite; all green.
- [ ] Browser check on the dev stack with a temporary planner user (generated password, role with `iam.advanced-planning.*`, module licence row), then remove the user, role, data and licence row.
- [ ] One fresh opus reviewer on the whole branch (`git diff origin/main...HEAD`, this plan and the ledger's rulings); one fix pass with failing tests first; minors to the ledger.
- [ ] Push, open PR, wait for CI (rerun infrastructure-only failures), merge.
