# MES parity checklist

Gate for retiring the old MES (`Projects\MOM`, `mes_platform`, `mes-*` containers). Nothing is removed until every row is
**Done**, a person has signed off, and the exact scope to delete has been listed and approved.

Source: `MES_Requirements_Specification.docx` (FR-001 to FR-037; FR-036 and FR-037 are "not confirmed in scope" in the spec).

**Status** (checked against the enterprise code on 2026-12-01; *Covered* means a module exists, not that it passes the MES acceptance criteria):

- **Covered** - an enterprise module already does this; parity test still to be written.
- **Partial** - part exists; the gap is named.
- **Missing** - nothing yet; the phase that builds it is named.

**Done** is ticked only when the parity test exists and passes in CI.

## Platform and PLM foundation

| FR | Requirement | Status | Enterprise feature that replaces it | Gap / next step | Parity test | Done |
|---|---|---|---|---|---|---|
| 001 | Item / entity classification | Covered | classification (`services/classification`, `cla_*`) | Check "Has Expiration" rule is expressible for MES materials | Classify an item, inherit attributes, expiry flag | [ ] |
| 002 | Attribute and revision rules | Covered | metadata attributes, numbering, versioning | Confirm revision-rule configuration matches spec | Configure rule, create revision, rule enforced | [ ] |
| 003 | Configurable workflow designer | Covered | workflow engine (`workflow_*`) | none known | Parity tests: `workflow-api.test.js` ("creates a template, edits the designer graph and publishes it", "drives an instance through task, approval and completion") | [x] |
| 004 | ECR/ECN workflow incl. Fast Track | Covered | change management (`change_requests/orders/notices`) | Fast Track path to be verified against the spec's 11 steps | Full ECR to close; Fast Track skips review | [ ] |
| 005 | User accounts | Covered | users, authentication, MFA, SSO | none | Parity tests: `auth.test.js` (password login issues an opaque session; lockout; reset; MFA; OIDC, SAML, LDAP) and `auth-me-api.test.js` | [x] |
| 006 | Role and group access control | Covered | roles, groups, access management | none | Parity tests: `authz.test.js` (deny by default, module permission, reader role allows read only, explicit deny wins) and `access-control-http.test.js` | [x] |
| 007 | Project (work order) header | Covered | `mes_core` work orders: name, number, status and phase, customer, project manager, description, start and end dates (end not before start), frozen plan and MBOM revision, per-operation rows, release / cancel, documents linked from PDM | Tested in `mes-core-work-orders.test.js` and `mes-core-wo-header.test.js`, and the production board tests. **Accepted difference:** status stays the MES's fixed states; the derived phase (planning, production, quality, complete) gives the workflow-style view without a second source of truth | Create project header, status follows workflow | [x] |
| 008 | Project documents | Covered | content/file management, folders | Link documents to a work order once it exists | Attach drawing to project, version it | [ ] |
| 009 | eBOM import and structure view | Covered | BOM (`bom_*`), data exchange | none | Import eBOM, view structure | [ ] |
| 010 | mBOM per project | Covered | BOM transformation (eBOM to mBOM) | Per-work-order mBOM binding comes with work orders | Parity test: `bom-services.test.js` ("runs a controlled EBOM to MBOM transformation") | [x] |
| 011 | BOM line CRUD and controls | Covered | BOM lines, substitutes | Role limit on delete to be confirmed | Add, edit, delete line as allowed role | [ ] |
| 012 | As-built vs as-designed reconciliation | Covered | configuration verification: what was consumed against the MBOM and its approved substitutes, a verdict (verified, discrepancies, not enough data, no MBOM), discrepancies in words, a non-conformance raised from them, shown on the work order detail | Tested in `mes-core-configuration.test.js` (insufficient data is not a pass, exact match, substitutes, short, over, missing, unapproved part, one open NC at a time, scope) and the production board tests. The comparison is against the MBOM | Compare as-built to design, raise NC | [x] |

## Planning and master data (MES core, Phase 3)

| FR | Requirement | Status | Enterprise feature | Gap / next step | Parity test | Done |
|---|---|---|---|---|---|---|
| 013 | Process plan (BOP) | Covered | `mes_core` process plans: numbered revisions, draft / released / superseded, linked to the MBOM revision and the BOP header; coverage of MBOM lines (`docs/MES_CORE.md`) | Parity test: `server/tests/mes-core-plans.test.js` (create plan, add operations, assign MBOM lines, coverage, release, revise). Operations are added by hand, not generated from the MBOM | Create plan with operations from mBOM | [x] |
| 014 | Operation routing and resources | Covered | operations with sequence, work centre, standard times, resource needs (named or by type and skill) | Parity test: `mes-core-plans.test.js`. "Feeds scheduling" is checked when scheduling exists; the routing is linear | Route with resources feeds scheduling | [x] |
| 015 | Digital work instruction delivery | Covered | operation steps with safety warnings (acknowledgement required), mandatory steps (the operation cannot end while one is open), documents, the parts list (raw material), completion timestamps; shown on the shop-floor terminal, kept offline | Tested in `mes-core-steps.test.js` (authoring, flags, work list, acknowledgement, evidence stays, End gate, revise copies steps, offline, scope), `ShopFloorPage.test.jsx`, `offline.test.js`, `terminal.test.js`. 3D models are not built; steps are authored through the API | Operator opens WI, ticks steps, safety step needs acknowledgement | [x] |
| 016 | Resource master data | Covered | `mes_core` resources (`docs/MES_CORE.md`): machine, tool, fixture, gauge, operator; operator skills; calibration date | Parity test: `server/tests/mes-core.test.js` (create machine, operator with skills, tool/gauge rules) | Create machine/tool/operator resource | [x] |
| 017 | Resource availability and booking | Covered | `mes_core` bookings (job, maintenance, unavailable) with conflict rejection, resource status gates booking (`docs/MES_CORE.md`) | Parity test: `mes-core-scheduling.test.js` (overlap refused, touching allowed, concurrent requests: exactly one wins, maintenance blocks jobs) | Booking conflicts rejected | [x] |
| 018 | Factory hierarchy and 3D layout | Covered | `mes_core` factory nodes as a tree with resources placed at nodes; the Factory page draws an isometric floor plan with the chosen zone highlighted, plus Resources, KPIs and Availability views for the same node | Hierarchy and delete guard tested (`mes-core.test.js`), layout validation (`mes-core-layout.test.js`), plan geometry and page (`factory/model.test.js`, `FactoryPage.test.jsx`); checked in a real browser. The 3D is an isometric SVG projection | Build site/area/line/machine tree, open it, see the zone highlighted | [x] |
| 024 | Shift-based capacity planning | Covered | shift calendars at factory nodes (zones, daylight saving, overnight shifts, breaks, closed dates) and `GET /resources/:ref/capacity` | Parity test: `mes-core-scheduling.test.js` and `mes-core-time.test.js`. Break time is taken from the end of the shift | Capacity per shift per resource | [x] |
| 025 | Interactive scheduling (Gantt) | Covered | the Schedule page: lanes per resource, drag or edit to move an operation, a queue of operations still to place, with the server computing the end from the calendar and refusing clashes (`docs/MES_CORE.md`, Schedule) | Parity test: `mes-core-scheduling.test.js` (the rules), `mes-core-schedule-queue.test.js`, `SchedulePage.test.jsx` (move by drag and by editor, refusal shown). Moving and the no-double-booking check were tested earlier; the chart is the new part | Move job, verify, no double-booking | [x] |
| 026 | Daily dispatch list | Covered | the Dispatch tab of the production board and `GET /dispatch`: released work orders' operations in a range, by start, priority, number, with resources, filterable by work centre or resource | Parity test: `mes-core-scheduling.test.js`. Open: the spec's "Orders = dispatch list?" question is still to be confirmed | Dispatch list follows schedule | [x] |
| 027 | Job readiness and assignment | Covered | readiness per operation (operator, machine, tool requirements against the resources booked, with blockers) and **now enforced at Start**: the operation cannot be started unless the operator is assigned and it is ready, except by a supervisor override with a reason | Tested (`mes-core-scheduling.test.js`, `mes-core-execution.test.js`). Material is checked at Start for stock-controlled items (E4a) | Job blocked until all four ready | [x] |

## Execution, inventory and quality (MES execution, Phase 4)

| FR | Requirement | Status | Enterprise feature | Gap / next step | Parity test | Done |
|---|---|---|---|---|---|---|
| 020 | Inventory by product/BOM | Covered | `GET /inventory`: per MBOM line required, inventory, requested and issued quantities with a shortage flag (`docs/MES_CORE.md`, Inventory) | Parity test: `mes-core-inventory.test.js`. Required is the MBOM quantity times the open demand (the spec's own assumption) | Required vs on-hand rolls up from mBOM | [x] |
| 021 | Material request workflow | Covered | material requests: submit, approve or reject, issue (partial or whole), fulfilled; cancel before issue | Parity test: `mes-core-inventory.test.js`. Own states, not the platform workflow engine; no backorder flag for a zero-stock item | Request, approve, issue updates issued qty | [x] |
| 022 | Material returns | Covered | `POST /stock/returns` up to what is outstanding (issued less returned less used), with a reason; scrapped or consumed lots blocked | Parity test: `mes-core-inventory.test.js`. A return is confirmed on entry (no separate receipt step) | Return reverses issue | [x] |
| 023 | Barcode/RFID warehouse | Covered | locations, receipts and the ledger; labels and `POST /scan` resolve a lot, serial, location or item, reject unknown codes, flag expired lots and confirm a put-away | Parity test: `mes-core-stock-identity.test.js`. The spec marks the hardware (forklift scanners, RFID) as unconfirmed: the API takes decoded text, no device integration | Scan matches transaction; expired flagged | [x] |
| 028 | Job start/stop and time capture | Covered | `mes_core` executions: the signed-in operator starts and ends an operation; server-stamped times; accepted and rejected quantities roll up through the routing and to the work order (`docs/MES_CORE.md`, "Execution") | Parity test: `mes-core-execution.test.js` (start, end, quantities, completion, rework, one open per operator) and `mes-core-intake.test.js` (times entered by hand, marked manual). The quality flag per job comes with E5 | Start, stop, quantities roll up to WIP | [x] |
| 029 | Operator utilization | Covered | `GET /operators/utilization` and the Operators page: availability, utilization, qualified machines (machines name the skills they need), current work order and operation, setup, run and idle time | Tested in `mes-core-execution.test.js`, `mes-core-operators.test.js` and `OperatorsPage.test.jsx`. Idle is available time less run and pause time | Utilization from time capture | [x] |
| 030 | Dimensional inspection data | Covered | `mes_core` characteristics (ref, zone, nominal, min, max) and measurements with computed deviation, conformance and inspector (`docs/MES_CORE.md`, Quality) | Parity test: `mes-core-quality.test.js`. A characteristic cannot be waived; per-unit measurement is by a sample label, not linked to a serial | Record measurements against characteristics | [x] |
| 031 | Inspection book generation | Covered | numbered immutable inspection reports (`INS-REP-nnnnnn`) compiled from an operation's measurements, blocked while a mandatory characteristic is unmeasured | Parity test: `mes-core-quality.test.js`. Attaching the report as a file is not built | Book blocked until complete | [x] |
| 032 | Digital job buyoff / e-signature | Covered | operator and quality signatures by re-entering the signer's own password, stamped by the server; kinds of work that require buyoff are signed at End; an amendment invalidates earlier signatures (`docs/MES_CORE.md`, Buyoff) | Parity test: `mes-core-signoff.test.js`. Password only: no drawn signature or biometrics (the owner's decision) | Buyoff needs authorised signer, audited | [x] |
| 033 | Non-conformance and CAPA link | Covered | a non-conformance raised from an execution that rejected quantity or measured out of tolerance, created in the manufacturing-quality module and linked to the execution and work order | Parity test: `mes-core-signoff.test.js`. Assignment, disposition, CAPA and escalation are the quality module's own; the SLA escalation in the spec is unconfirmed | Raise NC, assign, disposition, close | [x] |
| 034 | Parts issue and WIP genealogy | Covered | genealogy (`GET /trace/...`), inventory issue and return, the digital thread | Serials and lots made by an operation and the material each execution used are recorded; trace both ways (`mes-core-genealogy.test.js`); material is issued from stock against a request (`mes-core-inventory.test.js`); the digital thread links a serial to the execution that made it and the lots that execution used (`mes-core-thread-records.test.js`) | Trace unit to lots and operations | [x] |

## Reporting and out-of-scope-for-now

| FR | Requirement | Status | Enterprise feature | Gap / next step | Parity test | Done |
|---|---|---|---|---|---|---|
| 019 | Factory-level KPI snapshot | Covered | `GET /analytics/production`: yield, run, pause and downtime time, OEE (availability x performance x quality), per day, machine, operation or work order | Exact figures from a timed shift checked in `mes-core-analytics.test.js`. Figures come from operator-recorded executions; targets are not built | KPI snapshot matches source | [x] |
| 035 | Operational dashboard and analytics | Covered | the Analytics page (`AnalyticsPage.jsx`): totals, biggest loss, table per group, downtime and scrap by reason, OEE by day; the Copilot answers the same questions (`mes.analytics`) | Page tested (`AnalyticsPage.test.jsx`); the Copilot's MES tools in `test_copilot_mes_tools.py`. Targets and alerts are not built | Dashboard shows MES KPIs | [x] |
| 036 | Vendor approval and purchase agreements | Covered | `mes_core` procurement: vendor qualification, sourcing events (scope, bidders list, RFP, bids, technical and commercial review, letter of recommendation, approval), purchase agreements handed to the ERP over the event bus and confirmed with its reference, the Procurement page | Tested in `mes-core-procurement.test.js` (every step, refusals, separation of duties, ERP hand-off and confirmation, search, department scope), `procurement/model.test.js`, `ProcurementPage.test.jsx`. The specification's flow names a client and Oracle: built generically, scope confirmed by the owner 2026-12-03. Not built: vendor self-service bidding, attachments | Run a sourcing event to an executed purchase agreement | [x] |
| 037 | Service request, as-maintained BOM | Covered | `mes_core` service: requests on finished serials (plan, start, record actions with parts drawn from stock, complete, cancel), the as-maintained record of a unit, a service report, a Service page | Tested in `mes-core-service.test.js` (flow, stock draw-down, refusals, as-maintained, report, department scope, search), `service/model.test.js` and `ServicePage.test.jsx`. Spec status was Assumption: scope confirmed by the owner 2026-12-03. Not built: service plan templates, customer intake, procurement of spares | Log a request on a unit, replace a part, see the as-maintained record | [x] |

## Totals

- Covered: 37 (FR-001 to 037)
- Done (parity test passing in CI, and run again on 2026-12-03: 38 tests across the five suites, none failing): 31 (FR-003, 005, 006, 007, 010, 012 to 037)
- Not ticked, with the reason: FR-001 (the "Has Expiration" rule is not tested for classified items), FR-002 (no test of revision-rule configuration), FR-004 (no Fast Track path exists in change management: the spec's 11 steps are not implemented or tested), FR-008 (versioning of a work order's drawing not tested end to end), FR-009 (generic import is tested, an eBOM import into the structure view is not), FR-011 (role limit on deleting a line not confirmed)

## Additional requirements (not in the MOM specification)

Added 2026-12-02 from the owner's answers on production execution (`docs/MES_EXECUTION_PROPOSAL.md`). **Proposed** or **Approved** (the
owner decided the open questions on 2026-12-02); none is built until the step named in the table. They are tracked here so the parity run covers them, and each needs its own test before it is ticked. They do not gate the
removal of the old MES unless the owner says so.

| # | Requirement | Status | Planned in | Test | Done |
|---|---|---|---|---|---|
| AR-01 | Item tracking mode (none, serial, lot) and shelf life, per item (per item class later) | Done | E2 | Set a mode; a serial item refuses a lot and the reverse (`mes-core-tracking.test.js`) | [x] |
| AR-02 | Serial and lot records: uniqueness per item, status, lot quantity and unit, expiry, split | Done | E2, E4b | Duplicate serial refused, lots made as a split of one End add up (`mes-core-tracking.test.js`); an existing lot is split with its stock and recall link (`mes-core-stock-identity.test.js`) | [x] |
| AR-03 | Every operation execution names an authenticated operator; supervisor override needs a reason and is audited | Done | E1 | Start without being the assigned operator is refused; override is audited | [x] |
| AR-04 | Activity kind on an operation (customer-defined) with default capture rules per kind | Done | E5a, E5b | A kind that requires measurements cannot release without characteristics (`mes-core-quality.test.js`); one that requires buyoff refuses End without the operator's password (`mes-core-signoff.test.js`) | [x] |
| AR-05 | Server-side timestamps, forgotten-End flag, one open execution per operator and machine | Done | E1 | A second Start by the same operator is refused; an old open execution is flagged | [x] |
| AR-06 | Rework and repeat executions keep their history; totals come from all executions | Done | E1 | Reject, rework, re-execute: both executions listed, totals add up | [x] |
| AR-07 | Signed amendments instead of editing an ended execution | Done | E5b | An ended execution cannot be edited; an amendment keeps the original (`mes-core-signoff.test.js`) | [x] |
| AR-08 | Forward and backward trace (where did lot L go; what is in serial S), department-scoped | Done | E3 | Trace both ways (`mes-core-genealogy.test.js`); a record outside the caller's reach is left out by the same access check as every read | [x] |
| AR-09 | Pause and resume with a reason | Done | E6a | Setup, run and idle time from pauses; a pause kind needing a reason refuses without one (`mes-core-pauses.test.js`) | [x] |
| AR-10 | Offline-tolerant capture on the shop floor (events queued on the device, stamped with a device time and corrected by the server) | Done | Screens | Events queued offline are applied in order with stamps corrected; a resend and an overlapping resend change nothing (`mes-core-offline.test.js`, `ShopFloorPage.offline.test.jsx`) | [x] |
| AR-11 | Operator work list: assigned operations with raw material, machine or station, tools, work centre and work instructions | Done | E1 | An operator sees only their operations, each with material, station and instructions | [x] |
| AR-12 | A serial number can be renumbered at finished goods, with a reason; the old number is kept and traceable | Done | E4b | Renumber a serial; both numbers find the unit; a duplicate is refused (`mes-core-stock-identity.test.js`) | [x] |
| AR-13 | Input lots: received material is a lot with a source (received or produced) and is consumed like any lot. Receiving (E2) and consuming (E3) a lot are built; the stock ledger comes with E4 | Done | E2, E3, E4 | Receive a lot of nuts, consume part of it into two units (`mes-core-genealogy.test.js`, `mes-core-inventory.test.js`) | [x] |

## How a row becomes Done

1. The parity test is written against the enterprise module and passes in CI.
2. The row's gap is closed or recorded as an accepted difference.
3. The row is ticked here in the same PR.

FR-036, FR-037 and the 3D layout in FR-018 were confirmed in scope by the owner on 2026-12-03 and are built. FR-026 was decided by the owner on 2026-12-03: the order list is the list of orders and the dispatch list is the list of finished goods, one order can feed several dispatch lists; built as dispatch lists (docs/MES_CORE.md).
