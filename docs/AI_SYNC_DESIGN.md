# AI Platform ↔ Enterprise Sync — Design (Phase 1)

Status: **PR 1-4b merged; PR 5 in review** (AI impact panel on Change Management).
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
| 4 | `feat/ai-sync-change-quality` | Change requests/orders/affected items into the graph, quality issues into the AI quality model, and the drift check (enterprise vs AI counts) |
| 4b | `feat/ai-sync-quality-actions` | Corrective actions and inspections into the AI quality model; drift counts for both |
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

## What PR 4 adds (change management, quality issues, drift check)

**Change management -> knowledge graph.** The AI model already has graph types for changes, so there is no new table:

| Enterprise | AI |
|---|---|
| Change request (`ChangeRequest*`) | graph entity `change_request` (key = request number; status/category/priority/reason in `properties`) |
| Change order (`ChangeOrder*`) | graph entity `engineering_change` (key = order number; its request number in `properties`) |
| Affected item added/removed | `affects` edge from the order to the item's (or BOM's) graph entity; disposition on the edge; removal deletes the edge |

Rejected, withdrawn and cancelled changes stay in the graph (history, "what changed this part") but are marked `inactive`; the real
status is always kept in `properties`. An affected object is resolved on the enterprise side exactly like a BOM line
reference: a PDM item, or a BOM when the object type says so. One that is neither is skipped with a reason
("affected object is not a PDM item or BOM (<id>)"). Edges wait (retry) until both the order and the item exist.

**Affected items have their own identity.** They are events on the *order*, but each is its own object. Keyed by the order alone, a
retried event for one item could be "superseded" by a later event for another item of the same order and its link silently
lost. The enterprise now sends `change_affected_item` / `<order id>:<object type>:<object id>`, and a test covers the late-retry case.

**Quality issues -> the AI quality model** (`QualityService.upsert_issue`): code -> issue key, type/severity/status/disposition
lower-cased onto the AI vocabularies (an unsupported value is skipped with a reason, `''` disposition -> `none`), detected time,
and the product/component references resolved to AI items (retried until those items exist; absent references are fine). The
service also links the issue into the graph.

**A bug fixed on the way.** The AI graph rule `quality_affects` only allowed source type `quality_issue` and target `part`, but
the quality service creates `nonconformance` entities (the default issue type) and can point at `product` items, so those links
were silently dropped ("relationship source type is not allowed"). The rules (in code, so for every tenant) now allow
`nonconformance` as a source/target and `product` as a target.

**Drift check.** `node scripts/ai-sync.js drift --tenant <id>` sends a signed `POST /api/v1/ai/sync/drift` (same HMAC as events;
override the URL with `AI_SYNC_DRIFT_URL`) and prints enterprise count, AI count and gap per kind (items, BOM headers/lines/
substitutes, change requests/orders/affected items, quality issues), plus the most common skip and failure reasons. It exits 1
for: failed rows, a backlog, the AI holding **more** than the enterprise, or a gap larger than everything that was skipped (records
that never arrived, so run the backfill). A gap fully explained by skipped rows (for example parts that are not PDM items) is reported but
is not an error. The AI side counts only records stamped `source_system = helix-enterprise`.

The backfill also sends change requests, change orders, affected items and quality issues, in that order, after the BOM data.


## What PR 4b adds (corrective actions and inspections)

Both go into the existing AI quality model (`QualityService.upsert_action` / `upsert_inspection`), so the AI side gets its
own validation, audit, events and graph links (an action links to its issue with a `resolves` edge, which works for
`nonconformance` issues because of the PR 4 rule fix).

| Enterprise | AI |
|---|---|
| Corrective action (`CorrectiveActionChanged`) | quality action keyed by `code`, attached to its issue |
| Inspection (`QualityInspectionRecorded/StatusChanged`) | inspection keyed by `code`, optionally attached to an issue, product and component |

Vocabularies are the same set in lower case (`CORRECTIVE/PREVENTIVE/CONTAINMENT`, `OPEN..CANCELLED`, `PLANNED..CANCELLED`,
inspection types); an empty effectiveness becomes `pending`; an unsupported value is skipped with a reason, not coerced.

- **Resolved on the enterprise side:** the issue (by code), the owner / performer (by username, since the AI side holds no
  enterprise user ids) and the product / component item references.
- **Order does not matter:** an action or inspection whose issue (or item) has not arrived is retried until it does.
  An action that names no issue is skipped ("corrective action has no quality issue").
- **Bounded:** evidence is limited to 50 entries on the enterprise side (the AI schema allows 200); results are parsed JSON
  objects only.
- **Not projected (no AI counterpart):** the action's free-text `root_cause` (the AI model has structured root-cause
  records with a classification the enterprise does not hold, so a guess would be invented data), and an inspection's link to an
  operation (manufacturing operations are not synced).

The backfill sends corrective actions and then inspections after the quality issues; the drift report counts both.

## Out of scope for PR 1

Projection into graph/product/BOM tables, backfill of existing data, any UI, write actions from the Copilot,
requirements/V&V events (PR 2 onwards, see above).

## Risks / open points

- Snapshot size: bounded (fields allowlist per object type) so a BOM with thousands of lines is not inlined;
  line-level events carry the line only.
- Secret rotation: support two secrets (`AI_SYNC_SECRET`, `AI_SYNC_SECRET_PREVIOUS`) during rotation.
- A permanently down AI platform must not slow enterprise writes: delivery is asynchronous (outbox), so it
  only grows the delivery backlog, which retention already bounds.

## Dev run-book (verified 2026-11-30)

Sync was enabled on an isolated dev stack: a dedicated `pgvector/pgvector:pg16` container (host port 5433), the
enterprise API (:3001) plus `scripts/job-worker.js`, the AI API (:8011) and the projector. Order that worked on a
fresh database:

1. Start the enterprise API against the new database once (it migrates and seeds).
2. Apply AI migrations up to 0018, run `provision_roles.sql` as the superuser, set the `ai_api`, `ai_worker` and
   `ai_migrate` passwords, apply the rest as `ai_migrate` with session role `ai_owner`, then re-run `provision_roles.sql`
   so the grants cover `ai.sync_inbox` (0027/0028). `scripts/migrate.sh` needs a local `psql`; without one, run the
   same statements through `psql` inside the database container.
3. Start the AI API as `ai_api` and the projector as `ai_worker`, both with `AI_SYNC_ENABLED=true` and the shared
   `AI_SYNC_SECRET`; set `AI_MAX_REQUEST_BYTES=30000000` if settings validation complains.
4. `npm run ai-sync -- subscribe --tenant 1`, `backfill --tenant 1`, run the projector until `pending` is 0
   (it takes 10 rows per pass with `--once`), then `drift --tenant 1`.

What it showed: items, change requests/orders and affected items arrived and matched; the seeded demo BOM (no root
PDM item, parts that are not PDM items) was skipped with reasons the drift report lists. A change created through the
app reached the AI platform within about a minute via the worker, and the AI change-impact endpoint returned the
affected part. Unrelated: the worker dead-letters `requirement-pdm.plm-change` deliveries (no handler registered).

## What PR 5 adds (AI impact panel)

Change Management gets an **AI impact analysis** section under a selected change order's affected items. It is
read-only and on demand (one button), so deployments without the AI platform or with sync off make no calls.

- The panel finds the order in the AI graph by searching `engineering_change` entities for its order number (the
  synced entity's `stable_key`) and then calls `GET /api/v1/ai/graph/changes/{id}/impact`. No new AI endpoint.
- It shows direct and indirect reach grouped by type (parts, BOMs, quality issues...), with the relationship path
  and confidence for each.
- Honest states: not synced yet (with the drift command to run), nothing linked (affected items that are not PDM
  items are never synced), AI copy behind the enterprise status, truncated result, and a retryable error.
- The existing BOM where-used suggestion stays; it answers a different question (consumers of one object).

**One command:** `bash scripts/dev-sync-stack.sh` does all of the above idempotently (database container, API, worker,
roles and migrations, AI API, projector in watch mode, subscriptions, backfill, Vite with the AI proxy pointed at the
dev AI API). State and logs live in the git-ignored `.dev-sync/`. Every tenant, including ones created later, is subscribed and backfilled automatically.

## Closing the loop (slice 1: propose, approve, apply)

The Copilot action lifecycle already existed (propose -> approve by someone else -> execute, with permission
re-checks, a replay guard and audit) but no executor was configured, so approved actions could never reach the
enterprise. Slice 1 adds the executor and the first allowlisted action.

| | |
|---|---|
| Action | `change.add_affected_item`, target `change_order:<order_ref>`; arguments `order_ref`, `object_type` (`pdm_item`), `object_id`, `disposition`, `notes` |
| Proposal | validated up front (`enterprise_actions.py`): malformed or unexpected arguments never reach a reviewer; proposals are inert |
| Approval | a different person (superusers excepted), as before |
| Execution | `POST /api/v1/change/orders/:ref/affected-items` with the **executing user's own session token**, so the enterprise applies its own permissions, order-status rules and audit; the AI holds no enterprise credential |
| Safety | allowlist (unknown types fail closed); operation hash binds what was approved; a replay returns 409; enterprise refusals (403/409/422) mark the action `failed` and are not retried |
| Round trip | the new affected item is forwarded by the normal sync, so the AI graph reflects it within about a minute |

**UI.** Under the AI impact analysis on Change Management: *Suggested changes* lists assemblies that consume an
affected part (graph where-used) and are not yet on the order or already proposed; **Propose adding** records a
proposal; proposals for the order show Approve / Reject (reason required) / Apply, and applying refreshes the
order's affected items. Items need a real item number (`properties.item_key`); graph keys are lower-cased and are
never sent to the enterprise.

Not in slice 1: creating change requests, releasing or approving orders, quality actions, bulk proposals, and
AI-initiated (unprompted) proposals. Each is a new entry in the executor's allowlist with its own validation.

### Slice 2: create a change request, create a corrective action

The executor is now a registry of `ActionSpec`s (validate, path, body, result), so each new write is declarative.

| Action | Target | Arguments | Enterprise call |
|---|---|---|---|
| `change.create_request` | `change_requests` | `title`, `description`, `category`, `priority`, `reason` (enums checked) | `POST /change/requests` |
| `quality.create_corrective_action` | `quality_issue:<issue_ref>` | `issue_ref`, `title`, `description`, `action_type` | `POST /manufacturing-quality/corrective-actions` |

UI: *Propose a change request for approval* on the Requests tab; *Quality issues linked to this change* in the impact
panel (an issue is offered only if the graph entity carries its enterprise `issue_ref`). Both use the shared
approve / reject / apply queue. Same guarantees as slice 1: nothing is written until an approved proposal is applied,
and then with the applying user's own permissions.

### Slice 3: unprompted proposals (the proposal scanner)

`workers/proposal_scanner.py` (`--once` / `--watch`, compose service `proposal-scanner`) raises proposals on its own
from the synced graph. **Opt-in:** it does nothing unless `AI_PROPOSAL_SCANNER_ENABLED=true`
(`AI_PROPOSAL_SCAN_INTERVAL_SECONDS`, default 300). It only proposes: approval and applying stay with people.

| Rule | Raises |
|---|---|
| Open change order (DRAFT / IN_REVIEW) with an affected part that is used by an item not on the order | `change.add_affected_item` for that item (max 5 per order) |
| HIGH / CRITICAL open quality issue with no corrective action | `quality.create_corrective_action` |

Properties: proposals are attributed to `ai-assistant` with **no enterprise user id**, so they can never be mistaken
for a person's, and an `ai-assistant` principal holds only read permissions. Duplicates are suppressed by the
operation hash, so a rejected proposal is not raised again. A run is capped at 25 proposals. Tenants are enumerated
under `system_scope()` (`list_graph_tenant_ids`) and each scan runs under `tenant_scope()`.

Also fixed here: a quality issue's graph entity now carries the enterprise `issue_ref` in `properties.source_ref`,
which the corrective-action proposer needs; existing entities pick it up the next time the issue is synced.

## Operating it (health, rotation, switches)

**Health.** Change Management -> Overview shows an *AI platform* panel: events waiting, failed, applied and skipped;
how long the oldest unprojected event has waited (`oldest_pending_seconds` from `GET /api/v1/ai/sync/status`); the top
failure reasons; and every AI proposal awaiting a decision (including failed ones). The sync badge is amber while it
catches up and red when anything failed or the oldest event has waited more than 5 minutes (the projector is
probably stopped: check the `sync-projector` worker and `GET :9105/readyz`).

**Rotating `AI_SYNC_SECRET`** (no event is lost or rejected at any step):

1. Generate the new secret.
2. AI API: set `AI_SYNC_SECRET=<new>` and `AI_SYNC_SECRET_PREVIOUS=<old>`; restart. It now accepts either.
3. Enterprise API and worker: set `AI_SYNC_SECRET=<new>`; restart. New events are signed with the new secret.
4. Watch the panel until nothing is waiting (events signed with the old secret still verify).
5. AI API: remove `AI_SYNC_SECRET_PREVIOUS`; restart.

**Switches.** `AI_SYNC_ENABLED=false` on the enterprise side stops forwarding (events produced meanwhile are covered by
`ai-sync backfill` later); `AI_PROPOSAL_SCANNER_ENABLED=false` stops unprompted proposals; `AI_COPILOT_ACTIONS_ENABLED=false`
blocks proposing and applying altogether. Existing proposals are never applied by any of these switches.

**When something is wrong.** Red badge with failures: read the failure reasons, fix the cause, and re-run `ai-sync
backfill --tenant N` (idempotent). A proposal that ends `failed` shows the enterprise's reason class (for example
`ConflictError` = already on the order, `AuthorizationError` = the applying user lacks the permission); it is not
retried, so propose it again if it still makes sense.

### Slice 5: approve and release a change order

| Action | Target | Arguments | Enterprise call | Required status |
|---|---|---|---|---|
| `change.approve_order` | `change_order:<order_ref>` | `order_ref`, `reason` (required) | `POST /change/orders/:ref/decide` with `APPROVED` | `IN_REVIEW` |
| `change.release_order` | `change_order:<order_ref>` | `order_ref` | `POST /change/orders/:ref/release` | `APPROVED` |

These are the most consequential actions, so they carry extra guards on top of the usual ones:

- **Human-proposed only.** The proposal scanner can never raise them (`AuthorizationError`); a person has to propose.
- **Status pre-flight.** Just before writing, the executor reads the order with the applying user's token and refuses
  unless it is still in the required status. A proposal approved yesterday cannot act on an order that has since moved
  on; the action ends `failed` (`ConflictError`) and nothing is written.
- **Enterprise rules still apply.** The enterprise enforces the CCB / release permissions and its own separation of
  duties (a requester cannot decide their own order), against the *applying* user. Reject is deliberately not offered.
- **UI:** *Approval and release by proposal* under the selected order (approval needs a reason).

Also fixed: a finished proposal (failed, rejected, expired or executed) could never be proposed again, because
proposals are de-duplicated by operation hash. A **person** re-proposing now starts a new attempt (its own hash and
approval); while an attempt is open it just returns it. The scanner stays fully de-duplicated, so it cannot re-raise
anything a person rejected.

## Enabling sync in an environment

Sync is configuration, not code, and it is meant to be on everywhere the AI platform is used: whatever is created in the
enterprise application should be available to the AI platform. Enabling it is the same set of settings in every
environment.

**Nothing to run per tenant.** The enterprise job worker reconciles every tenant on a timer (`AI_SYNC_RECONCILE_MS`,
default 5 minutes, and once at startup): it creates missing subscriptions, backfills a tenant whose subscriptions were
just created, retries a failed backfill, and, the first time it sees a tenant after a restart, repairs any records the
AI platform never received (per the drift check). A tenant created tomorrow is synced within one interval, and
`ai-sync subscribe|backfill|drift --all-tenants` remains available for manual checks.

| Where | Setting |
|---|---|
| AI API, sync projector, proposal scanner | `AI_SYNC_ENABLED=true`, `AI_PROPOSAL_SCANNER_ENABLED=true` (ConfigMap `ai-api-config`) |
| AI side secret | `AI_SYNC_SECRET` in `ai-api-secrets` (`openssl rand -hex 32`) |
| Enterprise API **and** job worker | `AI_SYNC_ENABLED=true`, `AI_SYNC_SECRET=<same value>`, `AI_SYNC_URL=https://<ai-host>/api/v1/ai/sync/events` |
| Database | migrations 0027/0028 applied and `provision_roles.sql` re-run (the migration job covers the first; the second is the DBA step) |

**Kubernetes.** The base now includes the `ai-sync-projector` and `ai-proposal-scanner` workers (one replica each) and their
metrics services; both default to off. `overlays/staging` switches sync and the scanner on; `overlays/production` leaves
them off until the secret exists and someone flips the two flags in its `configmap-patch.yaml`. The AI API fails closed
without `AI_SYNC_SECRET`, so enabling it before the secret is set rejects events instead of accepting unsigned ones.

**Checking it worked.** Change Management -> Overview shows the sync badge and backlog age; `ai-sync drift --all-tenants`
should end `in sync`. The enterprise side deployment is not described by manifests in this repository: set the three
variables above on whatever runs the enterprise API and `scripts/job-worker.js`.
