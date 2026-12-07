# Advanced Planning

Stages 1 and 2 of the planning team's module (design: `docs/superpowers/specs/2026-12-06-advanced-planning-design.md`). It answers one question for every customer order line: **is it covered, by what, and when, and is there machine capacity to make it?** Nothing outside the module changes in stage 1; stock, work orders, purchase orders and machine bookings are read from their own modules, never copied.

Licence: module `advanced_planning` (depends on MES core and PDM). Navigation group **Advanced planning**: Planning workbench, Customer demand, Planned orders, Planning settings.

## Customer demand (`/planning/demand`)
- Enter a line on screen (item, quantity, due date, customer, priority, notes), edit it, or cancel it. Numbers are `DM-000001` by default; the customer sets prefix and digits in settings.
- **Import** a CSV (comma, semicolon or tab; quotes; BOM) or JSON file, or send the same body to the API (`POST /api/v1/advanced-planning/demand/import`, `source: "API"`). Header names are matched by synonym (`item`, `qty`, `due_date`, ...) or by an explicit `mapping`. Run a **dry run** first: it reports every row (created, updated, unchanged, refused with the reason) and saves nothing.
- Imports are idempotent: a line is identified by `external_ref` + `line_ref`; sending it again updates or leaves it unchanged. A line that is no longer open is reported, not changed. A repeated line inside one file refuses the second.
- A due date in the past is accepted with a warning. Unknown items, zero quantity, a bad date or priority are refused naming the field.

## Item planning parameters (`/planning/settings`)
Per item: supply (make or buy), make route (a released process plan code; the platform has no link from an item to its route, so it is kept here), preferred vendor (checked only when Procurement is licensed), lead time, min lot, lot multiple, safety stock, yield. **Items missing parameters** lists items that have open demand but no parameters. An item with no parameters is still shown, as short with the reason "no planning parameters".

## Planning workbench (`/planning/workbench`)
- **Coverage.** Open demand is netted in due-date order: stock first, then open work orders of the item's make route (less what is already produced), then purchase orders (confirmed or due dates plus the MES planning "no date" buffer; optionally approved requisitions). Each supply line is promised once. Status: **Covered** (all by the due date), **At risk** (covered, but something arrives late or carries a risk such as unconfirmed), **Short** (not covered; the shortfall and reasons are shown). Open a line to see every supply behind it with dates and risks.
- **Capacity.** Per work centre and day or week: machine minutes available (shift calendar × active machines − maintenance/unavailable) against load (scheduled operations, unscheduled operations by their work order's due date, and the route minutes the short demand would need). Overloaded buckets are flagged; empty or machine-less centres are shown with a note instead of dividing by zero.
- **Saved runs.** Save the current picture under a name, and compare two or more saved runs side by side.
- Filters: item, customer, due-date range. Purchasing not licensed: purchase supply is left out and the screen says so.

## Planned orders (`/planning/orders`) — stage 2
- **Plan shortages** (on the workbench) runs the planning: every demand line that coverage finds **short** becomes part of a proposed **planned order**, make or buy by the item's parameters. The order quantity applies yield, safety stock (once per item, less the free stock), minimum lot and lot multiple; the start is the due date less the lead time. Lines of one item due in the same time bucket (day or week, from settings) share one order; a surplus from lot rounding is used against the item's next requirement instead of being ordered again. Each order records its **pegging**: which demand lines and how much each it serves (button *Why*).
- Items with no parameters are still planned, as a buy order with the warning "no planning parameters". Stock-only items are skipped and listed in the run. Late starts ("starts in the past"), a make order with no route, and a buy order with no preferred vendor are warnings, never refusals.
- **Capacity warning.** A make order is warned when the minutes of its route (setup plus run per unit, per work centre), together with the other open make orders and the released work orders already there, would overload the centre in the week the order starts. A warning only; it is recomputed when the order is edited, merged or split.
- **Review.** Edit quantity, dates, priority and notes; **Firm** an order (a firm order counts as supply in coverage, so the same shortage is not planned twice); **Merge** two or more open orders of the same item and kind (quantities add up, earliest dates, most urgent priority, pegging combined; the others are cancelled with a note); **Split** an order in two (the pegging is divided in proportion); **Cancel**.
- A new run replaces the proposed orders it supersedes (all of them for a run over everything, or those of the items in scope). Firm and released orders are kept.
- **Release** (own permission, `iam.advanced-planning.release` execute) creates the real record through the owning module's service: a make order becomes an MES **work order** of the item's make route (reference = the demand numbers), a buy order becomes a Procurement **requisition** with source kind **Planning** (source reference = the planned order number; the buyer's normal approval applies; needs Procurement licensed). The planned order records the number created and cannot be released twice, even by two people at once. The person releasing needs the receiving module's own rights as well (for a work order: work orders create and plans read).
- Runs of this kind are listed separately from saved coverage runs.

API: `POST /plan-runs`, `GET /planned-orders`, `GET/PATCH /planned-orders/:ref`, `POST /planned-orders/merge`, `POST /planned-orders/:ref/{cancel,split,release}`.

## Settings
Horizon (days), time bucket (day or week), demand number prefix and digits, and whether approved requisitions count as supply.

## Access
Resources `iam.advanced-planning.{overview,admin,demand,parameters,runs,release,settings}`. Demand lines follow the platform's department rules and record-level access (`ap_demand`). `release` is needed to release a planned order.

## API
`/api/v1/advanced-planning`: `GET/POST /demand`, `POST /demand/import`, `GET/PATCH /demand/:ref`, `POST /demand/:ref/cancel`, `GET /item-params`, `GET/PUT /item-params/:item`, `GET /coverage`, `GET /capacity`, `GET/PUT /settings`, `POST/GET /runs`, `GET /runs/compare?ids=`, `GET /runs/:id`, `POST /runs/:id/discard`.

## Volume
`AP_VOLUME=1 node --test tests/advanced-planning-volume.test.js` (needs the local test database). 2,000 demand lines and 1,000 operations over 50 centres: coverage about 0.1 s, capacity (50 centres × 26 weeks) about 1 s, a planning run over every short line about 0.7 s on a laptop; budgets 3 s, 2 s and 5 s.

## Not yet built
Forecast and multi-level MRP with pegging down the bill of materials (stage 3), the scheduler's finite placement as an optional per-order check, optimising solvers, sequence-dependent changeovers. Known limits: buckets are UTC dates; the demand uom defaults to EA because items have no unit of measure in the platform; the capacity warning reads the released route's work centres directly (it does not walk to child centres).
