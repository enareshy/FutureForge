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

## Row-level security on the new tables

Migration 0018 enables and forces row-level security with the tenant wall's rule on every table added in steps 5 to 7
(`records` and its partitions, `record_*`, `registry_*`): a session without a tenant (jobs, scripts, migrations) sees every
row, a session that carries `app.tenant_id` sees only its own customer's rows (registry core rows, which have no tenant,
stay shared) and cannot write another's. The server puts the tenant on every transaction (step 4); with `DB_TENANT_RLS=on`
also on every statement. `product-core-isolation.test.js` checks each table in direct SQL under an ordinary role.
