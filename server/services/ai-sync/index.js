// AI sync bridge: forwards selected enterprise domain events to the AI platform.
//
// Wiring (see docs/AI_SYNC_DESIGN.md): the Event & Messaging Framework delivers an event to the
// `ai.forward` handler through an ordinary subscription, so retries, dead letters, replay and the
// admin UI all work unchanged. `ensureAiSyncSubscriptions` creates those subscriptions for a tenant.
import { registerHandler } from "../events/handlers.js";
import { createSubscription, getSubscriptionRow } from "../events/subscriptions.js";
import { log } from "../events/hooks.js";
import { readAiSyncConfig } from "./config.js";
import { forwardEvent } from "./forward.js";
import { snapshotFor } from "./snapshots.js";

export const HANDLER_CODE = "ai.forward";

// Event codes the AI platform consumes in Phase 1 (PDM, BOM, change, quality). Requirements and
// verification & validation are a later phase. BOM baselines, transformations, validations,
// comparisons and roll-ups are deliberately not forwarded: the AI model has no baselines and
// computes the others itself (see NOT_APPLICABLE in ai_api/domain/sync_projection.py).
export const AI_SYNC_EVENT_TYPES = Object.freeze([
  "PdmItemCreated", "PdmItemUpdated", "PdmItemDeleted", "PdmItemStatusChanged",
  "PdmRevisionCreated", "PdmRevisionRevised", "PdmRevisionReleased", "PdmRevisionStatusChanged",
  "BomCreated", "BomUpdated", "BomRevisionCreated", "BomRevisionRevised", "BomRevisionReleased",
  "BomRevisionStatusChanged", "BomLineAdded", "BomLineUpdated", "BomLineRemoved",
  "BomSubstituteAdded", "BomSubstituteRemoved",
  "ChangeRequestCreated", "ChangeRequestSubmitted", "ChangeRequestScreened", "ChangeRequestPromoted",
  "ChangeOrderCreated", "ChangeOrderSubmitted", "ChangeOrderApproved", "ChangeOrderRejected",
  "ChangeOrderReturned", "ChangeOrderReleased", "ChangeOrderCancelled",
  "ChangeAffectedItemAdded", "ChangeAffectedItemRemoved",
  "QualityIssueCreated", "QualityIssueStatusChanged", "QualityInspectionRecorded",
  "QualityInspectionStatusChanged", "CorrectiveActionChanged",
]);

export async function aiForwardHandler(
  { db, event, payload },
  { config = readAiSyncConfig(), forward = forwardEvent, snapshot = snapshotFor } = {}
) {
  if (!config.enabled) return { skipped: true, reason: "ai sync disabled" };
  if (event.tenant_id == null) return { skipped: true, reason: "event has no tenant" };
  // A missing snapshot is not an error (object deleted since, or an event type with no mapping yet):
  // the AI side records the event and skips it with a reason.
  return forward(event, payload, config, { snapshot: snapshot(db, event, payload) });
}

export function registerAiSyncHandler() {
  registerHandler(HANDLER_CODE, (context) => aiForwardHandler(context), {
    description: "Forward the event, signed, to the AI platform sync endpoint",
    module: "ai-sync",
    builtin: false,
  });
}

export function subscriptionCode(tenantId, eventTypeCode) {
  return `ai-sync-${Number(tenantId)}-${String(eventTypeCode).toLowerCase()}`.slice(0, 64);
}

// Idempotent: creates the missing subscriptions for one tenant and leaves existing ones untouched.
// Event types that are not registered in this installation are skipped, not fatal.
export function ensureAiSyncSubscriptions(db, { tenantId, eventTypes = AI_SYNC_EVENT_TYPES, actor = null } = {}) {
  if (!Number.isFinite(Number(tenantId))) throw new Error("tenantId is required");
  const result = { created: [], existing: [], skipped: [] };
  for (const eventTypeCode of eventTypes) {
    const code = subscriptionCode(tenantId, eventTypeCode);
    if (getSubscriptionRow(db, code)) {
      result.existing.push(code);
      continue;
    }
    try {
      createSubscription(
        db,
        {
          code,
          name: `AI sync: ${eventTypeCode}`,
          description: "Forwards the event to the AI platform (docs/AI_SYNC_DESIGN.md)",
          subscriber: "ai-platform",
          event_type_code: eventTypeCode,
          handler: HANDLER_CODE,
          status: "active",
        },
        actor,
        Number(tenantId)
      );
      result.created.push(code);
    } catch (error) {
      log("warn", "ai_sync.subscription_skipped", { event_type: eventTypeCode, error: error.message });
      result.skipped.push({ event_type: eventTypeCode, reason: error.message });
    }
  }
  return result;
}
