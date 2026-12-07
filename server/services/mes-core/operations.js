// Operations of a process plan, what each one needs (resources) and what it consumes (lines of the plan's MBOM revision).
//
// An operation follows its plan: it is read with the plan's read right and changed with the plan's update right, and only
// while the plan is a DRAFT. The sequence (a whole number, unique in the plan; ten apart by default so steps can be inserted)
// is the routing. An operation is performed at a work centre: a line or a cell of the factory.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { EVENT_CODES, OBJECT_TYPES, RESOURCE_TYPES, WORK_CENTRE_NODE_TYPES } from "./constants.js";
import { invalidOperation, operationConflict, operationNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { requireNode } from "./factory.js";
import { assertEditable, requirePlan } from "./plans.js";
import { resolveKind } from "./quality.js";
import { requireResource } from "./resources.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidOperation(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());

function publicOperation(row, resources = [], materials = []) {
  return {
    id: Number(row.id),
    plan_id: Number(row.plan_id),
    sequence: Number(row.sequence),
    code: row.code,
    name: row.name,
    description: row.description,
    node_id: row.node_id == null ? null : Number(row.node_id),
    setup_minutes: Number(row.setup_minutes),
    run_minutes_per_unit: Number(row.run_minutes_per_unit),
    instructions: row.instructions,
    inspection_required: row.inspection_required === true || row.inspection_required === "t" || row.inspection_required === 1,
    produces_item: row.produces_item === true || row.produces_item === "t" || row.produces_item === 1,
    activity_kind: row.activity_kind || null,
    setup_group: row.setup_group || "",
    metadata: v.parseJson(row.metadata_json, {}),
    resources,
    materials,
  };
}

const publicNeed = (r) => ({
  id: Number(r.id),
  resource_id: r.resource_id == null ? null : Number(r.resource_id),
  resource_code: r.resource_code ?? null,
  resource_type: r.resource_type,
  skill: r.skill,
  quantity: Number(r.quantity),
  notes: r.notes,
});

const publicMaterial = (m) => ({
  id: Number(m.id),
  bom_line_id: Number(m.bom_line_id),
  find_number: m.find_number ?? null,
  child_object_id: m.child_object_id ?? null,
  quantity: m.quantity == null ? null : Number(m.quantity),
  uom: m.uom ?? null,
  notes: m.notes,
});

async function detail(db, rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  const marks = ids.map(() => "?").join(",");
  const needs = await queryAllAsync(
    db,
    `SELECT n.*, r.code AS resource_code FROM mes_operation_resources n LEFT JOIN mes_resources r ON r.id = n.resource_id WHERE n.operation_id IN (${marks}) ORDER BY n.id`,
    ids
  );
  const mats = await queryAllAsync(
    db,
    `SELECT m.*, l.find_number, l.child_object_id, l.quantity, l.uom FROM mes_operation_materials m JOIN bom_lines l ON l.id = m.bom_line_id WHERE m.operation_id IN (${marks}) ORDER BY m.id`,
    ids
  );
  return rows.map((row) =>
    publicOperation(
      row,
      needs.filter((n) => Number(n.operation_id) === Number(row.id)).map(publicNeed),
      mats.filter((m) => Number(m.operation_id) === Number(row.id)).map(publicMaterial)
    )
  );
}

async function requireOperationRow(db, tenantId, plan, ref) {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_operations WHERE id = ? AND plan_id = ? AND tenant_id = ?", [Number(key), Number(plan.id), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_operations WHERE code = ? AND plan_id = ? AND tenant_id = ?", [key.toUpperCase(), Number(plan.id), Number(tenantId)]);
  if (!row) throw operationNotFound(ref);
  return row;
}

async function touch(db, tenantId, plan, operation, action, actor, ip, details = {}) {
  await runAsync(db, "UPDATE mes_process_plans SET updated_at = ? WHERE id = ? AND tenant_id = ?", [nowIso(), plan.id, Number(tenantId)]);
  await writeAuditAsync(db, { actor, action: `mes.operation.${action}`, resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, revision: Number(plan.revision), operation: operation?.code ?? null, ...details } });
  await publishMesEvent(
    db,
    { eventType: EVENT_CODES.OPERATION_CHANGED, objectType: OBJECT_TYPES.plan, objectId: plan.id, tenantId, organizationId: plan.organization_id, payload: { code: plan.code, revision: Number(plan.revision), operation: operation?.code ?? null, change: action } },
    actor
  );
}

// The operation that makes the plan's item (where its serials or lots are recorded): at most one per plan.
async function assertSingleProducer(db, plan, exceptId = null) {
  const other = await queryOneAsync(db, "SELECT code FROM mes_operations WHERE plan_id = ? AND produces_item = true AND id <> ? LIMIT 1", [plan.id, exceptId ?? 0]);
  if (other) throw operationConflict(`Operation ${other.code} already produces the item; only one operation of a plan can`, { operation: other.code });
}

async function workCentre(db, tenantId, nodeRef) {
  const node = await requireNode(db, tenantId, nodeRef);
  if (!WORK_CENTRE_NODE_TYPES.includes(node.node_type)) throw bad(`A work centre is a ${WORK_CENTRE_NODE_TYPES.join(" or ").toLowerCase()}, not a ${node.node_type.toLowerCase()}`);
  if (node.status !== "ACTIVE") throw bad("The work centre is inactive");
  return node;
}

export async function listOperations(db, tenantId, planRef) {
  const plan = await requirePlan(db, tenantId, planRef);
  const rows = await queryAllAsync(db, "SELECT * FROM mes_operations WHERE plan_id = ? AND tenant_id = ? ORDER BY sequence", [plan.id, Number(tenantId)]);
  return { plan_id: Number(plan.id), code: plan.code, revision: Number(plan.revision), status: plan.status, items: await detail(db, rows), total: rows.length };
}

export async function getOperation(db, tenantId, planRef, opRef) {
  const plan = await requirePlan(db, tenantId, planRef);
  const row = await requireOperationRow(db, tenantId, plan, opRef);
  return (await detail(db, [row]))[0];
}

export async function addOperation(db, tenantId, planRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  let sequence;
  if (body.sequence === undefined || body.sequence === null || body.sequence === "") {
    const max = await queryOneAsync(db, "SELECT COALESCE(MAX(sequence), 0) AS m FROM mes_operations WHERE plan_id = ?", [plan.id]);
    sequence = Number(max.m) + 10;
  } else sequence = v.wholeNumber(body.sequence, { label: "sequence", min: 1, max: 100000, fail: bad });
  const code = v.code(body.code ?? `OP${sequence}`, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const node = body.node_id != null && body.node_id !== "" ? await workCentre(db, tenant, body.node_id) : null;
  const setup = v.nonNegative(body.setup_minutes ?? 0, { label: "setup_minutes", fail: bad }) ?? 0;
  const run = v.nonNegative(body.run_minutes_per_unit ?? 0, { label: "run_minutes_per_unit", fail: bad }) ?? 0;
  const dup = await queryOneAsync(db, "SELECT sequence, code FROM mes_operations WHERE plan_id = ? AND (sequence = ? OR code = ?)", [plan.id, sequence, code]);
  if (dup) throw operationConflict(Number(dup.sequence) === sequence ? `Sequence ${sequence} is already used in this plan` : `Operation code ${code} is already used in this plan`, { sequence, code });
  const produces = body.produces_item === true;
  if (produces) await assertSingleProducer(db, plan);
  const kind = await resolveKind(db, tenant, body.activity_kind);
  const setupGroup = v.text(body.setup_group, { max: 40, label: "setup_group", fail: bad });
  const ts = nowIso();
  const result = await runAsync(
    db,
    `INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, description, node_id, setup_minutes, run_minutes_per_unit, instructions, inspection_required, produces_item, activity_kind, setup_group, metadata_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenant, plan.id, sequence, code, name, v.text(body.description, { max: 2000, label: "description", fail: bad }), node?.id ?? null, setup, run,
      v.text(body.instructions, { max: 20000, label: "instructions", fail: bad }), body.inspection_required === true, produces, kind, setupGroup, JSON.stringify(v.jsonObject(body.metadata, { fail: bad })), ts, ts]
  );
  const row = await queryOneAsync(db, "SELECT * FROM mes_operations WHERE id = ?", [Number(result.lastInsertId)]);
  await touch(db, tenant, plan, row, "create", actor, ip, { sequence });
  return (await detail(db, [row]))[0];
}

export async function updateOperation(db, tenantId, planRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  const row = await requireOperationRow(db, tenant, plan, opRef);
  if (body.code !== undefined && String(body.code).trim().toUpperCase() !== row.code) throw bad("The code of an operation cannot be changed");
  const pick = (key) => (body[key] !== undefined ? body[key] : row[key]);
  const sequence = v.wholeNumber(pick("sequence"), { label: "sequence", min: 1, max: 100000, fail: bad });
  if (sequence !== Number(row.sequence) && (await queryOneAsync(db, "SELECT id FROM mes_operations WHERE plan_id = ? AND sequence = ? AND id <> ?", [plan.id, sequence, row.id]))) {
    throw operationConflict(`Sequence ${sequence} is already used in this plan`, { sequence });
  }
  let nodeId = row.node_id == null ? null : Number(row.node_id);
  if (body.node_id !== undefined) nodeId = body.node_id === null || body.node_id === "" ? null : Number((await workCentre(db, tenant, body.node_id)).id);
  const produces = body.produces_item !== undefined ? body.produces_item === true : row.produces_item === true;
  if (produces && row.produces_item !== true) await assertSingleProducer(db, plan, row.id);
  const kind = body.activity_kind === undefined ? row.activity_kind || "" : await resolveKind(db, tenant, body.activity_kind);
  await runAsync(
    db,
    `UPDATE mes_operations SET sequence = ?, name = ?, description = ?, node_id = ?, setup_minutes = ?, run_minutes_per_unit = ?, instructions = ?, inspection_required = ?, produces_item = ?, activity_kind = ?, setup_group = ?, metadata_json = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ?`,
    [sequence, v.text(pick("name"), { max: 200, label: "name", required: true, fail: bad }), v.text(pick("description"), { max: 2000, label: "description", fail: bad }), nodeId,
      v.nonNegative(pick("setup_minutes"), { label: "setup_minutes", fail: bad }) ?? 0, v.nonNegative(pick("run_minutes_per_unit"), { label: "run_minutes_per_unit", fail: bad }) ?? 0,
      v.text(pick("instructions"), { max: 20000, label: "instructions", fail: bad }), body.inspection_required !== undefined ? body.inspection_required === true : row.inspection_required === true, produces, kind,
      v.text(pick("setup_group"), { max: 40, label: "setup_group", fail: bad }),
      JSON.stringify(v.jsonObject(body.metadata !== undefined ? body.metadata : v.parseJson(row.metadata_json, {}), { fail: bad })), nowIso(), row.id, tenant]
  );
  const updated = await queryOneAsync(db, "SELECT * FROM mes_operations WHERE id = ?", [row.id]);
  await touch(db, tenant, plan, updated, "update", actor, ip);
  return (await detail(db, [updated]))[0];
}

export async function deleteOperation(db, tenantId, planRef, opRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  const row = await requireOperationRow(db, tenant, plan, opRef);
  await runAsync(db, "DELETE FROM mes_operations WHERE id = ? AND tenant_id = ?", [row.id, tenant]);
  await touch(db, tenant, plan, row, "delete", actor, ip);
  return { deleted: true, id: Number(row.id) };
}

// ── What an operation needs ───────────────────────────────────────────────────

export async function addOperationResource(db, tenantId, planRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  const op = await requireOperationRow(db, tenant, plan, opRef);
  let resourceId = null;
  let type;
  if (body.resource_id != null && body.resource_id !== "") {
    const resource = await requireResource(db, tenant, body.resource_id);
    if (resource.status === "RETIRED") throw bad("A retired resource cannot be required by an operation");
    resourceId = Number(resource.id);
    type = resource.resource_type;
    if (await queryOneAsync(db, "SELECT id FROM mes_operation_resources WHERE operation_id = ? AND resource_id = ?", [op.id, resourceId])) {
      throw operationConflict("This resource is already required by the operation", { resource_id: resourceId });
    }
  } else {
    type = v.oneOf(body.resource_type, RESOURCE_TYPES, { label: "resource_type (or give resource_id)", fail: bad });
  }
  const skill = v.text(body.skill, { max: 80, label: "skill", fail: bad });
  if (skill && type !== "OPERATOR") throw bad("A skill can only be required of an operator");
  const quantity = v.wholeNumber(body.quantity ?? 1, { label: "quantity", min: 1, max: 100, fail: bad });
  if (resourceId != null && quantity !== 1) throw bad("A named resource is required once; ask for a type to require several");
  const result = await runAsync(
    db,
    "INSERT INTO mes_operation_resources (tenant_id, operation_id, resource_id, resource_type, skill, quantity, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [tenant, op.id, resourceId, type, skill, quantity, v.text(body.notes, { max: 500, label: "notes", fail: bad }), nowIso()]
  );
  await touch(db, tenant, plan, op, "resource_add", actor, ip, { resource_id: resourceId, resource_type: type, quantity });
  const need = await queryOneAsync(db, "SELECT n.*, r.code AS resource_code FROM mes_operation_resources n LEFT JOIN mes_resources r ON r.id = n.resource_id WHERE n.id = ?", [Number(result.lastInsertId)]);
  return publicNeed(need);
}

export async function removeOperationResource(db, tenantId, planRef, opRef, needId, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  const op = await requireOperationRow(db, tenant, plan, opRef);
  const need = await queryOneAsync(db, "SELECT id FROM mes_operation_resources WHERE id = ? AND operation_id = ? AND tenant_id = ?", [Number(needId), op.id, tenant]);
  if (!need) throw operationNotFound(`resource ${needId}`);
  await runAsync(db, "DELETE FROM mes_operation_resources WHERE id = ?", [need.id]);
  await touch(db, tenant, plan, op, "resource_remove", actor, ip, { need_id: Number(need.id) });
  return { deleted: true, id: Number(need.id) };
}

// ── What an operation consumes ────────────────────────────────────────────────

export async function addOperationMaterial(db, tenantId, planRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  const op = await requireOperationRow(db, tenant, plan, opRef);
  if (plan.mbom_revision_id == null) throw bad("The plan has no MBOM revision; set mbom_revision_id first");
  const lineId = Number(body.bom_line_id);
  if (!Number.isInteger(lineId) || lineId < 1) throw bad("bom_line_id is required");
  const line = await queryOneAsync(db, "SELECT id, line_status FROM bom_lines WHERE id = ? AND bom_revision_id = ? AND tenant_id = ?", [lineId, plan.mbom_revision_id, tenant]);
  if (!line) throw bad("The line is not a line of the plan's MBOM revision", { bom_line_id: lineId });
  if (line.line_status !== "ACTIVE") throw bad("Only an active line can be consumed");
  const taken = await queryOneAsync(
    db,
    "SELECT o.code FROM mes_operation_materials m JOIN mes_operations o ON o.id = m.operation_id WHERE m.bom_line_id = ? AND o.plan_id = ?",
    [lineId, plan.id]
  );
  if (taken) throw operationConflict(`The line is already consumed by operation ${taken.code}`, { operation: taken.code });
  const result = await runAsync(db, "INSERT INTO mes_operation_materials (tenant_id, operation_id, bom_line_id, notes, created_at) VALUES (?, ?, ?, ?, ?)", [tenant, op.id, lineId, v.text(body.notes, { max: 500, label: "notes", fail: bad }), nowIso()]);
  await touch(db, tenant, plan, op, "material_add", actor, ip, { bom_line_id: lineId });
  const row = await queryOneAsync(db, "SELECT m.*, l.find_number, l.child_object_id, l.quantity, l.uom FROM mes_operation_materials m JOIN bom_lines l ON l.id = m.bom_line_id WHERE m.id = ?", [Number(result.lastInsertId)]);
  return publicMaterial(row);
}

export async function removeOperationMaterial(db, tenantId, planRef, opRef, materialId, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = await requirePlan(db, tenant, planRef, { action: "update" });
  assertEditable(plan);
  const op = await requireOperationRow(db, tenant, plan, opRef);
  const row = await queryOneAsync(db, "SELECT id, bom_line_id FROM mes_operation_materials WHERE id = ? AND operation_id = ? AND tenant_id = ?", [Number(materialId), op.id, tenant]);
  if (!row) throw operationNotFound(`material ${materialId}`);
  await runAsync(db, "DELETE FROM mes_operation_materials WHERE id = ?", [row.id]);
  await touch(db, tenant, plan, op, "material_remove", actor, ip, { bom_line_id: Number(row.bom_line_id) });
  return { deleted: true, id: Number(row.id) };
}
