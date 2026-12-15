# Meta-model registry (data model phase 1, step 5)

The registry holds the definitions core logic reads: types (with inheritance), attributes, value lists, lifecycles with
status categories, relationship types, views, overlays, numbering and the six extension points. It is new
(migration `0016_registry.sql`, tables `registry_*`, service in `server/services/registry/`). The older metadata engine
(`metadata_types`, `metadata_attributes`, ...) is left as it is; nothing is removed until nothing reads it (expand, then
contract).

## Namespaces

| Kind | Example | Owned by | Who may change it |
|---|---|---|---|
| core | `core` | the product | releases only |
| module | `mod-pdm` | a licensed module | releases only |
| template | `tpl-discrete` | a starting point | releases only |
| customer | `customer-a` | one customer | that customer, through a sandbox |

Core, module and template definitions have no tenant and ship in migrations, so a new one reaches every customer at once.
A customer extends them (a type with a core type as parent, an overlay that adds, hides or relabels attributes); it never
deletes or alters them. This is enforced twice: the service refuses (`CORE_DEFINITION_PROTECTED`) and a database trigger
refuses whatever code asks, including re-using a core key in the customer namespace (shadowing is alteration). Only a
session that sets `app.registry_core_write = 'on'` (migrations, the core seeder) may write them. Keys, kinds and
namespaces never change after creation; names (labels) may.

## Sandbox, publish, rollback

1. `openSandbox` copies the customer's live definitions to a draft (`stage = 'draft'`). `saveDefinition` and
   `removeDefinition` only touch the draft. Live definitions do not change.
2. `publish` validates the draft (references resolve, no inheritance cycle, every lifecycle state has a status category,
   a module is licensed, ...), replaces the live set, stores an immutable snapshot as version `max + 1` (with `based_on`
   = the version it replaced) and closes the sandbox. An invalid draft is refused and nothing live changes.
3. `rollback` restores the snapshot of the version the current one replaced, exactly (`based_on`), and refuses while a
   sandbox is open. History is kept and version numbers are never reused: publish after a rollback to 1 is version 3.

`registry_versions` rows cannot be updated or deleted (trigger).

## Status categories

A lifecycle's states are customer data (`Cleared for use`, `In service`, ...). Each state carries one of five categories:
In work, In review, Released, Superseded, Obsolete. Core logic calls `stateCategory` / `isReleased` and never compares a
status name or key. `registry.test.js` scans every server source file for the example customers' status names and fails on
a literal.

## Licence switch

`registry_licences (tenant_id, module_key, enabled)`: a customer can only publish definitions that build on a module it has
licensed (`setLicence`, `isModuleLicensed`; no row = not licensed). Switching a module off leaves its data and definitions in
place. Blocking writes to the module's records (row-level security, stopping its jobs) belongs with the record tables and is
not part of this step.

## Extension points

The six are defined in the core namespace as versioned contracts (`contract_version`, `phase`, `event`, `can_refuse`):
before/after create, save and status change. Customers cannot define them. Running hooks is a later step.

## Customer A and B example

`server/services/registry/examples/customer-a.json` and `customer-b.json` stand in for the "Customer A and B example":
A has its own five-state part flow, a material-grade attribute with a value list, a type built on the licensed `mod-pdm`
drawing type and an overlay that relabels `description`. B has a different five-state flow, a cost-centre attribute flagged
`heavy` (a candidate for an expression index), its own numbering, no module, and an overlay that hides `description`.
`loadBundle` loads them through the same sandbox and publish path a customer admin uses.

## Index limit and warnings

An attribute flagged `heavy` is a candidate for an expression index on `records.ext` (each index slows every write of that customer's records), so the number is limited **per customer**, and it varies:

| Size class | Default limit |
| --- | ---: |
| S | 3 |
| M | 5 |
| L | 8 |
| XL | 12 |

A customer's size class is stored on `registry_tenant_state.size_class` (default S; migration 0022), and an operator may give one customer its own number (`expression_index_limit`, the plan) that overrides the class. Both are set by the operator through `setSizeClass`; there is no customer-admin route for it, because a customer must not raise its own limit. `GET /registry/overview` shows the limit in force (`index_limit`).

Going over is a **warning, never a block**: `POST /registry/validate` returns `warnings` next to `problems` (the draft stays valid), `POST /registry/publish` returns the warnings and **records them with the version** (`registry_versions.warnings`, shown in the admin screen), and the admin screen lists them. Only the customer's own `heavy` attributes count. The load test proposes at most the customer's limit of indexes, and each is measured before it is recommended (`docs/LOAD_TEST_DATA.md`).
