# MES detailed planning: automatic scheduling and purchasing-aware material readiness

Status: draft for approval (2026-12-06). First of two designs; the second (the Advanced Planning module: planner workbench, customer demand and planned orders, forecast and multi-level MRP) comes after this is built, because it needs this engine and this material view.

## Intent
A production planner today places every operation by hand on the Schedule page, and the readiness check only looks at material already issued to the work order. Planners need the platform to propose a schedule from due dates and priorities, within real machine availability (shift calendars, bookings, maintenance), and to see whether the material will be there, including what purchasing has on the way. They then review, adjust and commit. The same engine becomes the scheduling core of the Advanced Planning module.

## Goals
1. **Automatic scheduling.** Given work orders (all released ones, or a chosen set), produce a proposed schedule that respects: operation order in the routing, work-centre and resource eligibility (named, by type, by skill), shift calendars, existing bookings and maintenance, and (optionally) material availability dates. Forward from a start date, backward from the due date, or both.
2. **Propose, review, commit.** A run changes nothing until the planner applies it. A run is also a what-if: several can exist side by side and be compared on their KPIs.
3. **Explainable.** Every placed operation says why it starts when it does (waited for machine M2 until 10:30; waited for material on PO-000123, due 12 Jan). Every operation that could not be placed says why.
4. **Customer-configurable.** Scheduling profiles (rule, direction, horizon, what to keep, how to treat material) are created and edited by the customer's planning administrator, not fixed in code.
5. **Material outlook that includes purchasing.** For each consumed material line: required, issued, on hand, and incoming supply (purchase order schedules with confirmed or due dates, outside-processing returns, approved requisitions not yet ordered), the date the material will be available, any shortfall, and risk flags (late, unconfirmed, nothing on order). Shown on readiness, the Schedule page and the dispatch list, and used by the scheduler.
6. **Solver-ready.** The engine is a problem builder plus a solver behind a plain interface, so an optimising solver can be added later for bottleneck machines without touching screens or data.

## Non-goals (this design)
- An optimising solver (OR-Tools or similar). The interface is ready; the first solver is rule-based.
- Sequence-dependent setup (changeover matrices). Setup minutes per operation are used as they are; an optional `family` field on items is reserved for later.
- Labour optimisation beyond eligibility and skills; automatic rescheduling when a machine breaks (the planner reruns the engine).
- Customer demand, forecast, planned orders and MRP (second design).

## Anti-goals
- Silent change: a schedule that moves without a planner applying it.
- Blocking business limits: lateness, missing material and late purchase orders are warnings the planner sees and decides on. Only integrity rules refuse (an operation cannot overlap a booking, start before its predecessor, or be placed on a resource that is out of service).
- A schedule the shift calendar or bookings would not allow.

## Constraints
- Reuse the existing scheduling rules and tables (`mes_work_order_operations.planned_start/end`, `mes_resource_bookings`, shift calendars, `scheduleOperation`): applying a proposal goes through the same all-or-nothing booking path, so nothing a person could not do by hand is possible here.
- MES must work without Procurement: the outlook reads purchasing data only when the module is on for the customer, and says "purchasing not available" otherwise.
- Access rules apply: a planner sees and schedules only work orders and resources they may. New permission resource `iam.mes-core.planning` (read, create profiles and runs, execute apply).
- Times are UTC text as elsewhere; calendars in each node's zone.
- English only; verified on the dev stack; customer-configurable wording and settings.

## Approaches considered
1. **Rule-based finite-capacity scheduler in the platform.** Fast, deterministic, explainable, reuses calendar and booking code; not optimal.
2. **Constraint solver (OR-Tools).** Better schedules on tangled shops; adds a runtime to deploy (hard for on-premise and air-gapped installs) and is harder to explain; calendars must be discretised.
3. **Hybrid.** Build 1 now behind a solver interface; add 2 later for bottleneck machines. **Chosen by the owner (2026-12-06)**, in line with the layered pattern in the research (MRP or planning sets demand and material timing; a finite engine sequences; simple rules are the fast fallback).

## Design

### Engine
`server/services/mes-core/planner/`: `problem.js` builds the problem from the database; `solvers/list.js` is the first solver; `index.js` has `registerSolver(name, fn)`, `solve(problem, profile)`.

**Problem** (plain JSON, also what a future solver receives): the operations to place (work order, operation, sequence, planned minutes, work centre, resource needs, earliest start, due date, priority, frozen flag, material-ready date), the resources with their working windows (calendar expanded over the horizon) and fixed bookings, and the profile.

**List solver.** Orders operations by the profile's rule, then places each at the earliest feasible time on the best eligible resource:
- Rules: earliest due date, priority then due date, critical ratio, shortest or longest processing time, first come first served (release date). The planner chooses per run; a profile stores the default.
- Direction: forward (earliest start), backward (latest start that still meets the due date, then pulled forward if that is in the past), or backward-then-forward.
- Resource choice: for each need the eligible resource that finishes the operation earliest; named needs use that resource. All needs of an operation must fit the same interval (as today).
- Calendar: working minutes are consumed through the work centre's shift calendar (a job started Friday afternoon continues Monday), exactly as `addWorkingMinutes` does now.
- Frozen operations: in progress, completed, or marked locked; they and their bookings are fixed. Mode `KEEP` also fixes already-scheduled operations and fills around them; mode `REPLAN` moves them.
- Material: profile option `material`: `IGNORE`, `WARN` (place, flag), or `WAIT` (start no earlier than the material-ready date).
- Overlap: `allow_overlap` as today; otherwise an operation starts after its predecessor ends.
- Output **proposal**: for each operation start, end, resources, and a short reason; unplaced operations with reason (no eligible resource, no capacity inside the horizon, routing has no work centre, no calendar); work-order level promised end against due date; run KPIs (orders on time and late, total and maximum lateness, resource utilisation by resource, number of operations moved).

### Runs, profiles, applying
- `mes_schedule_profiles` (per customer): name, rule, direction, horizon days, mode, material policy, scope filters (plant, priority, status), options JSON. A starter set is created per customer (editable, deletable).
- `mes_schedule_runs`: profile snapshot, scope, proposal JSON, KPIs, status `PROPOSED`, `APPLIED`, `DISCARDED`, `STALE`, who and when, a fingerprint of the bookings and operations it was based on.
- Apply: re-checks the fingerprint (if bookings or operations changed, the run becomes `STALE` and the planner reruns it), then schedules each work order in one transaction through `scheduleOperation` (events and audit as for a manual schedule), and records what moved. A work order that cannot be applied (for example it was cancelled meanwhile) is skipped with the reason; the rest are applied.
- API under `/api/v1/mes-core/planning`: `GET/POST/PUT/DELETE /profiles`, `POST /runs` (profile or inline options, scope), `GET /runs`, `GET /runs/:id`, `POST /runs/:id/apply`, `POST /runs/:id/discard`, `GET /runs/compare?ids=`. Events `MesScheduleRunApplied`.
- UI: an "Auto schedule" panel on the Schedule page: pick a profile and scope, Run; the proposal appears over the Gantt in a distinct colour with the KPI strip and the issues list (unplaced, late, material); Apply or Discard; a Runs tab to compare what-ifs. A planning administrator edits profiles under Schedule settings.

### Material outlook (purchasing-aware readiness)
`materialOutlook(db, tenant, workOrder, op, { asOf })` per consumed line:
- **Required** = BOM quantity x work order quantity; **issued** to the work order; **on hand** (stock-controlled lots not on hold or in quarantine).
- **Allocation:** on-hand stock is allocated to work orders in the order of their material need date inside one run (and to the single work order in a single-operation view), so two orders are not both promised the same stock. Allocation is calculated, never stored as a reservation.
- **Incoming supply** for the item: purchase order schedules not yet received (date = confirmed date, else due date, else none; sent or acknowledged orders only), outside-processing returns for the item, requisitions approved but not yet ordered (no date; shown as "requested").
- **Available by** = the date by which issued + allocated on hand + incoming (dated) covers the requirement, or none.
- **Risk flags:** order late against its own date, unconfirmed by the vendor, vendor on hold, a requisition not yet approved, nothing on order or requested, goods received but still in inspection.
- Result states per line: ready (covered now), expected (date and the supply that provides it), at risk, short (no supply). Readiness for **scheduling** means "will be ready by the operation's start"; **Start enforcement on the shop floor is unchanged** (material must still be issued to the work order).
- Shown on the readiness panel, as a badge on each operation of the Schedule page and the dispatch list, and used by the scheduler's `material` option. Purchasing tables are read only when the Procurement module is on; otherwise the outlook says so and uses stock only.
- Customer settings: how to treat a purchase order with no confirmed date (use due date plus N buffer days), and whether approved requisitions count as supply (default no).

### Performance and tests
- Targets (dev stack, laptop-class): 500 operations over 50 resources proposed in under 5 seconds; the outlook for 200 operations under 2 seconds.
- Tests: solver unit tests on synthetic problems (determinism, each rule and direction, calendar crossing midnight and weekends, bookings and maintenance, frozen and locked operations, KEEP and REPLAN, material WAIT, unplaceable cases); apply and stale detection; outlook with purchase order dates, late and unconfirmed orders, outside processing, quarantine, procurement off; permissions and department rules; API and web tests; a volume test (opt-in) for the targets.

## Left to the builder (marked as calls, easy to change)
- Exact set and wording of the starter profiles; the critical-ratio formula's tie-breaks; how the proposed overlay is drawn.
- Whether `family` is added to items now as an unused field (default: no, add when changeover is designed).
- Event and audit names beyond those above.

## Calls made by me (please check)
1. Propose, review, commit; runs are what-ifs and stay until discarded.
2. Warnings, not blocks, for lateness and material; only calendar, booking, routing and out-of-service rules refuse.
3. First solver is rule-based; no optimiser, no changeover matrix in this design.
4. Allocation of on-hand stock is calculated per run, not a stored reservation.
5. Approved requisitions do not count as supply by default; purchase orders without a confirmed date use the due date plus a customer-set buffer.
6. New permission resource `iam.mes-core.planning`; planners need it plus access to the work orders and resources.
7. The Advanced Planning module is a separate module that uses this engine (second design).
