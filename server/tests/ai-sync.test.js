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
  assert.deepEqual(config, { enabled: true, url: "http://x/y", secret: "s", timeoutMs: 9000 });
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
    { config: CONFIG, forward: async (event, payload) => (seen.push([event.event_ref, payload]), { forwarded: true }) }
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
