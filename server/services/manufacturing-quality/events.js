// Domain events published by the Manufacturing & Quality Intelligence layer.
//
// Registration is idempotent and safe on every boot; emission is best-effort
// through the shared Event & Messaging Framework so an event hiccup never fails a
// quality write (mirrors verification-validation/events.js).
import { emitDomainEvent, emitDomainEventAsync } from "../events/emit.js";
import { capture, captureAsync, recordStateChange, recordStateChangeAsync } from "../audit.js";
import { createEventType, getEventTypeRow, createEventTypeAsync, getEventTypeRowAsync } from "../events/registry.js";
import { MANUFACTURING_QUALITY_EVENT_TYPES, SOURCE_MODULE } from "./constants.js";

export function ensureManufacturingQualityEventTypes(db) {
  let created = 0;
  for (const type of MANUFACTURING_QUALITY_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(
      db,
      {
        code: type.code,
        name: type.code,
        description: type.description,
        category: "manufacturing-quality",
        source_module: SOURCE_MODULE,
        system: true,
        status: "active",
        enabled: true,
      },
      null,
      null
    );
    created += 1;
  }
  return created;
}

export async function ensureManufacturingQualityEventTypesAsync(db) {
  let created = 0;
  for (const type of MANUFACTURING_QUALITY_EVENT_TYPES) {
    if (await getEventTypeRowAsync(db, type.code)) continue;
    await createEventTypeAsync(
      db,
      {
        code: type.code,
        name: type.code,
        description: type.description,
        category: "manufacturing-quality",
        source_module: SOURCE_MODULE,
        system: true,
        status: "active",
        enabled: true,
      },
      null,
      null
    );
    created += 1;
  }
  return created;
}

export function publishManufacturingQualityEvent(
  db,
  { eventType, payload = {}, objectType = null, objectId = null, tenantId = null, organizationId = null },
  actor = null
) {
  if (!eventType) return null;
  return emitDomainEvent(
    db,
    {
      source_module: SOURCE_MODULE,
      source_object_type: objectType || "quality_issue",
      source_object_id: objectId != null ? String(objectId) : null,
      tenant_id: tenantId ?? null,
      organization_id: organizationId ?? null,
      event_type_code: eventType,
      payload,
    },
    actor
  );
}

export async function publishManufacturingQualityEventAsync(
  db,
  { eventType, payload = {}, objectType = null, objectId = null, tenantId = null, organizationId = null },
  actor = null
) {
  if (!eventType) return null;
  return emitDomainEventAsync(
    db,
    {
      source_module: SOURCE_MODULE,
      source_object_type: objectType || "quality_issue",
      source_object_id: objectId != null ? String(objectId) : null,
      tenant_id: tenantId ?? null,
      organization_id: organizationId ?? null,
      event_type_code: eventType,
      payload,
    },
    actor
  );
}

// Audit evidence that a readiness evaluation was marked stale.
//
// The audit framework classifies an event from words in its action name, and a name containing "read" (as in
// "readiness") is taken for a READ event, which the default policy deliberately does not record. The earlier
// `manufacturing-quality.readiness.stale` action was therefore silently dropped, leaving the stale flag with no
// audit trail. This records the change as an explicit state change instead, so the classification no longer depends
// on the wording of the action. `sourceRecord` ties it to the quality record that caused it.
function stalenessAudit({ actor, tenantId, organizationId = null, evaluationRef, reason, sourceRecord = null, ip = null }) {
  return {
    actor,
    tenant_id: tenantId,
    organization_id: organizationId,
    action: "manufacturing-quality.evaluation.invalidated",
    event_type: "LIFECYCLE_TRANSITION",
    category: "lifecycle",
    object_type: "quality_readiness_evaluation",
    object_id: evaluationRef,
    object_name: evaluationRef,
    before: { stale: 0 },
    after: { stale: 1 },
    reason,
    related_resource_type: sourceRecord?.type ?? null,
    related_resource_id: sourceRecord?.ref ?? null,
    details: { reason, source_record: sourceRecord, action: "mark_stale" },
    ip,
  };
}

export function auditReadinessStale(db, input) {
  return recordStateChange(db, stalenessAudit(input));
}

export function auditReadinessStaleAsync(db, input) {
  return recordStateChangeAsync(db, stalenessAudit(input));
}

// Audit evidence that a readiness evaluation was recorded.
//
// Evaluating readiness persists a new evaluation row, so it is a CREATE, not a read. Its action name
// (`manufacturing-quality.readiness.evaluate`) contains "read", which the audit classifier takes for a READ event,
// and the default policy does not record reads: the entry was silently dropped. The action name is kept (existing
// filters and reports use it) and the event type is stated explicitly instead of being guessed from the wording.
function evaluationAudit({ actor, tenantId, organizationId = null, row, subjectType, subjectRef, ip = null }) {
  const result = { overall_result: row.overall_result, score: Number(row.score) };
  return {
    actor,
    tenant_id: tenantId,
    organization_id: organizationId,
    action: "manufacturing-quality.readiness.evaluate",
    event_type: "CREATE",
    category: "object_data",
    object_type: "quality_readiness_evaluation",
    object_id: row.evaluation_ref,
    object_name: row.evaluation_ref,
    before: null,
    after: result,
    related_resource_type: subjectType,
    related_resource_id: String(subjectRef),
    details: { subject_type: subjectType, subject_ref: String(subjectRef), ...result },
    ip,
  };
}

export function auditReadinessEvaluated(db, input) {
  return capture(db, evaluationAudit(input));
}

export function auditReadinessEvaluatedAsync(db, input) {
  return captureAsync(db, evaluationAudit(input));
}
