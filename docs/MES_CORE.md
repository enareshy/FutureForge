# MES core

The first MES module of the platform (`mes_core`, licensed per customer, same database, `mes_` tables, same access rules as PDM).
This document covers what exists. Process plans, work orders and scheduling are the next items of Phase 3
(`docs/PLATFORM_COMPLETION_PLAN.md`).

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

### Access

Both record types are registered with the access layer (`mes_factory_node`, `mes_resource`; resources `iam.mes-core.factory` and
`iam.mes-core.resources`). A user sees and changes the records of the departments their grants reach, nothing else: a record outside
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

Errors carry stable codes (`MES_NODE_NOT_FOUND`, `MES_NODE_CONFLICT`, `MES_INVALID_NODE`, `MES_NODE_IN_USE`, `MES_RESOURCE_*`).
Every change is audited (`mes.factory_node.*`, `mes.resource.*`) and published as a domain event (`MesFactoryNode*`,
`MesResource*`, registered at boot).

## Decisions

- One table for the whole factory tree rather than a table per level: levels differ by rules, not by columns, and the customer's
  own level names stay in node names. Type ranks give the same safety as separate tables.
- Resource availability, booking and shift capacity (FR-017, FR-024) are scheduling: they arrive with work orders and scheduling,
  where they are used, not as unused columns here.
- Deleting a resource is allowed; once process plans reference resources, deletion will be refused for referenced ones (that rule
  comes with the plans).

## Not done yet

- No web page. The API is complete and tested; the console pages come with the MES screens (a menu entry is not added until the page
  exists).
- Not yet in search, the digital thread or the AI sync (the Phase 3 item "MES objects registered in the digital thread; MES in the
  AI sync" does that for all MES objects together).
- No classification link and no numbering scheme for resource codes (codes are entered).
- FR-018's 3D layout view is not built (hierarchy only).
- Process plans and operations, work orders and scheduling: the next Phase 3 items.

Parity: FR-016 is Done and FR-018 Partial in `docs/MES_PARITY_CHECKLIST.md`. Test: `server/tests/mes-core.test.js` (17 cases) and the
standard module contract `server/tests/mes-core-module.test.js`.
