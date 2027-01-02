// Purchase orders (docs/PROCUREMENT_PHASE4.md): lines with tax, delivery schedules, approval through the matrix and the customer's own workflow,
// dispatch to the vendor, acknowledgement with confirmed dates, receiving against lines, amendments as numbered revisions, late and open views,
// and orders issued by the ERP (imported, idempotent on the ERP reference).
//
// Business limits only warn and are recorded (a contract's maximum quantity or price, a vendor on hold, an over-receipt, the person who raised an
// order receiving it). Hard refusals are for integrity (unknown item, no exchange rate to convert, a cancelled source) and the approval rules:
// the requester never decides their order or its amendment, nobody decides two stages of one approval, reject and return need a reason, and
// an order the ERP owns is changed in the ERP.
import { delegatorsOf } from "./cost-centres.js";
import { orderProjects } from "../projects/cost.js";
import { runWithRequestContext } from "../../request-context.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { announceStockReceived } from "./stock-events.ts";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { isMeaningfulReason } from "../change/decisions.js";
import { annotateAsync, availableStepsAsync, publishedWorkflowAsync, registerSpec, runStepAsync, startStatus, statusKind, stepByVerb, workflowForRowAsync } from "../change/process.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { receiveLot } from "../mes-core/identities.js";
import { receiveStock, requireLocation } from "../mes-core/inventory.js";
import { balanceOf } from "../mes-core/execution.js";
import { agreementRow } from "../mes-core/procurement.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, ORDER_OBJECT, REQUISITION_OBJECT, SOURCE_MODULE } from "./constants.js";
import { resolveStages } from "./approval.js";
import { vendorHolds } from "./eligibility.js";
import { publishProcurementEvent } from "./events.js";
import { getSettings, taxOf } from "./master.js";
import { convertMinor, rateFor } from "./rates.js";
import { toMajor, toMinor } from "./currency.js";
import { markOrdered, nextNumber, requireRow as requisitionRow, roleHolders } from "./requisitions.js";
import { afterReceipt } from "./receiving.js";
import { mailVendor } from "./mail.js";
import { queueOrder } from "./edi-out.js";
import { resolveOutside } from "./outside-link.js";
import "./order-workflow.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const KIND = "purchase_order";
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const CURRENCY = /^[A-Z]{3}$/;
const STAGE_DECISIONS = { approve: "approved", reject: "rejected", return: "returned" };
const UPDATE_COLUMNS = ["status", "version", "updated_by", "approved_at", "submitted_at", "submit_round", "sent_at", "acknowledged_at", "closed_at", "warnings_json", "subtotal_minor", "tax_minor", "total_minor"];
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const json = (raw, fallback) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

// ── Reading ───────────────────────────────────────────────────────────────────

export const publicOrder = (r) => ({
  id: Number(r.id), number: r.number, status: r.status, workflow_id: r.workflow_id == null ? null : Number(r.workflow_id), version: Number(r.version), revision: Number(r.revision),
  vendor_id: Number(r.vendor_id), vendor_code: r.vendor_code || undefined, vendor_name: r.vendor_name || undefined, mode: r.mode, currency: r.currency, incoterms: r.incoterms || "",
  payment_terms_id: r.payment_terms_id == null ? null : Number(r.payment_terms_id), ship_to: r.ship_to || "", ship_to_organization_id: r.ship_to_organization_id == null ? null : Number(r.ship_to_organization_id),
  source_kind: r.source_kind, source_ref: r.source_ref || "", agreement_id: r.agreement_id == null ? null : Number(r.agreement_id),
  subtotal_minor: Number(r.subtotal_minor), tax_minor: Number(r.tax_minor), total_minor: Number(r.total_minor), erp_reference: r.erp_reference || "", notes: r.notes || "",
  requester_id: r.requester_id == null ? null : Number(r.requester_id), organization_id: r.organization_id == null ? null : Number(r.organization_id),
  warnings: json(r.warnings_json, []), submit_round: Number(r.submit_round), submitted_at: r.submitted_at || null, approved_at: r.approved_at || null, sent_at: r.sent_at || null,
  acknowledged_at: r.acknowledged_at || null, closed_at: r.closed_at || null, created_at: r.created_at, updated_at: r.updated_at, source_module: SOURCE_MODULE,
});

async function findRow(db, tenant, ref) {
  const key = String(ref ?? "").trim();
  return isId(key)
    ? queryOneAsync(db, "SELECT o.*, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE o.id = ? AND o.tenant_id = ?", [Number(key), Number(tenant)])
    : queryOneAsync(db, "SELECT o.*, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE o.number = ? AND o.tenant_id = ?", [key.toUpperCase(), Number(tenant)]);
}

export async function requireRow(db, tenant, ref, { action = "read", resource = PR.orders, deputy = false } = {}) {
  const row = await findRow(db, tenant, ref);
  if (!row) throw procurementNotFound("Purchase order", ref);
  if (!deputy) await guardRecord(db, { tenantId: tenant, resource, action, objectType: ORDER_OBJECT, row }); // a deputy's decision is checked by its stage role
  return row;
}

export async function loadLines(db, id) {
  const lines = await queryAllAsync(
    db,
    `SELECT l.*, i.item_number, i.name AS item_name, tc.code AS tax_code FROM proc_order_lines l
       LEFT JOIN pdm_items i ON i.id = l.item_id LEFT JOIN proc_tax_codes tc ON tc.id = l.tax_code_id WHERE l.order_id = ? ORDER BY l.line_no`,
    [Number(id)]
  );
  const schedules = lines.length ? await queryAllAsync(db, `SELECT * FROM proc_order_schedules WHERE order_line_id IN (${lines.map(() => "?").join(",")}) ORDER BY due_date, id`, lines.map((l) => l.id)) : [];
  const outside = lines.length
    ? await queryAllAsync(
        db,
        `SELECT oo.order_line_id, oo.id, w.number AS wo_number, op.code AS op_code, op.name AS op_name, op.status AS op_status,
                COALESCE((SELECT SUM(quantity) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'OUT'), 0) AS sent,
                COALESCE((SELECT SUM(quantity) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'IN'), 0) AS back_ok,
                COALESCE((SELECT SUM(rejected) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'IN'), 0) AS back_bad
           FROM proc_outside_ops oo JOIN mes_work_orders w ON w.id = oo.work_order_id JOIN mes_work_order_operations op ON op.id = oo.work_order_operation_id
          WHERE oo.order_line_id IN (${lines.map(() => "?").join(",")})`,
        lines.map((l) => l.id)
      )
    : [];
  return lines.map((l) => ({
    outside: (() => {
      const o = outside.find((x) => Number(x.order_line_id) === Number(l.id));
      return o ? { id: Number(o.id), work_order: o.wo_number, operation: o.op_code, operation_name: o.op_name, operation_status: o.op_status, sent: Number(o.sent), returned_good: Number(o.back_ok), returned_rejected: Number(o.back_bad), at_vendor: round4(Number(o.sent) - Number(o.back_ok) - Number(o.back_bad)) } : null;
    })(),
    id: Number(l.id), line_no: Number(l.line_no), kind: l.kind, item_id: l.item_id == null ? null : Number(l.item_id), item_number: l.item_number || null, item_name: l.item_name || null, description: l.description || "",
    quantity: Number(l.quantity), uom: l.uom, unit_price_minor: Number(l.unit_price_minor), tax_code: l.tax_code || null, tax_code_id: l.tax_code_id == null ? null : Number(l.tax_code_id), tax_minor: Number(l.tax_minor),
    line_total_minor: Number(l.line_total_minor), requisition_line_id: l.requisition_line_id == null ? null : Number(l.requisition_line_id), agreement_line_id: l.agreement_line_id == null ? null : Number(l.agreement_line_id),
    price_source: l.price_source, contract_price_minor: l.contract_price_minor == null ? null : Number(l.contract_price_minor), price_reason: l.price_reason || "", operation_ref: l.operation_ref || "",
    received_quantity: Number(l.received_quantity),
    schedules: schedules.filter((s) => Number(s.order_line_id) === Number(l.id)).map((s) => ({ id: Number(s.id), due_date: s.due_date, quantity: Number(s.quantity), confirmed_date: s.confirmed_date || null, received_quantity: Number(s.received_quantity) })),
  }));
}

const stageOut = (s) => ({ id: Number(s.id), revision_no: Number(s.revision_no), round: Number(s.submit_round), stage_no: Number(s.stage_no), label: s.label, role: s.role_code, state: s.state, decided_by: s.decided_by == null ? null : Number(s.decided_by), on_behalf_of: s.on_behalf_of == null ? null : Number(s.on_behalf_of), decided_at: s.decided_at || null, reason: s.reason || "" });
const loadStages = async (db, id) => (await queryAllAsync(db, "SELECT * FROM proc_order_stages WHERE order_id = ? ORDER BY revision_no, submit_round, stage_no", [Number(id)])).map(stageOut);

async function loadHistory(db, id) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_approvals WHERE record_kind = ? AND record_id = ? ORDER BY id", [KIND, Number(id)]);
  return rows.map((h) => ({ id: Number(h.id), action: h.action, status: h.status, actor_user_id: h.actor_user_id == null ? null : Number(h.actor_user_id), actor: h.actor_username, details: json(h.details_json, {}), at: h.created_at }));
}

const eventOut = (e) => ({ id: Number(e.id), kind: e.kind, details: json(e.details_json, {}), actor_user_id: e.actor_user_id == null ? null : Number(e.actor_user_id), at: e.created_at });

export async function listRevisions(db, tenantId, ref) {
  const row = await requireRow(db, tenantId, ref);
  const rows = await queryAllAsync(db, "SELECT * FROM proc_order_revisions WHERE order_id = ? ORDER BY revision_no", [row.id]);
  return { items: rows.map((r) => ({ revision_no: Number(r.revision_no), state: r.state, reason: r.reason, change_percent: Number(r.change_percent), changes: json(r.changes_json, {}), before: json(r.before_json, {}), total_before_minor: Number(r.total_before_minor), total_after_minor: Number(r.total_after_minor), created_by: r.created_by == null ? null : Number(r.created_by), created_at: r.created_at, decided_at: r.decided_at || null })) };
}

export async function getOrder(db, tenantId, ref, actor = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref);
  const [pub] = await annotateAsync(db, tenant, KIND, [publicOrder(row)]);
  const view = {
    ...pub,
    lines: await loadLines(db, row.id),
    stages: await loadStages(db, row.id),
    history: await loadHistory(db, row.id),
    events: (await queryAllAsync(db, "SELECT * FROM proc_order_events WHERE order_id = ? ORDER BY id", [row.id])).map(eventOut),
    revisions: (await listRevisions(db, tenant, row.id)).items,
    payment_terms: row.payment_terms_id ? (await queryOneAsync(db, "SELECT code, name, net_days FROM proc_payment_terms WHERE id = ?", [row.payment_terms_id])) : null,
    projects: await orderProjects(db, row.id), // the projects the shared purchase served: planned for and used
  };
  if (actor) {
    view.steps = (await availableStepsAsync(db, spec, tenant, row, actor)).steps;
    view.editable = ["start", "working"].includes(view.status_kind) && !row.sent_at && row.mode !== "ERP";
    view.my_stage = await myPendingStage(db, tenant, row, actor, 0);
    view.my_revision_stage = view.revisions.some((r) => r.state === "PENDING") ? await myPendingStage(db, tenant, row, actor, view.revisions.find((r) => r.state === "PENDING").revision_no) : null;
  }
  return view;
}

export async function listOrders(db, tenantId, { status, q, mine, vendor, view, page, pageSize } = {}, actor = null) {
  const tenant = Number(tenantId);
  const clauses = ["o.tenant_id = ?"];
  const params = [tenant];
  if (status) {
    const wanted = String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    clauses.push(`o.status IN (${wanted.map(() => "?").join(",")})`);
    params.push(...wanted);
  }
  if (q) {
    clauses.push("(o.number ILIKE ? OR vd.name ILIKE ? OR o.erp_reference ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  if (vendor) {
    clauses.push("vd.code = ?");
    params.push(String(vendor).trim().toUpperCase());
  }
  if (mine && actor?.id) {
    clauses.push("o.requester_id = ?");
    params.push(Number(actor.id));
  }
  const open = "EXISTS (SELECT 1 FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id WHERE l.order_id = o.id AND s.received_quantity < s.quantity";
  if (view === "late") { clauses.push("o.sent_at IS NOT NULL AND o.closed_at IS NULL", `${open} AND COALESCE(s.confirmed_date, s.due_date) < ?)`); params.push(today()); }
  else if (view === "due_week") { clauses.push("o.sent_at IS NOT NULL AND o.closed_at IS NULL", `${open} AND COALESCE(s.confirmed_date, s.due_date) >= ? AND COALESCE(s.confirmed_date, s.due_date) <= ?)`); params.push(today(), addDays(7)); }
  else if (view === "unacknowledged") clauses.push("o.sent_at IS NOT NULL AND o.acknowledged_at IS NULL AND o.closed_at IS NULL");
  else if (view === "open") clauses.push("o.sent_at IS NOT NULL AND o.closed_at IS NULL");
  else if (view) throw bad("view must be late, due_week, unacknowledged or open");
  const access = await listFilter(db, { tenantId: tenant, resource: PR.orders, objectType: ORDER_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = "FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from} WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT o.*, vd.code AS vendor_code, vd.name AS vendor_name, (SELECT MIN(COALESCE(s.confirmed_date, s.due_date)) FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id WHERE l.order_id = o.id AND s.received_quantity < s.quantity) AS next_due ${from} WHERE ${clauses.join(" AND ")} ORDER BY o.updated_at DESC, o.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const items = await annotateAsync(db, tenant, KIND, rows.map((r) => ({ ...publicOrder(r), next_due: r.next_due || null })));
  return { items, total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// ── Lines, prices, tax and warnings ───────────────────────────────────────────

/** The contract's price for a quantity, as minor units of the contract's currency (breaks applied). */
async function contractPrice(db, agreementLineId, quantity) {
  const line = await queryOneAsync(db, "SELECT al.unit_price, a.currency FROM proc_agreement_lines al JOIN mes_purchase_agreements a ON a.id = al.agreement_id WHERE al.id = ?", [Number(agreementLineId)]);
  const hit = await queryOneAsync(db, "SELECT unit_price FROM proc_price_breaks WHERE agreement_line_id = ? AND from_quantity <= ? ORDER BY from_quantity DESC LIMIT 1", [Number(agreementLineId), quantity]);
  return toMinor(hit ? hit.unit_price : line.unit_price, line.currency);
}

async function taxCodeOf(db, tenant, ref) {
  if (ref == null || ref === "") return null;
  const key = String(ref).trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM proc_tax_codes WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
    : await queryOneAsync(db, "SELECT * FROM proc_tax_codes WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!row) throw bad(`Tax code ${key} does not exist`);
  return row;
}

/** Clean lines as typed in. Price from a contract line is taken when no price is given. */
async function cleanLines(db, tenant, input, currency, { allowEmpty = false } = {}) {
  if (!Array.isArray(input)) throw bad("lines must be a list");
  if (!input.length && !allowEmpty) throw bad("An order needs at least one line");
  if (input.length > 500) throw bad("An order can have at most 500 lines");
  const out = [];
  for (const [i, l] of input.entries()) {
    const at = `Line ${i + 1}`;
    const kind = v.oneOf(l.kind || "ITEM", ["ITEM", "SERVICE"], { label: `${at} kind`, fail: bad });
    let item = null;
    if (l.item_id != null && l.item_id !== "") item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(l.item_id), tenant]);
    else if (l.item) item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE lower(item_number) = lower(?) AND tenant_id = ?", [String(l.item).trim(), tenant]);
    if ((l.item || l.item_id) && !item) throw bad(`${at}: item ${l.item ?? l.item_id} does not exist`);
    const description = v.text(l.description, { max: 1000, label: `${at} description`, fail: bad });
    if (kind === "ITEM" && !item) throw bad(`${at}: an item line needs an item (use a service line for something with no item record)`);
    if (kind === "SERVICE" && !description) throw bad(`${at}: a service line needs a description`);
    const quantity = Number(l.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9) throw bad(`${at}: quantity must be above zero`);
    let agreementLineId = null;
    if (l.agreement_line_id != null && l.agreement_line_id !== "") {
      const al = await queryOneAsync(db, "SELECT id FROM proc_agreement_lines WHERE id = ? AND tenant_id = ?", [Number(l.agreement_line_id), tenant]);
      if (!al) throw bad(`${at}: agreement line ${l.agreement_line_id} does not exist`);
      agreementLineId = Number(al.id);
    }
    // The price may be given in major units (`unit_price`, 12.5), which the order's own currency turns into minor units; `unit_price_minor` is exact.
    let price = l.unit_price_minor == null || l.unit_price_minor === "" ? (l.unit_price == null || l.unit_price === "" ? null : (Number.isFinite(Number(l.unit_price)) ? toMinor(l.unit_price, currency) : NaN)) : Number(l.unit_price_minor);
    if (price != null && (!Number.isInteger(price) || price < 0)) throw bad(`${at}: unit_price_minor must be a whole number of minor units of zero or more`);
    let source = l.price_source && ["MANUAL", "CONTRACT", "AWARD", "ERP"].includes(l.price_source) ? l.price_source : "MANUAL";
    let contractMinor = null;
    if (agreementLineId) {
      contractMinor = await contractPrice(db, agreementLineId, quantity);
      if (price == null) {
        price = contractMinor;
        source = source === "MANUAL" ? "CONTRACT" : source;
      }
    }
    if (price == null) price = 0;
    const tax = await taxCodeOf(db, tenant, l.tax_code ?? l.tax_code_id);
    let outsideLink = null;
    if (l.outside) {
      if (kind !== "ITEM" || !item) throw bad(`${at}: a line for outside processing is an item line: the part that is sent and comes back`);
      outsideLink = await resolveOutside(db, tenant, l.outside, at);
    }
    const schedules = (Array.isArray(l.schedules) && l.schedules.length ? l.schedules : l.due_date ? [{ due_date: l.due_date, quantity }] : []).map((s, n) => ({
      due_date: v.dateText(s.due_date, { label: `${at} schedule ${n + 1} due_date`, fail: bad }) || bad(`${at} schedule ${n + 1}: due_date is required`),
      quantity: round4(Number(s.quantity)),
      confirmed_date: s.confirmed_date ? v.dateText(s.confirmed_date, { label: `${at} confirmed_date`, fail: bad }) : null,
    }));
    for (const s of schedules) {
      if (typeof s.due_date !== "string") throw s.due_date;
      if (!(s.quantity > 0)) throw bad(`${at}: each delivery needs a quantity above zero`);
    }
    out.push({
      kind, item_id: item ? Number(item.id) : null, description, quantity: round4(quantity), uom: v.text(l.uom || "EA", { max: 20, label: `${at} uom`, fail: bad }) || "EA", unit_price_minor: price, tax, requisition_line_id: l.requisition_line_id ?? null,
      outside_link: outsideLink, agreement_line_id: agreementLineId, price_source: source, contract_price_minor: contractMinor, price_reason: v.text(l.price_reason, { max: 500, label: `${at} price_reason`, fail: bad }), operation_ref: v.text(l.operation_ref, { max: 100, label: `${at} operation_ref`, fail: bad }), schedules,
    });
  }
  return out;
}

function priceOut(lines) {
  let subtotal = 0;
  let tax = 0;
  const priced = lines.map((l) => {
    const total = Math.round(Number(l.quantity) * Number(l.unit_price_minor));
    const t = l.tax ? taxOf(total, l.tax).total : 0;
    subtotal += total;
    tax += t;
    return { ...l, line_total_minor: total, tax_minor: t };
  });
  return { lines: priced, subtotal, tax };
}

async function writeLines(db, tenant, orderId, lines) {
  await runAsync(db, "DELETE FROM proc_order_lines WHERE order_id = ?", [Number(orderId)]);
  let n = 0;
  for (const l of lines) {
    n += 1;
    const made = await runAsync(
      db,
      `INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, description, quantity, uom, unit_price_minor, tax_code_id, tax_minor, line_total_minor, requisition_line_id, agreement_line_id, price_source, contract_price_minor, price_reason, operation_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, Number(orderId), n, l.kind, l.item_id, l.description, l.quantity, l.uom, l.unit_price_minor, l.tax?.id ?? null, l.tax_minor, l.line_total_minor, l.requisition_line_id, l.agreement_line_id, l.price_source, l.contract_price_minor, l.price_reason, l.operation_ref]
    );
    for (const s of l.schedules) await runAsync(db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date) VALUES (?, ?, ?, ?, ?)", [tenant, Number(made.lastInsertId), s.due_date, s.quantity, s.confirmed_date]);
    if (l.outside_link) await runAsync(db, "INSERT INTO proc_outside_ops (tenant_id, order_line_id, work_order_id, work_order_operation_id) VALUES (?, ?, ?, ?)", [tenant, Number(made.lastInsertId), l.outside_link.work_order_id, l.outside_link.operation_id]);
  }
}

/** The ERP's update of an order that may already have receipts: lines are matched by position and changed in place, so receipts keep their line. */
async function upsertLines(db, tenant, orderId, lines, prior) {
  const byNo = new Map(prior.map((p) => [p.line_no, p]));
  let n = 0;
  for (const l of lines) {
    n += 1;
    const old = byNo.get(n);
    let lineId;
    if (old) {
      lineId = old.id;
      await runAsync(db, "UPDATE proc_order_lines SET kind = ?, item_id = ?, description = ?, quantity = ?, uom = ?, unit_price_minor = ?, tax_code_id = ?, tax_minor = ?, line_total_minor = ?, price_source = 'ERP' WHERE id = ?", [l.kind, l.item_id, l.description, l.quantity, l.uom, l.unit_price_minor, l.tax?.id ?? null, l.tax_minor, l.line_total_minor, lineId]);
      await runAsync(db, "DELETE FROM proc_order_schedules WHERE order_line_id = ?", [lineId]);
    } else {
      const made = await runAsync(db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, description, quantity, uom, unit_price_minor, tax_code_id, tax_minor, line_total_minor, price_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ERP')", [tenant, orderId, n, l.kind, l.item_id, l.description, l.quantity, l.uom, l.unit_price_minor, l.tax?.id ?? null, l.tax_minor, l.line_total_minor]);
      lineId = Number(made.lastInsertId);
    }
    let received = old ? old.received_quantity : 0;
    for (const s of l.schedules) {
      const take = Math.min(received, s.quantity);
      received -= take;
      await runAsync(db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) VALUES (?, ?, ?, ?, ?, ?)", [tenant, lineId, s.due_date, s.quantity, s.confirmed_date, take]);
    }
  }
  for (const p of prior) if (p.line_no > lines.length) await runAsync(db, "DELETE FROM proc_order_lines WHERE id = ?", [p.id]);
}

/** Quantity already ordered against an agreement line on live orders (an order that is cancelled or rejected does not count). */
async function releasedAgainst(db, tenant, agreementLineId, exceptOrderId) {
  const rows = await queryAllAsync(db, "SELECT o.id, o.status, o.workflow_id, l.quantity FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id WHERE l.agreement_line_id = ? AND o.tenant_id = ? AND o.id <> ?", [Number(agreementLineId), tenant, Number(exceptOrderId || 0)]);
  const annotated = await annotateAsync(db, tenant, KIND, rows.map((r) => ({ workflow_id: r.workflow_id, status: r.status, quantity: Number(r.quantity) })));
  return annotated.filter((r) => r.status_kind !== "closed-negative").reduce((sum, r) => sum + r.quantity, 0);
}

async function computeWarnings(db, tenant, order, lines, settings) {
  const warnings = [];
  if (order.mode !== "ERP" && settings.order_mode === "ERP") warnings.push("The ERP is set to issue purchase orders for this customer; an order made here may be a duplicate");
  const vendor = await queryOneAsync(db, "SELECT code, status FROM mes_vendors WHERE id = ?", [order.vendor_id]);
  if (vendor.status !== "QUALIFIED") warnings.push(`Vendor ${vendor.code} is ${vendor.status.toLowerCase()}, not qualified`);
  const itemIds = lines.map((l) => l.item_id).filter(Boolean);
  for (const hold of await vendorHolds(db, tenant, order.vendor_id, { itemIds })) warnings.push(`Vendor ${vendor.code}: ${hold}`);
  const agreements = new Map();
  for (const l of lines) {
    const at = `Line ${l.line_no ?? lines.indexOf(l) + 1}`;
    if (!l.schedules?.length) warnings.push(`${at} has no delivery date`);
    else if (Math.abs(l.schedules.reduce((s, x) => s + Number(x.quantity), 0) - Number(l.quantity)) > 1e-6) warnings.push(`${at}: the deliveries add up to ${round4(l.schedules.reduce((s, x) => s + Number(x.quantity), 0))}, not ${Number(l.quantity)}`);
    if (l.unit_price_minor === 0) warnings.push(`${at} has no price`);
    if (!l.agreement_line_id) continue;
    const al = await queryOneAsync(db, "SELECT l.*, a.number, a.status, a.valid_from, a.valid_to, a.currency FROM proc_agreement_lines l JOIN mes_purchase_agreements a ON a.id = l.agreement_id WHERE l.id = ?", [l.agreement_line_id]);
    if (!al) continue;
    if (al.currency !== order.currency) warnings.push(`${at}: contract ${al.number} is in ${al.currency}, the order in ${order.currency}`);
    if (al.status === "CANCELLED") warnings.push(`${at}: contract ${al.number} is cancelled`);
    else if (al.status !== "EXECUTED") warnings.push(`${at}: contract ${al.number} is ${al.status.toLowerCase()}, not executed`);
    if (al.valid_to && today() > al.valid_to) warnings.push(`${at}: contract ${al.number} expired on ${al.valid_to}`);
    if (al.valid_from && today() < al.valid_from) warnings.push(`${at}: contract ${al.number} is not valid before ${al.valid_from}`);
    if (al.min_quantity != null && Number(l.quantity) < Number(al.min_quantity)) warnings.push(`${at}: below the contract minimum quantity ${Number(al.min_quantity)}`);
    if (l.contract_price_minor != null && l.unit_price_minor > l.contract_price_minor) warnings.push(`${at}: price ${toMajor(l.unit_price_minor, order.currency)} is above the contract price ${toMajor(l.contract_price_minor, order.currency)}${l.price_reason ? ` (${l.price_reason})` : " and no reason is given"}`);
    if (al.quantity != null) {
      const key = String(al.id);
      if (!agreements.has(key)) agreements.set(key, { al, released: await releasedAgainst(db, tenant, al.id, order.id), mine: 0 });
      agreements.get(key).mine += Number(l.quantity);
    }
  }
  for (const { al, released, mine } of agreements.values()) {
    if (released + mine > Number(al.quantity) + 1e-9) warnings.push(`Contract ${al.number} allows ${Number(al.quantity)} in total; with this order ${round4(released + mine)} are released`);
  }
  return warnings;
}

async function refresh(db, tenant, id, settings = null) {
  const order = await queryOneAsync(db, "SELECT * FROM proc_orders WHERE id = ?", [Number(id)]);
  const lines = await loadLines(db, id);
  const warnings = await computeWarnings(db, tenant, order, lines, settings || (await getSettings(db, tenant)));
  await runAsync(db, "UPDATE proc_orders SET warnings_json = ? WHERE id = ?", [JSON.stringify(warnings), Number(id)]);
}

export async function recordHistory(db, input) {
  const actor = input.actor || null;
  await runAsync(db, "INSERT INTO proc_approvals (tenant_id, record_kind, record_id, record_ref, action, status, actor_user_id, actor_username, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [Number(input.tenantId), KIND, Number(input.entityId), input.entityRef || "", String(input.action || "UPDATED").toUpperCase(), input.status || "", actor?.id ?? null, actor?.username || "", JSON.stringify(input.details || {}), nowIso()]);
  await writeAuditAsync(db, { actor, action: `procurement.order.${String(input.action || "updated").toLowerCase()}`, resourceType: ORDER_OBJECT, resourceId: input.entityId, resourceName: input.entityRef || "", ip: input.ip || null, details: { status: input.status, ...(input.details || {}) } });
}

const orderEvent = (db, order, orderRow, eventType, payload, actor) => publishProcurementEvent(db, { eventType, objectType: ORDER_OBJECT, objectId: order.id, tenantId: order.tenant_id, organizationId: order.organization_id, payload: { number: order.number, vendor: orderRow.vendor_code, ...payload } }, actor);

/** What an ERP or an EDI adapter needs to place the order with the vendor. */
async function dispatchPayload(db, order) {
  const lines = await loadLines(db, order.id);
  return {
    action: "send", revision: Number(order.revision), currency: order.currency, incoterms: order.incoterms || null, ship_to: order.ship_to || null, subtotal_minor: Number(order.subtotal_minor), tax_minor: Number(order.tax_minor), total_minor: Number(order.total_minor),
    lines: lines.map((l) => ({ line_no: l.line_no, item: l.item_number, description: l.description || null, quantity: l.quantity, uom: l.uom, unit_price_minor: l.unit_price_minor, tax_code: l.tax_code, schedules: l.schedules.map((s) => ({ due_date: s.due_date, quantity: s.quantity })) })),
  };
}

// ── Approval stages ───────────────────────────────────────────────────────────

async function closeStages(db, id, revisionNo, round, state, exceptId = null) {
  await runAsync(db, `UPDATE proc_order_stages SET state = ? WHERE order_id = ? AND revision_no = ? AND submit_round = ? AND state = 'pending'${exceptId ? " AND id <> ?" : ""}`, exceptId ? [state, Number(id), Number(revisionNo), Number(round), Number(exceptId)] : [state, Number(id), Number(revisionNo), Number(round)]);
}

/** The order's value in the customer's default currency, for the matrix. Fails when there is no rate: nobody is routed on a guess. */
async function valueInDefault(db, tenant, order, totalMinor) {
  const settings = await getSettings(db, tenant);
  if (order.currency === settings.default_currency) return totalMinor;
  const found = await rateFor(db, tenant, order.currency, settings.default_currency);
  if (!found) throw bad(`There is no exchange rate for ${order.currency}/${settings.default_currency}. Enter it under Approval setup, then try again`, { missing_rates: [`${order.currency}/${settings.default_currency}`] });
  return convertMinor(totalMinor, found.rate, order.currency, settings.default_currency);
}

async function makeStages(db, tenant, order, revisionNo, round, totalMinor) {
  const vendor = await queryOneAsync(db, "SELECT status, category_id FROM mes_vendors WHERE id = ?", [order.vendor_id]);
  const resolved = await resolveStages(db, tenant, {
    amountMinor: await valueInDefault(db, tenant, order, totalMinor), categoryIds: vendor.category_id ? [Number(vendor.category_id)] : [], organizationId: order.organization_id, vendorStatuses: [vendor.status],
  }, KIND);
  if (!resolved.stages.length) throw bad("No approval rule matches this purchase order. Ask a procurement administrator to add one for purchase orders (a rule with no conditions applies to everything)", { total_minor: totalMinor });
  let n = 0;
  for (const s of resolved.stages) {
    n += 1;
    await runAsync(db, "INSERT INTO proc_order_stages (tenant_id, order_id, revision_no, submit_round, stage_no, label, role_code, rule_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, order.id, revisionNo, round, n, s.label, s.role, s.rule_id]);
  }
  return resolved;
}

const isRequester = (row, actor) => [row.requester_id, row.created_by].some((u) => u != null && Number(u) === Number(actor.id));
const decidedEarlier = (db, row, revisionNo, round, actor) => queryOneAsync(db, "SELECT id FROM proc_order_stages WHERE order_id = ? AND revision_no = ? AND submit_round = ? AND state = 'approved' AND (decided_by = ? OR on_behalf_of = ?)", [row.id, revisionNo, round, actor.id, actor.id]);
const currentStage = async (db, row, revisionNo, round) => {
  const s = await queryOneAsync(db, "SELECT * FROM proc_order_stages WHERE order_id = ? AND revision_no = ? AND submit_round = ? AND state = 'pending' ORDER BY stage_no LIMIT 1", [row.id, revisionNo, round]);
  return s ? stageOut(s) : null;
};

async function myPendingStage(db, tenant, row, actor, revisionNo) {
  const round = revisionNo === 0 ? Number(row.submit_round) : 1;
  if (revisionNo === 0) {
    const wf = await workflowForRowAsync(db, tenant, KIND, row);
    if (statusKind(wf, row.status) !== "decision") return null;
  }
  const stage = await currentStage(db, row, revisionNo, round);
  if (!stage) return null;
  const roles = await roleHolders(db, tenant, actor);
  let barred = isRequester(row, actor);
  if (revisionNo > 0) barred = Number((await queryOneAsync(db, "SELECT created_by FROM proc_order_revisions WHERE order_id = ? AND revision_no = ?", [row.id, revisionNo]))?.created_by) === Number(actor.id);
  return { ...stage, can_decide: roles.has(stage.role) && !barred && !(await decidedEarlier(db, row, revisionNo, round, actor)) };
}

// ── The engine's view of an order ─────────────────────────────────────────────

async function submitChecks(ctx) {
  const { db, tenant, row } = ctx;
  const lines = await loadLines(db, row.id);
  if (!lines.length) throw bad("Add at least one line before submitting");
  const round = Number(row.submit_round) + 1;
  const resolved = await makeStages(db, tenant, row, 0, round, Number(row.total_minor));
  await refresh(db, tenant, row.id);
  const warnings = json((await queryOneAsync(db, "SELECT warnings_json FROM proc_orders WHERE id = ?", [row.id])).warnings_json, []);
  return {
    columns: { submit_round: round, submitted_at: nowIso() },
    details: { round, mode: resolved.mode, stages: resolved.stages.map((s) => `${s.label} (${s.role})`), total_minor: Number(row.total_minor), warnings },
  };
}

const spec = {
  recordKind: KIND,
  entity: "PURCHASE_ORDER",
  table: "proc_orders",
  refField: "number",
  objectType: ORDER_OBJECT,
  boardResource: PR.orderApproval,
  updateColumns: UPDATE_COLUMNS,
  requesterVerbs: ["withdraw"],
  requireRow: (db, tenant, ref, opts) => requireRow(db, tenant, ref, opts),
  publicRow: publicOrder,
  subjects: async (_db, _tenant, row) => [row.requester_id, row.created_by],
  statusInvalid: (step, from) => conflict(`This purchase order cannot take the step "${step}" while it is ${String(from).toLowerCase()}`, { step, from }),
  selfDecision: () => conflict("You cannot decide a purchase order that you raised. Another approver must decide it"),
  eventFor: (step) => {
    if (step.verb === "approve") return "ProcOrderApproved";
    if (step.verb === "acknowledge") return "ProcOrderAcknowledged";
    if (["send", "cancel"].includes(step.verb)) return "ProcOrderChanged";
    if (["receive_partial", "receive_all"].includes(step.verb)) return "ProcOrderReceived";
    return "ProcOrderStepTaken";
  },
  recordHistory,
  publishEvent: publishProcurementEvent,
  recordDenied: async (db, input) => {
    await writeAuditAsync(db, { actor: input.actor || null, action: "procurement.order.decision.denied", resourceType: ORDER_OBJECT, resourceId: input.entityId, details: { entity_ref: input.entityRef, decision: input.decision, reason: input.reason }, ip: input.ip || null }).catch(() => {});
  },
  async beforeMove(ctx) {
    const { db, step, fromKind, toKind, row } = ctx;
    if (fromKind === "decision" && ["approve", "reject", "return"].includes(step.verb) && !ctx.extra.viaStage) throw conflict("A purchase order is approved, rejected or returned through its approval stages, not by taking the step directly");
    if (row.mode === "ERP" && ["submit", "send"].includes(step.verb)) throw conflict("This purchase order is issued by the ERP; it is not submitted or sent from here");
    if (["submit", "send"].includes(step.verb)) assertOrderable(await queryOneAsync(db, "SELECT code, status, status_reason FROM mes_vendors WHERE id = ?", [row.vendor_id]));
    let prepared = { columns: {}, details: {}, payload: {} };
    if (toKind === "decision" && fromKind !== "decision") prepared = { ...(await submitChecks(ctx)), payload: {} };
    if (fromKind === "decision" && !ctx.extra.viaStage) await closeStages(db, row.id, 0, row.submit_round, "returned");
    if (toKind === "approved") prepared.columns.approved_at = nowIso();
    if (step.verb === "send") {
      prepared.columns.sent_at = nowIso();
      prepared.payload = await dispatchPayload(db, row);
    }
    if (step.verb === "acknowledge") prepared.columns.acknowledged_at = nowIso();
    if (step.verb === "cancel") prepared.payload = { action: "cancel", reason: ctx.reason };
    if (["done", "closed-negative"].includes(toKind)) prepared.columns.closed_at = nowIso();
    return prepared;
  },
  async afterMove(ctx) {
    const { db, step, row } = ctx;
    if (step.verb === "send") {
      const vendor = await queryOneAsync(db, "SELECT code FROM mes_vendors WHERE id = ?", [row.vendor_id]);
      await runAsync(db, "INSERT INTO proc_order_events (tenant_id, order_id, kind, details_json, actor_user_id) VALUES (?, ?, 'DISPATCHED', ?, ?)", [row.tenant_id, row.id, JSON.stringify({ revision: Number(row.revision), vendor: vendor.code }), ctx.actor?.id ?? null]);
      await queueOrder(db, row.tenant_id, row.id).catch((error) => console.error(`EDI: could not queue order ${row.number}: ${error.message}`)); // the order is sent whatever happens to the EDI copy
      await mailVendor(db, row.tenant_id, row.vendor_id, { kind: "order-sent", subject: `Purchase order ${row.number} (revision ${Number(row.revision)})`, lines: [`Purchase order ${row.number} has been sent to you. Please acknowledge it with the dates you can deliver.`], objectType: ORDER_OBJECT, objectId: row.number, key: `order:${row.number}:${Number(row.revision)}` });
    }
  },
};
registerSpec(spec);

// ── Creating and changing ─────────────────────────────────────────────────────

async function vendorOf(db, tenant, ref) {
  const key = String(ref ?? "").trim();
  if (!key) throw bad("vendor is required");
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
    : await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!row) throw bad(`Vendor ${key} does not exist`);
  return row;
}

// A disqualified or suspended vendor is not ordered from: no new order, and an order already drafted is neither submitted nor sent.
// A candidate can be (a first order often goes to one): the order then carries a warning.
const BARRED_VENDOR = new Set(["DISQUALIFIED", "SUSPENDED"]);
function assertOrderable(vendor) {
  if (vendor && BARRED_VENDOR.has(String(vendor.status).toUpperCase())) {
    throw conflict(`Vendor ${vendor.code} is ${String(vendor.status).toLowerCase()} and cannot be ordered from${vendor.status_reason ? `: ${vendor.status_reason}` : ""}`, { vendor: vendor.code, status: vendor.status });
  }
}

async function header(db, tenant, body, vendor, settings, current = null) {
  const pick = (key, fallback) => (body[key] === undefined ? fallback : body[key]);
  const currency = String(pick("currency", current?.currency) || vendor.currency || settings.default_currency).trim().toUpperCase();
  if (!CURRENCY.test(currency)) throw bad("currency must be a three-letter code such as INR");
  let terms = pick("payment_terms_id", current?.payment_terms_id ?? vendor.payment_terms_id ?? null);
  if (terms != null && terms !== "" && !(await queryOneAsync(db, "SELECT id FROM proc_payment_terms WHERE id = ? AND tenant_id = ?", [Number(terms), tenant]))) throw bad(`Payment terms ${terms} do not exist`);
  terms = terms === "" || terms == null ? null : Number(terms);
  let shipOrg = pick("ship_to_organization_id", current?.ship_to_organization_id ?? null);
  if (shipOrg != null && shipOrg !== "" && !(await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ?", [Number(shipOrg)]))) throw bad(`Ship-to site ${shipOrg} does not exist`);
  shipOrg = shipOrg === "" || shipOrg == null ? null : Number(shipOrg);
  return {
    currency, terms, shipOrg, incoterms: v.text(pick("incoterms", current?.incoterms ?? vendor.incoterms), { max: 20, label: "incoterms", fail: bad }),
    shipTo: v.text(pick("ship_to", current?.ship_to), { max: 500, label: "ship_to", fail: bad }), notes: v.text(pick("notes", current?.notes), { max: 4000, label: "notes", fail: bad }),
  };
}

export async function createOrder(db, tenantId, body = {}, actor = null, ip = null, origin = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const vendor = await vendorOf(db, tenant, body.vendor);
  assertOrderable(vendor);
  const settings = await getSettings(db, tenant);
  const h = await header(db, tenant, body, vendor, settings);
  const lines = await cleanLines(db, tenant, body.lines, h.currency);
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: PR.orders, ownerOrg: owner });
  const wf = await publishedWorkflowAsync(db, tenant, KIND);
  const priced = priceOut(lines);
  const id = await transactionAsync(db, async () => {
    const number = await nextNumber(db, tenant, "purchase_order", "PO");
    const ts = nowIso();
    const made = await runAsync(
      db,
      `INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, workflow_id, currency, incoterms, payment_terms_id, ship_to, ship_to_organization_id, source_kind, source_ref, agreement_id, subtotal_minor, tax_minor, total_minor, notes, requester_id, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'PLATFORM', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, owner, number, vendor.id, startStatus(wf), wf.id, h.currency, h.incoterms, h.terms, h.shipTo, h.shipOrg, origin.kind || "MANUAL", origin.ref || "", origin.agreementId ?? null, priced.subtotal, priced.tax, priced.subtotal + priced.tax, h.notes, actor.id, actor.id, actor.id, ts, ts]
    );
    const newId = Number(made.lastInsertId);
    await writeLines(db, tenant, newId, priced.lines);
    await refresh(db, tenant, newId, settings);
    await recordHistory(db, { tenantId: tenant, entityId: newId, entityRef: number, action: "CREATED", status: startStatus(wf), actor, ip, details: { source_kind: origin.kind || "MANUAL", source_ref: origin.ref || "", lines: lines.length } });
    return { id: newId, number };
  });
  const row = await findRow(db, tenant, id.id);
  await orderEvent(db, row, row, "ProcOrderChanged", { action: "create", source_kind: origin.kind || "MANUAL", source_ref: origin.ref || "" }, actor);
  return getOrder(db, tenant, id.id, actor);
}

export async function updateOrder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update" });
  if (row.mode === "ERP") throw conflict("This purchase order is issued by the ERP; change it there", { erp_reference: row.erp_reference });
  const wf = await workflowForRowAsync(db, tenant, KIND, row);
  if (!["start", "working"].includes(statusKind(wf, row.status)) || row.sent_at) throw conflict(`Purchase order ${row.number} is ${row.status.toLowerCase().replace(/_/g, " ")} and cannot be edited; use an amendment`, { status: row.status });
  if (body.expected_version != null && Number(body.expected_version) !== Number(row.version)) throw conflict("Someone else has changed this order; open it again", { expected_version: Number(body.expected_version), actual_version: Number(row.version) });
  const settings = await getSettings(db, tenant);
  const vendor = await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ?", [row.vendor_id]);
  const h = await header(db, tenant, body, vendor, settings, row);
  const lines = body.lines === undefined ? null : await cleanLines(db, tenant, body.lines, h.currency);
  const priced = lines ? priceOut(lines) : null;
  await transactionAsync(db, async () => {
    await runAsync(db, "UPDATE proc_orders SET currency = ?, incoterms = ?, payment_terms_id = ?, ship_to = ?, ship_to_organization_id = ?, notes = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?", [h.currency, h.incoterms, h.terms, h.shipTo, h.shipOrg, h.notes, actor?.id ?? null, nowIso(), row.id]);
    if (priced) {
      await writeLines(db, tenant, row.id, priced.lines);
      await runAsync(db, "UPDATE proc_orders SET subtotal_minor = ?, tax_minor = ?, total_minor = ? WHERE id = ?", [priced.subtotal, priced.tax, priced.subtotal + priced.tax, row.id]);
    }
    await refresh(db, tenant, row.id, settings);
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "UPDATED", status: row.status, actor, ip, details: lines ? { lines: lines.length } : {} });
  });
  return getOrder(db, tenant, row.id, actor);
}

// ── Sources ───────────────────────────────────────────────────────────────────

/** An order from an approved requisition: its item and service lines, priced from an executed contract of the vendor when there is one. */
export async function createFromRequisition(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const req = await requisitionRow(db, tenant, body.requisition, { action: "execute" });
  const wf = await workflowForRowAsync(db, tenant, "requisition", req);
  if (statusKind(wf, req.status) !== "approved") throw conflict(`Requisition ${req.number} is not approved yet`, { requisition: req.number, status: req.status });
  const lines = await queryAllAsync(db, "SELECT l.*, i.item_number FROM proc_requisition_lines l LEFT JOIN pdm_items i ON i.id = l.item_id WHERE l.requisition_id = ? ORDER BY l.line_no", [req.id]);
  if (!lines.length) throw bad(`Requisition ${req.number} has no lines`);
  let vendorRef = body.vendor;
  if (!vendorRef) {
    const suggested = [...new Set(lines.map((l) => l.suggested_vendor_id).filter(Boolean).map(Number))];
    if (suggested.length !== 1) throw bad("Say which vendor to order from (vendor): the requisition does not name exactly one");
    vendorRef = suggested[0];
  }
  const vendor = await vendorOf(db, tenant, vendorRef);
  const settings = await getSettings(db, tenant);
  const currency = String(body.currency || vendor.currency || settings.default_currency).toUpperCase();
  const out = [];
  for (const l of lines) {
    const line = { kind: l.kind, item_id: l.item_id, description: l.description, quantity: Number(l.quantity), uom: l.uom, requisition_line_id: Number(l.id), operation_ref: l.operation_ref, due_date: req.need_by || undefined };
    if (l.item_id) {
      const hit = await queryOneAsync(db, "SELECT al.id FROM proc_agreement_lines al JOIN mes_purchase_agreements a ON a.id = al.agreement_id WHERE a.tenant_id = ? AND a.vendor_id = ? AND a.status = 'EXECUTED' AND a.currency = ? AND al.item_id = ? AND (a.valid_to IS NULL OR a.valid_to >= ?) AND (a.valid_from IS NULL OR a.valid_from <= ?) ORDER BY a.id DESC LIMIT 1", [tenant, vendor.id, currency, l.item_id, today(), today()]);
      if (hit) line.agreement_line_id = Number(hit.id);
    }
    if (!line.agreement_line_id && l.currency === currency) line.unit_price_minor = Number(l.price_minor);
    out.push(line);
  }
  const order = await createOrder(db, tenant, { ...body, vendor: vendor.code, currency, lines: out, organization_id: body.organization_id ?? req.organization_id }, actor, ip, { kind: "REQUISITION", ref: req.number });
  await markOrdered(db, tenant, req.id, order.number, actor, ip);
  return order;
}

/** An order from an award's agreement (all its lines at the awarded prices) or a release against a contract (the lines and quantities given). */
export async function createFromAgreement(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const agreement = await agreementRow(db, tenant, body.agreement);
  if (agreement.status === "CANCELLED") throw conflict(`Agreement ${agreement.number} is cancelled`, { status: agreement.status });
  const vendor = await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ?", [agreement.vendor_id]);
  const agLines = await queryAllAsync(db, "SELECT l.*, i.item_number FROM proc_agreement_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.agreement_id = ? ORDER BY l.id", [agreement.id]);
  let lines;
  let kind;
  if (agreement.kind === "CONTRACT") {
    if (!Array.isArray(body.lines) || !body.lines.length) throw bad("A release names its lines: [{ item, quantity, due_date }]");
    kind = "RELEASE";
    lines = body.lines.map((x) => {
      const al = agLines.find((l) => String(l.item_number).toLowerCase() === String(x.item ?? "").trim().toLowerCase());
      if (!al) throw bad(`${x.item} is not on contract ${agreement.number}`);
      return { kind: "ITEM", item_id: al.item_id, quantity: Number(x.quantity), uom: al.uom, agreement_line_id: Number(al.id), unit_price_minor: x.unit_price_minor, price_reason: x.price_reason, due_date: x.due_date, schedules: x.schedules, price_source: "CONTRACT" };
    });
  } else {
    kind = "AWARD";
    lines = agLines.map((l) => ({ kind: "ITEM", item_id: l.item_id, quantity: Number(l.quantity ?? 0), uom: l.uom, agreement_line_id: Number(l.id), unit_price_minor: Math.round(Number(l.unit_price) * 100), price_source: "AWARD", due_date: body.due_date }));
    if (lines.some((l) => !(l.quantity > 0))) throw bad(`Agreement ${agreement.number} has a line with no quantity`);
  }
  return createOrder(db, tenant, { ...body, vendor: vendor.code, currency: body.currency || agreement.currency, lines, organization_id: body.organization_id ?? agreement.organization_id }, actor, ip, { kind, ref: agreement.number, agreementId: Number(agreement.id) });
}

/**
 * An order for the vendor to do an operation of a work order: one line for the part, the quantity the operation has available (or the quantity given), at the
 * price given, linked to the operation. Sending the material and receiving the parts back are in outside-processing.js.
 */
export async function createFromOperation(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const link = await resolveOutside(db, tenant, { work_order: body.work_order, operation: body.operation });
  const wo = link.work_order;
  const op = link.operation;
  const itemId = body.item ? (await queryOneAsync(db, "SELECT id FROM pdm_items WHERE lower(item_number) = lower(?) AND tenant_id = ?", [String(body.item).trim(), tenant]))?.id : wo.item_id;
  if (!itemId) throw bad("Say which part is processed (item): the work order does not name one");
  const available = (await balanceOf(db, wo, op)).available;
  const quantity = body.quantity != null ? Number(body.quantity) : available;
  if (!(quantity > 0)) throw bad("There is nothing to send for this operation (quantity is zero)");
  return createOrder(db, tenant, {
    ...body, organization_id: body.organization_id ?? wo.organization_id,
    lines: [{ kind: "ITEM", item_id: Number(itemId), description: `${op.name || op.code} for ${wo.number}`, quantity, uom: body.uom || wo.uom || "EA", ...(body.unit_price_minor == null && body.unit_price != null ? { unit_price: body.unit_price } : { unit_price_minor: body.unit_price_minor ?? 0 }), tax_code: body.tax_code, due_date: body.due_date, outside: { work_order: wo.number, operation: op.code } }],
  }, actor, ip, { kind: "MANUAL", ref: wo.number });
}

// ── Stages ────────────────────────────────────────────────────────────────────

/** Approve, reject or return an order at its current stage. The last approval takes the workflow's "approve" step. */
export async function decideStage(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const verb = String(body.decision || "").toLowerCase();
  if (!STAGE_DECISIONS[verb]) throw bad("decision must be approve, reject or return", { allowed: Object.keys(STAGE_DECISIONS) });
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (verb !== "approve" && !isMeaningfulReason(reason)) throw bad(`A reason is needed to ${verb} a purchase order`);
  // a deputy decides with the rights of whoever named them: the record is loaded for them, and the stage below takes only the roles they stand in for
  const row = await requireRow(db, tenant, ref, { action: "execute", resource: PR.orderApproval }).catch(async (error) => {
    if (!(await delegatorsOf(db, tenant, actor.id)).length) throw error;
    return requireRow(db, tenant, ref, { action: "execute", resource: PR.orderApproval, deputy: true });
  });
  const wf = await workflowForRowAsync(db, tenant, KIND, row);
  if (statusKind(wf, row.status) !== "decision") throw conflict(`Purchase order ${row.number} is not waiting for approval`, { status: row.status });
  const stage = await currentStage(db, row, 0, row.submit_round);
  if (!stage) throw conflict(`Purchase order ${row.number} has no approval stage waiting`);
  if (isRequester(row, actor)) {
    await spec.recordDenied(db, { entityId: row.id, entityRef: row.number, decision: verb, reason: "self_decision", actor, ip });
    throw spec.selfDecision();
  }
  const roles = await roleHolders(db, tenant, actor);
  if (!roles.has(stage.role)) throw conflict(`This stage (${stage.label}) can only be decided by someone holding the role ${stage.role}`, { role: stage.role });
  if (await decidedEarlier(db, row, 0, row.submit_round, actor)) throw conflict("You have already decided an earlier stage of this order. A different person must decide this one");
  const behalf = roles.get(stage.role);
  const step = stepByVerb(wf, verb, row.status);
  await transactionAsync(db, async () => {
    const done = await runAsync(db, "UPDATE proc_order_stages SET state = ?, decided_by = ?, on_behalf_of = ?, decided_at = ?, reason = ? WHERE id = ? AND state = 'pending'", [STAGE_DECISIONS[verb], actor.id, behalf, nowIso(), reason, stage.id]);
    if (!done.changes) throw conflict("Someone else has just decided this stage; open the order again");
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: `STAGE_${STAGE_DECISIONS[verb].toUpperCase()}`, status: row.status, actor, ip, details: { stage: stage.stage_no, label: stage.label, role: stage.role, round: row.submit_round, reason, ...(behalf ? { on_behalf_of: behalf } : {}) } });
    if (verb === "approve" && (await currentStage(db, row, 0, row.submit_round))) return;
    if (verb !== "approve") await closeStages(db, row.id, 0, row.submit_round, STAGE_DECISIONS[verb], stage.id);
    if (!step) throw conflict(`This order's workflow has no "${verb}" step from ${row.status}; ask the workflow's owner to add one`);
    // a deputy has no access of their own to the record: the stage was checked against the roles they stand in for, so the step runs as the system
    const move = () => runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason, actor, ip, extra: { viaStage: true } });
    await (behalf ? asSystem(move) : move());
  });
  return behalf ? asSystem(() => getOrder(db, tenant, row.id, actor)) : getOrder(db, tenant, row.id, actor);
}

const asSystem = (fn) => new Promise((resolve, reject) => runWithRequestContext(() => { fn().then(resolve, reject); }));

export async function approvalInbox(db, tenantId, actor) {
  const tenant = Number(tenantId);
  const roles = await roleHolders(db, tenant, actor);
  if (!roles.size) return { items: [] };
  const clauses = [
    "o.tenant_id = ?", "s.state = 'pending'", "s.submit_round = CASE WHEN s.revision_no = 0 THEN o.submit_round ELSE 1 END",
    "s.stage_no = (SELECT MIN(s2.stage_no) FROM proc_order_stages s2 WHERE s2.order_id = o.id AND s2.revision_no = s.revision_no AND s2.submit_round = s.submit_round AND s2.state = 'pending')",
    `s.role_code IN (${[...roles.keys()].map(() => "?").join(",")})`,
  ];
  const params = [tenant, ...roles.keys()];
  // standing in for someone: their stages show whatever the deputy's own access (the roles they hold for the time are the approver's)
  const deputy = [...roles.values()].some((from) => from != null);
  const access = deputy ? null : await listFilter(db, { tenantId: tenant, resource: PR.orderApproval, objectType: ORDER_OBJECT, action: "execute", orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(db, `SELECT o.*, vd.code AS vendor_code, vd.name AS vendor_name, s.stage_no, s.label AS stage_label, s.role_code, s.revision_no FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN proc_order_stages s ON s.order_id = o.id WHERE ${clauses.join(" AND ")} ORDER BY o.submitted_at, o.id LIMIT 500`, params);
  const out = [];
  for (const r of rows) {
    const creator = Number(r.revision_no) > 0 ? Number((await queryOneAsync(db, "SELECT created_by FROM proc_order_revisions WHERE order_id = ? AND revision_no = ?", [r.id, r.revision_no]))?.created_by) : null;
    if ((creator ? creator === Number(actor.id) : isRequester(r, actor)) || (await decidedEarlier(db, r, Number(r.revision_no), Number(r.revision_no) === 0 ? Number(r.submit_round) : 1, actor))) continue;
    out.push({ ...publicOrder(r), revision_no: Number(r.revision_no), stage: { stage_no: Number(r.stage_no), label: r.stage_label, role: r.role_code }, on_behalf_of: roles.get(r.role_code) });
  }
  return { items: await annotateAsync(db, tenant, KIND, out) };
}

/** Any step of the customer's order workflow, by step code. Approve, reject and return belong to the approval stages. */
export async function takeStep(db, tenantId, ref, code, { reason = "" } = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const result = await transactionAsync(db, () => runStepAsync(db, spec, { tenantId: tenant, ref, code, reason, actor, ip }));
  return getOrder(db, tenant, result.row.id, actor);
}

// ── Acknowledgement, reminders ────────────────────────────────────────────────

/** The vendor's acknowledgement with the dates it confirms: [{ line_no, due_date?, confirmed_date }]. A date without a due_date confirms the line's next open delivery. */
export async function acknowledge(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update" });
  if (!row.sent_at && row.mode !== "ERP") throw conflict(`Purchase order ${row.number} has not been sent to the vendor yet`, { status: row.status });
  const confirmations = Array.isArray(body.confirmations) ? body.confirmations : [];
  const lines = await loadLines(db, row.id);
  const applied = [];
  await transactionAsync(db, async () => {
    for (const c of confirmations) {
      const line = lines.find((l) => l.line_no === Number(c.line_no));
      if (!line) throw bad(`Line ${c.line_no} is not on this order`);
      const date = v.dateText(c.confirmed_date, { label: "confirmed_date", fail: bad });
      if (!date) throw bad(`Line ${c.line_no}: confirmed_date is required`);
      const target = c.due_date ? line.schedules.find((s) => s.due_date === c.due_date) : line.schedules.find((s) => s.received_quantity < s.quantity);
      if (!target && !line.schedules.length) {
        // The order asked for no delivery date (an order made from a requisition has none), so the date the vendor confirms becomes the delivery date.
        await runAsync(db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) VALUES (?, ?, ?, ?, ?, 0)", [tenant, line.id, date, line.quantity, date]);
        applied.push({ line_no: line.line_no, due_date: date, confirmed_date: date, late: false, created: true });
        continue;
      }
      if (!target) throw bad(`Line ${c.line_no}: there is no open delivery to confirm`);
      await runAsync(db, "UPDATE proc_order_schedules SET confirmed_date = ? WHERE id = ?", [date, target.id]);
      applied.push({ line_no: line.line_no, due_date: target.due_date, confirmed_date: date, late: date > target.due_date });
    }
    await runAsync(db, "INSERT INTO proc_order_events (tenant_id, order_id, kind, details_json, actor_user_id) VALUES (?, ?, 'ACKNOWLEDGED', ?, ?)", [tenant, row.id, JSON.stringify({ confirmations: applied, note: v.text(body.note, { max: 1000, label: "note", fail: bad }) }), actor?.id ?? null]);
    const wf = await workflowForRowAsync(db, tenant, KIND, row);
    const step = stepByVerb(wf, "acknowledge", row.status);
    if (step) await runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason: "", actor, ip, approval: { system: true, decided_by: actor?.id ?? null } });
    else await runAsync(db, "UPDATE proc_orders SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ?", [nowIso(), row.id]);
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "ACKNOWLEDGED", status: row.status, actor, ip, details: { confirmations: applied } });
  });
  // The dates the vendor confirmed are what planning and the work orders wait for: say so (po.date_changed), whatever workflow step also ran.
  if (applied.length) await orderEvent(db, row, row, "ProcOrderChanged", { action: "dates_confirmed", event: "po.date_changed", confirmations: applied }, actor);
  return getOrder(db, tenant, row.id, actor);
}

/** A reminder to the vendor: recorded, and published for the notification service, ERP or EDI adapter to deliver. */
export async function remind(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update" });
  if (!row.sent_at && row.mode !== "ERP") throw conflict(`Purchase order ${row.number} has not been sent to the vendor yet`);
  const note = v.text(body.note, { max: 1000, label: "note", fail: bad });
  await runAsync(db, "INSERT INTO proc_order_events (tenant_id, order_id, kind, details_json, actor_user_id) VALUES (?, ?, 'REMINDER', ?, ?)", [tenant, row.id, JSON.stringify({ note }), actor?.id ?? null]);
  await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "REMINDER", status: row.status, actor, ip, details: { note } });
  await orderEvent(db, row, row, "ProcOrderChanged", { action: "remind", note }, actor);
  await mailVendor(db, tenant, row.vendor_id, { kind: "order-reminder", subject: `Reminder: purchase order ${row.number}`, lines: [`This is a reminder about purchase order ${row.number}.${note ? ` ${note}` : ""}`], objectType: ORDER_OBJECT, objectId: row.number });
  return getOrder(db, tenant, row.id, actor);
}

// ── Receiving ─────────────────────────────────────────────────────────────────

/** Goods arrive against a line. Lot, stock and the receipt are written as for an agreement; the order moves to part received or received. Over-delivery only warns. */
export async function receive(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update", resource: PR.receipts });
  const wf = await workflowForRowAsync(db, tenant, KIND, row);
  const kind = statusKind(wf, row.status);
  if (!row.sent_at && row.mode !== "ERP") throw conflict(`Purchase order ${row.number} has not been sent to the vendor yet; goods are received against a sent order`, { status: row.status });
  if (["closed-negative", "done"].includes(kind)) throw conflict(`Purchase order ${row.number} is ${row.status.toLowerCase().replace(/_/g, " ")}`, { status: row.status });
  const lines = await loadLines(db, row.id);
  const line = lines.find((l) => l.line_no === Number(body.line));
  if (!line) throw bad(`Line ${body.line} is not on this order`);
  if (!line.item_number) throw bad(`Line ${line.line_no} is a service; it is confirmed, not received into stock`);
  const quantity = Number(body.quantity);
  if (!(quantity > 0)) throw bad("quantity must be a number above 0");
  const location = body.location ? await requireLocation(db, tenant, body.location, "update") : null;
  if (location && location.status !== "ACTIVE") throw bad(`Location ${location.code} is inactive`);
  const warnings = [];
  let checks = { inspectionId: null, outsideTolerance: false };
  let lotNumber = "";
  if (isRequester(row, actor)) warnings.push("Received by the person who raised this order");
  const approver = await queryOneAsync(db, "SELECT id FROM proc_order_stages WHERE order_id = ? AND state = 'approved' AND (decided_by = ? OR on_behalf_of = ?) LIMIT 1", [row.id, actor?.id ?? 0, actor?.id ?? 0]);
  if (approver) warnings.push("Received by a person who approved this order");
  await transactionAsync(db, async () => {
    const lot = await receiveLot(db, tenant, { item: line.item_number, lot_number: body.lot_number, quantity, uom: line.uom, expires_on: body.expires_on, supplier_ref: `${row.vendor_code} ${row.number}`, notes: body.note, organization_id: row.organization_id }, actor, ip, { itemFromRecord: true }); // the part comes from the order line being received
    if (location) await receiveStock(db, tenant, { item: line.item_number, lot_number: lot.lot_number, quantity, location: location.code, reason: `Received on ${row.number}` }, actor, ip, { itemFromRecord: true });
    const receiptMade = await runAsync(db, "INSERT INTO mes_purchase_receipts (tenant_id, agreement_id, order_id, order_line_id, item_id, lot_id, quantity, uom, note, received_by, received_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, line.id, line.item_id, lot.id, quantity, line.uom, v.text(body.note, { max: 500, label: "note", fail: bad }), actor?.id ?? null, nowIso()]);
    lotNumber = lot.lot_number;
    checks = await afterReceipt(db, tenant, { order: row, line, receiptId: Number(receiptMade.lastInsertId), lot, quantity, body, actor });
    warnings.push(...checks.warnings);
    await runAsync(db, "UPDATE proc_order_lines SET received_quantity = received_quantity + ? WHERE id = ?", [quantity, line.id]);
    let left = quantity;
    for (const s of line.schedules) {
      if (left <= 0) break;
      const take = Math.min(left, Math.max(0, s.quantity - s.received_quantity));
      if (take > 0) {
        await runAsync(db, "UPDATE proc_order_schedules SET received_quantity = received_quantity + ? WHERE id = ?", [take, s.id]);
        left -= take;
      }
    }
    if (left > 0 && line.schedules.length) await runAsync(db, "UPDATE proc_order_schedules SET received_quantity = received_quantity + ? WHERE id = ?", [left, line.schedules[line.schedules.length - 1].id]);
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "RECEIVED", status: row.status, actor, ip, details: { line: line.line_no, item: line.item_number, lot: lot.lot_number, quantity, warnings } });
    await syncReceiving(db, tenant, row, wf, actor, ip, { line: line.line_no, quantity });
  });
  // No inspection applies: the lot is usable stock now. (A lot under inspection is announced when it is accepted.)
  if (!checks.inspectionId) await announceStockReceived(db, tenant, { orderId: row.id, organizationId: row.organization_id, order: row.number, vendor: row.vendor_code, item: line.item_number, lot: lotNumber, quantity, location: location?.code ?? null, how: "received" }, actor);
  return { ...(await getOrder(db, tenant, row.id, actor)), receipt_warnings: warnings, inspection_id: checks.inspectionId, outside_tolerance: checks.outsideTolerance };
}

/** Moves the order to part received or received from what its lines have taken in. Parts an outside vendor spoiled count as accounted for. */
export async function syncReceiving(db, tenant, row, wf, actor, ip, said = {}) {
  const fresh = await loadLines(db, row.id);
  const all = fresh.every((l) => !l.item_number || l.received_quantity + (l.outside?.returned_rejected || 0) >= l.quantity - 1e-9);
  const any = fresh.some((l) => l.received_quantity > 0 || (l.outside?.returned_rejected || 0) > 0);
  const verb = all ? "receive_all" : any ? "receive_partial" : null;
  const current = await queryOneAsync(db, "SELECT status FROM proc_orders WHERE id = ?", [row.id]);
  const step = verb ? stepByVerb(wf, verb, current.status) : null;
  if (step) await runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason: "", actor, ip, approval: { system: true, decided_by: actor?.id ?? null } });
  else if (said.line) await orderEvent(db, row, row, "ProcOrderReceived", { action: "receive", line: said.line, quantity: said.quantity }, actor);
}

export async function receiptsOf(db, tenantId, ref) {
  const row = await requireRow(db, tenantId, ref, { resource: PR.receipts });
  const rows = await queryAllAsync(db, "SELECT r.id, r.quantity, r.uom, r.note, r.received_at, l.line_no, i.item_number, lt.lot_number, u.display_name AS by FROM mes_purchase_receipts r JOIN proc_order_lines l ON l.id = r.order_line_id JOIN pdm_items i ON i.id = r.item_id LEFT JOIN mes_lots lt ON lt.id = r.lot_id LEFT JOIN users u ON u.id = r.received_by WHERE r.order_id = ? ORDER BY r.id", [row.id]);
  return { items: rows.map((r) => ({ id: Number(r.id), line_no: Number(r.line_no), item_number: r.item_number, lot_number: r.lot_number ?? null, quantity: Number(r.quantity), uom: r.uom, note: r.note || null, received_by: r.by ?? null, received_at: r.received_at })) };
}

// ── Amendments ────────────────────────────────────────────────────────────────

const snapshot = (lines) => Object.fromEntries(lines.map((l) => [l.line_no, { quantity: l.quantity, unit_price_minor: l.unit_price_minor, schedules: l.schedules.map((s) => ({ due_date: s.due_date, quantity: s.quantity })) }]));

async function applyRevision(db, tenant, row, revisionNo, changes, actor, ip) {
  const lines = await loadLines(db, row.id);
  for (const c of changes.lines || []) {
    const line = lines.find((l) => l.line_no === Number(c.line_no));
    const quantity = c.quantity != null ? round4(Number(c.quantity)) : line.quantity;
    const price = c.unit_price_minor != null ? Number(c.unit_price_minor) : line.unit_price_minor;
    const total = Math.round(quantity * price);
    const code = line.tax_code_id ? await queryOneAsync(db, "SELECT * FROM proc_tax_codes WHERE id = ?", [line.tax_code_id]) : null;
    await runAsync(db, "UPDATE proc_order_lines SET quantity = ?, unit_price_minor = ?, line_total_minor = ?, tax_minor = ? WHERE id = ?", [quantity, price, total, code ? taxOf(total, code).total : 0, line.id]);
    if (Array.isArray(c.schedules)) {
      const keep = new Map(line.schedules.map((s) => [s.due_date, s]));
      await runAsync(db, "DELETE FROM proc_order_schedules WHERE order_line_id = ?", [line.id]);
      for (const s of c.schedules) {
        const prior = keep.get(s.due_date);
        await runAsync(db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) VALUES (?, ?, ?, ?, ?, ?)", [tenant, line.id, s.due_date, round4(Number(s.quantity)), prior?.confirmed_date ?? null, prior?.received_quantity ?? 0]);
      }
    }
  }
  const sums = await queryOneAsync(db, "SELECT COALESCE(SUM(line_total_minor), 0) AS s, COALESCE(SUM(tax_minor), 0) AS t FROM proc_order_lines WHERE order_id = ?", [row.id]);
  await runAsync(db, "UPDATE proc_orders SET subtotal_minor = ?, tax_minor = ?, total_minor = ?, revision = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?", [Number(sums.s), Number(sums.t), Number(sums.s) + Number(sums.t), revisionNo, nowIso(), actor?.id ?? null, row.id]);
  await runAsync(db, "UPDATE proc_order_revisions SET state = 'APPLIED', decided_at = ?, total_after_minor = ? WHERE order_id = ? AND revision_no = ?", [nowIso(), Number(sums.s) + Number(sums.t), row.id, revisionNo]);
  await refresh(db, tenant, row.id);
  await runAsync(db, "INSERT INTO proc_order_events (tenant_id, order_id, kind, details_json, actor_user_id) VALUES (?, ?, 'REVISED', ?, ?)", [tenant, row.id, JSON.stringify({ revision: revisionNo }), actor?.id ?? null]);
  const fresh = await findRow(db, tenant, row.id);
  await orderEvent(db, fresh, fresh, "ProcOrderChanged", { action: "revise", revision: revisionNo, ...(await dispatchPayload(db, fresh)), action_detail: "revise" }, actor);
}

/**
 * Change quantity, price or delivery dates of an order that is approved or later, as a numbered revision with a reason. A change of the total over the
 * customer's threshold waits for approval through the matrix (the person who asked cannot approve it); a smaller one is applied at once. Both are kept.
 */
export async function amend(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await requireRow(db, tenant, ref, { action: "update" });
  if (row.mode === "ERP") throw conflict("This purchase order is issued by the ERP; amend it there", { erp_reference: row.erp_reference });
  const wf = await workflowForRowAsync(db, tenant, KIND, row);
  const kind = statusKind(wf, row.status);
  if (["start", "decision"].includes(kind) || ["closed-negative", "done"].includes(kind) || !row.approved_at) throw conflict(`Purchase order ${row.number} is ${row.status.toLowerCase().replace(/_/g, " ")}; an amendment is for an order that is approved and still open`, { status: row.status });
  // A new price may be given in major units (`unit_price`); the order's own currency makes it minor units.
  for (const c of Array.isArray(body.lines) ? body.lines : []) if (c && c.unit_price_minor == null && c.unit_price != null && c.unit_price !== "") c.unit_price_minor = Number.isFinite(Number(c.unit_price)) ? toMinor(c.unit_price, row.currency) : NaN;
  const reason = v.text(body.reason, { max: 1000, label: "reason", required: true, fail: bad });
  if (await queryOneAsync(db, "SELECT id FROM proc_order_revisions WHERE order_id = ? AND state = 'PENDING'", [row.id])) throw conflict("An earlier amendment of this order is still waiting for approval");
  const lines = await loadLines(db, row.id);
  const changed = [];
  const after = lines.map((l) => ({ ...l }));
  for (const c of Array.isArray(body.lines) ? body.lines : []) {
    const i = after.findIndex((l) => l.line_no === Number(c.line_no));
    if (i < 0) throw bad(`Line ${c.line_no} is not on this order`);
    const next = { line_no: after[i].line_no };
    if (c.quantity != null) {
      const q = Number(c.quantity);
      if (!(q > 0)) throw bad(`Line ${c.line_no}: quantity must be above zero`);
      next.quantity = round4(q);
      after[i].quantity = next.quantity;
    }
    if (c.unit_price_minor != null) {
      const p = Number(c.unit_price_minor);
      if (!Number.isInteger(p) || p < 0) throw bad(`Line ${c.line_no}: unit_price_minor must be a whole number of minor units`);
      next.unit_price_minor = p;
      after[i].unit_price_minor = p;
    }
    if (Array.isArray(c.schedules)) {
      next.schedules = c.schedules.map((s, n) => ({ due_date: v.dateText(s.due_date, { label: `Line ${c.line_no} schedule ${n + 1}`, fail: bad }), quantity: round4(Number(s.quantity)) }));
      if (next.schedules.some((s) => !s.due_date || !(s.quantity > 0))) throw bad(`Line ${c.line_no}: each delivery needs a date and a quantity above zero`);
      after[i].schedules = next.schedules;
    }
    if (Object.keys(next).length > 1) changed.push(next);
  }
  if (!changed.length) throw bad("Say what changes: lines [{ line_no, quantity, unit_price_minor, schedules }]");
  const before = after.reduce((s, l, i) => s + Math.round(lines[i].quantity * lines[i].unit_price_minor), 0);
  const subtotalAfter = after.reduce((s, l) => s + Math.round(l.quantity * l.unit_price_minor), 0);
  const afterTotal = subtotalAfter + Math.round(Number(row.tax_minor) * (before > 0 ? subtotalAfter / before : 1));
  const percent = before > 0 ? Math.round((Math.abs(subtotalAfter - before) / before) * 10000) / 100 : subtotalAfter > 0 ? 100 : 0;
  const settings = await getSettings(db, tenant);
  const needsApproval = percent > Number(settings.order_revision_threshold_percent);
  const warnings = [];
  for (const l of after) if (l.received_quantity > l.quantity + 1e-9) warnings.push(`Line ${l.line_no}: ${l.received_quantity} already received, more than the new quantity ${l.quantity}`);
  const revisionNo = Number(row.revision) + 1;
  const changes = { lines: changed };
  await transactionAsync(db, async () => {
    await runAsync(db, "INSERT INTO proc_order_revisions (tenant_id, order_id, revision_no, state, reason, change_percent, changes_json, before_json, total_before_minor, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, revisionNo, needsApproval ? "PENDING" : "APPLIED", reason, percent, JSON.stringify(changes), JSON.stringify(snapshot(lines)), Number(row.total_minor), actor.id]);
    if (needsApproval) {
      await makeStages(db, tenant, { ...row, id: row.id }, revisionNo, 1, afterTotal);
      await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "AMENDMENT_REQUESTED", status: row.status, actor, ip, details: { revision: revisionNo, reason, change_percent: percent, warnings } });
    } else {
      await applyRevision(db, tenant, row, revisionNo, changes, actor, ip);
      await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "AMENDED", status: row.status, actor, ip, details: { revision: revisionNo, reason, change_percent: percent, warnings } });
    }
  });
  return { ...(await getOrder(db, tenant, row.id, actor)), amendment: { revision_no: revisionNo, state: needsApproval ? "PENDING" : "APPLIED", change_percent: percent, warnings } };
}

/** Approve or reject an amendment that waited for approval. The last approval applies it. */
export async function decideRevision(db, tenantId, ref, revisionNo, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const verb = String(body.decision || "").toLowerCase();
  if (!["approve", "reject"].includes(verb)) throw bad("decision must be approve or reject");
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (verb === "reject" && !isMeaningfulReason(reason)) throw bad("A reason is needed to reject an amendment");
  const row = await requireRow(db, tenant, ref, { action: "execute", resource: PR.orderApproval });
  const rev = await queryOneAsync(db, "SELECT * FROM proc_order_revisions WHERE order_id = ? AND revision_no = ?", [row.id, Number(revisionNo)]);
  if (!rev) throw procurementNotFound("Revision", revisionNo);
  if (rev.state !== "PENDING") throw conflict(`Revision ${rev.revision_no} is already ${rev.state.toLowerCase()}`);
  const stage = await currentStage(db, row, Number(rev.revision_no), 1);
  if (!stage) throw conflict("This amendment has no approval stage waiting");
  if (Number(rev.created_by) === Number(actor.id)) throw conflict("You cannot decide an amendment that you asked for. Another approver must decide it");
  const roles = await roleHolders(db, tenant, actor);
  if (!roles.has(stage.role)) throw conflict(`This stage (${stage.label}) can only be decided by someone holding the role ${stage.role}`, { role: stage.role });
  if (await decidedEarlier(db, row, Number(rev.revision_no), 1, actor)) throw conflict("You have already decided an earlier stage of this amendment. A different person must decide this one");
  const behalf = roles.get(stage.role);
  await transactionAsync(db, async () => {
    const done = await runAsync(db, "UPDATE proc_order_stages SET state = ?, decided_by = ?, on_behalf_of = ?, decided_at = ?, reason = ? WHERE id = ? AND state = 'pending'", [verb === "approve" ? "approved" : "rejected", actor.id, behalf, nowIso(), reason, stage.id]);
    if (!done.changes) throw conflict("Someone else has just decided this stage; open the order again");
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: `AMENDMENT_STAGE_${verb === "approve" ? "APPROVED" : "REJECTED"}`, status: row.status, actor, ip, details: { revision: Number(rev.revision_no), stage: stage.stage_no, label: stage.label, reason } });
    if (verb === "reject") {
      await closeStages(db, row.id, Number(rev.revision_no), 1, "rejected", stage.id);
      await runAsync(db, "UPDATE proc_order_revisions SET state = 'REJECTED', decided_at = ? WHERE id = ?", [nowIso(), rev.id]);
      return;
    }
    if (await currentStage(db, row, Number(rev.revision_no), 1)) return;
    await applyRevision(db, tenant, row, Number(rev.revision_no), json(rev.changes_json, {}), actor, ip);
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "AMENDED", status: row.status, actor, ip, details: { revision: Number(rev.revision_no), reason: rev.reason } });
  });
  return getOrder(db, tenant, row.id, actor);
}

// ── The ERP's orders ──────────────────────────────────────────────────────────

/**
 * An order the ERP issued. Idempotent on `erp_reference`: the same reference again updates the order (lines by position, and the dates) instead of making a
 * second one. The platform then receives, inspects and invoices around it; the lines and prices stay the ERP's.
 */
export async function importOrder(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const reference = v.text(body.erp_reference, { max: 100, label: "erp_reference", required: true, fail: bad });
  const vendor = await vendorOf(db, tenant, body.vendor);
  const settings = await getSettings(db, tenant);
  const h = await header(db, tenant, body, vendor, settings);
  const lines = await cleanLines(db, tenant, (body.lines || []).map((l) => ({ ...l, price_source: "ERP" })), h.currency);
  const priced = priceOut(lines);
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  const existing = await queryOneAsync(db, "SELECT * FROM proc_orders WHERE tenant_id = ? AND erp_reference = ?", [tenant, reference]);
  if (!existing) await guardCreate(db, { tenantId: tenant, resource: PR.orders, ownerOrg: owner });
  const wf = existing ? await workflowForRowAsync(db, tenant, KIND, existing) : await publishedWorkflowAsync(db, tenant, KIND);
  const sendStep = wf.steps.find((t) => t.verb === "send" && wf.statuses.find((s) => s.code === t.from_status)?.kind === "approved");
  const status = sendStep ? sendStep.to_status : wf.statuses.find((s) => s.kind === "approved").code;
  const id = await transactionAsync(db, async () => {
    let orderId;
    let number;
    if (existing) {
      orderId = Number(existing.id);
      number = existing.number;
      const prior = await loadLines(db, orderId);
      const received = new Map(prior.map((l) => [l.line_no, l.received_quantity]));
      for (const [i, l] of priced.lines.entries()) if ((received.get(i + 1) || 0) > l.quantity + 1e-9) throw conflict(`Line ${i + 1}: ${received.get(i + 1)} already received, more than the ERP now says (${l.quantity})`);
      for (const p of prior) if (p.line_no > priced.lines.length && p.received_quantity > 0) throw conflict(`Line ${p.line_no} has goods received and cannot be removed by the ERP update`);
      await runAsync(db, "UPDATE proc_orders SET currency = ?, incoterms = ?, payment_terms_id = ?, ship_to = ?, ship_to_organization_id = ?, notes = ?, subtotal_minor = ?, tax_minor = ?, total_minor = ?, revision = revision + 1, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?", [h.currency, h.incoterms, h.terms, h.shipTo, h.shipOrg, h.notes, priced.subtotal, priced.tax, priced.subtotal + priced.tax, actor?.id ?? null, nowIso(), orderId]);
      await upsertLines(db, tenant, orderId, priced.lines, prior);
    } else {
      number = await nextNumber(db, tenant, "purchase_order", "PO");
      const ts = nowIso();
      const made = await runAsync(
        db,
        `INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, workflow_id, currency, incoterms, payment_terms_id, ship_to, ship_to_organization_id, source_kind, source_ref, subtotal_minor, tax_minor, total_minor, erp_reference, notes, requester_id, approved_at, sent_at, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ERP', ?, ?, ?, ?, ?, ?, ?, 'ERP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tenant, owner, number, vendor.id, status, wf.id, h.currency, h.incoterms, h.terms, h.shipTo, h.shipOrg, reference, priced.subtotal, priced.tax, priced.subtotal + priced.tax, reference, h.notes, actor?.id ?? null, nowIso(), nowIso(), actor?.id ?? null, actor?.id ?? null, ts, ts]
      );
      orderId = Number(made.lastInsertId);
      await writeLines(db, tenant, orderId, priced.lines);
    }
    await refresh(db, tenant, orderId, settings);
    await runAsync(db, "INSERT INTO proc_order_events (tenant_id, order_id, kind, details_json, actor_user_id) VALUES (?, ?, 'IMPORTED', ?, ?)", [tenant, orderId, JSON.stringify({ erp_reference: reference, updated: Boolean(existing) }), actor?.id ?? null]);
    await recordHistory(db, { tenantId: tenant, entityId: orderId, entityRef: number, action: existing ? "ERP_UPDATED" : "ERP_IMPORTED", status, actor, ip, details: { erp_reference: reference, lines: priced.lines.length } });
    return orderId;
  });
  const row = await findRow(db, tenant, id);
  await orderEvent(db, row, row, "ProcOrderImported", { erp_reference: reference, updated: Boolean(existing) }, actor);
  return getOrder(db, tenant, id, actor);
}

// ── The printed order ─────────────────────────────────────────────────────────

/** Everything the printed order and the dispatch e-mail need, with the tax split the way the codes say. */
export async function printable(db, tenantId, ref) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref);
  const lines = await loadLines(db, row.id);
  const vendor = await queryOneAsync(db, "SELECT code, name, legal_name, tax_id, pan, address, email, phone FROM mes_vendors WHERE id = ?", [row.vendor_id]);
  const terms = row.payment_terms_id ? await queryOneAsync(db, "SELECT code, name, net_days FROM proc_payment_terms WHERE id = ?", [row.payment_terms_id]) : null;
  const split = { cgst: 0, sgst: 0, igst: 0, other: 0 };
  for (const l of lines) {
    if (!l.tax_code_id) continue;
    const code = await queryOneAsync(db, "SELECT * FROM proc_tax_codes WHERE id = ?", [l.tax_code_id]);
    const t = taxOf(l.line_total_minor, code);
    split.cgst += t.cgst;
    split.sgst += t.sgst;
    split.igst += t.igst;
    if (code.split === "SINGLE") split.other += t.total;
  }
  const org = row.ship_to_organization_id ? await queryOneAsync(db, "SELECT code, name FROM organizations WHERE id = ?", [row.ship_to_organization_id]) : null;
  return {
    number: row.number, revision: Number(row.revision), status: row.status, date: String(row.approved_at || row.created_at).slice(0, 10), currency: row.currency, incoterms: row.incoterms || "", notes: row.notes || "",
    vendor: { ...vendor }, ship_to: row.ship_to || "", ship_to_site: org, payment_terms: terms,
    lines: lines.map((l) => ({ line_no: l.line_no, item: l.item_number, description: l.description || l.item_name || "", quantity: l.quantity, uom: l.uom, unit_price_minor: l.unit_price_minor, tax_code: l.tax_code, line_total_minor: l.line_total_minor, tax_minor: l.tax_minor, deliveries: l.schedules.map((s) => ({ due_date: s.confirmed_date || s.due_date, quantity: s.quantity })) })),
    subtotal_minor: Number(row.subtotal_minor), tax_minor: Number(row.tax_minor), total_minor: Number(row.total_minor), tax_split: split, erp_reference: row.erp_reference || "",
  };
}

export { REQUISITION_OBJECT };
