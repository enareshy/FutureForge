# MES execution: proposal

Status: **decided 2026-12-02** (section 6 holds the owner's answers); building starts with E1. It covers the first Phase 4 item (production
execution and as-built genealogy) and orders the rest of Phase 4 around it. Sources: the MOM requirements FR-027 to FR-034 and FR-012,
the MOM domain model and schema notes, the enterprise code as it stands, and the owner's answers of 2026-12-02 (quoted below).

## 1. What the owner decided

| Question | Answer | What it means here |
|---|---|---|
| What does an operator do at a station? | Each organization defines work differently. We treat it as an **operation** or **activity**, and **each operation must be executed by an operator**. | The unit of execution is the operation of a work order (already created from the process plan). What an operation *is* stays the customer's choice (plans define them). An operation is never executed anonymously: every execution names the operator. |
| What counts as a serial or lot? | A **serial** is a single serial number for one part. A **lot** is a combination of parts, for example 10 nuts can be one lot. | Both are first-class. A serial identifies one unit; a lot identifies a quantity of interchangeable parts under one number. The MOM model left this open ("is Lot first-class?"): it is. |
| How are time and quantities captured? | **Start time and end time for each operation** must be captured. | Every execution has a start and an end, recorded by the server. Quantities are captured with the end (received, accepted, rejected). |

## 2. Concepts

**Operation execution.** One operator doing one operation, from Start to End. An operation of a work order can have several
executions (a shift change, a second operator, a rework loop); the operation's status and totals come from them. An execution records:
the operator, the machine and tools actually used, the start and end (UTC, set by the server, never by the device), the quantities, and
the serials and lots produced and consumed.

**Operator identity.** The operator is the signed-in user, linked to an OPERATOR resource (already modelled: an operator resource may
point at a user). Starting requires that operator to be the one assigned to the operation (booked by scheduling), or a supervisor
overriding with a reason that is recorded.

**Tracking mode of an item** (new, per item or per item class): `NONE`, `SERIAL` or `LOT`, plus an optional shelf life.
- *Serial*: one record per unit; unique per item within the customer; states such as in stock, in process, consumed, finished, scrapped.
- *Lot*: one record per lot, with a quantity and unit; unique per item within the customer; may expire; can be partly consumed (the
  remainder stays) and split. Example: lot `NUT-0457`, 10 EA.

**As-built record (genealogy).** When an execution consumes a tracked part, or produces one, the system records an *installation*: this
serial or lot (and how much of it) went into that serial or lot, at that operation execution, by that operator, at that time. Chained
over the operations of a work order this is the as-built tree of a finished unit. It answers both directions: *what is in serial S*
(backward) and *where did lot L go* (forward, the recall question).

## 3. Rules

1. **Readiness before start (FR-027).** An execution can start only when the work order is released, the operation is pending or in
   progress, and its operator, machine and tools are assigned and active (scheduling already books them). Material is checked once
   inventory exists (step E4); until then the check says "not checked", as today.
2. **Time (FR-028).** Start and End are stamped by the server. End must be after Start. Only one open execution per operator and per
   machine at a time. An execution still open after a configurable limit (default 12 hours) is flagged for review instead of silently
   growing: a forgotten End is the commonest source of wrong labour time.
3. **Quantities.** An operation receives what the previous operation accepted (the work order quantity for the first). At End the
   operator gives accepted and rejected; accepted plus rejected may not exceed received. A rejected quantity needs a reason and
   offers to raise a non-conformance in the existing quality module (FR-033).
4. **Identity.** A SERIAL item produced by the work order needs one serial per accepted unit, entered, scanned or generated from a
   pattern. A LOT item needs one lot (or several) whose quantities add up to the accepted quantity. The operation that produces the
   identity is marked in the plan (default: the last one).
5. **Consumption.** For each consumed MBOM line of a tracked item, the execution records which serial or lot went in and how much.
   A serial can be consumed once. A lot cannot go below zero. An expired lot is refused, or used only with a recorded override reason
   (FR-034; the MOM document leaves "refuse or override" open, the proposal is refuse unless an authorised override is given).
6. **As-built against design (FR-012).** The recorded consumption is compared with the MBOM: a missing, extra or substituted part is
   shown, never silently accepted; with incomplete data the answer is "insufficient data", not a pass.
7. **Locked records.** An ended execution cannot be edited. A correction is a separate, signed *amendment* with a reason; the original
   stays (FR-032).
8. **Who sees what.** Executions follow their work order's department; serial and lot records belong to the department that received
   or produced them; genealogy shows a link only to someone who could open both ends, as the digital thread does today.

## 4. Requirements added

The MOM specification does not cover these; they follow from the owner's answers and from what goes wrong on a real shop floor. They go
into `docs/MES_PARITY_CHECKLIST.md` as additional requirements (AR), proposed, each with a test before it is ticked.

| # | Requirement | Why |
|---|---|---|
| AR-01 | Item tracking mode (none, serial, lot) and shelf life, configured per item or item class | Serial and lot are first-class (owner's answer); MOM only hints at it in FR-001 and FR-034 |
| AR-02 | Serial and lot records: uniqueness per item, status, quantity and unit for lots, expiry, split of a lot | FR-034 and FR-023 need identities to exist before they can be traced |
| AR-03 | Every operation execution names an authenticated operator; supervisor override needs a reason and is audited | Owner: every operation must be executed by an operator |
| AR-04 | Activity kind on an operation (customer-defined list, for example machining, assembly, inspection, packing) with default capture rules per kind: quantities, serials, buyoff, inspection (moves to E2 and E5) | Owner: each organization defines work differently |
| AR-05 | Server-side timestamps, forgotten-End flag, one open execution per operator and machine | Time is the core data (FR-028); wrong stamps ruin utilization (FR-029) |
| AR-06 | Rework and repeat executions keep their history; totals come from all executions | A rejected part that is reworked is not a second order |
| AR-07 | Signed amendments instead of editing an ended execution | FR-032 locking, applied to execution data |
| AR-08 | Forward and backward trace (where did lot L go; what is in serial S), department-scoped | The point of genealogy; recalls |
| AR-09 | Pause and resume with a reason (optional per activity kind) | Idle and setup time for FR-029 without breaking the "start and end" rule |
| AR-10 | Offline-tolerant capture on the shop floor (events queued on the device, stamped with a device time and corrected by the server) | Shop floors lose Wi-Fi; belongs to the screens step |
| AR-11 | Operator work list: the signed-in operator sees their assigned operations, each with raw material, machine or station, tools, work centre and work instructions | Owner's answer on login: the operator's view is their assigned work |
| AR-12 | A serial number can be renumbered at the finished-goods stage, with a reason; the previous number is kept and the unit stays traceable under both | Owner: serials can be added at creation and changed at inventory |
| AR-13 | Input lots: received material (nuts, bolts) is a lot with a source (received or produced), consumed like any lot | Owner: inputs can also come in lots |

## 5. Build order (one PR each, as before)

| Step | Scope | Parity rows |
|---|---|---|
| **E1 Execution core** | The operator's work list, operation executions (start, end, operator, machine and tools used, quantities received, accepted, rejected), the readiness gate, operation and work order status (`IN_PROGRESS`, `COMPLETED`), forgotten-End flag, rework history, derived operator utilization (run and idle; setup comes with pauses) | FR-027 (gate), FR-028, FR-029 (partly), FR-014 quantities, AR-03, AR-05, AR-06, AR-11 |
| **E2 Tracking** | Tracking mode and shelf life, serial and lot records (produced and received), identity captured at the producing operation, activity kinds | AR-01, AR-02, AR-04, AR-13, FR-034 (part 1) |
| **E3 Genealogy** | Consumption and installation records, as-built tree, forward and backward trace, expiry gate, as-built against MBOM | FR-034, FR-012, AR-08 |
| **E4 Inventory** | Stock per item, lot and location, receipt of input lots, material requests (through the workflow engine), issue, returns, barcode scan, serial renumbering at finished goods, material readiness | FR-020 to FR-023, FR-027 (material), AR-12 |
| **E5 Quality additions** | Dimensional measurements at an operation, quality book, buyoff signatures, non-conformance from rejects, amendments | FR-030 to FR-033, AR-07 |
| **E6 Intake and store** | Kafka intake of machine events (auto start and stop, counters) and manual operator input; the time-series store behind its adapter | Phase 4 intake item, AR-09 |
| **Screens** | Shop-floor terminal and mobile pages (orders, WIP, work instructions, trace), then analytics and AI answers | FR-015, FR-025, FR-035, AR-10 |

Why this order: E1 gives the time and quantity data everything else hangs on; serials and lots (E2) must exist before genealogy (E3);
inventory (E4) then has identities to hold stock against; quality (E5) needs executions to measure and sign.

## 6. Decisions (owner, 2026-12-02)

| # | Question | Decision | What follows |
|---|---|---|---|
| 1 | Operator login | Each operator signs in as themselves; a PIN or badge scan on a shared terminal is a sign-in as that user, a shared station login is not. **The operator's login shows the operations assigned to them, and each operation shows its raw material, its machine or station, and its work instructions.** | A "my work" view (AR-11): assigned operations, each with the material to use, the machine and tools booked, the work centre and the instructions. Built in E1 |
| 2 | Serial creation | At the operation that produces the part: entered, scanned or generated from a per-item pattern. **A serial number can be set at creation and can also be changed at inventory, at the finished-goods stage.** Pre-generating at release can come later. | A serial can be renumbered at finished goods with a reason; the old number is kept as history and stays traceable (AR-12). E2 (creation) and E4 (renumbering) |
| 3 | Lots made by an operation | One lot per work order by default, with the option to split (for example one lot per pallet). **Inputs can also arrive as lots, for example a lot of nuts or bolts.** | A lot has a source: received (an input lot, for example from a supplier) or produced (by an operation); both are consumed the same way (AR-13). E2 and E4 |
| 4 | Expired lot | Refused; override only for users holding a specific permission, with a reason, audited. | As proposed (rule 5) |
| 5 | Buyoff | The signer re-enters their own password or PIN; no drawn signature or biometrics in the first version. | As proposed (E5) |
| 6 | Time | Hours and minutes are enough. | The API gives minutes and a text such as `2h 05m`; timestamps are still stored to the second, which costs nothing and keeps the order of events exact |

Scope change made while planning E1: the activity kind of an operation (AR-04) moves from E1 to E2 and E5, because its capture rules (serials,
buyoff, inspection) only mean something once those exist. E1 treats every operation the same: operator, start, end, quantities.

Scope change made while building E2: activity kinds stay with E5. E2 records serials and lots at the operation flagged `produces_item` (one per
plan, chosen by the planner or defaulted to the last operation at release), which is all it needs; a kind with capture rules can replace the flag later.

## 7. Not covered

Machine integration beyond Kafka events (PLC protocols), maintenance management (a resource in maintenance already blocks booking),
costing, and operator training and qualification records beyond the skills already on an operator resource.
