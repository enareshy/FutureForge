import test from "node:test";
import assert from "node:assert/strict";
import { signBody, SIGNATURE_HEADER } from "../services/ai-sync/signing.js";
import { readAiSyncConfig } from "../services/ai-sync/config.js";
import { buildSyncEvent, forwardEvent, MAX_PAYLOAD_BYTES } from "../services/ai-sync/forward.js";
import {
  AI_SYNC_EVENT_TYPES,
  HANDLER_CODE,
  aiForwardHandler,
  registerAiSyncHandler,
  subscriptionCode,
} from "../services/ai-sync/index.js";
import { getHandler } from "../services/events/handlers.js";
import { bomLineSnapshot, bomRevisionSnapshot, bomSnapshot, itemSnapshot, revisionSnapshot, snapshotFor } from "../services/ai-sync/snapshots.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";

const CONFIG = { enabled: true, url: "http://ai.test/api/v1/ai/sync/events", secret: "unit-test-secret", timeoutMs: 1000 };
const EVENT = {
  event_ref: "EVT-1",
  event_type_code: "ChangeOrderApproved",
  event_version: 1,
  tenant_id: 7,
  source_module: "change",
  source_object_type: "change_order",
  source_object_id: 42,
  occurred_at: "2026-11-29 10:30:00",
  correlation_id: "corr-1",
};

function response(status, json = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => json };
}

test("signature matches the AI platform's Python implementation (golden vector)", () => {
  // Produced by ai_api.security.sync_signature.sign('unit-test-secret', b'{"a":1}', 1000)
  assert.equal(
    signBody("unit-test-secret", '{"a":1}', 1000),
    "t=1000,v1=a810f2dd7e43c196d8e41d56b688adcbdec03a4c507833f32c16500de1c3df6b"
  );
});

test("config is opt-in and reads the environment", () => {
  assert.equal(readAiSyncConfig({}).enabled, false);
  const config = readAiSyncConfig({ AI_SYNC_ENABLED: "true", AI_SYNC_URL: " http://x/y ", AI_SYNC_SECRET: "s", AI_SYNC_TIMEOUT_MS: "9000" });
  assert.deepEqual(config, { enabled: true, url: "http://x/y", secret: "s", driftUrl: "", usageUrl: "", timeoutMs: 9000 });
  assert.equal(readAiSyncConfig({ AI_SYNC_TIMEOUT_MS: "5" }).timeoutMs, 500);
});

test("wire event maps framework fields and normalises the timestamp to UTC ISO", () => {
  const wire = buildSyncEvent(EVENT, { number: "CO-42" });
  assert.equal(wire.event_type, "ChangeOrderApproved");
  assert.equal(wire.object_id, "42");
  assert.equal(wire.occurred_at, "2026-11-29T10:30:00Z");
  assert.deepEqual(wire.payload, { number: "CO-42" });
  assert.equal(wire.sequence_number, null);
});

test("an oversized payload is replaced by a marker instead of failing the delivery", () => {
  const wire = buildSyncEvent(EVENT, { blob: "x".repeat(MAX_PAYLOAD_BYTES + 10) });
  assert.equal(wire.payload._truncated, true);
  assert.ok(wire.payload._original_bytes > MAX_PAYLOAD_BYTES);
});

test("forward POSTs a signed body the receiver can verify", async () => {
  let call;
  const result = await forwardEvent(EVENT, { a: 1 }, CONFIG, {
    now: () => 1_000_000,
    fetchImpl: async (url, init) => {
      call = { url, init };
      return response(200, { accepted: true, duplicate: true });
    },
  });
  assert.deepEqual(result, { forwarded: true, duplicate: true, event_ref: "EVT-1" });
  assert.equal(call.url, CONFIG.url);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers[SIGNATURE_HEADER], signBody(CONFIG.secret, call.init.body, 1000));
  assert.equal(JSON.parse(call.init.body).tenant_id, 7);
});

test("HTTP failures are classified so the delivery engine retries or dead-letters correctly", async () => {
  const cases = [
    [401, "authentication", true],
    [403, "authentication", true],
    [422, "schema", false],
    [400, "schema", false],
    [429, "rate_limit", true],
    [503, "external_system", true],
    [500, "external_system", true],
  ];
  const { isRetryableCategory } = await import("../services/events/validation.js");
  for (const [status, category, retryable] of cases) {
    await assert.rejects(
      forwardEvent(EVENT, {}, CONFIG, { fetchImpl: async () => response(status) }),
      (error) => {
        assert.equal(error.category, category, `status ${status}`);
        assert.equal(isRetryableCategory(error.category), retryable, `status ${status} retryable`);
        assert.match(error.message, new RegExp(`HTTP ${status}`));
        return true;
      }
    );
  }
});

test("network and timeout errors are retryable and never leak the URL or secret", async () => {
  const { isRetryableCategory } = await import("../services/events/validation.js");
  for (const [name, category] of [["TypeError", "network"], ["TimeoutError", "timeout"], ["AbortError", "timeout"]]) {
    await assert.rejects(
      forwardEvent(EVENT, {}, CONFIG, {
        fetchImpl: async () => {
          const cause = new Error(`boom ${CONFIG.url} ${CONFIG.secret}`);
          cause.name = name;
          throw cause;
        },
      }),
      (error) => {
        assert.equal(error.category, category);
        assert.equal(isRetryableCategory(error.category), true);
        assert.ok(!error.message.includes(CONFIG.url));
        assert.ok(!error.message.includes(CONFIG.secret));
        return true;
      }
    );
  }
});

test("missing URL or secret is a permanent configuration error", async () => {
  const { isRetryableCategory } = await import("../services/events/validation.js");
  for (const config of [{ ...CONFIG, url: "" }, { ...CONFIG, secret: "" }]) {
    await assert.rejects(forwardEvent(EVENT, {}, config, { fetchImpl: async () => response(200) }), (error) => {
      assert.equal(error.category, "configuration");
      assert.equal(isRetryableCategory(error.category), false);
      return true;
    });
  }
});

test("handler is a no-op when disabled, and skips events without a tenant", async () => {
  const forward = async () => assert.fail("must not forward");
  assert.deepEqual(await aiForwardHandler({ event: EVENT, payload: {} }, { config: { ...CONFIG, enabled: false }, forward }), {
    skipped: true,
    reason: "ai sync disabled",
  });
  assert.deepEqual(await aiForwardHandler({ event: { ...EVENT, tenant_id: null }, payload: {} }, { config: CONFIG, forward }), {
    skipped: true,
    reason: "event has no tenant",
  });
});

test("handler forwards when enabled", async () => {
  const seen = [];
  const out = await aiForwardHandler(
    { event: EVENT, payload: { a: 1 } },
    { config: CONFIG, snapshot: () => null, forward: async (event, payload) => (seen.push([event.event_ref, payload]), { forwarded: true }) }
  );
  assert.deepEqual(out, { forwarded: true });
  assert.deepEqual(seen, [["EVT-1", { a: 1 }]]);
});

test("ai.forward is registered with the event framework, idempotently", () => {
  registerAiSyncHandler();
  registerAiSyncHandler();
  const entry = getHandler(HANDLER_CODE);
  assert.ok(entry, "handler registered");
  assert.equal(entry.module, "ai-sync");
});

test("subscription codes are valid event-framework codes and unique per tenant and type", () => {
  const CODE_RE = /^[a-z][a-z0-9._-]{1,63}$/;
  const codes = new Set();
  for (const tenant of [1, 22]) {
    for (const type of AI_SYNC_EVENT_TYPES) {
      const code = subscriptionCode(tenant, type);
      assert.match(code, CODE_RE, code);
      codes.add(code);
    }
  }
  assert.equal(codes.size, 2 * AI_SYNC_EVENT_TYPES.length);
  assert.equal(new Set(AI_SYNC_EVENT_TYPES).size, AI_SYNC_EVENT_TYPES.length, "no duplicate event types");
});

// ── PR 2: snapshots and backfill ────────────────────────────────────────────

const ITEM_ROW = { id: 11, item_ref: "ITM-11", item_number: "PT-100", name: "Pump housing", description: "", item_type: "PART", status: "RELEASED", version: 3, updated_at: "2026-11-01 08:00:00", metadata_json: "{\"secret\":1}", owner_user_id: 5 };
const REVISION_ROW = { id: 21, item_id: 11, revision_ref: "REV-21", revision_number: "A", status: "RELEASED", valid_from: null, valid_to: null, version: 2, updated_at: "2026-11-02 08:00:00", attributes_json: "{}" };

test("item and revision snapshots expose only the allowlisted fields", () => {
  const item = itemSnapshot(ITEM_ROW);
  assert.deepEqual(Object.keys(item).sort(), ["description", "id", "item_number", "item_ref", "item_type", "name", "organization_id", "status", "updated_at", "version"]);
  assert.ok(!("metadata_json" in item) && !("owner_user_id" in item));
  const revision = revisionSnapshot(REVISION_ROW, ITEM_ROW);
  assert.equal(revision.item_number, "PT-100");
  assert.equal(revision.revision_number, "A");
  assert.ok(!("attributes_json" in revision));
});

test("snapshotFor builds the delete snapshot from the event payload and ignores unmapped event types", () => {
  const event = { event_type_code: "PdmItemDeleted", tenant_id: 7, source_object_id: 11 };
  assert.deepEqual(snapshotFor(null, event, { item_ref: "ITM-11", item_number: "PT-100", item_type: "PART" }), {
    deleted: true, item_ref: "ITM-11", item_number: "PT-100", item_type: "PART",
  });
  assert.equal(snapshotFor(null, event, { item_ref: "ITM-11" }), null, "old-style delete payload has nothing to archive by");
  assert.equal(snapshotFor(null, { event_type_code: "RequirementCreated", tenant_id: 7 }, {}), null);
});

test("the handler attaches the snapshot to the forwarded event", async () => {
  let captured;
  await aiForwardHandler(
    { db: "DB", event: EVENT, payload: { a: 1 } },
    { config: CONFIG, snapshot: (db, event) => ({ seen: [db, event.event_ref] }), forward: async (event, payload, config, options) => (captured = options) }
  );
  assert.deepEqual(captured, { snapshot: { seen: ["DB", "EVT-1"] } });
  assert.deepEqual(buildSyncEvent(EVENT, {}, { x: 1 }).snapshot, { x: 1 });
  assert.equal(buildSyncEvent(EVENT, {}).snapshot, null);
});

function fakeRead(tables) {
  return (db, table, tenantId, afterId, limit) =>
    (tables[table] || []).filter((row) => row.tenant_id === tenantId && row.id > afterId).slice(0, limit);
}

test("backfill sends items before revisions with deterministic refs, paged", async () => {
  const tables = {
    pdm_items: [1, 2, 3].map((id) => ({ ...ITEM_ROW, id, tenant_id: 7, item_number: `PT-${id}` })),
    pdm_item_revisions: [{ ...REVISION_ROW, id: 21, item_id: 2, tenant_id: 7 }, { ...REVISION_ROW, id: 22, item_id: 999, tenant_id: 7 }],
  };
  const sent = [];
  const summary = await backfillTenant(null, 7, {
    pageSize: 2,
    read: fakeRead(tables),
    send: async (event, snapshot) => (sent.push([event.event_ref, event.event_type_code, snapshot.item_number]), { duplicate: event.event_ref.endsWith(":3:v3") }),
  });
  assert.deepEqual(sent.map((s) => s[0]), [
    "backfill:7:item:1:v3", "backfill:7:item:2:v3", "backfill:7:item:3:v3", "backfill:7:revision:21:v2",
  ]);
  assert.deepEqual(sent.map((s) => s[1]), ["PdmItemUpdated", "PdmItemUpdated", "PdmItemUpdated", "PdmRevisionRevised"]);
  assert.equal(summary.items, 3);
  assert.equal(summary.revisions, 1, "the orphaned revision is not sent");
  assert.equal(summary.sent, 4);
  assert.equal(summary.duplicates, 1);
  assert.equal(summary.failed, 0);
});

test("a refresh tag makes every record a new event once; the same tag twice is a no-op", async () => {
  const tables = { pdm_items: [{ ...ITEM_ROW, id: 1, tenant_id: 7 }], pdm_item_revisions: [] };
  const refs = async (refresh) => {
    const seen = [];
    await backfillTenant(null, 7, { refresh, read: fakeRead(tables), send: async (event) => (seen.push(event.event_ref), {}) });
    return seen;
  };
  const plain = await refs("");
  const tagged = await refs("owners");
  assert.notDeepEqual(tagged, plain, "the tag changes the event reference, so the AI side projects the record again");
  assert.deepEqual(await refs("owners"), tagged, "the same tag always yields the same reference");
  assert.match(tagged[0], /:r-owners$/);
});

test("backfill is tenant-scoped and a dry run sends nothing", async () => {
  const tables = {
    pdm_items: [{ ...ITEM_ROW, id: 1, tenant_id: 7 }, { ...ITEM_ROW, id: 2, tenant_id: 8 }],
    pdm_item_revisions: [],
  };
  const summary = await backfillTenant(null, 7, { dryRun: true, read: fakeRead(tables), send: async () => assert.fail("must not send") });
  assert.equal(summary.items, 1);
  assert.equal(summary.sent, 0);
});

test("backfill aborts after repeated failures instead of grinding through everything", async () => {
  const tables = { pdm_items: Array.from({ length: 20 }, (_, i) => ({ ...ITEM_ROW, id: i + 1, tenant_id: 7 })), pdm_item_revisions: [] };
  let calls = 0;
  const summary = await backfillTenant(null, 7, { read: fakeRead(tables), send: async () => { calls += 1; throw new Error("AI down"); } });
  assert.equal(summary.aborted, true);
  assert.equal(calls, 5);
  assert.equal(summary.failed, 5);
  assert.match(summary.errors[0], /AI down/);
});

test("backfill keeps going after an isolated failure", async () => {
  const tables = { pdm_items: [1, 2, 3].map((id) => ({ ...ITEM_ROW, id, tenant_id: 7 })), pdm_item_revisions: [] };
  const summary = await backfillTenant(null, 7, {
    read: fakeRead(tables),
    send: async (event) => { if (event.source_object_id === 2) throw new Error("boom"); return {}; },
  });
  assert.deepEqual([summary.sent, summary.failed, summary.aborted], [2, 1, false]);
});

// ── PR 3: BOM ───────────────────────────────────────────────────────────────────────────────────

const BOM_ROW = { id: 5, bom_ref: "BOM-5", bom_number: "EBOM-PUMP", name: "Pump", description: "", bom_type: "EBOM", status: "RELEASED", version: 2, updated_at: "2026-11-03 09:00:00", metadata_json: "{}" };
const BOM_REV_ROW = { id: 6, bom_id: 5, tenant_id: 7, revision_ref: "BR-6", revision_number: "A1", status: "RELEASED", valid_from: null, valid_to: null, object_id: 900, version: 1, updated_at: "2026-11-03 09:05:00" };
const BOM_LINE_ROW = { id: 31, tenant_id: 7, bom_revision_id: 6, line_ref: "LN-31", parent_object_id: null, child_object_id: "901", quantity: 2, uom: "EA", find_number: "10", sequence: 10, usage: "DESIGN", optional: 0, line_status: "ACTIVE", version: 4, updated_at: "2026-11-03 09:10:00", notes: "secret", attributes_json: "{}" };

test("BOM snapshots expose only allowlisted fields and name their revision context", () => {
  const header = bomSnapshot(BOM_ROW);
  assert.deepEqual(Object.keys(header).sort(), ["bom_number", "bom_ref", "bom_type", "description", "id", "name", "organization_id", "status", "updated_at", "version"]);
  const revision = bomRevisionSnapshot(BOM_REV_ROW, BOM_ROW, { item_number: "PUMP-ASM", item_type: "ASSEMBLY" });
  assert.deepEqual([revision.bom_number, revision.revision_number, revision.root_item.item_number], ["EBOM-PUMP", "A1", "PUMP-ASM"]);
  const line = bomLineSnapshot(BOM_LINE_ROW, BOM_REV_ROW, BOM_ROW, { rootItem: { item_number: "PUMP-ASM", item_type: "ASSEMBLY" }, parent: null, child: { item_number: "HOUSING", item_type: "PART" } });
  assert.equal(line.child_item.item_number, "HOUSING");
  assert.equal(line.parent_item, null, "no parent => hangs off the revision's root item");
  assert.equal(line.revision_number, "A1");
  assert.equal(line.optional, false);
  assert.ok(!("notes" in line) && !("attributes_json" in line));
});

test("an unresolvable child stays null in the snapshot (the AI side skips it; nothing is invented)", () => {
  const line = bomLineSnapshot(BOM_LINE_ROW, BOM_REV_ROW, BOM_ROW, { rootItem: null, parent: null, child: null });
  assert.equal(line.child_item, null);
  assert.equal(line.child_ref, "901");
});

test("backfill sends BOM headers, revisions and lines after the PDM data, resolving references once", async () => {
  const tables = {
    pdm_items: [{ ...ITEM_ROW, id: 1, tenant_id: 7 }],
    bom_headers: [{ ...BOM_ROW, tenant_id: 7 }],
    bom_revisions: [{ ...BOM_REV_ROW }, { ...BOM_REV_ROW, id: 7, bom_id: 404 }],
    bom_lines: [
      { ...BOM_LINE_ROW },
      { ...BOM_LINE_ROW, id: 32, line_ref: "LN-32", child_object_id: "902" },
      { ...BOM_LINE_ROW, id: 33, line_ref: "LN-33", bom_revision_id: 999 },
    ],
  };
  const resolved = [];
  const sent = [];
  const summary = await backfillTenant(null, 7, {
    read: fakeRead(tables),
    resolveItem: (ref) => (resolved.push(String(ref)), { item_number: `ITEM-${ref}`, item_type: "PART" }),
    send: async (event, snapshot) => (sent.push([event.event_ref, event.event_type_code, event.source_module, snapshot.child_item?.item_number ?? snapshot.root_item?.item_number ?? null]), {}),
  });
  assert.deepEqual(sent.map((s) => s[0]), [
    "backfill:7:item:1:v3", "backfill:7:bom:5:v2", "backfill:7:bomrev:6:v1", "backfill:7:bomline:31:v4", "backfill:7:bomline:32:v4",
  ]);
  assert.deepEqual(sent.slice(1).map((s) => [s[1], s[2]]), [["BomUpdated", "bom"], ["BomRevisionRevised", "bom"], ["BomLineUpdated", "bom"], ["BomLineUpdated", "bom"]]);
  assert.deepEqual([summary.boms, summary.bom_revisions, summary.bom_lines], [1, 1, 2], "orphan revision and orphan line are not sent");
  assert.equal(sent[2][3], "ITEM-900", "root item resolved from the revision object");
  assert.equal(sent[3][3], "ITEM-901");
  assert.equal(resolved.filter((r) => r === "901").length, 1, "repeated references are resolved once");
});
