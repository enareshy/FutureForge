// The procurement path (D6), from the committed plan to stock on the shelf, with every check visible. Three views over what already exists, and no new rules:
//   planRequisitions  the requisitions the committed plan raised, by supplier and need date, each line with the customer orders that need it
//   approveSupplier   approve every requisition of one supplier that this person may approve (the approval rules and limits are the existing ones)
//   markShipped       a delivery is in transit (the supplier's shipping notice does the same through addAsn)
//   receivingView     one order at the dock: ordered, delivered, in transit and invoiced side by side, the three-way match, and each lot's inspection
//   decideLot         accept, reject or accept with deviation; a rejection raises the supplier non-conformance and the return through the existing services
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { PROCUREMENT_RESOURCES as PR } from "./constants.js";
import { toleranceFor } from "./receiving.js";
import { getSettings } from "./master.js";
import { decideInspection } from "./inspection.js";
import { createReturn } from "./returns.js";
import { requireRow as requireOrder, recordHistory } from "./orders.js";
import { approvalInbox, decideStage, takeStep } from "./requisitions.js";
import { shipLines } from "./shipping.js";

type Db = any;
const num = (x: unknown) => Number(x ?? 0);
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const parse = (v: unknown, fallback: any) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };

// ── The requisitions of the plan ──────────────────────────────────────────────

/** Requisitions raised from planned orders that no order has taken yet, by supplier and need date. */
export async function planRequisitions(db: Db, tenantId: number, actor: any = null) {
  const tenant = Number(tenantId);
  const rows = await queryAllAsync(
    db,
    `SELECT r.id AS requisition_id, r.number, r.status, r.need_by, r.source_ref, r.title, l.id AS line_id, l.line_no, l.quantity, l.uom, i.item_number, i.name AS item_name,
            vd.code AS vendor_code, vd.name AS vendor_name, po.pegging_json
       FROM proc_requisitions r JOIN proc_requisition_lines l ON l.requisition_id = r.id LEFT JOIN pdm_items i ON i.id = l.item_id LEFT JOIN mes_vendors vd ON vd.id = l.suggested_vendor_id
       LEFT JOIN ap_planned_orders po ON po.tenant_id = r.tenant_id AND po.number = r.source_ref
      WHERE r.tenant_id = ? AND r.source_kind = 'PLANNING' AND r.is_template = false AND r.consolidated_into = '' AND upper(r.status) NOT IN ('CANCELLED', 'REJECTED', 'CLOSED')
        AND NOT EXISTS (SELECT 1 FROM proc_order_lines ol WHERE ol.requisition_line_id = l.id)
      ORDER BY COALESCE(vd.code, '~'), COALESCE(r.need_by, '9999'), r.id, l.line_no`,
    [tenant]
  );
  const mine = new Set<number>(((await approvalInbox(db, tenant, actor)).items ?? []).map((x: any) => Number(x.id)));
  const suppliers = new Map<string, any>();
  for (const r of rows) {
    const code = r.vendor_code ?? "";
    const group = suppliers.get(code) ?? { vendor: code || null, name: r.vendor_name ?? "No supplier suggested", needs: new Map<string, any[]>(), requisitions: new Set<string>(), approvable: new Set<string>() };
    suppliers.set(code, group);
    const need = String(r.need_by ?? "").slice(0, 10) || "no date";
    const peg: { number: string; quantity: number }[] = parse(r.pegging_json, []);
    const why = peg.length ? peg.map((p) => `customer order ${p.number} needs ${round(num(p.quantity), 2)}`).join("; ") : "planned stock cover, no customer order behind it";
    if (!group.needs.has(need)) group.needs.set(need, []);
    group.needs.get(need)!.push({ requisition: r.number, requisition_id: Number(r.requisition_id), line_no: Number(r.line_no), item: r.item_number, item_name: r.item_name, quantity: num(r.quantity), uom: r.uom, status: r.status, why, customer_orders: [...new Set(peg.map((p) => p.number))], planned_order: r.source_ref, can_approve: mine.has(Number(r.requisition_id)) || ["DRAFT", "RETURNED"].includes(String(r.status).toUpperCase()) });
    group.requisitions.add(r.number);
    if (mine.has(Number(r.requisition_id)) || ["DRAFT", "RETURNED"].includes(String(r.status).toUpperCase())) group.approvable.add(r.number);
  }
  return {
    suppliers: [...suppliers.values()].map((g) => ({
      vendor: g.vendor, name: g.name, requisitions: g.requisitions.size, approvable: g.approvable.size,
      needs: [...g.needs.entries()].map(([need_by, lines]) => ({ need_by, lines })),
    })),
  };
}

/**
 * One tap for a supplier: what is still a draft is submitted, then everything this person may approve is approved. The approval rules, roles and limits are the
 * existing ones; what they may not do (not their role, a stage they decided earlier, a rule that matches nothing) is listed with its reason, never forced.
 */
export async function approveSupplier(db: Db, tenantId: number, body: { vendor?: string | null } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const view = await planRequisitions(db, tenant, actor);
  const group = view.suppliers.find((s: any) => (s.vendor ?? null) === (body.vendor ?? null));
  if (!group) throw new HttpError(404, "That supplier has no requisitions waiting");
  const numbers = new Map<string, string>();
  for (const need of group.needs) for (const l of need.lines) numbers.set(l.requisition, l.status);
  const approved: string[] = [];
  const skipped: { requisition: string; why: string }[] = [];
  const submitted: string[] = [];
  for (const [number, status] of numbers) {
    if (!["DRAFT", "RETURNED"].includes(String(status).toUpperCase())) continue;
    try { await takeStep(db, tenant, number, String(status).toUpperCase() === "DRAFT" ? "submit" : "resubmit", {}, actor, ip); submitted.push(number); }
    catch (error: any) { skipped.push({ requisition: number, why: `It could not be submitted: ${String(error?.message ?? error)}` }); numbers.delete(number); }
  }
  const inbox = new Set<string>(((await approvalInbox(db, tenant, actor)).items ?? []).map((x: any) => String(x.number)));
  for (const number of numbers.keys()) {
    if (!inbox.has(number)) { skipped.push({ requisition: number, why: "It is not waiting for your approval" }); continue; }
    try { await decideStage(db, tenant, number, { decision: "approve" }, actor, ip); approved.push(number); }
    catch (error: any) { skipped.push({ requisition: number, why: String(error?.message ?? error) }); }
  }
  return { vendor: group.vendor, submitted, approved, skipped };
}

// ── In transit ────────────────────────────────────────────────────────────────

/** The buyer marks deliveries of an order as shipped: `lines` is [{ line_no, quantity?, due_date? }] (the whole order when none), with carrier, tracking_ref and expected_at. */
export async function markShipped(db: Db, tenantId: number, ref: string, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const order = await requireOrder(db, tenant, ref, { action: "update" });
  if (!order.sent_at && order.mode !== "ERP") throw new HttpError(409, `Purchase order ${order.number} has not been sent to the supplier yet`);
  const expected = body.expected_at ? String(body.expected_at).slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expected)) throw new HttpError(400, "expected_at is required: the day the delivery is expected, as YYYY-MM-DD");
  const lines = Array.isArray(body.lines) && body.lines.length ? body.lines : (await queryAllAsync(db, "SELECT line_no FROM proc_order_lines WHERE order_id = ? AND item_id IS NOT NULL ORDER BY line_no", [order.id]));
  const marked = await shipLines(db, tenant, order, lines.map((l: any) => ({ line_no: Number(l.line_no), quantity: l.quantity, due_date: l.due_date })), { expected_at: expected, carrier: body.carrier, tracking_ref: body.tracking_ref, shipped_at: body.shipped_at }, actor);
  if (!marked.length) throw new HttpError(409, "There is no open delivery left to mark as shipped");
  await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: "SHIPPED", status: order.status, actor, ip, details: { shipped: marked, carrier: body.carrier ?? "" } });
  return { order: order.number, shipped: marked };
}

// ── The dock ──────────────────────────────────────────────────────────────────

/** Orders to receive: sent, not closed, with something still to come, in transit first. */
export async function dockList(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const rows = await queryAllAsync(
    db,
    `SELECT o.number, vd.code AS vendor, vd.name AS vendor_name, MIN(COALESCE(s.expected_on, s.confirmed_date, s.due_date)) AS next_date,
            BOOL_OR(s.shipped_at IS NOT NULL AND s.quantity - s.received_quantity > 0) AS in_transit, COUNT(DISTINCT l.id) AS lines
       FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN proc_order_lines l ON l.order_id = o.id JOIN proc_order_schedules s ON s.order_line_id = l.id
      WHERE o.tenant_id = ? AND o.sent_at IS NOT NULL AND o.closed_at IS NULL AND l.item_id IS NOT NULL AND s.quantity - s.received_quantity > 0
      GROUP BY o.number, vd.code, vd.name ORDER BY BOOL_OR(s.shipped_at IS NOT NULL AND s.quantity - s.received_quantity > 0) DESC, MIN(COALESCE(s.expected_on, s.confirmed_date, s.due_date)), o.number LIMIT 200`,
    [tenant]
  );
  return { items: rows.map((r: any) => ({ order: r.number, vendor: r.vendor, vendor_name: r.vendor_name, next_date: r.next_date, in_transit: r.in_transit === true, lines: Number(r.lines) })) };
}

/** One order at the dock: ordered, delivered, in transit and invoiced side by side, the three-way match with the customer's tolerances, and every lot with its inspection. */
export async function receivingView(db: Db, tenantId: number, ref: string) {
  const tenant = Number(tenantId);
  const order = await requireOrder(db, tenant, ref, { action: "read", resource: PR.receipts });
  const settings = await getSettings(db, tenant);
  const lines = await queryAllAsync(db, "SELECT l.id, l.line_no, l.item_id, l.quantity, l.received_quantity, l.unit_price_minor, l.uom, i.item_number, i.name AS item_name FROM proc_order_lines l LEFT JOIN pdm_items i ON i.id = l.item_id WHERE l.order_id = ? ORDER BY l.line_no", [order.id]);
  const out: any[] = [];
  for (const l of lines) {
    const transit = await queryOneAsync(db, "SELECT COALESCE(SUM(quantity - received_quantity), 0) AS q, MIN(expected_on) AS expected, MAX(carrier) AS carrier FROM proc_order_schedules WHERE order_line_id = ? AND shipped_at IS NOT NULL AND quantity - received_quantity > 0", [l.id]);
    const inv = await queryAllAsync(db, "SELECT il.quantity, il.unit_price_minor, i.number FROM proc_invoice_lines il JOIN proc_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND i.status <> 'CANCELLED' ORDER BY i.id", [l.id]);
    const invoiced = inv.reduce((t: number, x: any) => t + num(x.quantity), 0);
    const lastPrice = inv.length ? num(inv[inv.length - 1].unit_price_minor) : null;
    const ordered = num(l.quantity), delivered = num(l.received_quantity), price = num(l.unit_price_minor);
    const tol = l.item_id ? await toleranceFor(db, tenant, Number(l.item_id), Number(order.vendor_id), settings) : { over: 0, under: 0, source: "" };
    const priceDiff = lastPrice !== null && price > 0 ? ((lastPrice - price) / price) * 100 : null;
    const flags: { kind: string; text: string }[] = [];
    if (priceDiff !== null && Math.abs(priceDiff) > num(settings.match_price_percent) + 1e-9) flags.push({ kind: "price", text: `Invoiced at ${lastPrice! / 100} against ${price / 100} ordered: ${round(priceDiff)}% (the limit is ${settings.match_price_percent}%)` });
    if (delivered > ordered * (1 + tol.over / 100) + 1e-9) flags.push({ kind: "over", text: `${delivered} delivered against ${ordered} ordered: over the ${tol.over}% limit` });
    if (invoiced > delivered * (1 + num(settings.match_quantity_percent) / 100) + 1e-9) flags.push({ kind: "invoiced_more", text: `${invoiced} invoiced but only ${delivered} delivered` });
    const lots = await queryAllAsync(
      db,
      `SELECT rc.id AS receipt_id, lot.lot_number, lot.status AS lot_status, rc.quantity, x.id AS inspection_id, x.status AS inspection_status, x.reject_reason
         FROM mes_purchase_receipts rc JOIN mes_lots lot ON lot.id = rc.lot_id LEFT JOIN proc_receipt_inspections x ON x.receipt_id = rc.id WHERE rc.order_line_id = ? ORDER BY rc.id`,
      [l.id]
    );
    out.push({
      line_no: Number(l.line_no), item: l.item_number, item_name: l.item_name, uom: l.uom, ordered, delivered, in_transit: num(transit?.q), in_transit_expected: transit?.expected ?? null, carrier: transit?.carrier ?? "",
      invoiced, ordered_price_minor: price, invoiced_price_minor: lastPrice, price_diff_percent: priceDiff === null ? null : round(priceDiff), tolerance: { price_percent: num(settings.match_price_percent), quantity_percent: num(settings.match_quantity_percent), over_percent: tol.over, under_percent: tol.under, source: tol.source },
      flags, matched: flags.length === 0,
      lots: lots.map((x: any) => ({ receipt_id: Number(x.receipt_id), lot_number: x.lot_number, quantity: num(x.quantity), lot_status: x.lot_status, inspection_id: x.inspection_id == null ? null : Number(x.inspection_id), inspection_status: x.inspection_status ?? null, reject_reason: x.reject_reason ?? "" })),
    });
  }
  return { order: order.number, vendor: order.vendor_code, status: order.status, lines: out, matched: out.every((x) => x.matched), flags: out.reduce((t, x) => t + x.flags.length, 0) };
}

// ── Accept, reject, accept with deviation ─────────────────────────────────────

/**
 * Decides one lot's inspection. A rejection raises the supplier non-conformance (the inspection already does) and, unless `create_return` is false, the return to the
 * supplier from the location the lot sits in; the lot stays in quarantine and never counts as stock. Accepting releases it and announces stock.received.
 */
export async function decideLot(db: Db, tenantId: number, id: number | string, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const decided: any = await decideInspection(db, tenant, id, body, actor, ip);
  if (String(body.decision).toUpperCase() !== "REJECT" || body.create_return === false) return decided;
  const where = await queryOneAsync(
    db,
    `SELECT sl.code FROM mes_stock_movements m JOIN mes_stock_locations sl ON sl.id = m.location_id JOIN mes_lots lot ON lot.id = m.lot_id
      WHERE m.tenant_id = ? AND lot.lot_number = ? AND m.item_id = (SELECT item_id FROM proc_receipt_inspections WHERE id = ?) GROUP BY sl.code HAVING SUM(m.quantity) > 0 ORDER BY SUM(m.quantity) DESC LIMIT 1`,
    [tenant, decided.lot_number, Number(id)]
  );
  const location = String(body.location || where?.code || "");
  if (!location) return { ...decided, return: null, return_note: "No stock location is known for this lot, so no return was made; make it from Returns." };
  try {
    const made: any = await createReturn(db, tenant, { inspection_id: Number(id), reason: body.reason ?? decided.reject_reason ?? "Rejected at incoming inspection", expectation: body.expectation || "CREDIT", lines: [{ line: decided.line_no, lot_number: decided.lot_number, quantity: decided.quantity, location }] }, actor, ip);
    return { ...decided, return: made.number ?? made.ref ?? null };
  } catch (error: any) {
    return { ...decided, return: null, return_note: `The rejection is recorded; the return could not be made: ${String(error?.message ?? error)}` };
  }
}
