// Quality additions (docs/MES_EXECUTION_PROPOSAL.md, step E5a): activity kinds, the characteristics an operation measures, the
// measurements taken during an execution, and the inspection report (quality book) compiled from them.
//
//   kinds            the customer's own list of kinds of work (machining, assembly, inspection, packing ...), each with capture rules.
//   characteristics  a drawing dimension of an operation (ref, zone, nominal, min, max, unit, mandatory). Part of the plan: edited while it
//                    is a draft, frozen when released, copied by a revision.
//   measurements     the operator of an open execution records an actual against a characteristic; the server computes the deviation from
//                    the nominal (the middle of the limits when none is given) and whether it conforms. Measurements are never edited.
//   quality book     an immutable, numbered inspection report (INS-REP-000001) of an operation's measurements; refused while a mandatory
//                    characteristic has no measurement. An operation with mandatory characteristics cannot be completed until each is measured.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidQuality, qualityConflict, qualityNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { assertEditable, requirePlan } from "./plans.js";
import { toStore } from "./time.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidQuality(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const flag = (value) => value === true || value === "t" || value === 1;

// ── Activity kinds ────────────────────────────────────────────────────────────

const publicKind = (r) => ({ id: Number(r.id), code: r.code, name: r.name, description: r.description, requires_measurements: flag(r.requires_measurements), requires_buyoff: flag(r.requires_buyoff), status: r.status, created_at: r.created_at, source_module: SOURCE_MODULE });

export async function listKinds(db, tenantId, { status } = {}) {
  const rows = await queryAllAsync(db, `SELECT * FROM mes_activity_kinds WHERE tenant_id = ?${status ? " AND status = ?" : ""} ORDER BY code`, status ? [Number(tenantId), v.oneOf(status, ["ACTIVE", "INACTIVE"], { label: "status", fail: bad })] : [Number(tenantId)]);
  return { items: rows.map(publicKind), total: rows.length };
}

export async function createKind(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 100, label: "name", required: true, fail: bad });
  if (await queryOneAsync(db, "SELECT id FROM mes_activity_kinds WHERE tenant_id = ? AND code = ?", [tenant, code])) throw qualityConflict(`An activity kind ${code} already exists`, { code });
  const ts = nowIso();
  const result = await runAsync(db, "INSERT INTO mes_activity_kinds (tenant_id, code, name, description, requires_measurements, requires_buyoff, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, code, name, v.text(body.description, { max: 300, label: "description", fail: bad }), body.requires_measurements === true, body.requires_buyoff === true, actor?.id ?? null, ts, ts]);
  const row = await queryOneAsync(db, "SELECT * FROM mes_activity_kinds WHERE id = ?", [Number(result.lastInsertId)]);
  await writeAuditAsync(db, { actor, action: "mes.activity_kind.create", resourceType: "mes_activity_kind", resourceId: row.id, ip, details: { code } });
  await publishMesEvent(db, { eventType: EVENT_CODES.ACTIVITY_KIND_CHANGED, objectType: "mes_activity_kind", objectId: row.id, tenantId: tenant, organizationId: null, payload: { code } }, actor);
  return publicKind(row);
}

export async function updateKind(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const key = String(ref ?? "").trim();
  const row = isId(key) ? await queryOneAsync(db, "SELECT * FROM mes_activity_kinds WHERE id = ? AND tenant_id = ?", [Number(key), tenant]) : await queryOneAsync(db, "SELECT * FROM mes_activity_kinds WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!row) throw qualityNotFound("Activity kind", ref);
  const status = body.status === undefined ? row.status : v.oneOf(body.status, ["ACTIVE", "INACTIVE"], { label: "status", fail: bad });
  await runAsync(
    db,
    "UPDATE mes_activity_kinds SET name = ?, description = ?, requires_measurements = ?, requires_buyoff = ?, status = ?, updated_at = ? WHERE id = ?",
    [v.text(body.name !== undefined ? body.name : row.name, { max: 100, label: "name", required: true, fail: bad }), v.text(body.description !== undefined ? body.description : row.description, { max: 300, label: "description", fail: bad }), body.requires_measurements !== undefined ? body.requires_measurements === true : flag(row.requires_measurements), body.requires_buyoff !== undefined ? body.requires_buyoff === true : flag(row.requires_buyoff), status, nowIso(), row.id]
  );
  await writeAuditAsync(db, { actor, action: "mes.activity_kind.update", resourceType: "mes_activity_kind", resourceId: row.id, ip, details: { code: row.code, status } });
  await publishMesEvent(db, { eventType: EVENT_CODES.ACTIVITY_KIND_CHANGED, objectType: "mes_activity_kind", objectId: row.id, tenantId: tenant, organizationId: null, payload: { code: row.code } }, actor);
  return publicKind(await queryOneAsync(db, "SELECT * FROM mes_activity_kinds WHERE id = ?", [row.id]));
}

/** The kind an operation names, which must be an active one of the customer's; '' for none. */
export async function resolveKind(db, tenantId, value) {
  const code = String(value ?? "").trim().toUpperCase();
  if (!code) return "";
  const kind = await queryOneAsync(db, "SELECT code, status FROM mes_activity_kinds WHERE tenant_id = ? AND code = ?", [Number(tenantId), code]);
  if (!kind) throw bad(`Unknown activity kind ${code}; define it first`);
  if (kind.status !== "ACTIVE") throw bad(`Activity kind ${code} is inactive`);
  return kind.code;
}

// ── Characteristics (part of the plan) ────────────────────────────────────────

const publicCharacteristic = (r) => ({
  id: Number(r.id),
  ref: r.ref,
  description: r.description,
  zone: r.zone,
  nominal: r.nominal == null ? null : Number(r.nominal),
  min: Number(r.min_value),
  max: Number(r.max_value),
  tolerance: (Number(r.max_value) - Number(r.min_value)) / 2,
  uom: r.uom,
  mandatory: flag(r.mandatory),
});

async function planOperation(db, tenantId, planRef, opRef, action) {
  const plan = await requirePlan(db, tenantId, planRef, { action });
  const key = String(opRef ?? "").trim();
  const op = isId(key) ? await queryOneAsync(db, "SELECT * FROM mes_operations WHERE id = ? AND plan_id = ?", [Number(key), plan.id]) : await queryOneAsync(db, "SELECT * FROM mes_operations WHERE code = ? AND plan_id = ?", [key.toUpperCase(), plan.id]);
  if (!op) throw qualityNotFound("Operation", opRef);
  return { plan, op };
}

function limits(body, current = {}) {
  const num = (value, label) => {
    const n = Number(value);
    if (value === undefined || value === null || value === "" || !Number.isFinite(n)) throw bad(`${label} must be a number`);
    return n;
  };
  const min = num(body.min !== undefined ? body.min : current.min_value, "min");
  const max = num(body.max !== undefined ? body.max : current.max_value, "max");
  if (min > max) throw bad("min must be less than or equal to max");
  const given = body.nominal !== undefined ? body.nominal : current.nominal;
  const nominal = given === null || given === undefined || given === "" ? null : num(given, "nominal");
  if (nominal != null && (nominal < min || nominal > max)) throw bad("nominal must lie between min and max");
  return { min, max, nominal };
}

export async function listCharacteristics(db, tenantId, planRef, opRef) {
  const { op } = await planOperation(db, tenantId, planRef, opRef, "read");
  const rows = await queryAllAsync(db, "SELECT * FROM mes_characteristics WHERE operation_id = ? ORDER BY id", [op.id]);
  return { operation: op.code, items: rows.map(publicCharacteristic), total: rows.length };
}

export async function addCharacteristic(db, tenantId, planRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { plan, op } = await planOperation(db, tenant, planRef, opRef, "update");
  assertEditable(plan);
  const ref = v.text(body.ref, { max: 40, label: "ref", required: true, fail: bad }).toUpperCase();
  const { min, max, nominal } = limits(body);
  if (await queryOneAsync(db, "SELECT id FROM mes_characteristics WHERE operation_id = ? AND ref = ?", [op.id, ref])) throw qualityConflict(`Characteristic ${ref} already exists on ${op.code}`, { ref });
  const result = await runAsync(db, "INSERT INTO mes_characteristics (tenant_id, operation_id, ref, description, zone, nominal, min_value, max_value, uom, mandatory) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, op.id, ref, v.text(body.description, { max: 300, label: "description", fail: bad }), v.text(body.zone, { max: 40, label: "zone", fail: bad }), nominal, min, max, v.text(body.uom, { max: 20, label: "uom", fail: bad }), body.mandatory !== false]);
  await runAsync(db, "UPDATE mes_process_plans SET updated_at = ? WHERE id = ?", [nowIso(), plan.id]);
  await writeAuditAsync(db, { actor, action: "mes.characteristic.create", resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, operation: op.code, ref, min, max } });
  return publicCharacteristic(await queryOneAsync(db, "SELECT * FROM mes_characteristics WHERE id = ?", [Number(result.lastInsertId)]));
}

async function characteristicRow(db, op, id) {
  const row = isId(id) ? await queryOneAsync(db, "SELECT * FROM mes_characteristics WHERE id = ? AND operation_id = ?", [Number(id), op.id]) : await queryOneAsync(db, "SELECT * FROM mes_characteristics WHERE ref = ? AND operation_id = ?", [String(id).trim().toUpperCase(), op.id]);
  if (!row) throw qualityNotFound("Characteristic", id);
  return row;
}

export async function updateCharacteristic(db, tenantId, planRef, opRef, id, body = {}, actor = null, ip = null) {
  const { plan, op } = await planOperation(db, tenantId, planRef, opRef, "update");
  assertEditable(plan);
  const row = await characteristicRow(db, op, id);
  const { min, max, nominal } = limits(body, row);
  await runAsync(
    db,
    "UPDATE mes_characteristics SET description = ?, zone = ?, nominal = ?, min_value = ?, max_value = ?, uom = ?, mandatory = ? WHERE id = ?",
    [v.text(body.description !== undefined ? body.description : row.description, { max: 300, label: "description", fail: bad }), v.text(body.zone !== undefined ? body.zone : row.zone, { max: 40, label: "zone", fail: bad }), nominal, min, max, v.text(body.uom !== undefined ? body.uom : row.uom, { max: 20, label: "uom", fail: bad }), body.mandatory !== undefined ? body.mandatory === true : flag(row.mandatory), row.id]
  );
  await writeAuditAsync(db, { actor, action: "mes.characteristic.update", resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, operation: op.code, ref: row.ref } });
  return publicCharacteristic(await queryOneAsync(db, "SELECT * FROM mes_characteristics WHERE id = ?", [row.id]));
}

export async function deleteCharacteristic(db, tenantId, planRef, opRef, id, actor = null, ip = null) {
  const { plan, op } = await planOperation(db, tenantId, planRef, opRef, "update");
  assertEditable(plan);
  const row = await characteristicRow(db, op, id);
  const used = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_measurements WHERE characteristic_id = ?", [row.id]);
  if (Number(used.c) > 0) throw qualityConflict("Measurements exist for this characteristic", { measurements: Number(used.c) });
  await runAsync(db, "DELETE FROM mes_characteristics WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.characteristic.delete", resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, operation: op.code, ref: row.ref } });
  return { deleted: true, id: Number(row.id) };
}

// ── Measurements ──────────────────────────────────────────────────────────────

const publicMeasurement = (r) => ({
  id: Number(r.id),
  execution_id: Number(r.execution_id),
  work_order: r.wo_number,
  operation: r.op_code,
  characteristic: r.ref,
  zone: r.zone,
  sample: r.sample_label || null,
  actual: Number(r.actual),
  deviation: Number(r.deviation),
  conforming: flag(r.conforming),
  min: Number(r.min_value),
  max: Number(r.max_value),
  nominal: r.nominal == null ? (Number(r.min_value) + Number(r.max_value)) / 2 : Number(r.nominal),
  uom: r.uom,
  inspector: r.inspector ?? null,
  measured_by: r.measured_by == null ? null : Number(r.measured_by),
  measured_at: r.measured_at,
  note: r.note || null,
  source_module: SOURCE_MODULE,
});

const SELECT_MEASUREMENT = `SELECT m.*, c.ref, c.zone, c.min_value, c.max_value, c.nominal, c.uom, w.number AS wo_number, o.code AS op_code, u.display_name AS inspector
  FROM mes_measurements m JOIN mes_characteristics c ON c.id = m.characteristic_id JOIN mes_work_orders w ON w.id = m.work_order_id
  JOIN mes_work_order_operations o ON o.id = m.work_order_operation_id LEFT JOIN users u ON u.id = m.measured_by`;

/** The operator of an open execution records an actual against one of the operation's characteristics. */
export async function recordMeasurement(db, tenantId, executionId, body = {}, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An inspector must be signed in to record a measurement");
  const exec = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), tenant]) : null;
  if (!exec) throw qualityNotFound("Execution", executionId);
  await guardRecord(db, { tenantId: tenant, resource: R.execution, action: "update", objectType: OBJECT_TYPES.execution, row: exec });
  if (exec.status !== "OPEN") throw qualityConflict("Measurements are recorded while the execution is open", { status: exec.status });
  if (Number(exec.operator_user_id) !== Number(actor.id)) throw qualityConflict("Only the operator of this execution records its measurements", { operator: Number(exec.operator_user_id) });
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [exec.work_order_operation_id]);
  const ref = String(body.characteristic ?? "").trim();
  if (!ref) throw bad("characteristic is required (its ref or id)");
  const c = isId(ref) ? await queryOneAsync(db, "SELECT * FROM mes_characteristics WHERE id = ? AND operation_id = ?", [Number(ref), op.plan_operation_id]) : await queryOneAsync(db, "SELECT * FROM mes_characteristics WHERE ref = ? AND operation_id = ?", [ref.toUpperCase(), op.plan_operation_id]);
  if (!c) throw qualityNotFound("Characteristic", ref);
  const actual = Number(body.actual);
  if (body.actual === undefined || body.actual === null || body.actual === "" || !Number.isFinite(actual)) throw bad("actual must be a number");
  const nominal = c.nominal == null ? (Number(c.min_value) + Number(c.max_value)) / 2 : Number(c.nominal);
  const conforming = actual >= Number(c.min_value) && actual <= Number(c.max_value);
  const result = await runAsync(
    db,
    `INSERT INTO mes_measurements (tenant_id, organization_id, execution_id, work_order_id, work_order_operation_id, characteristic_id, sample_label, actual, deviation, conforming, note, measured_by, measured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenant, exec.organization_id, exec.id, exec.work_order_id, op.id, c.id, v.text(body.sample, { max: 60, label: "sample", fail: bad }), actual, actual - nominal, conforming, v.text(body.note, { max: 300, label: "note", fail: bad }), actor.id, internal.at ? toStore(internal.at) : nowIso()]
  );
  const out = publicMeasurement(await queryOneAsync(db, `${SELECT_MEASUREMENT} WHERE m.id = ?`, [Number(result.lastInsertId)]));
  await writeAuditAsync(db, { actor, action: "mes.measurement.record", resourceType: OBJECT_TYPES.execution, resourceId: exec.id, ip, details: { characteristic: out.characteristic, actual, conforming } });
  await publishMesEvent(db, { eventType: EVENT_CODES.MEASUREMENT_RECORDED, objectType: OBJECT_TYPES.execution, objectId: exec.id, tenantId: tenant, organizationId: exec.organization_id, payload: { work_order: out.work_order, operation: out.operation, characteristic: out.characteristic, conforming } }, actor);
  return out;
}

export async function executionMeasurements(db, tenantId, executionId) {
  const exec = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), Number(tenantId)]) : null;
  if (!exec) throw qualityNotFound("Execution", executionId);
  await guardRecord(db, { tenantId, resource: R.execution, action: "read", objectType: OBJECT_TYPES.execution, row: exec });
  const rows = await queryAllAsync(db, `${SELECT_MEASUREMENT} WHERE m.execution_id = ? ORDER BY m.id`, [exec.id]);
  return { execution_id: Number(exec.id), items: rows.map(publicMeasurement), total: rows.length };
}

async function woOperation(db, tenantId, woRef, opRef, action = "read") {
  const wo = await getWorkOrderRow(db, tenantId, woRef);
  if (!wo) throw qualityNotFound("Work order", woRef);
  await guardRecord(db, { tenantId, resource: R.workOrders, action, objectType: OBJECT_TYPES.workOrder, row: wo });
  const key = String(opRef ?? "").trim();
  const op = isId(key) ? await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ? AND work_order_id = ?", [Number(key), wo.id]) : await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE code = ? AND work_order_id = ?", [key.toUpperCase(), wo.id]);
  if (!op) throw qualityNotFound("Operation", opRef);
  return { wo, op };
}

export async function operationMeasurements(db, tenantId, woRef, opRef) {
  const { wo, op } = await woOperation(db, tenantId, woRef, opRef);
  const rows = await queryAllAsync(db, `${SELECT_MEASUREMENT} WHERE m.work_order_operation_id = ? ORDER BY m.id`, [op.id]);
  const unmeasured = await unmeasuredMandatory(db, op);
  return { work_order: wo.number, operation: op.code, items: rows.map(publicMeasurement), total: rows.length, unmeasured_mandatory: unmeasured, nonconforming: rows.filter((r) => !flag(r.conforming)).length };
}

/** Mandatory characteristics of a work order operation that no execution of it has measured yet. */
export async function unmeasuredMandatory(db, op) {
  const rows = await queryAllAsync(
    db,
    `SELECT c.ref FROM mes_characteristics c WHERE c.operation_id = ? AND c.mandatory = true
       AND NOT EXISTS (SELECT 1 FROM mes_measurements m WHERE m.characteristic_id = c.id AND m.work_order_operation_id = ?) ORDER BY c.id`,
    [op.plan_operation_id, op.id]
  );
  return rows.map((r) => r.ref);
}

export async function nonconformingCount(db, executionId) {
  const r = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_measurements WHERE execution_id = ? AND conforming = false", [executionId]);
  return Number(r.c);
}

// ── Quality book ──────────────────────────────────────────────────────────────

const publicBook = (r, withSnapshot = false) => ({
  id: Number(r.id),
  number: r.number,
  work_order: r.wo_number,
  operation: r.op_code,
  conforming: flag(r.conforming),
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  created_by: r.created_by == null ? null : Number(r.created_by),
  created_at: r.created_at,
  ...(withSnapshot ? { report: v.parseJson(r.snapshot_json, {}) } : {}),
  source_module: SOURCE_MODULE,
});

const SELECT_BOOK = "SELECT b.*, w.number AS wo_number, o.code AS op_code FROM mes_quality_books b JOIN mes_work_orders w ON w.id = b.work_order_id JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id";

/** Issue an inspection report for an operation: all its mandatory characteristics measured, the data frozen in a numbered record. */
export async function createQualityBook(db, tenantId, woRef, opRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { wo, op } = await woOperation(db, tenant, woRef, opRef, "update");
  await guardCreate(db, { tenantId: tenant, resource: R.qualityBook, ownerOrg: wo.organization_id });
  const chars = await queryAllAsync(db, "SELECT * FROM mes_characteristics WHERE operation_id = ? ORDER BY id", [op.plan_operation_id]);
  if (!chars.length) throw bad(`Operation ${op.code} has no characteristics to report on`);
  const missing = await unmeasuredMandatory(db, op);
  if (missing.length) throw qualityConflict("Mandatory characteristics are not measured yet", { unmeasured: missing });
  const measurements = await queryAllAsync(db, `${SELECT_MEASUREMENT} WHERE m.work_order_operation_id = ? ORDER BY m.id`, [op.id]);
  const item = wo.item_id == null ? null : await queryOneAsync(db, "SELECT item_number, name FROM pdm_items WHERE id = ?", [wo.item_id]);
  const serials = await queryAllAsync(db, "SELECT serial_number FROM mes_serials WHERE work_order_id = ? ORDER BY id LIMIT 500", [wo.id]);
  const material = await queryAllAsync(db, "SELECT i.item_number, l.lot_number, s.serial_number, SUM(c.quantity) AS q FROM mes_consumptions c JOIN pdm_items i ON i.id = c.item_id LEFT JOIN mes_lots l ON l.id = c.lot_id LEFT JOIN mes_serials s ON s.id = c.serial_id WHERE c.work_order_id = ? GROUP BY i.item_number, l.lot_number, s.serial_number ORDER BY i.item_number, l.lot_number", [wo.id]);
  const rows = measurements.map(publicMeasurement);
  const conforming = rows.every((m) => m.conforming);
  const report = {
    part: item ? { item_number: item.item_number, name: item.name } : null,
    work_order: wo.number,
    quantity: Number(wo.quantity),
    uom: wo.uom,
    stage: { operation: op.code, name: op.name, activity_kind: op.activity_kind || null },
    serial_numbers: serials.map((s) => s.serial_number),
    material_used: material.map((m) => ({ item: m.item_number, lot: m.lot_number ?? null, serial: m.serial_number ?? null, quantity: Number(m.q) })),
    characteristics: chars.map((c) => ({ ...publicCharacteristic(c), measurements: rows.filter((m) => m.characteristic === c.ref).map(({ sample, actual, deviation, conforming: ok, inspector, measured_at: at }) => ({ sample, actual, deviation, conforming: ok, inspector, measured_at: at })) })),
    summary: { characteristics: chars.length, measurements: rows.length, nonconforming: rows.filter((m) => !m.conforming).length },
  };
  const ts = nowIso();
  let id = null;
  for (let attempt = 0; attempt < 6 && id == null; attempt += 1) {
    try {
      id = await transactionAsync(db, async () => {
        const max = await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_quality_books WHERE tenant_id = ?", [tenant]);
        const seq = Number(max.m) + 1;
        const created = await runAsync(db, "INSERT INTO mes_quality_books (tenant_id, organization_id, seq, number, work_order_id, work_order_operation_id, conforming, snapshot_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, wo.organization_id, seq, `INS-REP-${String(seq).padStart(6, "0")}`, wo.id, op.id, conforming, JSON.stringify({ ...report, report_number: `INS-REP-${String(seq).padStart(6, "0")}` }), actor?.id ?? null, ts]);
        return Number(created.lastInsertId);
      });
    } catch (error) {
      if (!v.isUniqueViolation(error)) throw error;
    }
  }
  if (id == null) throw qualityConflict("Could not allocate a report number; try again");
  const out = publicBook(await queryOneAsync(db, `${SELECT_BOOK} WHERE b.id = ?`, [id]), true);
  await writeAuditAsync(db, { actor, action: "mes.quality_book.create", resourceType: OBJECT_TYPES.qualityBook, resourceId: id, ip, details: { number: out.number, work_order: wo.number, operation: op.code, conforming } });
  await publishMesEvent(db, { eventType: EVENT_CODES.QUALITY_BOOK_CREATED, objectType: OBJECT_TYPES.qualityBook, objectId: id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: out.number, work_order: wo.number, operation: op.code, conforming } }, actor);
  return out;
}

export async function getQualityBook(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  const row = isId(key) ? await queryOneAsync(db, `${SELECT_BOOK} WHERE b.id = ? AND b.tenant_id = ?`, [Number(key), Number(tenantId)]) : await queryOneAsync(db, `${SELECT_BOOK} WHERE b.number = ? AND b.tenant_id = ?`, [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw qualityNotFound("Inspection report", ref);
  await guardRecord(db, { tenantId, resource: R.qualityBook, action: "read", objectType: OBJECT_TYPES.qualityBook, row });
  return publicBook(row, true);
}

export async function listQualityBooks(db, tenantId, { workOrder, page, pageSize } = {}) {
  const clauses = ["b.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (workOrder) {
    clauses.push("w.number = ?");
    params.push(String(workOrder).trim().toUpperCase());
  }
  const access = await listFilter(db, { tenantId, resource: R.qualityBook, objectType: OBJECT_TYPES.qualityBook, orgColumn: "b.organization_id", idColumn: "b.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_quality_books b JOIN mes_work_orders w ON w.id = b.work_order_id WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `${SELECT_BOOK} WHERE ${clauses.join(" AND ")} ORDER BY b.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map((r) => publicBook(r)), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}
