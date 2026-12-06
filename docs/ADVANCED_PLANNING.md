# Advanced Planning

Stage 1 of the planning team's module (design: `docs/superpowers/specs/2026-12-06-advanced-planning-design.md`). It answers one question for every customer order line: **is it covered, by what, and when, and is there machine capacity to make it?** Nothing outside the module changes in stage 1; stock, work orders, purchase orders and machine bookings are read from their own modules, never copied.

Licence: module `advanced_planning` (depends on MES core and PDM). Navigation group **Advanced planning**: Planning workbench, Customer demand, Planning settings.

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

## Settings
Horizon (days), time bucket (day or week), demand number prefix and digits, and whether approved requisitions count as supply.

## Access
Resources `iam.advanced-planning.{overview,admin,demand,parameters,runs,release,settings}`. Demand lines follow the platform's department rules and record-level access (`ap_demand`). `release` is reserved for stage 2.

## API
`/api/v1/advanced-planning`: `GET/POST /demand`, `POST /demand/import`, `GET/PATCH /demand/:ref`, `POST /demand/:ref/cancel`, `GET /item-params`, `GET/PUT /item-params/:item`, `GET /coverage`, `GET /capacity`, `GET/PUT /settings`, `POST/GET /runs`, `GET /runs/compare?ids=`, `GET /runs/:id`, `POST /runs/:id/discard`.

## Volume
`AP_VOLUME=1 node --test tests/advanced-planning-volume.test.js` (needs the local test database). 2,000 demand lines and 1,000 operations over 50 centres: coverage about 0.1 s, capacity (50 centres × 26 weeks) about 0.9 s on a laptop; budgets 3 s and 2 s.

## Not in stage 1
Planned orders and release to work orders and requisitions (stage 2), forecast and multi-level MRP with pegging (stage 3), optimising solvers, sequence-dependent changeovers. Known limits: buckets are UTC dates; the demand uom defaults to EA because items have no unit of measure in the platform.
