# Advanced Planning module

Status: draft for approval (2026-12-06). Follows the approved MES detailed planning (`2026-12-06-mes-detailed-planning-design.md`, built and merged), whose scheduler and material outlook this module uses. The owner chose: stages A, B and C; approach A (a standalone module); demand entered on screen and imported from a file or an API; planned orders proposed for the planner to review and release; forecast and multi-level MRP in later stages.

## Intent
A planning team has to answer, before anything reaches the shop floor: what do customers want and by when, what do we already have (stock, work in progress, purchase orders on the way), what is short, what do we make and what do we buy, do the machines have the capacity, and what must be released now. Today a customer order is only free text on a work order, nothing nets demand against supply, and no one can see a plant-wide picture. This module gives the planning team that picture and turns it into reviewed, released orders, using the platform's own stock, work orders, purchasing and machine data.

## Goals
1. **Demand** as a first-class record: entered on screen, imported from a CSV file, or sent by an API from the customer's ERP. Imports are idempotent (the same external order line sent twice is one line, updated).
2. **Planning workbench (stage 1).** For every demand line, one honest answer: covered by stock, by work in progress, by purchase orders (with their dates and risks), or short, and by how much and from when. A capacity view shows each work centre's load against its machines' availability over the horizon. The planner works on one screen: demand, coverage, orders, purchasing status, machine availability.
3. **Planned orders (stage 2).** Planning parameters per item (make or buy, lead time, lot size, safety stock); a planning run nets demand against supply and proposes planned work orders (to make) and planned requisitions (to buy); the planner reviews, edits, firms and releases them. Release creates a real work order in MES or a real requisition in Procurement through those modules' own services.
4. **Forecast and multi-level MRP (stage 3).** Forecast lines alongside demand (consumed as real demand arrives); a run that explodes the bill of materials level by level, offsets by lead times, applies lot sizing and safety stock, and records **pegging** (which demand a planned order serves).
5. **What-if.** A planning run is a proposal and a what-if, like a scheduling run: several can exist and be compared; nothing changes elsewhere until the planner releases orders.
6. **Customer-configurable.** Horizon and time buckets, lot-sizing rules, which supply counts (for example, planned and firm orders; approved requisitions), and planning parameters are the customer's planning administrator's settings, not code.

## Non-goals
- Replacing the ERP's financial or sales processes (no pricing, invoicing or customer master beyond a name and reference).
- Optimising solvers, sequence-dependent setup, multi-plant balancing and supplier collaboration (later, not here).
- Auto-release: a person always releases.

## Anti-goals
- Hidden changes: nothing outside this module changes until a planner releases an order, and every release is traceable to the run and the demand.
- Blocking business limits: shortages, lateness and capacity overloads are shown and warned, never refused. Only integrity rules refuse (an unknown item, a quantity of zero, releasing a cancelled order).
- A second copy of the truth: stock, work orders, purchase orders and machine bookings are read from their modules, never duplicated.

## Constraints
- A **new module** `advanced_planning` (licensed, resource prefix `iam.advanced-planning`, depends on `mes_core` and `pdm`; reads `procurement` only when it is on). Tables prefixed `ap_`.
- Releasing goes through `createWorkOrder` (MES) and `createRequisition` (Procurement) so their rules, numbering, approvals and audit apply; planning never writes their tables directly.
- Department rules and permissions apply; times are UTC text as elsewhere; English only; verified on the dev stack; the planning engine is pure code behind a plain interface (like the scheduler's solver).
- The platform has no link from a process plan or work order to the item it produces. This module records it: an item's planning parameters name its **make route** (a process plan code); work orders of that plan are the supply of that item. Finished quantities come from produced lots and stock.

## Approaches considered
A standalone module with its own records and runs (**chosen**); a live workbench with no stored planned orders (fits only stage 1, cannot grow into MRP); inside MES core (ties planning to the MES licence and mixes shop-floor and planning concerns).

## Design

### Data (all tenant-scoped, owned by an organization like other planning records)
- `ap_demand`: number (DM-000001, customer-formatted like procurement numbers), source `MANUAL|IMPORT|API|FORECAST`, `external_ref` and `line_ref` (unique together per tenant when given: the import key), customer name, item, quantity, uom, due date, priority 1 to 5, status `OPEN|PLANNED|DONE|CANCELLED`, notes.
- `ap_item_params`: item, `supply` (`MAKE|BUY|STOCK`), make route (plan code), preferred vendor, lead time days, minimum lot, lot multiple, safety stock, yield percent.
- `ap_runs`: kind (`COVERAGE` for stage 1, `MRP` for stage 3), scope, settings snapshot, status `PROPOSED|RELEASED|DISCARDED|STALE`, results JSON, KPIs, who and when.
- `ap_planned_orders` (stage 2): run, kind `MAKE|BUY`, item, quantity, start, due, status `PROPOSED|FIRM|RELEASED|CANCELLED`, pegging (demand ids and quantities), released reference (work order or requisition number).
- `ap_forecast` (stage 3): item, period, quantity, version; consumption rules in settings.
- `ap_settings`: horizon days, time bucket (day or week), forecast time fence, supply counted (firm planned orders, approved requisitions), default lead times.

### Stage 1: workbench
- **Demand**: screens to enter, edit, cancel, filter and import (CSV with a mapping and a dry run that reports each row's result before anything is saved; API `POST /demand/import` with the same rules). Rows that cannot be accepted are reported with the reason; accepted rows are saved.
- **Coverage engine** `coverage(problem)` (pure): per demand line in due-date order, allocate supply in a fixed order: finished stock on hand (not in quarantine), work in progress and released work orders of the item's make route (quantity, planned end), purchase orders for the item (the material outlook's dates and risks), then nothing: shortage. Supply is allocated once (like the material outlook's ledger), by need date. Output per line: covered quantity by source with dates, `available_by`, shortfall, risks (late supply, unconfirmed order, nothing planned), and a status `COVERED|AT_RISK|SHORT`.
- **Capacity view**: for each work centre and time bucket, the load (planned minutes of released work orders' operations, scheduled or not, plus the minutes the demand's make route would need for the shortfall) against available minutes (the shift calendar's working time minus maintenance and unavailable bookings of the work centre's machines). Overloaded buckets are flagged.
- **Workbench screen**: demand list with coverage status and drill-down to the supplying orders, the purchasing status (order numbers, dates, risks), and the capacity strip for the item's make route. A run (`COVERAGE`) can be saved and compared; the workbench works on a live computation by default.
- API under `/api/v1/advanced-planning`: `/demand` (CRUD, `/import`, `/import/dry-run`), `/item-params`, `/coverage`, `/capacity`, `/runs`. Events `ApDemandChanged`, `ApRunCreated`.

### Stage 2: planned orders
- **Item parameters** screens (bulk edit and CSV import), with a "completeness" view of items that have demand but no parameters.
- **Planning run** (`MRP`, single level at this stage): nets each item's demand against supply per time bucket, applies safety stock, lot size and multiple, offsets by lead time, and proposes `MAKE` or `BUY` planned orders. Existing firm planned orders count as supply; proposed ones are replaced by a new run (regenerative).
- **Review**: edit quantity and dates, firm, merge, split, cancel; warnings for late starts, capacity overload (from the capacity view and, for make orders, the scheduler's finite placement as an optional check) and missing material.
- **Release**: a make order becomes a work order (plan from the item's make route, quantity, due date, priority, reference = demand number); a buy order becomes a requisition (source kind `PLANNING`, suggested vendor, need-by date). The planned order records the number created and cannot be released twice.

### Stage 3: forecast and multi-level MRP
- Forecast entry and import by item and period, with versions; forecast is consumed by actual demand inside a time fence (the nearer period's forecast is reduced by real orders).
- The MRP run explodes the MBOM of each make item's plan level by level (children by item number), nets each level, applies parameters and lead times, and offsets start dates; planned orders at lower levels are pegged to the demand that caused them (`ap_planned_orders.pegging`), so "why does this requisition exist" has an answer. Phantom (no-stock) assemblies pass through.
- Run comparison, KPIs (number of planned orders, late starts, shortages remaining), and a pegging view from a demand line down to its planned orders and back.

### Cross-cutting
- Imports and releases are audited; the run and demand history is kept. Permissions: `iam.advanced-planning.demand`, `.parameters`, `.runs` (create), `.release` (execute), `.settings`, `.overview`.
- Performance targets (dev stack): coverage over 2,000 demand lines in under 3 seconds; an MRP run over 500 items and 3 levels in under 10 seconds.
- Tests at each stage: pure engine tests (netting, lot sizing, offsetting, pegging, allocation order, edge cases), service and API tests (import idempotency, release through MES and Procurement, permissions and department rules), web tests, an opt-in volume test.

## Left to the builder
Screen layout and wording; the CSV column names and mapping UI; exact bucket labels; the choice of default lot-sizing rules (lot-for-lot, fixed, multiple, period); whether `COVERAGE` runs store their full results or only KPIs.

## Calls made by me (please check)
1. A standalone module `advanced_planning`, licensed separately, depends on MES core and product data, reads Procurement only when it is on.
2. An item's **make route is a plan code on its planning parameters**, because the platform has no link from plans or work orders to the item they produce.
3. Demand statuses are simple (`OPEN|PLANNED|DONE|CANCELLED`); a demand line is DONE when its covered quantity is delivered or the planner closes it.
4. Planned requisitions use a new Procurement source kind `PLANNING`; the buyer's normal approvals apply on release.
5. Shortages, lateness and overload are warnings, never blocks.
6. Delivery: each stage is built, tested, browser-checked and merged on its own; stage 1 first.
7. Stage 1 computes coverage live; runs are saved only when the planner asks (stage 2 and 3 runs are always saved).
8. The demand import API is called with the platform's existing service-account or API-token access (the same sign-in any system integration uses); this module adds no new key scheme.
