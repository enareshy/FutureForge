# AI Platform ↔ Enterprise Sync — Design (Phase 1)

Status: **PR 1 implemented** (transport + inbox, no projection). Branch: `feat/ai-sync-event-bridge`.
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

| PR | Branch | Scope |
|---|---|---|
| 1 | `feat/ai-sync-event-bridge` | `ai.forward` handler + subscriptions + signing; AI `POST /sync/events` + `ai.sync_inbox` migration; tests both sides. **No projection yet.** |
| 2 | `feat/ai-sync-backfill` | Projector (events -> ai tables) + scheduled/initial backfill job + reconciliation counts |
| 3 | `feat/ai-sync-drift-check` | Drift dashboard/endpoint (enterprise vs AI counts, lag) |
| 4 | `feat/ai-change-impact-panel` | AI impact panel on Change Management using the synced graph |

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

## Out of scope for PR 1

Projection into graph/product/BOM tables, backfill of existing data, any UI, write actions from the Copilot,
requirements/V&V events.

## Risks / open points

- Snapshot size: bounded (fields allowlist per object type) so a BOM with thousands of lines is not inlined;
  line-level events carry the line only.
- Secret rotation: support two secrets (`AI_SYNC_SECRET`, `AI_SYNC_SECRET_PREVIOUS`) during rotation.
- A permanently down AI platform must not slow enterprise writes: delivery is asynchronous (outbox), so it
  only grows the delivery backlog, which retention already bounds.
