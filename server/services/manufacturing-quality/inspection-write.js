// Controlled routine updates of an inspection (INC-21, stage 3).
//
// What this is: edits of descriptive and in-progress recording fields while an inspection is PLANNED or IN_PROGRESS.
// What this is not: a lifecycle change. The status, inspector (`performed_by`), completion time (`performed_at`),
// organization, tenant and audit identity are never written here, and nothing is written to the status history (an
// ordinary edit is not a status change; it is audited with the names of the fields it changed, not their values).
//
// Authorization is decided from the PERSISTED record: the inspection is resolved first (tenant-scoped, readable by the
// caller, otherwise the same 404), then `update` is required at its own organization. Nothing in the request can name
// the organization or tenant that is checked. The write is a single guarded UPDATE
// (`WHERE id AND tenant_id AND version AND status`) in one transaction with its audit record: a concurrent change
// makes it match zero rows, which is a 409 with nothing written.
import { nowIso } from "../../db.js";
import { queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { inspectionVersionConflict } from "./errors.js";
import { auditInspectionDenialAsync, inspectionAllowedAsync, inspectionForbidden } from "./inspection-authz.js";
import { requireReadableInspectionAsync } from "./inspection-read.js";
import { assertChangesAllowed, changedColumns, prepareInspectionUpdate } from "./inspection-write-rules.js";
import { normalizeInspectionInputAsync, publicInspection } from "./quality.js";
import { QualityRefusal, REFUSAL } from "./transitions.js";

// Refusals worth a denial audit entry: attempts to change what the record's state or the server forbids.
const AUDITED = new Set([REFUSAL.IMMUTABLE, REFUSAL.INVALID_STATE, "protected_field"]);

async function guarded(db, actor, row, ip, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof QualityRefusal && AUDITED.has(err.reason)) await auditInspectionDenialAsync(db, actor, row, "edit", err.reason, ip);
    throw err;
  }
}

/**
 * @param {object} body  editable fields plus the current `version` (required). Anything else the server owns is refused or ignored.
 * @returns the updated public inspection (unchanged, same version, when the request changes nothing)
 */
export async function updateInspectionAsync(db, tenantId, actor, ref, body, ip = null) {
  if (!actor?.id) throw new HttpError(401, "Authentication required");
  const tenant = Number(tenantId);
  const row = await requireReadableInspectionAsync(db, tenant, actor, ref);
  if (!(await inspectionAllowedAsync(db, actor, "update", row.organization_id))) {
    await auditInspectionDenialAsync(db, actor, row, "edit", REFUSAL.PERMISSION, ip);
    throw inspectionForbidden();
  }

  const prepared = await guarded(db, actor, row, ip, async () => prepareInspectionUpdate({ row, body }));
  if (Number(row.version) !== prepared.version) {
    throw inspectionVersionConflict({ expected_version: prepared.version, actual_version: Number(row.version) });
  }
  const input = await normalizeInspectionInputAsync(db, tenant, prepared.body, row);
  const changed = changedColumns(row, input);
  await guarded(db, actor, row, ip, async () => assertChangesAllowed(row, changed));
  if (!changed.length) return publicInspection(row);

  const next = Number(row.version) + 1;
  const assignments = [...changed.map((c) => `${c} = ?`), "version = ?", "updated_by = ?", "updated_at = ?"].join(", ");
  const params = [...changed.map((c) => input[c]), next, actor.id, nowIso(), row.id, tenant, Number(row.version), row.status];
  await transactionAsync(db, async () => {
    const result = await runAsync(db, `UPDATE quality_inspections SET ${assignments} WHERE id = ? AND tenant_id = ? AND version = ? AND status = ?`, params);
    if ((result.changes || 0) !== 1) throw inspectionVersionConflict({ expected_version: Number(row.version) });
    await writeAuditAsync(db, {
      actor,
      action: "manufacturing-quality.inspection.update",
      resourceType: "quality_inspection",
      resourceId: row.inspection_ref,
      details: { code: row.code, fields: changed, version_before: Number(row.version), version_after: next },
      ip,
    });
  });
  return publicInspection(await queryOneAsync(db, "SELECT * FROM quality_inspections WHERE id = ?", [row.id]));
}
