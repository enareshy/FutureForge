// Configuration verification (FR-012, docs/MES_CORE.md "Configuration verification"): what was actually built into a work order (the material its executions
// consumed, from genealogy) against what the MBOM says should go in, with the approved substitutions of the BOM taken into account. The answer is a verdict and a
// list of discrepancies, never a silent pass:
//
//   INSUFFICIENT_DATA   nothing has been consumed yet, so there is nothing to compare (not a pass)
//   NO_BASELINE         the work order was made without an MBOM
//   VERIFIED            every MBOM line is matched exactly (by the part or by an approved substitute) and no other part went in
//   DISCREPANCIES       otherwise; each discrepancy is MISSING, SHORT, OVER or UNAPPROVED_PART
//
// A part that is not the MBOM's and not an approved substitute of its line is UNAPPROVED_PART and is flagged. For unresolved discrepancies the user can raise a
// non-conformance in the quality module (one open at a time per work order).
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { writeAuditAsync } from "../audit.js";
import { guardRecord } from "../access-control/engine.js";
import { createQualityIssueAsync } from "../manufacturing-quality/quality.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { identityConflict, identityNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const EPSILON = 1e-6;
const key = (s) => String(s ?? "").trim().toLowerCase();
const round = (n) => Math.round(n * 1e6) / 1e6;

async function load(db, tenantId, woRef) {
  const wo = await getWorkOrderRow(db, tenantId, woRef);
  if (!wo) throw identityNotFound(woRef);
  await guardRecord(db, { tenantId, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  return wo;
}

export async function verifyConfiguration(db, tenantId, woRef) {
  const tenant = Number(tenantId);
  const wo = await load(db, tenant, woRef);
  const base = { work_order: wo.number, quantity: Number(wo.quantity), mbom_revision_id: wo.mbom_revision_id == null ? null : Number(wo.mbom_revision_id), source_module: SOURCE_MODULE };
  const used = await queryAllAsync(
    db,
    `SELECT c.quantity, i.item_number, l.lot_number, s.serial_number FROM mes_consumptions c JOIN pdm_items i ON i.id = c.item_id
     LEFT JOIN mes_lots l ON l.id = c.lot_id LEFT JOIN mes_serials s ON s.id = c.serial_id WHERE c.work_order_id = ?`,
    [wo.id]
  );
  const existing = await queryAllAsync(db, "SELECT code, status FROM quality_issues WHERE tenant_id = ? AND source_ref = ? ORDER BY id DESC", [tenant, `mes:${wo.number}:configuration-check`]);
  const ncs = existing.map((q) => ({ code: q.code, status: q.status }));
  if (wo.mbom_revision_id == null) return { ...base, verdict: "NO_BASELINE", message: "This work order was made without an MBOM, so there is nothing to compare against.", lines: [], discrepancies: [], non_conformances: ncs };
  if (!used.length) return { ...base, verdict: "INSUFFICIENT_DATA", message: "No material has been recorded against this work order yet; there is nothing to compare, which is not a pass.", lines: [], discrepancies: [], non_conformances: ncs };

  const lines = await queryAllAsync(db, "SELECT id, find_number, child_object_id, quantity, uom FROM bom_lines WHERE bom_revision_id = ? AND tenant_id = ? AND line_status = 'ACTIVE' ORDER BY sequence, id", [wo.mbom_revision_id, tenant]);
  const subs = await queryAllAsync(db, "SELECT line_id, primary_object_id, substitute_object_id, ratio FROM bom_substitutes WHERE bom_revision_id = ? AND tenant_id = ? AND status = 'ACTIVE'", [wo.mbom_revision_id, tenant]);
  const byItem = new Map();
  for (const u of used) {
    const e = byItem.get(key(u.item_number)) || { item: u.item_number, quantity: 0 };
    e.quantity += Number(u.quantity);
    byItem.set(key(u.item_number), e);
  }
  const claimed = new Set();
  const quantity = Number(wo.quantity);
  const rows = [];
  const discrepancies = [];
  for (const l of lines) {
    const required = round(Number(l.quantity) * quantity);
    const primary = byItem.get(key(l.child_object_id));
    claimed.add(key(l.child_object_id));
    let effective = primary?.quantity ?? 0;
    const substituted = [];
    for (const s of subs.filter((x) => (x.line_id != null && Number(x.line_id) === Number(l.id)) || (x.line_id == null && key(x.primary_object_id) === key(l.child_object_id)))) {
      const got = byItem.get(key(s.substitute_object_id));
      if (!got) continue;
      claimed.add(key(s.substitute_object_id));
      const ratio = Number(s.ratio) > 0 ? Number(s.ratio) : 1;
      effective += got.quantity / ratio; // `ratio` substitute units stand in for one of the part
      substituted.push({ item: got.item, consumed: got.quantity, approved: true });
    }
    effective = round(effective);
    const status = effective === 0 ? "MISSING" : Math.abs(effective - required) <= EPSILON ? "MATCH" : effective < required ? "SHORT" : "OVER";
    rows.push({ find_number: l.find_number, item: l.child_object_id, required, uom: l.uom, consumed: effective, status, substituted });
    if (status !== "MATCH") discrepancies.push({ kind: status, find_number: l.find_number, item: l.child_object_id, required, consumed: effective, message: `${l.child_object_id}: ${required} required, ${effective} used` });
  }
  for (const [k, e] of byItem) {
    if (claimed.has(k)) continue;
    discrepancies.push({ kind: "UNAPPROVED_PART", find_number: null, item: e.item, required: 0, consumed: e.quantity, message: `${e.item} (${e.quantity}) went in but is neither in the MBOM nor an approved substitute` });
  }
  return { ...base, verdict: discrepancies.length ? "DISCREPANCIES" : "VERIFIED", message: discrepancies.length ? `${discrepancies.length} discrepancy(ies) between what was built and the MBOM` : "What was built matches the MBOM.", lines: rows, discrepancies, non_conformances: ncs };
}

/** Raise a non-conformance for the discrepancies of a work order. One that is still open blocks another. */
export async function raiseConfigurationNonConformance(db, tenantId, woRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw identityConflict("A user must be signed in to raise a non-conformance");
  const wo = await load(db, tenant, woRef);
  await guardRecord(db, { tenantId: tenant, resource: R.workOrders, action: "update", objectType: OBJECT_TYPES.workOrder, row: wo });
  const result = await verifyConfiguration(db, tenant, wo.number);
  if (result.verdict !== "DISCREPANCIES") throw identityConflict(`There is nothing to raise: the verdict is ${result.verdict.toLowerCase().replace("_", " ")}`, { verdict: result.verdict });
  const open = result.non_conformances.find((n) => !["CLOSED", "CANCELLED", "RESOLVED"].includes(String(n.status).toUpperCase()));
  if (open) throw identityConflict(`Non-conformance ${open.code} for this work order's configuration is still open`, { code: open.code });
  const issue = await createQualityIssueAsync(
    db,
    tenant,
    {
      title: v.text(body.title, { max: 200, label: "title", fail: (m) => identityConflict(m) }) || `Configuration differs from the MBOM: ${wo.number}`,
      description: v.text(body.description, { max: 2000, label: "description", fail: (m) => identityConflict(m) }) || result.discrepancies.map((d) => d.message).join("; "),
      issue_type: "NONCONFORMANCE",
      severity: body.severity ? v.oneOf(String(body.severity).toUpperCase(), ["LOW", "MEDIUM", "HIGH", "CRITICAL"], { label: "severity", fail: (m) => identityConflict(m) }) : "MEDIUM",
      organization_id: wo.organization_id,
      project_id: wo.project_id ?? null, // the issue is the work order's project's
      source_ref: `mes:${wo.number}:configuration-check`,
      metadata: { work_order: wo.number, discrepancies: result.discrepancies.map((d) => ({ kind: d.kind, item: d.item, required: d.required, consumed: d.consumed })) },
    },
    actor,
    ip
  );
  await writeAuditAsync(db, { actor, action: "mes.configuration.non_conformance", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { issue: issue.code, work_order: wo.number, discrepancies: result.discrepancies.length } });
  await publishMesEvent(db, { eventType: EVENT_CODES.NON_CONFORMANCE_RAISED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { issue: issue.code, work_order: wo.number, source: "configuration-check" } }, actor);
  return { issue, work_order: wo.number, discrepancies: result.discrepancies, source_module: SOURCE_MODULE };
}
