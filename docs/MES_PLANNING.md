# MES detailed planning: automatic scheduling and material outlook

Design: `docs/superpowers/specs/2026-12-06-mes-detailed-planning-design.md`. Plan: `docs/superpowers/plans/2026-12-06-mes-detailed-planning.md`.

## What a planner does
1. **Schedule page, Auto schedule.** Pick a profile (or override its rule), optionally list work orders, press **Run**.
2. **Look.** The proposal appears as hatched bars on the chart and as a table: for every operation its start, end, resources and **why** (waited for machine CNC-1 until 10:30; waited for material on PO-000123, due 12 Jan). Above it: orders on time and late, total and longest lateness, operations moved, utilisation by resource, and the operations that **could not be placed**, each with its reason. Nothing has changed yet.
3. **Decide.** **Apply** schedules each work order through the normal scheduling path (bookings, audit, events exactly as when placed by hand). **Discard** keeps the record. Several runs can be kept and **compared** (late orders and lateness side by side).
4. **Adjust by hand** afterwards as before: drag a bar, or open it. An operation can be **locked** so a later run leaves it where it is.

A run is refused as **stale** when a booking changed after it was made ("run it again"). A work order that changed or was cancelled meanwhile is **skipped with the reason**; the others are applied.

## Profiles (set by the customer's planning administrator)
Under Auto schedule, "Profiles and settings". A profile has a rule (earliest due date, priority then due date, critical ratio, shortest or longest operation, first released), a direction (forward from today, backward from the due date, or backward and forward if too late), a mode (keep what is scheduled, or replan everything not started), how to treat material (ignore, place and warn, or wait for it), a horizon (1 to 365 days) and an optional scope. Four starter profiles are created once for each customer; they can be edited or deleted.

## What the scheduler respects
Routing order; the work centre's shift calendar (overnight shifts, breaks, closed dates, time zone); bookings and maintenance; resource status (only active resources); named resources, and typed needs (type and skill) met by the machine that finishes earliest, all needs of an operation sharing one interval. In-progress and completed operations, operations of work orders already started, and locked operations never move. Late orders, missing material and an unplaceable operation are **warnings and reports, never refusals**.
Operations with no work centre are placed round the clock with a note. Utilisation is the minutes a run books on a resource divided by the work centre's working minutes from now to the last placement.

## Material outlook (purchasing-aware readiness)
For each stock-controlled material an operation consumes: required, issued, on hand (lots not in quarantine), what is allocated to this order, and the supply on the way: open purchase order schedules (the confirmed date, else the due date plus the customer's buffer), outside-processing order lines, and (if the customer turns it on) approved requisitions not yet ordered, which have no date. It gives the date the material will be available and a state: **ready**, **expected** (date and order), **at risk** (late, unconfirmed, vendor not in good standing, requisition not ordered), **short** (nothing on order, or goods in inspection). Stock is allocated to work orders in need-date order inside one run and is never reserved. Without the Procurement module the outlook is stock only and says so. It appears on the Schedule page (To schedule), the Production board's Dispatch tab and in readiness (`material.outlook`). **Start on the shop floor still needs the material issued to the work order**; the readiness blockers are unchanged.

Settings (Planning settings): days added to a purchase order with no confirmed date (default 3) and whether approved requisitions count as supply (default no).

## API (`/api/v1/mes-core/planning`, resource `iam.mes-core.planning`)
`GET/POST /profiles`, `PUT/DELETE /profiles/:id`, `GET/PUT /settings`, `POST /runs`, `GET /runs`, `GET /runs/compare?ids=`, `GET /runs/:id`, `POST /runs/:id/apply` (execute), `POST /runs/:id/discard`, `GET /operations/:id/material`, `PATCH /operations/:id/lock`. Read lets a user look; creating runs needs create; applying needs execute. Department rules apply: a run contains only the work orders the caller may read.

## Solver interface
`server/services/mes-core/planner/`: `problem.js` builds the problem (operations with needs and eligible resources, calendars, bookings, material dates); `solvers/list.js` is the rule-based solver; `index.js` has `registerSolver(name, fn)` and `solve(problem, profile)`; the profile's `solver` picks one. A future optimiser (a constraint solver run beside the platform) registers the same way and returns the same proposal shape (`placements`, `unplaced`, `workOrders`, `kpis`, `kept`), so screens and data do not change.

## Limits
No optimiser (the list solver is fast and explainable, not optimal); no sequence-dependent setup (setup minutes per operation as planned); only released work orders are moved (the existing scheduling rule); a run is a proposal, so unplaced operations that were scheduled before a REPLAN keep their old schedule until someone acts; material is checked per operation, not across a whole routing.

## Tests and budgets
`mes-planner-foundation`, `-material`, `-problem`, `-solver` (pure), `-runs`, `-api`, and web tests under `web/src/pages/schedule`. Opt-in volume test `PLAN_VOLUME=1`: a run over 500 operations and 50 machines in under 5 s, the outlook for 200 operations under 2 s.
