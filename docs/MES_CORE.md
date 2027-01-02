# MES core

The first MES module of the platform (`mes_core`, licensed per customer, same database, `mes_` tables, same access rules as PDM).
This document covers what exists: factory structure, resources, process plans with operations, work orders, and scheduling (shift
calendars, bookings, capacity, readiness, the dispatch list). the digital thread, search and the AI sync. That completes Phase 3 (`docs/PLATFORM_COMPLETION_PLAN.md`).

## What exists: factory structure and resource master data

### Factory structure

One tree per customer, in one table (`mes_factory_nodes`). A node has a type, and the type decides where it may sit:

| Type | Meaning | May sit under |
|---|---|---|
| `SITE` | a factory / plant | nothing (it is a root) |
| `AREA` | building, hall, department area | a site |
| `FLOOR` | floor or bay | a site or area |
| `LINE` | production line | a site, area or floor |
| `CELL` | work centre / cell | any of the above, or a line |

A child always has a higher rank than its parent, so the tree cannot loop, and levels may be skipped (a line directly under a site).
A node has a unique code (per customer, stored upper case; it cannot change), a name, a status (`ACTIVE` / `INACTIVE`), an optional
time zone, a sort order and free metadata. The type cannot change either.

**Departments are not copied into the factory model.** A node names the platform organization that owns it (`organization_id`):
the department model of PDM, with the same rules. A new node takes its parent's owner, or the creator's department, or the
department named in the request (when the creator may create there). Moving a node to another department is a creation there.

A node with active children or live resources cannot be deactivated; a node with any child or resource cannot be deleted.

### Resources

`mes_resources`: machine, tool, fixture, gauge, operator, other. A resource has a unique code, a status (`ACTIVE`, `MAINTENANCE`,
`OUT_OF_SERVICE`, `RETIRED`; retired is final), manufacturer, model, serial number, capacity per hour, optional node (where it
is), and an owning organization (default: the node's). Type rules: an **operator** may point at a user of the customer and carries
skills; a calibration date belongs to a gauge, tool or machine; a resource cannot be placed at an inactive node.

### Process plans and operations

A **process plan** (`mes_process_plans`) says how something is made. It has a code, a **numbered revision** and a status
(`DRAFT`, `RELEASED`, `SUPERSEDED`, `OBSOLETE`), and links to the **MBOM revision** it builds (and optionally to the **BOP**
header it belongs to). The BOM engine stays the owner of both: the plan only points at them, and a user who may not read the
BOM cannot link to it (the BOM access rules apply). A plan is a protected record owned by an organization, like a node.

| Rule | |
|---|---|
| Draft | A draft revision is edited freely. Released, superseded and obsolete revisions are **immutable**. |
| Release | Needs at least one operation, every operation at an **active work centre**, and (when the plan names one) a **released** MBOM revision. Releasing **supersedes** the previously released revision. |
| Coverage | `GET /process-plans/:ref/coverage` lists the active MBOM lines no operation consumes. At release the gap is returned as a warning; `?require_coverage=true` makes it a block. |
| Revise | `POST /process-plans/:ref/revise` copies the latest revision (operations, resource needs, consumed lines) into a new draft. One open draft per plan; only the latest revision can be revised. |
| Reference | by id, by code (the latest revision) or `CODE@2` (a given revision). |

An **operation** (`mes_operations`) belongs to one plan and carries a `sequence` (the routing: unique in the plan, ten apart by
default), a code, a name, a **work centre** (a factory line or cell), setup minutes, run minutes per unit, instructions and an
inspection flag. It follows its plan for access: read with the plan's read right, changed with its update right, and only
while the plan is a draft. Two further lists hang off it:

- **Needs** (`mes_operation_resources`): a named resource (a machine, a tool, an operator), or a resource **type** with a
  quantity (and a skill for operators), for example "2 operators with skill CNC".
- **Consumes** (`mes_operation_materials`): lines of the plan's MBOM revision, each at most once in a plan.

A resource or a node that a plan uses cannot be deleted (retire the resource instead). Plan totals (operations, setup minutes,
run minutes per unit) are in the plan's detail.

### Work orders

A **work order** (`mes_work_orders`) says what to make, how many, and by when. It is created from a **released** process plan revision
(`plan`: an id, a code for the latest revision, or `CODE@2`) and **freezes** it: plan revisions are immutable, so the order keeps the
exact routing it was planned with even when the plan is revised later. The MBOM revision of the plan is copied onto the order.

| | |
|---|---|
| Number | `WO-000001`, running per customer, or given by the caller (letters, digits, dot, dash, underscore; unique). |
| Fields | name (default: the plan's), description, reference (for example the sales order), quantity (> 0), unit (default `EA`), priority 1 (most urgent) to 5 (default 3), due date. |
| Operations | one row per plan operation (`mes_work_order_operations`), created with the order: sequence, code, name, work centre, **planned minutes** (setup + run per unit x quantity), status `PENDING`, and planned start / end (filled in by scheduling). |
| Status | `DRAFT` -> `RELEASED` (handed to the floor) and `CANCELLED` (from draft or released, with a reason). `IN_PROGRESS` and `COMPLETED` exist in the schema for production execution (a later phase); nothing sets them yet. |
| Draft | any field can change; a new quantity recomputes the planned minutes. The plan revision and the number never change. |
| Released | only priority, due date, description and reference change. Cancel instead of delete. |
| Release | needs the frozen plan revision to be released or superseded; an obsolete (or draft) one blocks it. |
| Delete | a draft only. |

A work order is a protected record (`mes_work_order`, `iam.mes-core.work-orders`) owned by an organization (default: the plan's), so
department scoping applies like everywhere else; its operations follow it. List order: earliest due date first (undated last), then
most urgent, then number. A work centre used by an order cannot be deleted.

### Scheduling

**Time.** Instants are stored as UTC text and exchanged as ISO 8601 with a zone (`2027-03-15T06:00:00Z`, `+05:30`); the plain form
`YYYY-MM-DD HH:MM` is read as UTC. A form without a zone is refused. The arithmetic (`time.js`) is pure and tested on its own, including
daylight saving and shifts past midnight.

**Shift calendars.** A factory node (usually the site) carries **shifts**: a code, weekdays (1 Monday to 7 Sunday), local `start_time` and
`end_time` (an end at or before the start runs past midnight), and an unpaid `break_minutes` taken from the end of the shift. Shifts are in
the node's time zone (the nearest `time_zone` on the node or above, default UTC); two active shifts of a node may not overlap. **Closed
dates** (holidays) are set per node and apply to everything below it. A work centre or resource works to the calendar of the nearest node,
itself or above, that has active shifts; with none anywhere above it, work is planned around the clock. A calendar belongs to its node:
read with the node's read right, changed with its update right. `GET /factory/nodes/:ref/calendar` shows the working windows.

**Bookings.** A resource is held for a half-open interval `[start, end)` by a booking: `JOB` (made only by scheduling an operation),
`MAINTENANCE` or `UNAVAILABLE` (made by hand, with the resource's update right). Bookings of one resource never overlap (touching ones are
fine); a clash is refused with 409 and the conflicting bookings. The check and the insert run in one transaction that locks the resource
rows first, so two simultaneous requests cannot both succeed (tested with real concurrent requests).
`GET /resources/:ref/capacity` gives, per day, the working time the calendar offers, what jobs use, what maintenance and unavailability block,
and what is free.

**Scheduling an operation** (`POST /work-orders/:ref/operations/:op/schedule`, needs the work order's update right):
`start` is required; `end` is computed from the operation's planned minutes through the work centre's calendar (a job started on Friday
afternoon continues on Monday) unless given. The resources booked are `resource_ids`, or by default the resources the plan names for the
operation (a requirement by type, such as "an operator with skill CNC", is booked by naming the resource). It is **all or nothing**: a
resource that is taken, or not `ACTIVE` (maintenance, out of service, retired), refuses the request and changes nothing. Scheduling an
operation again **moves** it (its own bookings are replaced). An operation may not start before the operations ahead of it end, unless
`allow_overlap: true`; a start outside a shift, or an end past the next operation's start, is returned as a warning. `DELETE` on the same
path unschedules.

**Readiness** (`GET .../operations/:op/readiness`): for each requirement of the plan (a named resource, or a type with a quantity and a
skill) the resources booked to the operation, grouped as operator, machine and tool (tools, fixtures and gauges), plus blockers (work order
not released, operation not scheduled, anything unmet). **Material is not checked yet** and says so: it needs inventory, which comes with
production execution.

**Operation queue** (named "dispatch" in the API, `GET /dispatch`; *not* the dispatch lists of finished goods, see below)
(`GET /dispatch`, default today UTC; `from`, `to`, `node_id` including everything below it, `resource_id`): the pending or
running operations of **released** work orders whose scheduled interval overlaps the range, by start time, then priority, then number, with
the resources booked. Only work orders the caller may read appear.

### Digital thread

The four record types are nodes of the digital thread (provider `mes-core`, `server/services/thread/provider-mes.js`), so a part can be
followed through its MBOM to the process plan that builds it, the work centres and resources the plan uses, and the work orders that
execute it, and back. Edges:

| Edge | From -> to |
|---|---|
| `mes.node.contains` | factory node -> child node |
| `mes.resource.located-at` | resource -> factory node |
| `mes.plan.builds` | process plan -> BOM revision (the MBOM it builds) |
| `mes.plan.follows-bop` | process plan -> BOM header (the BOP) |
| `mes.plan.performed-at` | process plan -> factory node (work centres of its operations) |
| `mes.plan.requires-resource` | process plan -> resource (named in an operation) |
| `mes.work-order.executes` | work order -> process plan (the frozen revision) |
| `mes.work-order.books` | work order -> resource (booked by a scheduled operation) |
| `mes.work-order.produces` | work order -> lot or serial it made |
| `mes.execution.performs` | execution -> work order |
| `mes.execution.produces` | execution -> lot or serial made when it ended |
| `mes.execution.consumes` | execution -> lot or serial it used up (the genealogy link) |
| `mes.lot.of-item`, `mes.serial.of-item` | lot or serial -> PDM item |
| `mes.lot.split-from` | lot -> the lot it was split off |

Lots, serials and operation executions are nodes too (`mes_lot`, `mes_serial`, `mes_operation_execution`; Manufacturing stage), so a walk from
a serial reaches its work order, the execution that made it, and the lots that execution used, and a walk from a PDM item reaches its lots
and serials (the most recent 500 of each). An execution node carries quantities and times but not the operator. They are protected records
of their own (`iam.mes-core.identities`, `iam.mes-core.execution`), so the thread hides what the caller could not open.

The provider also answers for BOM revisions and BOP headers, so a walk that starts on the BOM side finds the plans built on them.
Process plans sit in the thread's BOP stage and work orders in its Manufacturing stage (the built-in domain mapping, also applied to
definitions seeded before MES existed). All four are protected records, so the thread shows a node only to a caller who could open
the record, and drops the edges to a node it hides; a share opens one record. Only the asynchronous traversal (the one every request
uses) walks MES objects; the old synchronous traversal used by command-line tools does not.

### Search

Lots (found by lot number, item, supplier reference, work order), serials (by number, item, work order) and operation executions (by work
order, operation, operator) are search object types as well (`mes_lot`, `mes_serial`, `mes_operation_execution`). Their index entries are
queued when a record is created and when it changes without an event of its own: a lot drawn down, a serial finished with its work order.
A produced serial or lot now publishes `MesSerialCreated` / `MesLotCreated` (the events existed but were not sent), and a split publishes
`MesLotCreated` for the new lot.

Factory nodes, resources, process plans and work orders are search object types (`mes_factory_node`, `mes_resource`,
`mes_process_plan`, `mes_work_order`), registered for every customer at boot. They are found by code, name, description, reference,
manufacturer, model, serial number, skills and status, with the usual facets, and a hit follows the access rules of its record.
Every change queues an index update for the record (a delete queues its removal), so the index follows within the indexer's cycle; a
full re-index is `reindexTenant`.

### Intake worker and adapter checks

`scripts/job-worker.js` now starts an **intake worker** (`server/services/mes-core/intake-worker.js`) that reads machine events off the message broker on a schedule. It is off unless
`MES_INTAKE_QUEUES` names what to read: `7:mes-intake-7,9` means customer 7's queue `mes-intake-7` and customer 9's default queue `mes-intake` (a queue belongs to one customer, so the
tenant comes from this setting, never from a message). `MES_INTAKE_BROKER` picks the bus provider (Kafka when `KAFKA_BROKERS` is set), `MES_INTAKE_POLL_MS` (5000) and
`MES_INTAKE_LIMIT` (500) tune it. A round reads each queue in turn, a failing queue is logged and the others go on, rounds never overlap, and a message read twice does no harm
(an event is stored once per source and event id).

CI has a job, **MES adapters (TimescaleDB + Redpanda)**, that runs `mes-core-adapters.test.js` against a real TimescaleDB and a real Redpanda and fails if any group is skipped.

### Work order header and documents (FR-007, FR-008)

A work order also carries the **customer**, a **project manager** (an active user of this customer, or none), and a planned **start date** and **end date**; the end may not precede the start and a
duplicate work order number is refused, as before. Its **phase** (Planning, Production, Quality, Complete, or Cancelled) is worked out from the order's own state and shown in the detail and on the
production board: Planning until work starts, Production while it runs, **Quality** while a non-conformance raised on it is still open (even when the work is done), Complete when it is done with nothing open.
**An accepted difference:** the order's status stays the MES's own fixed states (draft, released, in progress, completed, cancelled) rather than following the platform workflow engine; the phase gives the
dashboard the workflow-style view the specification asks for without a second source of truth. **Documents** (`/work-orders/:ref/documents`) are links to PDM items of type DOCUMENT with a kind (drawing,
specification, other) and a note: a document is versioned and released where it lives and never copied; one that stops being a document is shown as missing, not dropped. The work order detail on the
production board shows the header (editable by those who may change the order) and the documents (attach, remove). The customer is found in search; it is not sent to the AI platform.

### Work instructions (FR-015)

An operation's instructions are now **steps** as well as text. A step (`/process-plans/:ref/operations/:op/steps`, authored on a draft plan, copied when a plan is revised, frozen with a released
plan) has its text and position, may be a **safety** step (it shows a warning and can be completed only with an explicit acknowledgement), may be **mandatory** (the default: every mandatory step must
be completed, in some execution of the work order operation, before the operation can end) and may point at a **document** (a PDM item of type DOCUMENT: a drawing, a standard, a video). The
operator's work list carries the steps in order with their warnings and documents; on the terminal the **Steps** list shows them before the start and, while running, a button to mark each done
(a safety step first needs its acknowledgement box ticked). The server stamps the time, a step completed stays completed (it is evidence, not a tick that can be undone), completing it again
changes nothing, and only the operator of the open execution can do it. A step whose document is missing is shown as missing and tells the operator to inform the supervisor; it never blocks silently.
Steps ticked while the terminal is offline are kept with the device time like any other action and applied in order (an End in the same batch is refused if a mandatory step is still open).
The parts list of the specification's viewer is the operation's raw material, already on the terminal. Not built: a screen to author steps (they are set through the API for now), and 3D models.

### Configuration verification (FR-012)

`GET /work-orders/:ref/configuration-check` compares what was **built** (the material the work order's executions consumed) against the **MBOM** it was made from, with the BOM's approved
substitutes. The answer is a verdict and never a silent pass: `INSUFFICIENT_DATA` (nothing consumed yet: not a pass), `NO_BASELINE` (made without an MBOM), `VERIFIED`, or `DISCREPANCIES`, each
discrepancy being `MISSING`, `SHORT`, `OVER` or `UNAPPROVED_PART` (a part that is neither the line's nor an approved substitute of it). An approved substitute counts towards its line at its
ratio and is shown as such. For unresolved discrepancies `POST .../configuration-check/non-conformance` raises a non-conformance in the quality module (one open at a time per work order,
found again on the check). The work order detail on the production board shows the verdict, the discrepancies in words and the button. The comparison is against the MBOM; a direct comparison
with the engineering BOM is the BOM module's own compare.

### Operators (FR-029)

`GET /operators/utilization` now also gives each operator's **availability** (available, working, or the state of their resource), their **skills** and their **qualified machines**. A machine may
name the skills it takes to run it (skills belong to operator and machine resources); an operator is qualified on a machine when they have every skill it asks for. A machine that asks for no
skill is open to everyone and is not listed against anyone. The **Operators** page (Production menu) shows it with the period's utilization, what each operator is doing now, and setup, run and idle
time; an operator with no activity shows 0%.

**Service in the thread and the AI sync.** A service request is a thread node (Manufacturing stage) with edges `mes.service.services` (to the unit it is for), `mes.service.installs` and
`mes.service.removes` (the lots and serials put in and taken out), so a walk from a serial or a lot finds every service that touched it. It is forwarded to the AI platform with three more event types
(41 in all), as an allowlist (unit, state, times, parts put in and taken out; not the description, customer reference, notes or who did it), is a graph entity `mes_service_request` with edges
`MES_SERVICES`, `MES_INSTALLS` and `MES_REMOVES`, counts in the drift check (a cancelled request is archived there and not counted), and is sent by the backfill.

### Procurement (FR-036)

The steps from "we need to buy this" to a purchase agreement in the customer's ERP, in generic terms (the specification's example names a client and an ERP; the code names neither).
**Vendors** are candidates until someone with `iam.procurement.vendor-approval:execute` qualifies them; suspending or disqualifying needs a reason. A **sourcing event** (`SRC-000001`...) goes
`DRAFT` (scope of work, what to buy, invite **qualified** vendors, a bids-due date) -> `RFP_ISSUED` (bids recorded: a unit price for every item, a currency and lead time; the total is worked out;
a bid can be replaced; a bidder can decline) -> `UNDER_REVIEW` (bidding closed; every bid gets a **technical review**, acceptable or not with a score and a note, and a **commercial review**;
among the acceptable bids the cheapest is ranked 1) -> `RECOMMENDED` (the letter of recommendation names one technically acceptable bid, and only once every bid is reviewed) -> `APPROVED`
-> `AWARDED`. An approver can send a recommendation back to review with a reason; a cancel needs a reason and is possible until it is awarded.

**Separation of duties:** approving, returning a recommendation and qualifying a vendor need the approval permission (`iam.procurement.vendor-approval:execute` for vendors, `iam.procurement.sourcing-approval:execute` for sourcing; see `docs/PROCUREMENT.md`), and **the person who recommended cannot approve**. **Awarding** makes the
**purchase agreement** (`PA-000001`...) from the recommended bid at that bid's prices. **The ERP:** nothing here calls a particular ERP. Sending the agreement publishes
`MesPurchaseAgreementChanged` (status `SENT`, with vendor, lines, prices, total, currency and terms) on the event bus, where the integration framework routes it; when the ERP has executed it,
`confirm` records the ERP's own reference (`EXECUTED`). Vendors, sourcing events and agreements are found in search and follow department rules. **Since the procurement module (2026-12-04) these records and their permissions belong to it: `docs/PROCUREMENT.md`.** The old `/api/v1/mes-core/vendors`, `/sourcing` and `/purchase-agreements` paths answer for one more release; existing grants on `iam.mes-core.procurement*` were copied once.
The **Procurement** page (Procurement menu) walks through all of it: sourcing, vendors, purchase agreements.

**Tested and hardened (2026-12-03, `server/tests/mes-core-procurement-flow.test.js`).** The flow was run end to end the way a plant would run it, and these were added:
- **From a shortage.** `POST /sourcing/from-shortages { work_order }` drafts a sourcing event from what an order is short of (the inventory view: required against stock and what was issued). Items already
  on a live sourcing event for the same order are left out and listed, so nothing is bought twice; an item the BOM names but nobody has set up is listed as `not_set_up`.
- **Deadline.** A bid after the due date is refused (`409`); `POST /sourcing/:ref/extend { bids_due, reason }` gives bidders more time (later than the old date, in the future, with a reason; audited).
- **Comparison.** `GET /sourcing/:ref/comparison`: one row per item with every vendor's unit price (lowest marked), one row per vendor with total, how far above the cheapest, lead time and both
  reviews, and the invited vendors who did not bid. Prices are compared only among bids in the same currency.
- **Two people at once.** A change of status applies only to the status the caller saw: approving and returning at the same moment, or two awards, give one winner and a `409` for the other
  (before, both could pass the check; the second award could fail with a number-allocation error). Awarding also re-checks that the winning vendor is still qualified and the bid still acceptable.
- **Goods received.** `POST /purchase-agreements/:ref/receipts { item, lot_number, quantity, location? }` on an **executed** agreement receives a lot (supplier reference = vendor and agreement) and,
  with a location, puts it in stock; more than is still to arrive on a line is refused; `GET .../receipts` shows ordered, received and open per item and the receipt status
  (`NONE`, `PARTIAL`, `COMPLETE`). Items must be lot-tracked.

Not built: vendor self-service bidding (bids are recorded by procurement staff), document attachments on a sourcing event, ranking across currencies, over-receipt tolerance. Vendors, sourcing events and agreements are in the digital thread and the AI sync (next section). Whether the generic flow matches the customer's real process is still for the customer to confirm; it follows the six steps of the specification's diagram.

### Dispatch lists (FR-026)

An **order** (work order) is what is to be made; a **dispatch list** (`DSP-000001`...) is what is sent out: the finished goods of one or several orders going to a customer
(owner's definition, 2026-12-03). One order can be sent in several lists (partial shipments), and one list can carry goods of several orders. A list has a customer (an
order's customer is used when none is given), a customer reference, a ship-to address, a planned date, a carrier and a tracking reference, and **lines**: a serial number (a unit
the order made, **FINISHED**) or a lot with a quantity (a lot the order produced, available).

`DRAFT` (lines are added and taken off) -> `READY` (frozen; only carrier and tracking can still change; can go back to draft) -> `DISPATCHED` -> `DELIVERED`; a draft or ready list
can be `CANCELLED` with a reason, a list that has gone out cannot. Rules, checked under a row lock on the goods: **a unit is on one list that is not cancelled**, a lot's quantity on
open and dispatched lists together cannot exceed what the lot made, and at dispatch every line is checked again (a unit scrapped or a lot quarantined since stops the dispatch and
nothing is drawn down). **Dispatching draws the lots down** (a lot at 0 becomes `CONSUMED`); a serial stays `FINISHED`, because a unit in the field is what service works on later.
`GET /work-orders/:ref/finished-goods` shows an order's totals (ordered, made, on open lists, dispatched, free, still to make), each unit as free / on a list / sent, each lot's
quantities and the lists the order feeds. Lists belong to the creator's department, are found in search, and publish `MesDispatchListChanged`. Permission:
`iam.mes-core.dispatch`. The **Dispatch** page (Production menu) picks goods from an order into a new list and walks a list to delivery.
Dispatch lists are in the digital thread and the AI sync (see "Dispatch and procurement in the thread and the AI sync" below). Not built: returns of goods that went out, and shipping documents (packing list, delivery note) as printable output.

### Dispatch and procurement in the thread and the AI sync

**Digital thread.** Dispatch lists, vendors, sourcing events and purchase agreements are thread nodes (Manufacturing stage), each a protected record, so a walk shows a node only to someone who
could open it. Edges: `mes.dispatch.carries` (list -> the lot or serial on it) and `mes.dispatch.fulfils` (list -> the work order whose goods it carries; a cancelled list is not on the thread),
`mes.sourcing.for` (event -> work order), `mes.sourcing.buys` (event -> item), `mes.sourcing.invites` (event -> vendor), `mes.agreement.awards` (agreement -> its event),
`mes.agreement.with` (agreement -> vendor), `mes.agreement.received` (agreement -> a lot received against it), and `mes.work-order.documents` (work order -> the drawing or specification
item linked to it). So from a serial one finds the list it left on, from an order the lists, the purchases made for it and its drawings, and from a received lot the agreement it arrived on.
(A provider returns only edges that touch the nodes it was asked about: the engine remembers every edge it has seen and would otherwise never offer a remembered edge again when its other end is expanded.)

**AI sync.** Five more event types go to the AI platform (`MesDispatchListChanged`, `MesVendorChanged`, `MesSourcingEventChanged`, `MesSourcingBidReceived`, `MesPurchaseAgreementChanged`), as allowlists:
a dispatch list sends customer, reference, status, carrier, dates and its lines (item, serial or lot, quantity, order), **not** the ship-to address, notes, tracking reference or cancel reason; a vendor sends code,
name and status, **not** contacts or notes; a sourcing event sends its lines, bidders, and per bid the vendor, total, currency, lead time and the outcome of both reviews, **not** the scope text, notes, scores or the letter
of recommendation; an agreement sends vendor, event, total, lines with prices and received quantities, the ERP reference and the received lots, **not** the terms. The work order's snapshot now lists its linked documents
(item number and kind); linking or removing one republishes the order. On the AI side they are graph entities `mes_dispatch_list`, `mes_vendor`, `mes_sourcing_event` and `mes_purchase_agreement` with edges
`MES_CARRIES`, `MES_FULFILS`, `MES_SOURCES_FOR`, `MES_INVITES`, `MES_AWARDS`, `MES_WITH_VENDOR` and `MES_RECEIVED`; a record waits until what it points at has arrived; a cancelled list is archived (its edges are removed
first, because an archived entity is hidden from the graph service). They count in the drift check (a cancelled list, sourcing event or agreement and a disqualified vendor are archived there and not counted), and
the backfill sends vendors, sourcing events, agreements and dispatch lists after the records they point at. Not synced: bid prices per line, document files.

### Service and maintenance (FR-037)

A **service request** (`SVC-000001`...) is work on a unit that is already in the field: one of the serials the factory made, which must be **finished**. Its life is
`OPEN` -> `PLANNED` (a time, an assignee, a note) -> `IN_SERVICE` -> `COMPLETED`; an open, planned or untouched in-service request can be `CANCELLED` with a reason. While a request is in
service the technician records **actions**: replace a part (what came off, what went in), add one, remove one, repair, inspect (these two need a note), each with minutes and a position
(find number). A part put in from stock is drawn down like any consumption: a lot by quantity under a row lock (not quarantined, not expired, enough left), a serial whole (it must be a
finished unit and becomes consumed); the unit being serviced cannot be a part of itself. Completing needs at least one action.

A request can instead be a **maintenance request for one of the factory's own machines** (migration 0038): give `machine` (its code) or `resource_id` instead of the unit. Any
machine, tool, fixture or gauge that is not retired can have one (an operator cannot); a request names a unit or a machine, never both. It belongs to the machine's department, has
the same life and actions, and has no as-maintained record. The list filters by `kind=unit|machine` and `machine=<code>`, search finds it by the machine's code, the report counts
`machines`, the thread links it to the machine (`mes.service.maintains`) and the AI sync carries the machine's code and name.

The unit's **as-maintained record** (`GET /serials/:ref/as-maintained`) is what its work order consumed (the as-built) changed by the service actions since, oldest first: parts fitted
appear as `service`, parts taken off are listed with the request that did it, and actions of a request still in service are marked pending. `GET /service/report` adds up a period
(default 90 days): requests by status, average wait before work starts and time in service, work minutes, parts fitted most and items serviced most. Requests belong to the
department that owns the serial, are found in search, and publish `MesServiceRequestCreated`, `MesServiceRequestChanged` and `MesServiceActionRecorded` (they are in the digital thread and the AI sync, see below); the lot or serial a part came from is re-published so its copies follow. Permission: `iam.mes-core.service`.
The **Service** page (Production menu) has the requests with filters, a form to log one, the detail with plan / start / record work / complete / cancel, a unit's record, and the report.
Not built: spare-part *procurement* (that is FR-036's purchase agreements), a service plan template per product, and customer-facing intake (a customer cannot log a request themselves).

### Authoring: plans and work orders

The **Plans** page (Production menu, `web/src/pages/PlansPage.jsx`) is where a product's process is written. It lists plans (latest revision by default, with status and search), starts one (code, name, the item
it makes, the MBOM revision's number), and for the chosen plan shows its status, revisions and operations. On a **draft** you add operations (a name, a work centre chosen from the factory tree, setup and run
minutes, instructions, whether it is inspected and whether it makes the item), and for each operation what it **needs** (a resource type with an optional operator skill and quantity, or a named resource), the
**dimensions to measure** (reference, limits, unit, required or not) and the **steps for the operator** (text, safety, required, a document); MBOM lines not yet assigned to an operation are listed
with a selector to assign them. **Release** freezes the revision; a released or superseded revision can be **revised** (a new draft is made and opened) or marked obsolete; a draft can be deleted. The server
checks every rule (every operation at an active work centre, a skill only of an operator, a frozen plan) and its refusal is shown plainly.

On the **Production board**, **New work order** makes a draft from a released plan (quantity, name, customer, reference, due, start and end dates, priority), **Drafts** lists orders not yet on the floor, and the
work order detail has **Release to the floor** and **Cancel work order** (with a reason) for an order that has not started. Scheduling stays on the Schedule page. The **Setup** page (`/mes-setup`) holds what the rest is configured by: for a chosen factory node its **shifts** (code, days, hours, break; activate, deactivate, delete) and **closed dates**
(a node without shifts is available round the clock); the **activity kinds** that give an operation its rules (dimensions must be measured, signed off at the end); and the **stock locations**. Not authored on
a page: MBOM and BOP themselves (the BOM module).

### Factory page and floor plan (FR-018)

The **Factory** page (Production menu, `web/src/pages/FactoryPage.jsx`) shows the tree of sites, areas, floors, lines and cells. For the node you pick it has five views: **Layout**, an
isometric ("3D") floor plan of the node and everything below it, with the node highlighted (click a box, or the tree, to move around; a machine means the cell it stands in);
**Resources**; **KPIs** (the node's machines, from the analytics); **Availability** (running share and current state of its machines over the last 24 hours, for machines that send
their state); and **Edit** (add a node or a resource under the selected one, and place things on the plan).

The plan is drawn from each node's and resource's saved place, `metadata.layout` = `{ x, y, w, d, h? }` in metres from the corner of the parent. The server checks it (numbers, a footprint
above zero, no unknown fields) so the view never guesses. Anything without a place is laid out automatically in rows, so a factory with no geometry still gets a readable plan. Every
box is a button with a text label and a list of the plan's contents sits under it, so the plan is not colour- or mouse-only. A node with children, resources or operations still cannot
be deleted. The 3D here is an isometric projection in SVG, not a game engine: it shows layout, containment, status and selection, not walk-through.

### Analytics

`GET /analytics/production` adds up the executions that **ended** in a period (default the last 30 days, at most 366; `from`, `to` as dates or instants) and groups them
by `day`, `machine`, `operation` or `work_order` (`group_by`; filters `work_order`, `operation`, `machine`). Each line has the executions, accepted and rejected, **yield**
(accepted / made), elapsed, run, pause and downtime minutes, and the OEE parts:

| Figure | Definition |
|---|---|
| planned time | elapsed time less BREAK pauses |
| availability | run time / planned time (run time = elapsed less every pause; setup, waiting for material or machine, maintenance and other pauses are downtime) |
| performance | ideal time / run time, at most 1 (ideal = the plan's run minutes per unit x units made) |
| quality | accepted / (accepted + rejected) |
| OEE | availability x performance x quality; empty when a part cannot be worked out (no time, no standard, nothing made) |

The answer also has `downtime`, the minutes and count per pause reason (a Pareto), `scrap`, the rejected quantity per reject reason (case-insensitive), and `totals`. Everything comes from what operators recorded (or the terminal stamped),
not from machine events, so a plant that is not automated gets the same figures. A machine's line counts an execution once for each machine it used. Only executions the caller
may read are counted (department rules); an answer stops at 20,000 executions and says `truncated`. Operators are not a grouping: this is about the process, not the person.
Trends are the `day` grouping. The **Analytics** page (Production menu, `web/src/pages/AnalyticsPage.jsx`) shows it: period and filters, totals (OEE with a word for its band, yield, availability, performance, downtime), the biggest loss, a table per group, downtime and scrap by reason, and OEE by day as bars with the figure beside each. Not built yet: targets.

### AI assistant tools

The Copilot can answer shop-floor questions through three read-only tools (`ai-platform/apps/ai-api/.../enterprise_tools.py`). Like the other enterprise tools they call the MES
endpoints **with the asking user's own session**, so permissions and department rules are applied by the enterprise, and a user without the permission is refused before any call:

| Tool | Calls | Needs | Answers |
|---|---|---|---|
| `mes.analytics` | `GET/POST /service/requests`, `.../:ref/plan`, `/start`, `/actions`, `/complete`, `/cancel`, `GET /service/report`, `GET /serials/:ref/as-maintained` | service and maintenance (FR-037) |
| `GET /analytics/production` | `iam.mes-core.execution:read` | OEE, yield, downtime and scrap by reason for a period (`days`, up to 366), grouped by day, machine, operation or work order |
| `mes.production_status` | `GET /wip` | `iam.mes-core.work-orders:read` | work orders on the floor: status, progress, current operation, due date, overdue |
| `mes.trace` | `GET /trace/lots/:ref`, `/trace/serials/:ref` | `iam.mes-core.identities:read` | both directions for a lot or serial: what went into it, which work orders used it and what they made (recall scope) |

The tool is chosen by keywords in the question (OEE, scrap, downtime, work order, overdue, recall, lot number ...). The answer reaches the model as a bounded summary (at most the
configured number of rows, free text cut) and **never names operators**: what was done, not who did it. Tools for the agent platform's registry are not part of this step.

**Actions.** Two MES actions join the Copilot's controlled actions (`enterprise_actions.py`): `mes.request_material` (a material request for a work order: lines of item and quantity, at most 20,
validated up front) which the assistant may *propose*, and `mes.release_work_order`, which only a person may propose. Nothing runs on a proposal: a **different authorised person approves**
the exact operation, and the write is made with the *approver's own session*, so the enterprise applies its permissions, department rules and audit trail. A release is checked against
the work order's current status just before the write (it must still be a draft), so an old approval cannot act on an order that has moved on.

### AI sync

The four record types are forwarded to the AI platform through the same signed bridge as PDM, BOM, change and quality
(`docs/AI_SYNC_DESIGN.md`): the first 24 event types (`Mes*`; calendar changes and hand-made bookings are left out: planning detail the AI does not model; a work order that starts or completes is re-sent with its new status), a bounded snapshot per event, a backfill, and a projection on the AI side into the knowledge graph.

**Snapshots** (`server/services/ai-sync/snapshots-mes.js`) are explicit allowlists. A node carries its code, name, type, status, time zone
and parent code; a resource its code, type, status, maker, model, serial number, capacity, skills and node code; a plan its code,
revision, status, MBOM revision and BOP (by number), work centres, named resources and operations (sequence, code, name, work centre,
times, inspection flag); a work order its number, status, quantity, priority, due date, reference, plan revision, booked resources and
operations with planned times. **Never sent:** free-form metadata, operation instructions, cancel reasons, user ids. Plans and orders
are cut at 100 operations (`operations_truncated`), well inside the 64 KB wire limit. A delete event carries only what the AI needs to
archive its copy.

**On the AI platform** each record becomes a graph entity of its own type (`mes_factory_node`, `mes_resource`, `mes_process_plan` keyed
`CODE@revision`, `mes_work_order`), with these relationships, kept equal to the snapshot (a changed snapshot adds the new edges and
removes the stale ones):

| Relationship | From -> to |
|---|---|
| `mes_contains` | factory node -> child node |
| `mes_located_at` | resource -> node |
| `mes_builds` / `mes_follows_bop` | plan -> MBOM / BOP (the BOM engine's headers, already synced) |
| `mes_performed_at` / `mes_requires_resource` | plan -> work centres / named resources |
| `mes_executes` / `mes_books` | work order -> plan revision / booked resources |

Enterprise statuses map to graph states (a superseded or obsolete plan is `obsolete`, a retired resource `archived`, a cancelled order
`inactive`) and the real status is kept in the properties. A record whose target has not arrived yet (a resource before its node) is
retried, and nothing is half-written; a record deleted in the enterprise is archived in the graph, not forgotten. The owning department
travels in the snapshot and is recorded for each entity, so the AI platform applies the same department scope as the enterprise (the
scope the AI API fetches from `/api/v1/access/scope` already lists the MES record types, because it follows the access registry).

**Backfill** sends nodes, resources, plans and work orders (in that order, after the BOM headers they refer to) with stable event
references, so a re-run is a no-op for unchanged records. Tenants are subscribed to the new event types by
`ensureAiSyncSubscriptions`, as for the others.

**Genealogy in the AI sync.** Lots, serials and executions are forwarded too: 35 `Mes*` event types in all (`MesLot*`, `MesSerial*`, `MesExecutionStarted/Ended/Signed/Amended`,
`MesMaterialConsumed`). Using a lot or finishing/using a serial publishes `MesLotUpdated` / `MesSerialUpdated`, so the AI copy keeps the right quantity and status. Snapshots are
allowlists: a lot (item, number, source, quantities, expiry, supplier reference, work order, the lot it was split from), a serial (item, number, status, work order) and an execution
(work order, operation, kind, times, quantities, whether signed, and the lots and serials it used). No operator, notes or reasons are sent. On the AI side they are graph entities
`mes_lot` (keyed item:lot), `mes_serial` (keyed item#id, so a renumber updates the same entity) and `mes_operation_execution` (EX-id), with edges `MES_PRODUCES` (work order to lot or
serial), `MES_PERFORMS` (execution to work order), `MES_CONSUMES` (execution to lot or serial) and `MES_SPLIT_FROM` (lot to lot); a record that points at one not yet projected waits and
is retried. They carry their owner department, so the AI's answers respect department scope. The backfill sends lots, serials, then executions after the work orders. The **drift check** (`npm run ai-sync -- drift`) now counts the seven MES kinds (nodes, resources, plans, work orders, lots, serials, executions) on both sides; a retired resource or a
scrapped lot is archived on the AI side and is left out of both counts. Pauses,
measurements, stock movements, material requests, quality books and machine events are not synced.

### Execution

Step E1 of `docs/MES_EXECUTION_PROPOSAL.md`: an operator doing a work order operation, from Start to End.

**The operator's work list** (`GET /my-work`): the operations assigned (booked) to the signed-in operator on released work orders, soonest first.
Each shows the **raw material** (the consumed MBOM lines with the quantity this order needs), the **machine and tools** booked, the **work
centre**, the **work instructions** (the operation's text), how many are left to make, whether it is ready, and the execution the operator has open.

**Starting** (`POST /work-orders/:ref/operations/:op/executions`): the signed-in user is the operator, always. The work order must be released
or in progress and the operation pending or in progress. The operator must be the one assigned to the operation and the operation must be ready
(its machine, tools and an operator booked; the readiness of scheduling). A supervisor holding `iam.mes-core.supervision:execute` can override
with `override_reason`; the supervisor is then the operator of record, and the override is audited and stays on the execution. A machine is used by
one open execution at a time and an operator has one open execution at a time (the database enforces the second, so two simultaneous starts cannot both
succeed). The first start moves the work order to `IN_PROGRESS`.

**Time**: Start and End are stamped by the server (UTC, to the second), never by the device. An execution lasts at least a second. Durations are
shown as hours and minutes (`2h 05m`) next to the minutes. An execution still open after 12 hours (`MES_EXECUTION_OPEN_LIMIT_HOURS`) is flagged
`overdue`, never closed on its own; a supervisor can end it, with a reason.

**Quantities** (`POST /executions/:id/end`: `accepted`, `rejected`, `reject_reason`): an operation receives what the previous one accepted (the work
order quantity for the first). Accepted plus rejected may not exceed what is left to account for. A rejection needs a reason, and the response suggests
a non-conformance (the non-conformance itself comes with the quality additions). The operation completes when all its quantity is accounted for, or
when the operator closes it short (`complete: true` with `short_close_reason`); the work order completes with its last operation. A **rework**
execution (`kind: REWORK`) works on what was rejected; what it accepts counts towards the operation's accepted total and flows to the next operation,
and it does not reopen a completed operation. Every execution is kept: totals are the sum of all of them, and an ended execution is never edited.

**Utilization** (`GET /operators/utilization`): per operator, the time spent executing, the time their calendar offered, the idle time between,
and the percentage; an operator with no activity shows 0. Setup time is its own figure (pauses, step E6a).

Executions are records of their own (`mes_operation_execution`, `iam.mes-core.execution`) following the work order's department, so an operator needs
only that permission, not the right to read or change work orders.

### Tracking, serials and lots

Step E2 of `docs/MES_EXECUTION_PROPOSAL.md`. A **serial** is one unit with its own number; a **lot** is a quantity of interchangeable parts under one
number (ten nuts can be one lot).

**How an item is tracked** (`GET/PUT /items/:ref/tracking`, `GET /tracking`; permission `iam.mes-core.tracking`; the item must be readable): `NONE`
(the default), `SERIAL` or `LOT`, with an optional `shelf_life_days` (a lot made or received gets an expiry that many days on) and, for serial
items, a `serial_pattern` such as `{item}-{yy}-{seq:4}`. Tokens: `{item}`, `{yy}`, `{yyyy}`, `{wo}` and `{seq:N}` (zero-padded, default 5); `{seq}` is
required and comes from a counter in the database (one atomic UPDATE), so two operators generating at once never get the same number. The mode cannot
change once serials or lots of the item exist.

**Which operation records them**: a plan names the item it makes (`item` on create or update; by default the item the MBOM belongs to, if any) and
one operation of the plan is flagged `produces_item` (at most one). Releasing a plan whose item is tracked and which has no flagged operation flags the
last one. The work order copies the item and the flag.

**At End** of the producing operation, what was accepted gets its identities, in the same transaction (so an End never completes with its
identities missing; a refusal leaves the execution open):
- `SERIAL`: `serials: [..]` (entered or scanned) or `generate_serials: true` (from the pattern); exactly one per accepted unit, accepted must be whole,
  unique per item (stored upper-case). They are `IN_PROCESS`, and become `FINISHED` when the work order completes.
- `LOT`: by default one lot per work order, `LOT-<work order number>`, which later executions of the same order add to; or `lots: [{ lot_number,
  quantity, expires_on }]` that add up to what was accepted (for example one lot per pallet).
- `NONE`, or an operation that does not produce the item: nothing is recorded, and sending identities is refused rather than ignored.
The response of End carries the `serials` and `lots` created or extended.

**Received lots** (`POST /lots`): input material arriving (for example nuts and bolts) is a lot with source `RECEIVED`, a supplier reference and an
expiry (given, or from the item's shelf life). `PATCH /lots/:ref` quarantines, releases or scrap a lot and changes its expiry or notes; its quantity
changes only by stock movements (inventory, E4). Lots list with `expired=true` and `expiring_before`; a lot past its expiry shows `expired: true`.
Refusing an expired lot where it is consumed (with the permissioned, audited override the owner chose) comes with consumption (E3).

Lots and serials are protected records (`mes_lot`, `mes_serial`, permission `iam.mes-core.identities`) owned by the department of their work order
(or of the creator, for a received lot). `GET /lots`, `/lots/:ref`, `/serials`, `/serials/:ref` and `GET /work-orders/:ref/identities` read them.

### Genealogy

Step E3 of `docs/MES_EXECUTION_PROPOSAL.md`: what each execution used, the as-built record, and the trace.

**Recording material** (`POST /executions/:id/consume`): while an execution is open its operator records the **lot** used (`lot_id`, or `item` +
`lot_number`, with `quantity`) or the **serial** used (`serial_id`, or `item` + `serial_number`; consumed whole). A lot must be `AVAILABLE` with enough
left (it is drawn down under a row lock, so two operators cannot take the same quantity; at 0 it becomes `CONSUMED`); a serial must be a finished unit
and becomes `CONSUMED`. A work order cannot consume the item it makes. Only the execution's operator records its material.
**Expiry gate**: a lot past its expiry is refused, unless the caller holds `iam.mes-core.expiry-override:execute` and gives
`expiry_override_reason`; that use is audited as `mes.consume.expired_override` and the reason stays on the record. `GET /executions/:id/consumption`
and `GET /work-orders/:ref/consumption` list what was used.

**As-built against the MBOM** (`GET /work-orders/:ref/as-built`, FR-012): each MBOM line with the quantity the order needs, what was consumed (by
lot or serial), and `MATCH`, `SHORT`, `OVER` or `NOT_USED`; items consumed that are not in the MBOM; `matches` when everything agrees.

**Trace** (`GET /trace/lots/:ref`, `GET /trace/serials/:ref`; `:ref` is an id, or a number with `?item=`): both directions in one answer.
`forward` is where it went (the work orders that used it, with their quantities, what those made, and where that went in turn); `backward` is what
went into it (the work order that made it and what that consumed, and so on). Chains are followed up to 8 work orders deep. Every node is shown only
if the caller could open that record; a work order, lot or serial outside their reach is left out, not named.

The link is the work order: a consumption belongs to the output of its work order, not to one unit of it (the system does not ask the operator which
unit received which nut). So the trace of a unit includes everything its order used.

### Inventory

Step E4a of `docs/MES_EXECUTION_PROPOSAL.md` (serial renumbering, splitting a lot and barcode scan are E4b).

**Locations and the ledger** (`iam.mes-core.inventory`): a *stock location* (`/stock/locations`, code unique per customer, optionally at a factory node) is a
protected record owned by a department. Every receipt, issue, return and adjustment is a signed row in the ledger and is never edited; **on hand** is the sum
per item, lot or serial, and location (`GET /stock`, `GET /stock/movements`). `POST /stock/receipts` puts a lot, a serial or an untracked item into a location
(a lot cannot be placed beyond its initial quantity; a serial once). `POST /stock/adjustments` is a signed correction with a reason. Neither an issue nor an
adjustment can take a location below zero: the location row is locked while the balance is read, so two simultaneous issues cannot both succeed.

**Material requests** (`iam.mes-core.material-requests`, record `mes_material_request`): a work order's request, `MR-000001`, with lines `{ item, quantity }`.
`SUBMITTED`, then `approve` (or `reject` with a note) to `APPROVED`; `POST /material-requests/:ref/issue` takes stock from a location line by line (lot or
serial where the item is tracked, a quantity up to what is still to issue) and the request is `FULFILLED` when every line is issued. An issue is all or
nothing. An expired lot is refused unless the caller holds `iam.mes-core.expiry-override:execute` and gives `expiry_override_reason` (audited, stored on the
movement); a quarantined or scrapped lot is refused. A request can be cancelled until anything has been issued. These states are the module's own; they do
not run through the platform workflow engine (the same difference as work orders).

**Returns** (`POST /stock/returns`): material issued to a work order and not used goes back to a location, with a reason, up to what is outstanding
(issued less returned less consumed). A scrapped or consumed lot cannot be returned.

**Readiness**: an item marked `stock_controlled` (set with the item's tracking) must have been issued to the work order, net of returns, in the quantity the
order needs before an operation that consumes it can start; the readiness answer lists each line (`required`, `issued`) and adds a blocker. Items that are not
stock controlled are not checked, so nothing changes for a customer that does not use inventory. A supervisor override at Start still applies.

**Inventory view** (`GET /inventory?work_order=` or `?mbom_revision_id=`, FR-020): per MBOM line the quantity required (per-unit quantity times the demand: the
order, or every open order built from that MBOM revision), inventory quantity (on hand in the locations the caller may see), requested quantity still open,
issued quantity (net of returns) and a `shortage` flag with `short_by` when required exceeds issued plus on hand.

Issuing moves stock to the work order; it does not change a lot quantity_remaining, which counts what is not yet consumed. Recording consumption does not
yet require that the lot was issued (a controlled item is checked at Start instead).

### Identity at stock

Step E4b of `docs/MES_EXECUTION_PROPOSAL.md`.

**Renumbering** (`POST /serials/:ref/renumber`, AR-12): a `FINISHED` unit can be given a new serial number with a reason. The old number is kept
(`previous_numbers` on the serial) and still finds the unit: in the serial list search, in a trace (`/trace/serials/OLD?item=`), in a scan and when it is
issued or used. A number already used for the item, current or previous, is refused, and so is renumbering a unit that is not finished.

**Splitting a lot** (`POST /lots/:ref/split`, `lot_number` and `quantity`): the quantity moves to a new lot with the same item, source, expiry, supplier and
status; the source loses it (initial and remaining), and at least some must stay. If the lot has stock in locations, `location` says which one the part is in
and the ledger moves it (an adjustment out of the source and a receipt into the new lot, with a reason). The new lot records `split_from_lot_id`, so a trace
of the parent lists the part split off (`split_into`) and a trace of the new lot shows `split_from`: a recall of the parent includes it.

**Labels and scans**: `GET /lots/:ref/label` and `GET /serials/:ref/label` give the text a label carries (`LOT:<item>:<lot>`, `SER:<item>:<serial>`), and
`LOC:<code>` and `ITM:<item>` name a location and an item. `POST /scan { code }` resolves what a scanner read to the record, where it is held and, for a lot,
whether it is expired (with a warning); a code it does not know is rejected (404), never ignored. With `action: "receive"`, `location` (`LOC:<code>` or the
code) and `quantity`, a scan of a lot or serial also records the put-away. The scanner hardware and the barcode format on printed labels are the customer's
choice; the API takes the text the scanner decodes.

### Quality: measurements and inspection reports

Step E5a of `docs/MES_EXECUTION_PROPOSAL.md` (buyoff signatures, signed amendments and the non-conformance link are E5b).

**Activity kinds** (`/activity-kinds`, permission `iam.mes-core.plans`, AR-04): the customer's own list of kinds of work (machining, assembly,
inspection, packing ...), each with capture rules `requires_measurements` and `requires_buyoff`. An operation names a kind (`activity_kind`), which must exist
and be active; the work order copies it. A plan cannot be released while an operation of a kind that requires measurements has no characteristics.
(`requires_buyoff` makes the operator sign at End, see Buyoff.)

**Characteristics** (`/process-plans/:ref/operations/:op/characteristics`, FR-030): what an operation measures: a drawing dimension `ref`, `zone`,
`nominal`, `min`, `max`, unit and whether it is `mandatory`. `min` must not exceed `max`, `nominal` must lie between them. They belong to the plan: edited while
it is a draft, frozen when released, copied by a revision.

**Measurements** (`POST /executions/:id/measurements`, `characteristic` and `actual`, optional `sample` label and `note`): the operator of an open execution
records an actual; the server stamps the time and the inspector, computes the **deviation** from the nominal (the middle of the limits when there is none) and
whether the value **conforms** (within min and max). Measurements are never edited; a new one is added. `GET /executions/:id/measurements` and
`GET /work-orders/:ref/operations/:op/measurements` list them with the nonconforming count and the mandatory characteristics still unmeasured. An operation
with mandatory characteristics is **not completed** (End with `complete`, or by accounting for all its quantity) until each has been measured; End reports
`nonconforming_measurements` and suggests a non-conformance when there are any, as it does for rejections.

**Inspection report** (`POST /work-orders/:ref/operations/:op/quality-book`, `GET /quality-books`, FR-031): a numbered report `INS-REP-000001` of an
operation's measurements, frozen at issue: the part, work order, quantity, stage, serial numbers, material used (lots and serials consumed), each
characteristic with its measurements, inspector and conformance, and a summary. Refused while a mandatory characteristic is unmeasured, and for an operation
with no characteristics. Reports are protected records (`mes_quality_book`, `iam.mes-core.quality-book`) owned by the work order's department, and
there is no way to change one: a later report is a new number.

### Buyoff, amendments and non-conformances

Step E5b of `docs/MES_EXECUTION_PROPOSAL.md`.

**Buyoff** (`POST /executions/:id/sign`, `GET /executions/:id/signatures`, FR-032): after an execution has ended, its operator signs it (`kind: OPERATOR`) and
quality signs it off (`kind: QUALITY`: someone other than the operator who holds `iam.mes-core.quality-signoff:execute`). A signature is the
signed-in user **re-entering their own password** (no drawn signature or biometrics); the server stamps the time. No signing for someone else, and a wrong
password counts against the account like a failed sign-in (5 in a row lock it for 15 minutes). One valid signature per kind. An **activity kind that requires
buyoff** is signed at End: the operator sends `password` with End, it is checked before anything is written, and a supervisor cannot end that work on the
operator's behalf.

**Amendments** (`POST /executions/:id/amendments`, `GET .../amendments`, AR-07): an ended execution is never edited. A supervisor (`iam.mes-core.supervision`)
amends its `accepted`, `rejected`, `reject_reason` or `notes` with a `reason` and their own `password`; the amendment keeps the original and the new values,
the execution then shows the new ones and the work order's balance follows, and **signatures given before the amendment become invalid** until given again.
Quantities can be amended only while the operation is still running (not completed), no later operation has executed, the execution is a normal one (not
rework), the total stays within what the operation received, and the operation does not produce serial numbers or lots for the accepted quantity.

**Non-conformance** (`POST /executions/:id/non-conformance`, `GET /work-orders/:ref/non-conformances`, FR-033): from an ended execution that rejected
quantity or measured out of tolerance, a non-conformance is raised in the **manufacturing-quality module** (an issue of type NONCONFORMANCE, with title,
description, severity, the work order and operation in its source reference and metadata). The quality module's own permission and department rules apply,
so the user needs `iam.manufacturing-quality.issues:create`; the link back is kept in `mes_execution_ncs`, and the work order lists its non-conformances with
their current status. Assignment, disposition, CAPA and workflow are the quality module's.

### Pause and resume

Step E6a of `docs/MES_EXECUTION_PROPOSAL.md` (AR-09). An execution keeps one Start and one End; a **pause** is time inside it that is not run time.
`POST /executions/:id/pause` (`kind`: `SETUP`, `WAITING_MATERIAL`, `WAITING_MACHINE`, `BREAK`, `MAINTENANCE`, `OTHER`, and a `reason`; a setup or break has a
default) and `POST /executions/:id/resume` are for the operator of the open execution, with both times stamped by the server (at least a second apart). One
pause is open at a time; ending an execution that is paused ends the pause with it. `GET /executions/:id/pauses` lists them.

An execution now reports `elapsed_minutes`, `paused_minutes`, `setup_minutes` and `run_minutes` (elapsed less pauses; `duration` shows run time). Operator
utilization reports run time without the pauses, `paused_minutes` and `setup_minutes` (the pauses of kind SETUP) as their own figures, and idle time
as the available time not spent running or paused; the utilization percentage is run time over available time. Machine downtime and machine events come
with the intake (step E6b).

### Manual time entry and machine events

Step E6b of `docs/MES_EXECUTION_PROPOSAL.md`. Two ways of getting time and counts in, for a shop that is automated and one that is not. **Operators
always start and end their own work; machine events never do it for them.**

**Entering times by hand** (`POST /work-orders/:ref/operations/:op/executions/record`): for work that was done but not recorded as it happened (a paper
traveller, a terminal that was down). The signed-in operator gives `started_at` and `ended_at` (instants with a zone), the quantities as at End, and
`entry_reason`. Everything else is the same as a live Start and End: the operator must be assigned (or a supervisor overrides), the operation must be
ready, quantities must fit, a kind of work that requires buyoff needs the password, serials and lots are recorded. The execution is marked
`time_source: MANUAL` with the reason, so a report can tell server-stamped times from entered ones. The times may not be in the future, the span is at most
24 hours, and it may not overlap another execution of the same operator or of the machine; an entry that fails leaves nothing behind. (Live Start and End
are `time_source: SERVER`.)

**Machine events** (`POST /intake/events`, `iam.mes-core.intake:create`, up to 500 per request): the envelope is
`{ source, event_id, machine, type, ts, ... }` with `machine` the resource code of a MACHINE and `type`:
`STATE` (`state`: RUN, IDLE, SETUP, STOP, FAULT), `COUNT` (`good`, `bad`: what an operator types at a terminal uses the same, with source `operator`) or
`TELEMETRY` (`metrics`: `{ name: number }`, stored in the telemetry store). An event with the same `source` and `event_id` is accepted once; a redelivery is
reported as a duplicate. Each event is answered individually (`accepted`, `duplicate`, `rejected` with a reason); a rejected one is kept in
`mes_intake_rejects` (unknown machine, bad state, negative count, a time in the future or older than `MES_INTAKE_MAX_AGE_DAYS`, 30 by default, a machine the
poster's department does not reach). A STATE or COUNT is linked to the execution that was using the machine at that moment, so `GET /executions/:id`
shows `machine_counts` (good and bad counted by the machine) next to what the operator reports at End.
`GET /resources/:ref/machine-events` lists them; `GET /resources/:ref/availability` gives the minutes the machine spent in each state in a range, and the
share running.

**Bus**: the same envelope can arrive on the event bus. `drainIntakeQueue(bus, db, tenantId)` ingests what is waiting on the `mes-intake` queue of a bus adapter that
offers `drain` (the in-memory one does); the queue belongs to one customer, so the tenant is never read from a message. A broker adapter for Kafka
is not installed yet (E6c).

**Telemetry store** (`telemetry-store.js`): readings go to a store behind an adapter (`append`, `query`, `purge`, `describe`). The built-in `postgres` adapter keeps them
in `mes_telemetry` in the main database, which suits a small install and development; `GET /resources/:ref/telemetry?metric=&bucket=minute|hour|day` returns
the average, minimum, maximum and count per bucket. Another adapter is chosen with `MES_TELEMETRY_PROVIDER` and registered with `registerTelemetryProvider`;
the TimescaleDB adapter is E6c.

### Adapters: TimescaleDB and Kafka

Step E6c of `docs/MES_EXECUTION_PROPOSAL.md`. Both are optional and chosen by configuration; nothing else changes when they are switched on.

**TimescaleDB** (`MES_TELEMETRY_PROVIDER=timescale`, `MES_TELEMETRY_URL=postgres://user:password@host:5432/telemetry`, optional
`MES_TELEMETRY_RETENTION_DAYS`): sensor readings go to a separate database. On first use the adapter creates `mes_telemetry` as a hypertable with one-day
chunks, a unique index so a redelivered event is stored once, the series index, a compression policy for chunks older than 7 days (segmented by tenant and
metric) and, when asked, a retention policy. Set-up is repeatable (TimescaleDB refuses some statements on a compressed table, so the adapter checks before it
creates). Queries use `time_bucket`. The database holds readings only; every row and every query names the tenant. The extension must be available in
the database server: the `timescale/timescaledb` image has it; Amazon RDS for PostgreSQL has historically not offered it, so the AWS layout still
needs that checked (`docs/PLATFORM_SIZING_AND_ORCHESTRATION.md`).

**Kafka / Redpanda** (`provider: "kafka"`, `KAFKA_BROKERS`, `KAFKA_CLIENT_ID`, `KAFKA_SSL`, `KAFKA_SASL_USERNAME`, `KAFKA_SASL_PASSWORD`,
`KAFKA_SASL_MECHANISM`): the event-bus adapter registers at boot with the MES foundation. `publish` sends an envelope to its topic, `enqueue` sends to the topic named
for a queue, `drain(queue, limit)` takes what is waiting for this application's consumer group and commits it, and `health` reads the cluster. Delivery is at
least once; MES intake stores an event once per source and event id, so a redelivery is harmless. `drainIntakeQueue(bus, db, tenantId, { queue })`
ingests the `mes-intake` queue. Nothing polls the queue by itself yet: a scheduled job or a worker calls it (the screens and operations phase).

**Trying them locally** (throwaway containers, not the product's):
`docker run -d --name futureforge-test-timescale -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55433:5432 timescale/timescaledb:2.17.2-pg16` and
`docker run -d --name futureforge-test-redpanda -p 127.0.0.1:19093:19093 docker.redpanda.com/redpandadata/redpanda:v24.2.7 redpanda start --mode dev-container --smp 1 --memory 512M --overprovisioned --kafka-addr internal://0.0.0.0:9092,external://0.0.0.0:19093 --advertise-kafka-addr internal://127.0.0.1:9092,external://127.0.0.1:19093`, then run
`server/tests/mes-core-adapters.test.js` with `MES_TIMESCALE_TEST_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres` and
`MES_KAFKA_TEST_BROKERS=127.0.0.1:19093`. Without those variables the two real-server groups are skipped (CI has no such servers yet).

### Shop-floor terminal (screen)

The first MES page: **Production, Shop floor** (`/shop-floor`, shown when the customer's `mes_core` feature is available). It is the operator's terminal, built on
the execution API, so every rule is the server's; the page offers what makes sense and says plainly what went wrong.

- **Your operations**: the operations booked to the signed-in operator, as touch-sized cards (ready to start, not ready, running, paused). A shared terminal works
  because signing in is as oneself (a PIN or badge scan signs in as that user); there is no station login.
- **Opening one** shows the work instructions, the raw material to use, the machine and tools, and, when it is not ready, exactly what blocks it (a supervisor can
  start it anyway with a reason).
- **While running**: the run time (less pauses), Pause (setup, waiting, break ... with a reason where one is needed) and Resume, **Record material** (a lot and quantity, or
  a serial number), **Measurements** against each dimension with the limits and an immediate in or out of tolerance, and **End** with accepted and rejected (a reason for
  a rejection), serial numbers (typed or scanned, or generated when the item has a pattern), lots (or one lot for the work order), completing the operation (a reason when
  closing short), and the password when the kind of work is signed at End. Mistakes the page can see (a serial number missing, lots that do not add up, a mandatory
  dimension not measured) are shown before anything is sent.
- **Entering times by hand** for work that was not recorded live (marked as entered by hand, with the reason).
- **After End**: what was made (serial numbers, lots), what the machine counted, how many measurements were out of tolerance, **Sign off** with the password, and **Raise a
  non-conformance** when the server suggests one.

`GET /my-work` carries what the page needs: the kind of work and its rules, what the operation produces (item, tracking mode, whether serial numbers can be generated),
the characteristics with how many readings each has, and the material check. The pure logic (what to send, what to check first) is in `web/src/shopfloor/model.js` with
its own tests; the page is `web/src/pages/ShopFloorPage.jsx`. Still to come in the screens step: the work order and WIP board, the dispatch list, trace and stock
pages, a planner's schedule view, and offline capture (AR-10).

### Production board (screen)

**Production, Production board** (`/production`) is for planners and supervisors; it is read only and refreshes itself every half minute so it can stay open on a screen.

- **On the floor** (`GET /wip`): every released or running work order (soonest due first), with progress (what the last operation accepted against the order quantity),
  the operation it is at, a chip per operation (done, working, current, waiting) showing accepted of received and **who is working on it now**, paused or not, and the
  machine. Tiles show orders on the board, in progress, overdue and working now (counted across all matching orders, not only the page). Search by number, name or
  reference; "Overdue only". The server also filters by `status` (for example DRAFT) and by the caller's departments, as everywhere else.
- **Dispatch** (`GET /dispatch`): the operations scheduled today or in the next seven days, by day, with work centre, resources and planned time.
- **A work order in full** (click a row or a dispatch line): its operations and plan, **who did what** (each execution, running or ended, marked when the times
  were entered by hand), **what it made** (serial numbers and lots), **as built against the MBOM** (needed, used, from which lots; matches, short, over, not used; items
  used that are not in the MBOM), and its **non-conformances** with their status. Each part loads on its own, so one the user may not see, or one that fails, does not
  hide the rest.

Still to come: trace and stock pages, the planner's schedule view (drag to move an operation, FR-025), the AI answers, and offline capture (AR-10).

### Trace and stock (screens)

**Production, Trace** (`/trace`): find a lot or serial number by item and number, or by scanning or pasting its label (`LOT:ITEM:NUMBER`, `SER:ITEM:NUMBER`), or browse
lots and serial numbers (search, status, expired only) and open one. The result shows **where it went** (the work orders it was used in, with the units and lots
made from it and where those went in turn, and the parts split off it, with a count of what a recall reaches) and **what is in it** (the work order that made it, what
that used, and so on down to what was received from outside). A finished serial number can be **renumbered** (with a reason; the earlier numbers are listed and still
find the unit) and a lot **split** (new lot number, quantity, and the location when it is in stock). The trace shows only the records the user's departments can open.

**Production, Stock** (`/stock`): **On hand** (item, lot or serial number, location, quantity, expiry flagged), with forms to **receive** stock and to **correct** it (a
reason is required and stock cannot go below zero); **Movements**, the ledger with signs, filtered by item and kind; **Requests**, the material requests with approve,
reject (with a note), cancel, **issue** (a location and lot or serial number per line; the server refuses an expired or quarantined lot, or stock that is not there) and a
form for a new request; and **Against the MBOM**, the needs of a work order against what is on hand, requested and issued, with a shortage flagged.

Both pages check only the obvious mistakes before sending (a missing number, a quantity of zero, a missing reason); every rule is the server's, and its answer is shown as it
gave it. Still to come in the screens step: the planner's schedule view and offline capture.

### Schedule (screen)

**Production, Schedule** (`/schedule`, FR-025) is the planner's chart: a lane per resource (machines and operators, free ones too, so spare capacity is visible),
a bar per operation booked to it (an operation shows in each lane it books), over a day or a week in the planner's own clock, with earlier, later and today, and a
filter by kind of resource. Colours show pending, running and completed.

- **Move**: drag a pending bar sideways (it snaps to 15 minutes in the day view and an hour in the week view), or choose it and set the start and the resources. The server
  recomputes the end from the work centre's calendar, books every resource or none, and keeps the routing in order, so a clash or a start before the operation ahead
  changes nothing: the page says which resource is booked by which operation and when, and the bar goes back. An operation that has started or finished cannot be moved.
- **Place**: **To schedule** lists the pending operations of released work orders that have no start yet (`GET /schedule/queue`), most urgent first, with what each needs; choosing
  one opens the same editor with the plan's named resources already chosen. The server's warnings (starts outside the shift, runs into the next operation) are shown.
- **Unschedule** an operation from its editor.

The dispatch list now includes the id of each booked resource (the chart needs it to move an operation keeping its resources). Not built: an automatic scheduler or
finite-capacity suggestion, and a vertical drag to change resource (done in the editor).

### Offline capture (AR-10)

Shop floors lose their network, so the terminal keeps working. **On the device** (`web/src/shopfloor/offline.js`, `terminal.js`): while there is no network, what the operator does
(Start, Pause, Resume, record material, record a measurement, End) is kept in a queue in the browser's storage, in order, each action with its own id and the time on the device
clock; the page shows the operation as running (saved on this device), counts a saved reading as taken, and lists what is waiting. The last list of operations is kept too, so the
terminal opens with work even when it starts without a network (and says so). While anything is waiting, a new action joins the queue rather than going straight out, so the server
always sees the operator's actions in the order they happened. When the network returns (or on **Send now**, or every 30 seconds) the queue is sent as one batch. A saved End shows what
was entered; the serial numbers, sign-off and non-conformance come once it is sent. What the server refused stays on the screen with its reason and a Dismiss button.

**On the server** (`POST /terminal/batch`, `terminal.js`): the batch carries `operator_user_id`, `sent_at` (the device clock when it was sent) and the actions
(`client_id`, `type`, `device_time`, `payload`). The server works out how far the device clock is from its own (`now - sent_at`) and **corrects every action's time by that
difference**, so a terminal that is ten minutes slow still records the right times. Then:
- the batch must be for the signed-in operator (a shared terminal cannot replay one person's work under another's name; otherwise 403), and the device clock may not be more than a week away;
- actions are applied **in order** with the same rules as live ones (assignment, readiness, quantities, mandatory measurements, buyoff, serials); a later action names an execution
  started in the same batch as `client:<client_id>`; within an execution the times never go backwards (one that would is moved to the previous time and flagged `adjusted`);
- a time still in the future after correcting, or more than a week old, is refused, and so is a start that would begin before another execution of the operator ended;
- each action is **claimed** in `mes_terminal_actions` before it is applied, so sending a batch again is harmless (every action is reported as a duplicate) and two sends that overlap
  apply each action once: the second waits for the first. A refused action is reported with its reason and the actions that depend on it are refused too;
- executions started this way have `time_source: DEVICE`.

Not built: offline manual entry of times (needs the server), offline sign-off and non-conformance, and resolving a conflict automatically (a refused action is shown to the operator, who decides).

### Access

Both record types are registered with the access layer (`mes_factory_node`, `mes_resource`; resources `iam.mes-core.factory` and
`iam.mes-core.resources`; process plans: `mes_process_plan`, `iam.mes-core.plans`; work orders: `mes_work_order`,
`iam.mes-core.work-orders`). A user sees and changes the records of the departments their grants reach, nothing else: a record outside
their reach answers 404, one they can see but may not change answers 403. In the tree, a node whose parent the user cannot read is
shown at the top with `parent_hidden: true`. Nothing is granted automatically: give the roles the permissions as usual.

### API

Behind `/api/v1/mes-core` (also `/api/mes-core`), after authentication, metering, the customer's licence and the installation
entitlement. Open a customer with `PUT /api/v1/deployment/tenants/:id/modules/mes_core`.

| Route | |
|---|---|
| `GET /factory/tree` | nested tree of what the caller may read (`root=<ref>` for one subtree) |
| `GET/POST /factory/nodes`, `GET/PATCH/DELETE /factory/nodes/:ref` | `ref` is the id or the code. List filters: `type`, `parent_id`, `root=true`, `status`, `q`, `page`, `pageSize` |
| `GET/POST /resources`, `GET/PATCH/DELETE /resources/:ref` | filters: `type`, `status`, `node_id` (+ `include_descendants=true`), `q`, `calibration_due_before` |
| `GET/POST /process-plans`, `GET/PATCH/DELETE /process-plans/:ref` | list filters: `status`, `code`, `q`, `mbom_revision_id`, `latest_only=true` |
| `POST /process-plans/:ref/release`, `/revise`, `/obsolete`; `GET /process-plans/:ref/coverage` | see the rules above |
| `GET/POST /work-orders`, `GET/PATCH/DELETE /work-orders/:ref`, `POST .../release`, `POST .../cancel` | list filters: `status`, `q`, `plan_id`, `priority`, `due_before`, `due_after` |
| `GET/POST /factory/nodes/:ref/shifts`, `PATCH/DELETE .../shifts/:shift`; `GET/POST .../calendar-exceptions`, `DELETE .../calendar-exceptions/:date`; `GET .../calendar` | shift calendar of a node |
| `GET/POST /resources/:ref/bookings`, `DELETE .../bookings/:id`; `GET /resources/:ref/capacity` | bookings (hand-made kinds) and capacity per day |
| `POST/DELETE /work-orders/:ref/operations/:op/schedule`, `GET .../operations/:op/readiness`, `GET /dispatch` | scheduling, readiness, the operation queue |
| `POST /sourcing/from-shortages`, `GET /sourcing/:ref/comparison`, `POST /sourcing/:ref/extend`, `GET/POST /purchase-agreements/:ref/receipts` | procurement: shortage, comparison, deadline, goods received (FR-036) |
| `GET/POST /dispatch-lists`, `GET/PATCH /dispatch-lists/:ref`, `POST .../lines`, `DELETE .../lines/:line`, `POST .../release`, `.../reopen`, `.../dispatch`, `.../deliver`, `.../cancel`, `GET /work-orders/:ref/finished-goods` | dispatch lists of finished goods (FR-026) |
| `GET/POST /process-plans/:ref/operations`, `GET/PATCH/DELETE .../operations/:op` | `:op` is the id or the code |
| `POST .../operations/:op/resources`, `DELETE .../resources/:id`; `POST .../materials`, `DELETE .../materials/:id` | what the operation needs and consumes |
| `GET /tracking`, `GET/PUT /items/:ref/tracking` | how items are tracked (none, serial, lot), shelf life, serial pattern |
| `POST /executions/:id/consume`, `GET /executions/:id/consumption`, `GET /work-orders/:ref/consumption`, `GET /work-orders/:ref/as-built`, `GET /trace/lots/:ref`, `GET /trace/serials/:ref` | genealogy |
| `GET/POST /stock/locations`, `GET/PATCH /stock/locations/:ref`; `GET /stock`, `GET /stock/movements`; `POST /stock/receipts`, `/stock/adjustments`, `/stock/returns` | locations, on hand, the ledger, receipts, corrections, returns |
| `GET/POST /material-requests`, `GET .../:ref`, `POST .../:ref/approve`, `/reject`, `/cancel`, `/issue`; `GET /inventory` | material requests and the inventory view |
| `POST /serials/:ref/renumber`, `POST /lots/:ref/split`, `GET /lots/:ref/label`, `GET /serials/:ref/label`, `POST /scan` | renumbering, splitting, labels and scans |
| `GET/POST /activity-kinds`, `PATCH /activity-kinds/:ref`; `GET/POST .../operations/:op/characteristics`, `PATCH/DELETE .../characteristics/:id` | activity kinds and characteristics |
| `POST/GET /executions/:id/measurements`, `GET /work-orders/:ref/operations/:op/measurements`, `POST .../operations/:op/quality-book`, `GET /quality-books`, `GET /quality-books/:ref` | measurements and inspection reports |
| `POST /executions/:id/sign`, `GET .../signatures`, `POST/GET .../amendments`, `POST .../non-conformance`, `GET /work-orders/:ref/non-conformances` | buyoff, amendments, non-conformances |
| `POST /executions/:id/pause`, `POST .../resume`, `GET .../pauses` | pause and resume |
| `GET /wip` | the production board: orders on the floor with progress, operation chips and who is working |
| `GET /analytics/production` | yield, run/pause/downtime and OEE for ended executions, grouped by day, machine, operation or work order |
| `GET /schedule/queue` | pending operations of released orders with no start yet, with what they need |
| `POST /terminal/batch` | actions a terminal kept while offline, sent in order with the device clock corrected |
| `POST /work-orders/:ref/operations/:op/executions/record` | enter an execution's times by hand |
| `POST /intake/events`; `GET /resources/:ref/machine-events`, `/availability`, `/telemetry` | machine events and what they show |
| `GET/POST /lots`, `GET/PATCH /lots/:ref`; `GET /serials`, `GET /serials/:ref`; `GET /work-orders/:ref/identities` | lots (received or produced) and serials; filters `item`, `status`, `source`, `expired`, `expiring_before`, `work_order`, `q` |

Errors carry stable codes (`MES_NODE_*`, `MES_RESOURCE_*`, `MES_PLAN_*` including `MES_PLAN_NOT_EDITABLE` and
`MES_PLAN_NOT_RELEASABLE`, `MES_OPERATION_*`, `MES_WORK_ORDER_*`, `MES_BOOKING_CONFLICT`, `MES_SCHEDULE_CONFLICT`, `MES_CALENDAR_*`). Every
change is audited (`mes.factory_node.*`, `mes.resource.*`, `mes.process_plan.*`, `mes.operation.*`, `mes.work_order.*`, `mes.calendar.*`,
`mes.booking.*`) and published as a domain event (`MesFactoryNode*`, `MesResource*`, `MesProcessPlan*`, `MesOperationChanged`,
`MesWorkOrder*`, `MesCalendarChanged`, `MesResourceBook*`, `MesOperation(Un)Scheduled`, registered at boot).

## Decisions

- One table for the whole factory tree rather than a table per level: levels differ by rules, not by columns, and the customer's
  own level names stay in node names. Type ranks give the same safety as separate tables.
- Resource availability, booking and shift capacity (FR-017, FR-024) are scheduling: they arrive with work orders and scheduling,
  where they are used, not as unused columns here.
- Deleting a resource is allowed unless a process plan uses it (then it is retired instead).
- **The process plan is its own object, not a BOP in disguise.** The older BOP linkage (`requirement-manufacturing/process-linkage.js`)
  models operations as generic objects and BOP lines. MES needs an editable plan with revisions, routing, times, resources and
  consumed lines that work orders can freeze, so the plan has its own tables and *links* to the BOM engine's MBOM and BOP. The
  older linkage is untouched and keeps serving requirement traceability.
- The routing is linear (one `sequence`). Parallel branches and alternative routings are not modelled yet.
- A plan names the item it makes (needed to record serials and lots); it defaults to the item the MBOM belongs to, when there is one. An operation
  produces the item through an explicit flag, not an activity kind (kinds come with the quality additions, E5).

## Not done yet

- Consumptions (as edges of the execution), stock, requests and quality books are not in the digital thread or search, and pauses, measurements, stock, requests, quality books and machine events are not in the AI sync; the intake worker reads nothing until `MES_INTAKE_QUEUES` is set; machine events are not yet in the AI sync.
  The genealogy link is the work order, not the unit. Material requests do
  not use the platform workflow engine and a user may approve their own request.
- Web pages: the operator's shop-floor terminal (with offline capture), the production board (WIP, dispatch, work order detail), trace, stock, the planner's schedule, analytics and the factory (tree, 3D floor plan, resources, KPIs); the Copilot has MES tools (see above).
- The AI sync does not cover calendars, hand-made bookings or the drift check (the counts compared between the enterprise and the AI
  platform do not include MES yet), and operation instructions stay in the enterprise.
- No classification link and no numbering scheme for resource codes (codes are entered).
- FR-018's 3D layout view is not built (hierarchy only).
- Scheduling is forward and manual: the planner picks the start and the resources; the system computes the end, refuses clashes and warns.
  There is no automatic scheduler (no finite-capacity solver, no suggestion of the earliest free slot) and no Gantt page: the API is what a
  Gantt or a planning tool would call. Bookings use the resource, not a pool, so "any free operator with skill CNC" is not resolved
  automatically. Break time is taken from the end of the shift, not placed. A shift change does not move operations already scheduled.
  Work orders do not follow the platform workflow engine (FR-007 asks for status that "follows workflow"); their
  states are fixed. Numbers do not use the platform numbering service. Work instructions as documents (an operation holds text instructions only).
- Standard times are per unit and per setup; no learning curves, no per-resource speed factors.
- A plan cannot yet be generated from an MBOM automatically (operations are added by hand; coverage shows what is left).

Parity: FR-013, 014, 016, 017, 024, 026 and 028 are Done; FR-007, 018, 025, 027 and 029 are Partial in `docs/MES_PARITY_CHECKLIST.md`. Tests:
`server/tests/mes-core.test.js` (factory and resources, 17 cases), `server/tests/mes-core-plans.test.js` (plans and operations, 16 cases),
`server/tests/mes-core-work-orders.test.js` (work orders, 11 cases), `server/tests/mes-core-time.test.js` (time arithmetic, 14 cases, no database),
`server/tests/mes-core-scheduling.test.js` (calendars, bookings, scheduling, the operation queue, 16 cases including concurrent requests), `server/tests/mes-core-dispatch.test.js` (dispatch lists of finished goods, thread and AI sync, 10 cases), `server/tests/mes-core-procurement-flow.test.js` (procurement from shortage to goods received, thread and AI sync, 8 cases),
`server/tests/mes-core-thread-search.test.js` (digital thread and search with department rules, 10 cases), `server/tests/mes-core-thread-records.test.js` (lots, serials and executions in the thread and search, 8 cases),
`server/tests/mes-core-execution.test.js` (production execution, 15 cases), `server/tests/mes-core-tracking.test.js` (tracking, serials and lots, 9 cases), `server/tests/mes-core-genealogy.test.js` (consumption, expiry gate, as-built, trace both ways, 5 cases), `server/tests/mes-core-inventory.test.js` (locations, ledger, requests, issue, returns, readiness, inventory view, 7 cases), `server/tests/mes-core-stock-identity.test.js` (renumbering, lot split, labels and scans, 4 cases), `server/tests/mes-core-quality.test.js` (activity kinds, characteristics, measurements, inspection reports, 4 cases), `server/tests/mes-core-signoff.test.js` (buyoff, amendments, non-conformances, 4 cases), `server/tests/mes-core-wo-header.test.js` (header, phase, documents, search, scope, 5 cases), `server/tests/mes-core-steps.test.js` (work instruction steps, 7 cases), `server/tests/mes-core-configuration.test.js` (5), `server/tests/mes-core-operators.test.js` (3), `web/src/pages/OperatorsPage.test.jsx` (4), `server/tests/mes-core-procurement.test.js` (vendors, sourcing, bids, review, approval, award, ERP, search, 8 cases), `web/src/procurement/model.test.js` (9) and `web/src/pages/ProcurementPage.test.jsx` (10), `server/tests/mes-core-service.test.js` (service and maintenance, 10 cases), `web/src/service/model.test.js` (8) and `web/src/pages/ServicePage.test.jsx` (8), `web/src/setup/model.test.js` (4) and `web/src/pages/SetupPage.test.jsx` (6), `web/src/plans/model.test.js` (8) and `web/src/pages/PlansPage.test.jsx` (7), `server/tests/mes-core-layout.test.js` (layout validation, 2 cases), `web/src/factory/model.test.js` (13) and `web/src/pages/FactoryPage.test.jsx` (7), `server/tests/mes-core-intake-worker.test.js` (the worker, 4 cases), `server/tests/mes-core-analytics.test.js` (yield, OEE, downtime, grouping, department rules, 4 cases), `server/tests/mes-core-pauses.test.js` (pause and resume, run and setup time, utilization, 2 cases), `server/tests/mes-core-intake.test.js` (manual entry, machine events, rejects, availability, bus queue, 4 cases), `server/tests/mes-core-adapters.test.js` (telemetry adapter contract on PostgreSQL and TimescaleDB, Kafka adapter, 11 cases, the last two groups need real servers); the terminal has `web/src/shopfloor/model.test.js` (19 cases) and `web/src/pages/ShopFloorPage.test.jsx` (15 cases); the board has `server/tests/mes-core-wip.test.js` (3 cases), `web/src/production/model.test.js` (6) and `web/src/pages/ProductionBoardPage.test.jsx` (7); trace has `web/src/trace/model.test.js` (7) and `web/src/pages/TracePage.test.jsx` (7); stock has `web/src/stock/model.test.js` (6) and `web/src/pages/StockPage.test.jsx` (9); the schedule has `server/tests/mes-core-schedule-queue.test.js` (3), `web/src/schedule/model.test.js` (15) and `web/src/pages/SchedulePage.test.jsx` (12); offline capture has `server/tests/mes-core-offline.test.js` (6, including two overlapping sends), `web/src/shopfloor/offline.test.js` (15), `terminal.test.js` (11) and `web/src/pages/ShopFloorPage.offline.test.jsx` (8); analytics has `web/src/analytics/model.test.js` (8) and `web/src/pages/AnalyticsPage.test.jsx` (4), `server/tests/ai-sync-mes.test.js` (AI sync, enterprise side, 10 cases), `ai-platform/apps/ai-api/tests/test_sync_projector_mes.py` (AI sync,
projection, 23 cases) and the standard module contract `server/tests/mes-core-module.test.js`.
