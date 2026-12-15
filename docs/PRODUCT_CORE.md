# Unified product core (data model phase 1, step 7)

Step 7 moves the product data (Item, Document, Process, BOM) onto the shared record header and the registry, in four parts:

| Part | Content | Status |
|---|---|---|
| 7a | Item and revisions on `records`; row-level security on the new tables | this document |
| 7b | Document and Process | see "7b" below |
| 7c | BOM on `record_bom_lines` and where-used as one recursive query service | not started |
| 7d | The six extension points in the create, save and status paths; PDM as a module that is read-only when switched off | not started |

The old tables (`pdm_items`, `pdm_item_revisions`, `bom_lines`, ...) stay readable and writable until a later contract step.

## 7a. Item and revisions

**Registry.** `item` is a core type (parent `record`; attributes `description`, `item_type`, `classification_code`; numbering
`part`). `part` is now an item. A customer extends `item` or `part` as it extends any core type.

**Revisions on the header.** A revision is a record of its own. All revisions of one item share `master_id`; `revision` is the
label (A, B, ... Z, AA ...), `revision_seq` orders them. The display number is the same for every revision and unique per
customer and revision (`UNIQUE (tenant_id, number, revision)`). `createRevision` starts the next revision in the initial state
of the lifecycle; `findByNumber` returns the newest revision; `listRevisions` returns all of them.

**Mirror of the old tables.** `pdm_items` and `pdm_item_revisions` are still what the PDM screens and APIs write. Every item
and revision write already records a PDM change (`pdm/history.js`, `recordChangeAsync`); that one place now also calls
`mirrorItemAsync`, which brings the item's records in line inside the same transaction and writes one outbox event per record
created, changed or deleted (no event when nothing the record carries changed). Mapping: old status DRAFT or IN_WORK = in
work, IN_REVIEW = in review, RELEASED = released, OBSOLETE = obsolete; the record carries the status **category**, core
logic never reads the old names. An item without a revision is one placeholder record (revision A) until its first revision.
`record_legacy_map` says which old row each record mirrors.

* A mirror failure is counted (`mirrorStats`), logged, and never fails the old save; `backfillItemsAsync(db, tenantId?)`
  mirrors every item again and is safe to repeat. `RECORDS_MIRROR=off` switches the mirror off.
* The synchronous twins (`Items.createItem`, used by seeders and scripts) cannot call the async mirror; their rows appear on
  the next backfill.
* Not mirrored in 7a: the old free-form `attributes_json` / `metadata_json`, owners, organizations, effectivity and
  datasets. They stay in the old tables; the registry will carry the ones that become core attributes.

## 7b. Document and Process

Both use the same mirror engine as the item (`records/legacy-mirror.ts`): the old tables stay the writable source, one hook
per source keeps the records in step in the same transaction, one outbox event per record created, changed or deleted, an
idempotent backfill, and a failure that is counted and logged and never fails the old save.

* **Document.** A document is an old PDM item of type `DOCUMENT` (the same `pdm/history.js` hook as the item). It becomes a
  `document` record (core type; attributes `description`, `classification_code`; numbering `D-{seq:6}`), its revisions
  sharing a master. Changing an item's type changes the record's `type_key` (one change event). The stored file itself
  (`content`, its versions, scans and renditions) stays in the file store; linking a document record to its files is later.
* **Process.** A process is an old MES process plan (`mes_process_plans`): code = display number, revision 1, 2, ... =
  `revision`, all revisions of a code sharing a master. The hook is `publishMesEvent` in `mes-core/events.js`, which every plan
  create, update, delete, release, revise and obsolete already passes. Status: DRAFT = in work, RELEASED = released,
  SUPERSEDED = superseded, OBSOLETE = obsolete (core type `process`, numbering `PR-{seq:6}`). Operations, resources and
  steps stay in the old tables; they are not part of the header.

## 7c. BOM and where-used

- Old BOM headers and revisions mirror to `bom` records (one per revision; a header with no revision gets a placeholder). Lines mirror to typed `record_bom_lines` keyed by `legacy_line_id`; parent and child are text keys (old lines use free-form keys) with optional links to records by display number.
- Same mirror pattern as 7a/7b: same transaction, failures counted and logged, never fail the old save; `RECORDS_MIRROR=off` disables; `backfillBomsAsync` is idempotent and picks up sync-written data.
- Where-used: `records/where-used.ts` answers with one `WITH RECURSIVE` query. `multiLevelWhereUsedAsync` uses it and shapes the old result; the per-node walk stays as `multiLevelWhereUsedLegacyAsync` and answers when `WHEREUSED_ENGINE=legacy`, when the user's BOM access is restricted, or when typed lines are not current (a cheap max-id check; it does not detect updates or deletes made outside the mirror).
- Order inside one level may differ from the old walk; the results are equal as sets per level (tested on seeded data and a diamond).
- Tests: `bom-records.test.js`.

## 7d. Extension points and the PDM module

**Six extension points** (`records/hooks.ts`, contract version 1, defined in the registry core namespace):

| point | when | can refuse |
| --- | --- | --- |
| before_create, before_save, before_status_change | inside the write's transaction, after validation, before the row is written | yes: throw, or return `{ refuse: "reason" }`; the whole write rolls back (no row, no number used, no outbox event) |
| after_create, after_save, after_status_change | from the outbox, after commit, by `dispatchAfterHooks(db, tenantId)` | no; a failing hook is counted in `record_hook_cursors.failed` and logged |

- `registerHook(point, name, fn, { module })` returns an unregister function; `clearHooks()` is the test hook. A hook with `module` runs only for customers with that module switched on.
- After-hooks read the outbox past a per-customer cursor (`record_hook_cursors`, row-level security like the other tables). The cursor row is locked while dispatching, so an event fires once. `record.changed` events carry `change: "save" | "status"` to pick the point; `record.deleted` has no point in contract version 1.
- Before-hooks run in the native save path (`records.createRecord / updateRecord / changeState`). Writes that still go through the old services (PDM, MES, BOM) reach the record header through the mirror after the old write is done, so they cannot be refused by a before-hook; their events do fire the after-hooks.
- `dispatchAfterHooks` is called by whoever owns the schedule (a worker, a job, a test). Nothing in the server calls it on a timer yet; no hooks are registered by the product itself.

**PDM module** (`mod-pdm`): the PDM extension of Item is the type `pdm_part` (extends `part`, adds `material` and `cad_model_ref`), packaged in the module namespace next to `drawing`. Core `part` stays unchanged.

When the licence `mod-pdm` is switched off for a customer (`registry.setLicence(db, tenant, "mod-pdm", false)`):

- that customer's records of module types are **read-only**: create, save, status change and delete throw `MODULE_READ_ONLY`; reads, lookups and listing still work;
- links stay open: relations and BOM lines are core data, so they can still be read and created, and a core record can still point to a PDM record and be followed;
- **PDM jobs stop** for that customer: each PDM job handler returns `{ skipped: true, reason: "module_off" }` without touching data;
- the **old PDM HTTP API** (`/api/pdm`, `/api/v1/pdm`) refuses writes with 403 `MODULE_READ_ONLY` and keeps answering reads. Only a customer with an explicit switched-off row is affected; a customer with no row keeps the old behaviour (PDM included);
- other customers are unchanged; switching back on restores editing. Nothing is deleted.

Tests: `extension-points.test.js`, `pdm-module-switch.test.js`, `product-core-isolation.test.js` (now also `record_hook_cursors` and a service-API isolation test).

## Read API for records (step 9)

`/api/v1/records` (also `/api/records`), read only, resource `iam.records.items` (platform and customer administrators): `GET /search?mode=number|name|type_state|ext`, `GET /:number` (the item screen: item, revisions, links, BOM lines, where-used, events), `GET /:number/where-used?depth=` and `GET /:number/bom`. The tenant is the signed-in customer's; another customer's number is 404. The statements live in `services/records/search.ts`; an `ext` search takes a field key the registry defines. Writes stay in the services. Tests: `records-api.test.js`; the load test reads it over HTTP (`docs/LOAD_TEST_DATA.md`).

## Row-level security on the new tables

Migration 0018 enables and forces row-level security with the tenant wall's rule on every table added in steps 5 to 7
(`records` and its partitions, `record_*`, `registry_*`): a session without a tenant (jobs, scripts, migrations) sees every
row, a session that carries `app.tenant_id` sees only its own customer's rows (registry core rows, which have no tenant,
stay shared) and cannot write another's. The server puts the tenant on every transaction (step 4); with `DB_TENANT_RLS=on`
also on every statement. `product-core-isolation.test.js` checks each table in direct SQL under an ordinary role.
