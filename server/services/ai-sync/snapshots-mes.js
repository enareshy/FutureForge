// Bounded snapshots of MES records for the AI platform (factory nodes, resources, process plans, work orders). Like every snapshot,
// the field lists are explicit allowlists: what the AI needs to answer "how is this made, where, on what, by which order", and
// nothing free-form (no metadata, no operation instructions, no cancel reasons, no user ids). Names of things are codes and numbers;
// references to other records are by code so the AI side can resolve them to its own entities.
//
// Each builder takes the row and reads what it names (parent node, work centres, booked resources) with the same synchronous reads
// the other snapshot builders use; `mesSnapshotFor` picks the builder for an event, and the backfill calls the builders directly.
import { queryAll, queryOne } from "../../db.js";

const MAX_OPERATIONS = 100; // a plan or an order beyond this is cut (the snapshot says so), well inside the 64 KB wire limit
const MAX_REFS = 200;

const NODE_EVENTS = new Set(["MesFactoryNodeCreated", "MesFactoryNodeUpdated"]);
const RESOURCE_EVENTS = new Set(["MesResourceCreated", "MesResourceUpdated", "MesResourceStatusChanged"]);
const PLAN_EVENTS = new Set(["MesProcessPlanCreated", "MesProcessPlanUpdated", "MesProcessPlanReleased", "MesProcessPlanRevised", "MesProcessPlanObsoleted", "MesOperationChanged"]);
const ORDER_EVENTS = new Set([
  "MesWorkOrderCreated", "MesWorkOrderUpdated", "MesWorkOrderReleased", "MesWorkOrderCancelled", "MesOperationScheduled", "MesOperationUnscheduled",
  "MesWorkOrderStarted", "MesWorkOrderCompleted", "MesOperationCompleted",
]);

const LOT_EVENTS = new Set(["MesLotCreated", "MesLotUpdated", "MesLotSplit"]);
const SERIAL_EVENTS = new Set(["MesSerialCreated", "MesSerialUpdated", "MesSerialRenumbered"]);
const EXECUTION_EVENTS = new Set(["MesExecutionStarted", "MesExecutionEnded", "MesExecutionSigned", "MesExecutionAmended", "MesMaterialConsumed"]);
const MAX_CONSUMED = 200;
const SERVICE_EVENTS = new Set(["MesServiceRequestCreated", "MesServiceRequestChanged", "MesServiceActionRecorded"]);

const parseList = (raw) => {
  try {
    const value = JSON.parse(raw || "[]");
    return Array.isArray(value) ? value.map(String).slice(0, MAX_REFS) : [];
  } catch {
    return [];
  }
};
const iso = (text) => (text ? `${String(text).replace(" ", "T")}Z` : null);

export function nodeSnapshot(db, row) {
  const parent = row.parent_id == null ? null : queryOne(db, "SELECT code FROM mes_factory_nodes WHERE id = ?", [row.parent_id]);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    code: row.code,
    name: row.name || "",
    description: row.description || "",
    node_type: row.node_type,
    status: row.status,
    time_zone: row.time_zone || "",
    parent_code: parent?.code ?? null,
    updated_at: row.updated_at,
  };
}

export function resourceSnapshot(db, row) {
  const node = row.node_id == null ? null : queryOne(db, "SELECT code FROM mes_factory_nodes WHERE id = ?", [row.node_id]);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    code: row.code,
    name: row.name || "",
    description: row.description || "",
    resource_type: row.resource_type,
    status: row.status,
    manufacturer: row.manufacturer || "",
    model: row.model || "",
    serial_number: row.serial_number || "",
    capacity_per_hour: row.capacity_per_hour == null ? null : Number(row.capacity_per_hour),
    calibration_due_on: row.calibration_due_on || null,
    skills: parseList(row.skills_json),
    node_code: node?.code ?? null,
    updated_at: row.updated_at,
  };
}

export function planSnapshot(db, row) {
  const operations = queryAll(
    db,
    `SELECT o.id, o.sequence, o.code, o.name, o.setup_minutes, o.run_minutes_per_unit, o.inspection_required, n.code AS node_code
     FROM mes_operations o LEFT JOIN mes_factory_nodes n ON n.id = o.node_id WHERE o.plan_id = ? ORDER BY o.sequence LIMIT ?`,
    [row.id, MAX_OPERATIONS + 1]
  );
  const named = queryAll(
    db,
    `SELECT DISTINCT r.code FROM mes_operation_resources n JOIN mes_operations o ON o.id = n.operation_id JOIN mes_resources r ON r.id = n.resource_id
     WHERE o.plan_id = ? ORDER BY r.code LIMIT ?`,
    [row.id, MAX_REFS]
  );
  const mbom =
    row.mbom_revision_id == null
      ? null
      : queryOne(
          db,
          `SELECT h.bom_number, h.bom_type, r.revision_number, r.status FROM bom_revisions r JOIN bom_headers h ON h.id = r.bom_id WHERE r.id = ?`,
          [row.mbom_revision_id]
        );
  const bop = row.bop_bom_id == null ? null : queryOne(db, "SELECT bom_number, bom_type FROM bom_headers WHERE id = ?", [row.bop_bom_id]);
  const shown = operations.slice(0, MAX_OPERATIONS);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    code: row.code,
    revision: Number(row.revision),
    name: row.name || "",
    description: row.description || "",
    status: row.status,
    mbom: mbom ? { bom_number: mbom.bom_number, bom_type: mbom.bom_type, revision_number: mbom.revision_number, status: mbom.status } : null,
    bop: bop ? { bom_number: bop.bom_number, bom_type: bop.bom_type } : null,
    work_centres: [...new Set(shown.map((o) => o.node_code).filter(Boolean))],
    resources: named.map((r) => r.code),
    operations: shown.map((o) => ({
      sequence: Number(o.sequence),
      code: o.code,
      name: o.name,
      work_centre: o.node_code ?? null,
      setup_minutes: Number(o.setup_minutes),
      run_minutes_per_unit: Number(o.run_minutes_per_unit),
      inspection_required: o.inspection_required === true || o.inspection_required === "t" || o.inspection_required === 1,
    })),
    operations_truncated: operations.length > MAX_OPERATIONS,
    released_at: iso(row.released_at),
    updated_at: row.updated_at,
  };
}

export function workOrderSnapshot(db, row) {
  const plan = queryOne(db, "SELECT code, revision FROM mes_process_plans WHERE id = ?", [row.plan_id]);
  const operations = queryAll(
    db,
    `SELECT w.sequence, w.code, w.name, w.status, w.planned_minutes, w.planned_start, w.planned_end, n.code AS node_code
     FROM mes_work_order_operations w LEFT JOIN mes_factory_nodes n ON n.id = w.node_id WHERE w.work_order_id = ? ORDER BY w.sequence LIMIT ?`,
    [row.id, MAX_OPERATIONS + 1]
  );
  const booked = queryAll(
    db,
    `SELECT DISTINCT r.code FROM mes_resource_bookings b JOIN mes_work_order_operations w ON w.id = b.work_order_operation_id JOIN mes_resources r ON r.id = b.resource_id
     WHERE w.work_order_id = ? AND b.kind = 'JOB' ORDER BY r.code LIMIT ?`,
    [row.id, MAX_REFS]
  );
  const shown = operations.slice(0, MAX_OPERATIONS);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    number: row.number,
    name: row.name || "",
    description: row.description || "",
    reference: row.reference || "",
    status: row.status,
    quantity: Number(row.quantity),
    uom: row.uom,
    priority: Number(row.priority),
    due_date: row.due_date || null,
    plan: plan ? { code: plan.code, revision: Number(plan.revision) } : null,
    planned_minutes: shown.reduce((sum, o) => sum + Number(o.planned_minutes), 0),
    operations: shown.map((o) => ({
      sequence: Number(o.sequence),
      code: o.code,
      name: o.name,
      status: o.status,
      work_centre: o.node_code ?? null,
      planned_minutes: Number(o.planned_minutes),
      planned_start: iso(o.planned_start),
      planned_end: iso(o.planned_end),
    })),
    operations_truncated: operations.length > MAX_OPERATIONS,
    resources: booked.map((r) => r.code),
    released_at: iso(row.released_at),
    updated_at: row.updated_at,
  };
}

// Genealogy. A lot is keyed by item and lot number, a serial by item and its id (a serial can be renumbered; the id cannot change), an
// execution by its id. No free text (notes, reasons), no user ids: who did the work is not sent, only what was done.
export function lotSnapshot(db, row) {
  const item = queryOne(db, "SELECT item_number FROM pdm_items WHERE id = ?", [row.item_id]);
  const order = row.work_order_id == null ? null : queryOne(db, "SELECT number FROM mes_work_orders WHERE id = ?", [row.work_order_id]);
  const from = row.split_from_lot_id == null ? null : queryOne(db, "SELECT lot_number FROM mes_lots WHERE id = ?", [row.split_from_lot_id]);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    item_number: item?.item_number ?? null,
    lot_number: row.lot_number,
    source: row.source,
    status: row.status,
    quantity_initial: Number(row.quantity_initial),
    quantity_remaining: Number(row.quantity_remaining),
    uom: row.uom,
    expires_on: row.expires_on || null,
    supplier_ref: row.supplier_ref || "",
    work_order: order?.number ?? null,
    split_from: from?.lot_number ?? null,
    updated_at: row.updated_at,
  };
}

export function serialSnapshot(db, row) {
  const item = queryOne(db, "SELECT item_number FROM pdm_items WHERE id = ?", [row.item_id]);
  const order = row.work_order_id == null ? null : queryOne(db, "SELECT number FROM mes_work_orders WHERE id = ?", [row.work_order_id]);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    item_number: item?.item_number ?? null,
    serial_number: row.serial_number,
    status: row.status,
    work_order: order?.number ?? null,
    updated_at: row.updated_at,
  };
}

export function executionSnapshot(db, row) {
  const order = queryOne(db, "SELECT number FROM mes_work_orders WHERE id = ?", [row.work_order_id]);
  const op = queryOne(db, "SELECT code FROM mes_work_order_operations WHERE id = ?", [row.work_order_operation_id]);
  const consumed = queryAll(
    db,
    `SELECT i.item_number, l.lot_number, s.id AS serial_id, c.quantity, c.uom FROM mes_consumptions c JOIN pdm_items i ON i.id = c.item_id
     LEFT JOIN mes_lots l ON l.id = c.lot_id LEFT JOIN mes_serials s ON s.id = c.serial_id WHERE c.execution_id = ? ORDER BY c.id LIMIT ?`,
    [row.id, MAX_CONSUMED + 1]
  );
  const signed = queryOne(db, "SELECT COUNT(*) AS c FROM mes_signatures WHERE execution_id = ? AND valid = true", [row.id]);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    work_order: order?.number ?? null,
    operation: op?.code ?? null,
    kind: row.kind,
    status: row.status,
    started_at: iso(row.started_at),
    ended_at: iso(row.ended_at),
    qty_accepted: row.qty_accepted == null ? null : Number(row.qty_accepted),
    qty_rejected: row.qty_rejected == null ? null : Number(row.qty_rejected),
    time_source: row.time_source || "SERVER",
    signed: Number(signed?.c || 0) > 0,
    consumed: consumed.slice(0, MAX_CONSUMED).map((c) => ({
      item_number: c.item_number,
      lot_number: c.lot_number ?? null,
      serial_id: c.serial_id == null ? null : Number(c.serial_id),
      quantity: Number(c.quantity),
      uom: c.uom,
    })),
    consumed_truncated: consumed.length > MAX_CONSUMED,
    updated_at: row.created_at,
  };
}

// A service request: which unit, its state, and the parts put in and taken out. The description, customer reference, notes and who did it are not sent.
export function serviceRequestSnapshot(db, row) {
  const serial = queryOne(db, "SELECT s.id, s.serial_number, i.item_number FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id WHERE s.id = ?", [row.serial_id]);
  const actions = queryAll(
    db,
    `SELECT a.kind, a.quantity, a.minutes, i.item_number, il.lot_number AS installed_lot, isr.id AS installed_serial_id, rl.lot_number AS removed_lot, rs.id AS removed_serial_id,
            ili.item_number AS installed_item, rli.item_number AS removed_item
     FROM mes_service_actions a LEFT JOIN pdm_items i ON i.id = a.item_id LEFT JOIN mes_lots il ON il.id = a.installed_lot_id LEFT JOIN mes_serials isr ON isr.id = a.installed_serial_id
     LEFT JOIN mes_lots rl ON rl.id = a.removed_lot_id LEFT JOIN mes_serials rs ON rs.id = a.removed_serial_id
     LEFT JOIN pdm_items ili ON ili.id = COALESCE(il.item_id, isr.item_id) LEFT JOIN pdm_items rli ON rli.id = COALESCE(rl.item_id, rs.item_id)
     WHERE a.request_id = ? ORDER BY a.id LIMIT ?`,
    [row.id, MAX_OPERATIONS + 1]
  );
  const part = (item, lot, serialId) => (lot ? { item_number: item, lot_number: lot } : serialId != null ? { item_number: item, serial_id: Number(serialId) } : null);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    number: row.number,
    title: row.title,
    status: row.status,
    priority: Number(row.priority),
    serial: serial ? { id: Number(serial.id), item_number: serial.item_number, serial_number: serial.serial_number } : null,
    started_at: iso(row.started_at),
    completed_at: iso(row.completed_at),
    actions: actions.slice(0, MAX_OPERATIONS).map((a) => ({ kind: a.kind, quantity: Number(a.quantity), minutes: Number(a.minutes), installed: part(a.installed_item, a.installed_lot, a.installed_serial_id), removed: part(a.removed_item, a.removed_lot, a.removed_serial_id) })),
    actions_truncated: actions.length > MAX_OPERATIONS,
    updated_at: row.updated_at,
  };
}

/** The snapshot for a MES event, or null (not a MES event, or the record has gone). A delete carries what the AI needs to archive its copy. */
export function mesSnapshotFor(db, event, payload = {}) {
  const type = event.event_type_code;
  const tenantId = Number(event.tenant_id);
  const id = event.source_object_id;
  if (type === "MesFactoryNodeDeleted") return payload.code ? { deleted: true, id, code: payload.code } : null;
  if (type === "MesResourceDeleted") return payload.code ? { deleted: true, id, code: payload.code } : null;
  if (type === "MesProcessPlanDeleted") return payload.code ? { deleted: true, id, code: payload.code, revision: Number(payload.revision) || 1 } : null;
  if (type === "MesWorkOrderDeleted") return payload.number ? { deleted: true, id, number: payload.number } : null;
  const read = (table) => queryOne(db, `SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`, [Number(id), tenantId]);
  if (NODE_EVENTS.has(type)) {
    const row = read("mes_factory_nodes");
    return row ? nodeSnapshot(db, row) : null;
  }
  if (RESOURCE_EVENTS.has(type)) {
    const row = read("mes_resources");
    return row ? resourceSnapshot(db, row) : null;
  }
  if (PLAN_EVENTS.has(type)) {
    const row = read("mes_process_plans");
    return row ? planSnapshot(db, row) : null;
  }
  if (ORDER_EVENTS.has(type)) {
    const row = read("mes_work_orders");
    return row ? workOrderSnapshot(db, row) : null;
  }
  if (LOT_EVENTS.has(type)) {
    const row = read("mes_lots");
    return row ? lotSnapshot(db, row) : null;
  }
  if (SERIAL_EVENTS.has(type)) {
    const row = read("mes_serials");
    return row ? serialSnapshot(db, row) : null;
  }
  if (SERVICE_EVENTS.has(type)) {
    const row = read("mes_service_requests");
    return row ? serviceRequestSnapshot(db, row) : null;
  }
  if (EXECUTION_EVENTS.has(type)) {
    const row = read("mes_operation_executions");
    return row ? executionSnapshot(db, row) : null;
  }
  return null;
}
