// Builds the wire event and POSTs it, signed, to the AI platform. Errors carry an event-framework
// `category` so the existing delivery engine decides retry vs dead-letter (see events/validation.js):
// network/timeout/5xx/429 are retried with backoff; 4xx contract errors go straight to dead letters.
import { SIGNATURE_HEADER, signBody } from "./signing.js";

export const MAX_PAYLOAD_BYTES = 64 * 1024; // matches ai_api/schemas/sync.py

function isoUtc(value) {
  if (!value) return null;
  const text = String(value);
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) return text;
  return `${text.replace(" ", "T")}Z`; // framework stores UTC 'YYYY-MM-DD HH:MM:SS'
}

function boundedPayload(payload) {
  const value = payload && typeof payload === "object" ? payload : {};
  const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  if (bytes <= MAX_PAYLOAD_BYTES) return value;
  // Never fail the delivery over size: ship a marker; the backfill/projector re-reads the object.
  return { _truncated: true, _original_bytes: bytes };
}

// Change-order affected items are events on the *order*, but each affected item is its own object: if all of
// them shared the order's identity, a late (retried) event for one item could be "superseded" by a later event
// for another item of the same order and its link would be lost. Give each one a distinct identity.
export const AFFECTED_ITEM_OBJECT_TYPE = "change_affected_item";

export function affectedItemObjectId(orderId, objectType, objectId) {
  return `${orderId}:${objectType}:${objectId}`;
}

function objectIdentity(event, payload) {
  if (String(event.event_type_code).startsWith("ChangeAffectedItem") && payload && payload.object_id != null) {
    return {
      type: AFFECTED_ITEM_OBJECT_TYPE,
      id: affectedItemObjectId(event.source_object_id, payload.object_type, payload.object_id),
    };
  }
  return { type: event.source_object_type || null, id: event.source_object_id == null ? null : String(event.source_object_id) };
}

export function buildSyncEvent(event, payload, snapshot = null) {
  const identity = objectIdentity(event, payload);
  return {
    event_ref: String(event.event_ref),
    event_type: String(event.event_type_code),
    event_version: Number(event.event_version) || 1,
    tenant_id: Number(event.tenant_id),
    source_module: event.source_module || "",
    object_type: identity.type,
    object_id: identity.id,
    object_revision: event.source_object_revision || null,
    sequence_number: event.sequence_number == null ? null : Number(event.sequence_number),
    occurred_at: isoUtc(event.occurred_at),
    correlation_id: event.correlation_id || null,
    payload: boundedPayload(payload),
    snapshot: snapshot && typeof snapshot === "object" ? boundedPayload(snapshot) : null,
  };
}

function failure(message, category, code) {
  const error = new Error(message);
  error.category = category;
  error.code = code;
  return error;
}

function classifyStatus(status) {
  if (status === 401 || status === 403) return ["authentication", "authentication_failed"];
  if (status === 429) return ["rate_limit", "rate_limited"];
  if (status === 422 || status === 400) return ["schema", "invalid_payload"];
  if (status >= 500) return ["external_system", "remote_unavailable"];
  return ["external_system", "remote_rejected"];
}

export async function forwardEvent(
  event,
  payload,
  config,
  { snapshot = null, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}
) {
  if (!config.url || !config.secret) {
    throw failure("AI sync is enabled but AI_SYNC_URL or AI_SYNC_SECRET is not set", "configuration", "missing_configuration");
  }
  const wire = buildSyncEvent(event, payload, snapshot);
  const body = JSON.stringify(wire);
  const timestamp = Math.floor(now() / 1000);
  let response;
  try {
    response = await fetchImpl(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: signBody(config.secret, body, timestamp) },
      body,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (cause) {
    const timedOut = cause?.name === "TimeoutError" || cause?.name === "AbortError";
    // The message deliberately omits the URL and headers (no secret/endpoint leakage into delivery logs).
    throw failure(
      timedOut ? "AI sync request timed out" : "AI sync request failed to connect",
      timedOut ? "timeout" : "network",
      timedOut ? "request_timeout" : "connection_refused"
    );
  }
  if (!response.ok) {
    const [category, code] = classifyStatus(response.status);
    throw failure(`AI sync rejected the event (HTTP ${response.status})`, category, code);
  }
  const ack = await response.json().catch(() => ({}));
  return { forwarded: true, duplicate: Boolean(ack.duplicate), event_ref: wire.event_ref };
}
