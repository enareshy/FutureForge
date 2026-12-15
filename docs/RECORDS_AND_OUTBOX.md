# Global ids, records, relations and the outbox (data model phase 1, step 6)

Migration `0017_records_relations_outbox.sql`; code in `server/services/ids/`, `records/` and `outbox/` (TypeScript).
The older tables (`pdm_items`, `bom_lines`, `event_outbox`, ...) are untouched (expand, then contract): the new tables are
the home of the **pilot types** and what later projections will read.

## Pilot types
`part`, `document` and every registry type built on them (for example `drawing`, or a customer's own part type).
Nothing else is saved through `records/` yet. Existing modules keep their own save paths until they are moved.

## Ids
UUID v7 (`server/services/ids/uuidv7.ts`), generated in the application: a 48-bit millisecond time, then random bits, with a
counter so ids from one process are strictly increasing, also inside one millisecond. The database has no default for `id`.
Every link uses the global id; every key is `(tenant_id, id)`.

## Tables
| Table | Purpose | Notes |
|---|---|---|
| `records` | the shared header: id, tenant, type, **number**, name, master, revision, lifecycle, state, state category, `ext` jsonb, row version, audit columns | hash-partitioned on `tenant_id` (8); `UNIQUE (tenant_id, number)` so a number is unique per customer only |
| `record_relations` | typed link between two records by global id | hash-partitioned; one index each way: `(tenant_id, source_id, type_key)` and `(tenant_id, target_id, type_key)` |
| `record_bom_lines` | typed BOM line: parent, child, quantity (> 0), unit, find number, position | composite foreign keys to `records` |
| `record_outbox` | one event per create, change and delete | hash-partitioned; append-only (trigger) |
| `record_counters` | display-number counter per customer and numbering definition | |

Foreign keys are composite `(tenant_id, id)`, so a link or BOM line to another customer's record is impossible, not just
unlikely. Display numbers come from the type's registry numbering (`P-{seq:6}`, `{seq:4}`, ...); the counter increments in the
same transaction as the save, so a rolled-back save leaves no gap.

## The outbox
`createRecord`, `updateRecord`, `changeState` and `deleteRecord` each run in one transaction that changes the row and appends
one event (`appendEvent`). The event exists if and only if the change committed.

Event contract (version 1), one row of `record_outbox`:

| Field | Meaning |
|---|---|
| `event_id` | UUID v7 of the event |
| `tenant_id` | the customer |
| `event_type` | `record.created`, `record.changed` (data or state), `record.deleted` |
| `type_key` | registry type of the record |
| `record_id` | global id of the record |
| `row_version` | version of the record this event describes (delete = last version + 1) |
| `committed_at` | when the save wrote the event, inside the transaction |
| `seq` | position in the stream; read with `readEvents(db, tenant, { afterSeq })` |
| `payload` | number, name, revision, state, state category, lifecycle at that version |

**Order.** One record's events are ordered by `row_version`, unique per record (`record_outbox_version_uq`); the row lock held
by the save makes the order of `row_version` the order of commits. `seq` is the order events were written; across different
records two transactions may commit in either order, which projections must not depend on.

**Projections** must be idempotent. `applyEvent` is the reference: it keeps the newest `row_version` per record and ignores an
event it has already seen or that is older, so redelivery and out-of-order delivery end in the same state.

## Not in this step
Running projections or a publisher/poller, events for relations and BOM lines (only records emit events), moving the existing
modules onto `records`, and the row-level-security switch-over of these tables (they carry `tenant_id`, so the tenant wall
covers them like every other table).
