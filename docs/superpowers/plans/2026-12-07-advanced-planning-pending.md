# Advanced Planning: pending items Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native execution, chosen by the owner). Steps use checkbox syntax.

**Goal:** Close the open items listed for Advanced Planning on `docs/PENDING_ITEMS.md`: faster multi-level runs, the stage 1 to 3 review minors, bill of materials effectivity (dates) and variants, and the scheduler's finite placement as an on-demand check on a planned make order.

**Architecture:** Batch the per-item reads in `bom.js` and `coverage-data.js`; fix capacity details in `capacity.js` and `planned-orders.js`; carry line effectivity through the bill of materials into the engine (`mrp.js`); a new `schedule-check.js` builds the MES scheduling problem (`buildProblem`), adds the order's route operations as virtual operations and solves with the registered solver.

**Tech Stack:** Node ESM, PostgreSQL, `node:test`, React + Vitest. Same constraints as `2026-12-07-advanced-planning-stage3.md` (warnings not blocks; tenant scoping; explicit `git add` paths; local test DB rules).

## Review Focus
- Batched reads give exactly the results of the per-item reads (the stage 3 suites pass unchanged).
- A machine under two listed work centres is counted once; start dates spanning over 400 days still get capacity warnings.
- A BOM line whose effectivity window does not include the order's start date is not a component of that order; a variant line is never silently planned.
- The schedule check changes nothing in MES (no bookings written), respects department rules, and says why an order does not fit.

### Task 1: Faster reads and supply accuracy
**Files:** `server/services/advanced-planning/{bom.js,coverage-data.js,capacity.js,coverage.js}`; tests `advanced-planning-coverage.test.js` (extend), `advanced-planning-capacity.test.js` (extend), volume test.
- [ ] Tests (RED first): purchase-order lines for outside processing are not supply of the item; a requisition counted as supply is labelled `REQUISITION` in the line's supply list; two items sharing one make route: the route's work orders count only for the first item by number and the other carries a note; capacity view with many make items does not run per-item queries (assert query count stays flat via a counter or just correctness on 3 items).
- [ ] Implement: `loadBoms` in three batched queries; `openWorkOrders` once for all route codes; `capacity.js` shortfall routes in one query; shared-route rule; exclude `OUTSIDE_PROCESSING` source; requisition source label.
- [ ] Verify with the volume test: the four-level run falls clearly below its 6.3 s.

### Task 2: Capacity details and warnings
**Files:** `capacity.js`, `planned-orders.js`; tests `advanced-planning-capacity.test.js`, `advanced-planning-merge-split.test.js` (extend).
- [ ] Tests: a machine below a centre and its listed ancestor counts only at the deepest listed centre; capacity warnings work for orders more than 400 days apart; after an order changes, the capacity warnings of other open make orders starting within a week of it are recomputed.
- [ ] Implement accordingly (`capacityWarnings` in windows of at most 390 days; `refreshNeighbourWarnings`).

### Task 3: Small fixes
**Files:** `forecast.js`, `AdvancedPlanningOrdersPage.jsx`, `AdvancedPlanningWorkbenchPage.jsx` and tests.
- [ ] Forecast CSV import limit of 20,000 rows; a dry run checks the rights a real run needs; the planning-runs list on the orders page refreshes after each action; the workbench link to the orders page is a router link.

### Task 4: Bill of materials effectivity and variants
**Files:** `bom.js`, `mrp.js`; tests `advanced-planning-mrp-engine.test.js`, `advanced-planning-mrp.test.js`.
- [ ] Line effectivity (`effectivity_json` start/end dates) is read into each bill entry as `from`/`to`; the engine explodes a component only for orders whose start date is inside the window (levels are computed from every potential component); entries with different windows are not merged; phantom flattening intersects windows. Variant lines (`variant_code` not empty) are not planned: a warning `variant line <child> is not planned` on the parent order.

### Task 5: Finite placement check
**Files:** create `server/services/advanced-planning/schedule-check.js`; routes; web orders page; tests `advanced-planning-schedule-check.test.js`, page test.
**Interfaces:** `checkSchedule(db, tenant, ref) -> { order, fits: boolean, start, finish, due_date, late_by_days, operations: [{ code, start, end, resources }], notes: string[] }` for a MAKE planned order (409 for others/closed ones). It builds `buildProblem` (released work orders and bookings), adds the open make planned orders as virtual operations in due-date order (the checked one included), solves (`rule EDD, direction FORWARD, mode KEEP, material IGNORE`) and reads the checked order's placements. Route `POST /planned-orders/:ref/schedule-check` (gate runs read). Nothing is written to MES.
- [ ] Tests: an order that fits reports `fits` with finish before due; one whose centre is booked solid by released work orders reports the lateness; an order whose route has no machine reports a clear note; a buy order is 409; another department 404; MES tables unchanged (booking count equal before and after).
- [ ] Web: a "Check schedule" button per make order showing the result.

### Task 6: Docs, regression, review, PR
- [ ] Update `docs/ADVANCED_PLANNING.md` and `docs/PENDING_ITEMS.md`; AP suite and manifest test serially; whole web suite; one fresh reviewer on the branch; one fix pass; push, PR, merge when CI is green.
