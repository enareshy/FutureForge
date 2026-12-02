# MES core

The first MES module of the platform (`mes_core`, licensed per customer, same database, `mes_` tables, same access rules as PDM).
This document covers what exists: factory structure, resources, process plans with operations, and work orders. Scheduling
(resource availability, booking, capacity, the dispatch list) is the next item of Phase 3 (`docs/PLATFORM_COMPLETION_PLAN.md`).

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
| `GET/POST /process-plans/:ref/operations`, `GET/PATCH/DELETE .../operations/:op` | `:op` is the id or the code |
| `POST .../operations/:op/resources`, `DELETE .../resources/:id`; `POST .../materials`, `DELETE .../materials/:id` | what the operation needs and consumes |

Errors carry stable codes (`MES_NODE_*`, `MES_RESOURCE_*`, `MES_PLAN_*` including `MES_PLAN_NOT_EDITABLE` and
`MES_PLAN_NOT_RELEASABLE`, `MES_OPERATION_*`, `MES_WORK_ORDER_*`). Every change is audited (`mes.factory_node.*`,
`mes.resource.*`, `mes.process_plan.*`, `mes.operation.*`, `mes.work_order.*`) and published as a domain event (`MesFactoryNode*`,
`MesResource*`, `MesProcessPlan*`, `MesOperationChanged`, `MesWorkOrder*`, registered at boot).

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
- A plan names no product item: the product is the MBOM it builds.

## Not done yet

- No web page. The API is complete and tested; the console pages come with the MES screens (a menu entry is not added until the page
  exists).
- Not yet in search, the digital thread or the AI sync (the Phase 3 item "MES objects registered in the digital thread; MES in the
  AI sync" does that for all MES objects together).
- No classification link and no numbering scheme for resource codes (codes are entered).
- FR-018's 3D layout view is not built (hierarchy only).
- Scheduling (availability, booking, capacity, the dispatch list): the next Phase 3 item. Work orders carry no dates of their own yet
  beyond the due date. Work orders do not follow the platform workflow engine (FR-007 asks for status that "follows workflow"); their
  states are fixed. Numbers do not use the platform numbering service. Work instructions as documents (an operation holds text instructions only).
- Standard times are per unit and per setup; no learning curves, no per-resource speed factors.
- A plan cannot yet be generated from an MBOM automatically (operations are added by hand; coverage shows what is left).

Parity: FR-013, FR-014 and FR-016 are Done; FR-007 and FR-018 are Partial in `docs/MES_PARITY_CHECKLIST.md`. Tests:
`server/tests/mes-core.test.js` (factory and resources, 17 cases), `server/tests/mes-core-plans.test.js` (plans and operations, 16 cases),
`server/tests/mes-core-work-orders.test.js` (work orders, 11 cases) and the standard module contract `server/tests/mes-core-module.test.js`.
