# AI Platform ↔ Enterprise Sync — Design (Phase 1)

Status: **PR 1-2 merged; PR 3 in review** (BOM projection). Branch: `feat/ai-sync-event-bridge`.
Decisions confirmed: HMAC-SHA256 with a shared secret over HTTPS (not mTLS); enrichment/snapshots deferred to PR 2.

## Problem

The AI platform's graph, product/BOM, quality and manufacturing tools read tenant-scoped copies in the
`ai` schema (`ai.product_items`, `ai.bom_headers`, `ai.graph_entities`, …). Nothing in `server/` publishes
to the AI platform, and `ai_api/infrastructure/enterprise/` is empty, so those copies only change when
someone calls the AI upsert APIs. Where-used, change-impact and quality-traceability answers therefore drift
from PDM/PLM/MES. The live lookup tools (`product.lookup`, `bom.lookup`, …) are unaffected.

## Decision: reuse the enterprise Event & Messaging Framework

The enterprise backend already emits ~90 domain events through the transactional outbox
(`server/services/events/*`), with subscriptions, at-least-once delivery, retries, dead letters and replay.
We add the AI platform as **one more subscriber** instead of building new plumbing.

```
enterprise write -> emitDomainEvent -> outbox -> delivery -> handler `ai.forward`
   -> (enrich with snapshot, sign) -> POST /api/v1/ai/sync/events  -> ai.sync_inbox (idempotent)
   -> projector (slice 2) -> ai.product_items / bom_* / graph_* / quality_*
```

Event types in scope (existing codes): `Pdm*Item*`, `Pdm*Revision*`, `Bom*` (create/update/revision/line/
baseline), `ChangeRequest*`, `ChangeOrder*`, `ChangeAffectedItem*`, `QualityIssue*`, `QualityInspection*`,
`CorrectiveActionChanged`. Requirements and V&V are Phase 4.

## Key choices

1. **Handler, not a new bus.** `ai.forward` is registered in the enterprise handler registry; a subscription
   per event type routes to it. Retries/dead letters/replay come for free and are visible in the existing
   Events admin UI.
2. **Enrichment on the enterprise side (PR 2).** The AI platform must not hold a privileged enterprise credential
   (existing rule in `enterprise_tools.py`), so snapshots are attached by the enterprise handler, never fetched by the AI.
   PR 1 forwards the event envelope and the payload exactly as emitted (bounded to 64 KB; larger payloads are
   replaced by a `_truncated` marker so delivery never fails on size). Object snapshots arrive with the projector in PR 2.
3. **Service-to-service auth: HMAC-SHA256.** Header `X-Helix-Signature: t=<unix>,v1=<hex>` over
   `t + "." + raw_body` with a shared secret (`AI_SYNC_SECRET`, one per environment, never in the repo).
   Requests older than 5 minutes are rejected; comparison is constant time. Unset secret = endpoint disabled
   (fail closed), same as `HELIX_AUTH_SECRET` in production.
4. **Idempotency.** `event_id` is the primary key of `ai.sync_inbox`; redelivery is a no-op (`ON CONFLICT DO NOTHING`).
5. **Tenant safety.** Tenant comes from the signed event, never from a client header; every inbox row and every
   projected row is tenant-scoped like the rest of the `ai` schema (RLS applies).
6. **Ordering.** Per-object ordering uses the event's sequence / `occurred_at`; the projector ignores an older
   event for an object it has already advanced past.
7. **Kill switch + visibility.** `AI_SYNC_ENABLED` on both sides; inbox lag and dead-letter counts are exposed
   in the AI events stats and the existing Events admin pages.

## Slices (each its own PR, each merged to `main` when CI is green)

The original plan put "projector + backfill" in one PR. The enterprise and AI data models differ enough
(BOM lines reference enterprise object ids; the AI model uses its own item/revision ids) that the work was
re-split so each mapping is verified on its own.

| PR | Branch | Scope |
|---|---|---|
| 1 (merged #6) | `feat/ai-sync-event-bridge` | `ai.forward` handler + subscriptions + signing; AI `POST /sync/events` + `ai.sync_inbox`. No projection. |
| 2 | `feat/ai-sync-backfill` | Projection framework (queue, worker, ordering, retry/fail, status) + **PDM items & revisions** end to end: snapshots, backfill CLI, status endpoint |
| 3 | `feat/ai-sync-bom` | BOM headers, BOM revisions and lines (enterprise references resolved to PDM items on the enterprise side) |
| 4 | `feat/ai-sync-change-quality` | Change orders / affected items and quality issues into the graph; drift check (enterprise vs AI counts) |
| 5 | `feat/ai-change-impact-panel` | AI impact panel on Change Management using the synced graph |

## What PR 1 contains

Enterprise (`server/services/ai-sync/`): `signing.js`, `config.js`, `forward.js` (wire event, classified errors),
`index.js` (`ai.forward` handler, `AI_SYNC_EVENT_TYPES`, idempotent `ensureAiSyncSubscriptions`); handler registered in the
API (`createApp`) and the job worker (`scripts/job-worker.js`, which runs deliveries).
AI (`ai-platform/apps/ai-api`): `security/sync_signature.py`, `POST /api/v1/ai/sync/events`, `ai.sync_inbox`
(migration 0027, RLS), in-memory and Postgres inbox stores. Tests: `server/tests/ai-sync.test.js` (includes a golden
signature vector shared with Python) and `tests/test_enterprise_sync.py`.

Error handling maps to the framework's retry rules: network/timeout/5xx/429/401 retry with backoff; 400/422 and
missing configuration dead-letter immediately. With `AI_SYNC_ENABLED` off, the handler completes deliveries as
`skipped` — events produced while it is off are not queued for the AI, which is what the PR 2 backfill covers.

### Enabling it (per environment)

1. Generate a long random secret; set `AI_SYNC_SECRET` on the AI API and on the enterprise API + worker.
2. AI API: `AI_SYNC_ENABLED=true`. Enterprise worker: `AI_SYNC_ENABLED=true`, `AI_SYNC_URL=https://<ai-host>/api/v1/ai/sync/events`.
3. Apply migration 0027 and re-run the role provisioning grants (`provision_roles.sql`) so `ai_api` can write `ai.sync_inbox`.
4. Create subscriptions per tenant: `ensureAiSyncSubscriptions(db, { tenantId })`.
5. Rotate secrets by setting the new value as `AI_SYNC_SECRET` and the old one as `AI_SYNC_SECRET_PREVIOUS` on the AI side first.

## What PR 2 adds

**Snapshots (enterprise).** `snapshots.js` attaches an allowlisted snapshot to PDM item/revision events
(`item_number, name, description, item_type, status, ...`; never metadata, owners or attributes). The delete event now also
carries `item_number`/`item_type` so the AI copy can be archived. Snapshots are bounded to 64 KB.

**Projector (AI).** `workers/sync_projector.py` (`--once` / `--watch`, compose service `sync-projector`) claims `received`
rows (lease + `FOR UPDATE SKIP LOCKED`, migration 0028) and reuses `ProductService`, so validation, graph linking and audit
are the same code paths the API uses. It runs with a tenant-scoped service identity limited to
`iam.pdm.items:*` and `iam.graph.entities:*` — never `*:*`, never derived from event content.

| Enterprise | AI |
|---|---|
| item `PART/PRODUCT/ASSEMBLY/OTHER` | `part/product/assembly/component`; `DOCUMENT` is skipped (not product structure) |
| status `DRAFT / IN_WORK, IN_REVIEW / RELEASED / OBSOLETE` | `draft / active / released / obsolete` |
| `PdmItemDeleted` | item archived (`archived` is hidden from the API, like the AI's own archive) |
| revision events | revision of the projected item; deferred until the item exists |

Outcomes recorded on the inbox row: `projected`, `skipped` (with reason: unmapped event type, no snapshot, DOCUMENT,
superseded by a later event), `received` again (retry, e.g. parent item not projected yet), `failed` after 5 attempts.
Nothing retries forever and one bad row never blocks the batch.

**Ordering.** Rows are applied in inbox order by a single projector (run one replica); a late older event for an object
whose later event is already projected is skipped as superseded.

**Backfill.** `node scripts/ai-sync.js backfill --tenant <id> [--dry-run]` sends current items then revisions with
deterministic refs (`backfill:<tenant>:<kind>:<id>:v<version>`), so re-running is safe and unchanged objects show as
duplicates. It aborts after 5 consecutive failures. `node scripts/ai-sync.js subscribe --tenant <id>` creates the
subscriptions. (`npm run ai-sync -- <command> ...`.)

**Status.** `GET /api/v1/ai/sync/status` (audit-read capability) returns inbox counts by status for the caller's tenant;
`failed > 0` or a growing `pending` means the projector is down or rows are being rejected. The drift check against
enterprise counts arrives with PR 4.

### Enabling PR 2 (in addition to the PR 1 steps)

1. Apply migration 0028 and re-run `provision_roles.sql`.
2. Start the projector: `docker compose --profile workers up -d sync-projector` (one replica).
3. `node scripts/ai-sync.js subscribe --tenant <id>`, then `node scripts/ai-sync.js backfill --tenant <id> --dry-run`, then without `--dry-run`.
4. Watch `GET /api/v1/ai/sync/status` until `pending` reaches 0.

Known limits: an item re-created in the enterprise after being archived in the AI cannot be un-archived through the
service (archived records are not readable) and ends `failed` with a clear error; BOM, change and quality events are
recorded but skipped ("not projected yet") until their slices land.

## What PR 3 adds (BOM)

The two models differ: the enterprise BOM is a container (header -> revisions -> lines naming parts by
`parent_object_id` / `child_object_id`), while the AI model hangs structure off **product revisions**
(`parent_revision_id`, `child_item_id`). The mapping is deliberately conservative:

| Enterprise | AI |
|---|---|
| BOM header (`bom_number`, type, status) | BOM header (`bom_key`, same type; `DRAFT/IN_REVIEW/RELEASED/SUPERSEDED/OBSOLETE` -> `draft/in_review/released/superseded/obsolete`) |
| BOM revision | a **product revision of the BOM revision's root item**, labelled with the BOM revision number (status -> draft/active/released/obsolete). It needs the root item (`bom_revisions.object_id` -> PDM item); without one it is skipped |
| BOM line | BOM line keyed by `line_ref`; parent = the line's own parent item, else the revision's root item; the parent revision (same label) is created on that item if missing |
| `BomLineRemoved` | the AI line is soft-deleted (found by `line_ref`) |

**References are resolved on the enterprise side** (`resolveItemRef`: `pdm_items.object_id`, else item number,
tenant-scoped) and sent as `{item_number, item_type}`. A reference that is not a PDM item is sent as `null` and the AI
side **skips the line with a reason** ("child is not a PDM item (<ref>)") rather than inventing an item. Parents that
are not projected yet are retried (items first, then the header, then lines), so ordering between events does not matter.

Backfill now sends, in order: PDM items, PDM revisions, BOM headers, BOM revisions, BOM lines.

### BOM completion (follow-up to PR 3)

Every enterprise BOM event now ends in an explicit outcome; nothing is left as "not yet":

| Enterprise event | Outcome |
|---|---|
| `BomCreated`, `BomUpdated` | projected: BOM header |
| `BomRevisionCreated/Revised/Released/StatusChanged` | projected: structure revision of the root item |
| `BomLineAdded/Updated`, `BomLineRemoved` | projected: BOM line (removal soft-deletes it) |
| `BomSubstituteAdded`, `BomSubstituteRemoved` | projected: **alternate line** `SUB-<id>` under the same parent, `substitute_for_item_id` = the primary item, `alternate_of_line_id` = the primary line when the substitute is attached to a line (deferred until that line is projected) |
| `BomBaselineCreated/Frozen` | **not applicable**: the AI model has no baselines. Not forwarded by the enterprise |
| `BomTransformed`, `BomValidationCompleted`, `BomCompared`, `BomRollupCompleted`, `BomBulkCompleted` | **not applicable**: derived results the AI platform computes itself from the synced structure. Not forwarded; if one arrives anyway it is skipped as `not applicable: <reason>` |

Changes made while closing the gaps:
- **Structure revision label** is now `<BOM number>/<revision>` (for example `EBOM-PUMP/A1`), so a BOM revision can no longer
  collide with a PDM revision of the same item or share a revision with the same item in another BOM. Labels over 64
  characters are cut and carry a short digest, so they stay unique. (No environment had sync enabled, so no data was relabelled.)
- **Removals mirror the enterprise even when the AI header is obsolete/superseded.** The sync passes
  `enforce_immutable=False`; the API's own `DELETE` keeps the guard.
- Backfill also sends substitutes (versioned by `updated_at`, since the table has no version column).

Remaining by design:
- Lines whose parts are not PDM items (free-text part numbers, the seeded `DEMO-*` parts) are skipped with a reason
  and visible in the inbox; create the PDM items (or fix the reference) and re-run the backfill.
- Substitutes inherit those rules: an unresolvable substitute or primary item is skipped with a reason. The
  enterprise only persists a primary for substitutes attached to a **line**; a revision-level substitute has none, so
  it is skipped ("no resolvable primary item") rather than guessed.

## Out of scope for PR 1

Projection into graph/product/BOM tables, backfill of existing data, any UI, write actions from the Copilot,
requirements/V&V events (PR 2 onwards, see above).

## Risks / open points

- Snapshot size: bounded (fields allowlist per object type) so a BOM with thousands of lines is not inlined;
  line-level events carry the line only.
- Secret rotation: support two secrets (`AI_SYNC_SECRET`, `AI_SYNC_SECRET_PREVIOUS`) during rotation.
- A permanently down AI platform must not slow enterprise writes: delivery is asynchronous (outbox), so it
  only grows the delivery backlog, which retention already bounds.
