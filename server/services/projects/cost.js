// Project cost and margin, and each supplier invoice's split across projects (docs/superpowers/specs/2026-12-30-projects-design.md, "Cost").
// Worked out on read from the records (nothing stored), in the customer's currency, before tax:
//
//   material, actual   each consumption on the project's work orders, at the unit cost of the lot consumed: a purchased lot at its supplier invoice
//                      price (lot -> receipt -> order line -> invoice lines), until invoiced at the order price; a lot made by a work order with no
//                      project at that work order's own cost per unit; anything else at the item's standard cost
//   material, planned  what the project's work orders need (their routings' material lines x quantity), at the order price of the purchases
//                      planned for the project, else the standard cost
//   labour             actual: each ended execution's minutes x its work centre's hourly rate (the rate quotes use); planned: the work orders'
//                      planned minutes x the same rate
//   other              the project's expenses (planned ones count in the planned cost only)
//   contract value     won: the project's approved and won quotes; open: its draft and sent ones
//
// "Planned" is the cost the project is expected to have when done (a budget), "actual" what it has cost so far.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { getSalesSettings } from "../sales/settings.ts";
import { findProject } from "./projects.js";

const cents = (x) => Math.round(Number(x) * 100) / 100;
const minutesBetween = (a, b) => {
  if (!a || !b) return 0;
  const t = (s) => Date.parse(String(s).replace(" ", "T") + (String(s).includes("Z") || String(s).includes("+") ? "" : "Z"));
  return Math.max(0, (t(b) - t(a)) / 60000);
};

async function projectRow(db, tenantId, ref) {
  const row = await findProject(db, tenantId, ref);
  if (!row) throw new HttpError(404, `Project ${ref} not found`);
  return row;
}

async function standardCost(db, tenant, itemId) {
  const r = await queryOneAsync(db, "SELECT standard_cost FROM sales_item_costs WHERE tenant_id = ? AND item_id = ?", [tenant, Number(itemId)]);
  return r ? Number(r.standard_cost) : null;
}

/** What one unit of a lot cost, and on what basis. `depth` stops a chain of stock work orders from going round. */
async function lotUnitCost(db, tenant, lot, itemId, depth = 0) {
  if (lot) {
    const receipt = await queryOneAsync(db, "SELECT order_line_id FROM mes_purchase_receipts WHERE lot_id = ? AND order_line_id IS NOT NULL ORDER BY id LIMIT 1", [lot.id]);
    if (receipt) {
      const inv = await queryOneAsync(
        db,
        `SELECT SUM(il.quantity * il.unit_price_minor) AS v, SUM(il.quantity) AS q FROM proc_invoice_lines il JOIN proc_invoices i ON i.id = il.invoice_id
          WHERE il.order_line_id = ? AND i.status <> 'CANCELLED'`,
        [receipt.order_line_id]
      );
      if (inv && Number(inv.q) > 0) return { unit: Number(inv.v) / Number(inv.q) / 100, basis: "invoice", source_type: "proc_invoice" };
      const line = await queryOneAsync(db, "SELECT unit_price_minor FROM proc_order_lines WHERE id = ?", [receipt.order_line_id]);
      if (line) return { unit: Number(line.unit_price_minor) / 100, basis: "order_price", source_type: "proc_order" };
    }
    if (lot.work_order_id != null && depth < 3) {
      const wo = await queryOneAsync(db, "SELECT id, project_id FROM mes_work_orders WHERE id = ?", [lot.work_order_id]);
      if (wo && wo.project_id == null && Number(lot.quantity_initial) > 0) {
        const made = await workOrderActualCost(db, tenant, wo.id, depth + 1);
        return { unit: made / Number(lot.quantity_initial), basis: "stock_work_order", source_type: "mes_work_order" };
      }
    }
  }
  const std = await standardCost(db, tenant, itemId);
  return { unit: std ?? 0, basis: "standard_cost", source_type: "pdm_item" };
}

async function centreRates(db, tenant) {
  return new Map((await queryAllAsync(db, "SELECT node_id, rate_per_hour FROM sales_centre_rates WHERE tenant_id = ?", [tenant])).map((r) => [Number(r.node_id), Number(r.rate_per_hour)]));
}

/** Material and labour so far of one work order (for a stock work order's lots). */
async function workOrderActualCost(db, tenant, woId, depth) {
  const material = await materialActualLines(db, tenant, "w.id = ?", [woId], depth);
  const labour = await labourActualLines(db, tenant, "w.id = ?", [woId]);
  return [...material, ...labour].reduce((s, l) => s + l.amount, 0);
}

async function materialActualLines(db, tenant, where, params, depth = 0) {
  const rows = await queryAllAsync(
    db,
    `SELECT c.id, c.quantity, c.item_id, c.lot_id, i.item_number, w.number AS wo_number, lt.id AS lot_row_id, lt.lot_number, lt.work_order_id AS lot_work_order_id, lt.quantity_initial
       FROM mes_consumptions c JOIN mes_work_orders w ON w.id = c.work_order_id JOIN pdm_items i ON i.id = c.item_id LEFT JOIN mes_lots lt ON lt.id = c.lot_id
      WHERE w.tenant_id = ? AND ${where} ORDER BY c.id`,
    [tenant, ...params]
  );
  const out = [];
  for (const r of rows) {
    const lot = r.lot_row_id == null ? null : { id: r.lot_row_id, work_order_id: r.lot_work_order_id, quantity_initial: r.quantity_initial };
    const price = await lotUnitCost(db, tenant, lot, r.item_id, depth);
    const quantity = Number(r.quantity);
    out.push({ source_type: price.source_type, source_ref: r.lot_number ?? r.item_number, label: `${r.item_number} x ${quantity} on ${r.wo_number}`, quantity, unit_cost: cents(price.unit), amount: cents(quantity * price.unit), basis: price.basis });
  }
  return out;
}

async function labourActualLines(db, tenant, where, params) {
  const rates = await centreRates(db, tenant);
  const rows = await queryAllAsync(
    db,
    `SELECT e.id, e.started_at, e.ended_at, o.node_id, o.code, w.number AS wo_number FROM mes_operation_executions e JOIN mes_work_orders w ON w.id = e.work_order_id
       JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id WHERE w.tenant_id = ? AND e.status = 'ENDED' AND ${where} ORDER BY e.id`,
    [tenant, ...params]
  );
  return rows.map((r) => {
    const minutes = minutesBetween(r.started_at, r.ended_at);
    const rate = rates.get(Number(r.node_id)) ?? 0;
    return { source_type: "mes_operation_execution", source_ref: r.wo_number, label: `${r.code} on ${r.wo_number}, ${Math.round(minutes)} min`, quantity: Math.round(minutes * 100) / 100, unit_cost: cents(rate / 60), amount: cents((minutes * rate) / 60), basis: "execution" };
  });
}

/** The order price a project's purchases of an item are planned at (its planned allocations), else null. */
async function plannedPrice(db, tenant, projectId, itemId) {
  const r = await queryOneAsync(
    db,
    `SELECT ol.unit_price_minor FROM project_allocations a JOIN proc_order_lines ol ON ol.requisition_line_id = a.requisition_line_id
      WHERE a.project_id = ? AND ol.item_id = ? ORDER BY ol.id DESC LIMIT 1`,
    [projectId, Number(itemId)]
  );
  return r ? Number(r.unit_price_minor) / 100 : null;
}

export async function projectCost(db, tenantId, projectRef) {
  const tenant = Number(tenantId);
  const project = await projectRow(db, tenant, projectRef);
  const pid = Number(project.id);
  const settings = await getSalesSettings(db, tenant).catch(() => ({ currency: "" }));
  const quotes = await queryAllAsync(db, "SELECT status, total_price FROM sales_quotes WHERE tenant_id = ? AND project_id = ?", [tenant, pid]);
  const contract = {
    won: cents(quotes.filter((q) => ["APPROVED", "WON"].includes(q.status)).reduce((s, q) => s + Number(q.total_price), 0)),
    open: cents(quotes.filter((q) => ["DRAFT", "SENT"].includes(q.status)).reduce((s, q) => s + Number(q.total_price), 0)),
  };
  const materialLines = await materialActualLines(db, tenant, "w.project_id = ?", [pid]);
  const labourLines = await labourActualLines(db, tenant, "w.project_id = ?", [pid]);

  // planned: what the work orders need and the minutes they are planned for
  const rates = await centreRates(db, tenant);
  const wos = await queryAllAsync(db, "SELECT id, number, quantity, plan_id FROM mes_work_orders WHERE tenant_id = ? AND project_id = ? AND status <> 'CANCELLED'", [tenant, pid]);
  let materialPlanned = 0;
  let labourPlanned = 0;
  for (const wo of wos) {
    const needs = await queryAllAsync(
      db,
      `SELECT i.id AS item_id, SUM(l.quantity) AS per_unit FROM mes_work_order_operations o JOIN mes_operation_materials m ON m.operation_id = o.plan_operation_id
         JOIN bom_lines l ON l.id = m.bom_line_id JOIN pdm_items i ON i.tenant_id = l.tenant_id AND lower(i.item_number) = lower(l.child_object_id)
        WHERE o.work_order_id = ? GROUP BY i.id`,
      [wo.id]
    );
    for (const n of needs) {
      const price = (await plannedPrice(db, tenant, pid, n.item_id)) ?? (await standardCost(db, tenant, n.item_id)) ?? 0;
      materialPlanned += Number(n.per_unit) * Number(wo.quantity) * price;
    }
    for (const o of await queryAllAsync(db, "SELECT planned_minutes, node_id FROM mes_work_order_operations WHERE work_order_id = ?", [wo.id])) {
      labourPlanned += (Number(o.planned_minutes) * (rates.get(Number(o.node_id)) ?? 0)) / 60;
    }
  }
  const expenses = await queryAllAsync(db, "SELECT id, spent_on, kind, description, amount, planned FROM project_expenses WHERE project_id = ? ORDER BY spent_on, id", [pid]);
  const otherLines = expenses.map((e) => ({ source_type: "project_expense", source_ref: String(e.id), label: `${e.kind.toLowerCase()}: ${e.description}${e.planned ? " (planned)" : ""}`, quantity: 1, unit_cost: cents(e.amount), amount: cents(e.amount), basis: "expense", planned: e.planned === true }));

  const sum = (lines) => cents(lines.reduce((s, l) => s + l.amount, 0));
  const material = { actual: sum(materialLines), planned: cents(Math.max(materialPlanned, sum(materialLines))), lines: materialLines };
  const labour = { actual: sum(labourLines), planned: cents(Math.max(labourPlanned, sum(labourLines))), lines: labourLines };
  const other = { actual: sum(otherLines.filter((l) => !l.planned)), planned: sum(otherLines), lines: otherLines };
  const total = { actual: cents(material.actual + labour.actual + other.actual), planned: cents(material.planned + labour.planned + other.planned) };
  const plannedValue = contract.won + contract.open;
  const pct = (m, v) => (v > 0 ? Math.round((m / v) * 1000) / 10 : null);
  const margin = {
    actual: cents(contract.won - total.actual),
    planned: cents(plannedValue - total.planned),
    actual_percent: pct(contract.won - total.actual, contract.won),
    planned_percent: pct(plannedValue - total.planned, plannedValue),
  };
  return { project: { id: pid, number: project.number, name: project.name }, currency: settings.currency || "", contract, material, labour, other, total, margin };
}

/** The cost lines as CSV: kind, basis, source, label, quantity, unit cost, amount, planned or actual. */
export function costCsv(cost) {
  const q = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = [["kind", "basis", "source", "label", "quantity", "unit_cost", "amount", "planned_or_actual"].join(",")];
  for (const kind of ["material", "labour", "other"]) {
    for (const l of cost[kind].lines) rows.push([kind, l.basis, l.source_ref, l.label, l.quantity, l.unit_cost, l.amount, l.planned ? "planned" : "actual"].map(q).join(","));
  }
  return `${rows.join("\n")}\n`;
}

/**
 * A supplier invoice's split across projects, per line: what each project's work orders used of the lots received on the line's order line, at the
 * invoice price; what is still in stock; and what was used without a project (stock work orders, scrap). The parts add up to the line total (the
 * rounding is in "still in stock"). Until material is used, the planned share (from planning's allocations) shows beside it.
 */
export async function invoiceShares(db, tenantId, invoiceRow) {
  const tenant = Number(tenantId);
  const lines = await queryAllAsync(db, "SELECT id, line_no, order_line_id, quantity, unit_price_minor, line_total_minor FROM proc_invoice_lines WHERE invoice_id = ? ORDER BY line_no, id", [invoiceRow.id]);
  const invoiceDay = String(invoiceRow.invoice_date ?? "").slice(0, 10);
  const out = [];
  for (const line of lines) {
    const price = Number(line.unit_price_minor) / 100;
    const invoiced = Number(line.quantity);
    const totalMinor = Number(line.line_total_minor) || Math.round(invoiced * Number(line.unit_price_minor));
    const entry = { line_no: Number(line.line_no), order_line: line.order_line_id == null ? null : Number(line.order_line_id), total: totalMinor / 100, shares: [], in_stock: { quantity: invoiced, amount: totalMinor / 100 }, without_project: { quantity: 0, amount: 0 } };
    if (line.order_line_id != null) {
      const received = Number((await queryOneAsync(db, "SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_purchase_receipts WHERE order_line_id = ?", [line.order_line_id])).q);
      const factor = received > 0 ? Math.min(1, invoiced / received) : 0;
      const used = await queryAllAsync(
        db,
        `SELECT w.project_id, SUM(c.quantity) AS q FROM mes_consumptions c JOIN mes_work_orders w ON w.id = c.work_order_id
          WHERE c.lot_id IN (SELECT lot_id FROM mes_purchase_receipts WHERE order_line_id = ? AND lot_id IS NOT NULL) GROUP BY w.project_id`,
        [line.order_line_id]
      );
      const planned = await queryAllAsync(db, "SELECT a.project_id, SUM(a.quantity) AS q FROM project_allocations a JOIN proc_order_lines ol ON ol.requisition_line_id = a.requisition_line_id WHERE ol.id = ? GROUP BY a.project_id", [line.order_line_id]);
      const ids = [...new Set([...used.map((u) => u.project_id), ...planned.map((p) => p.project_id)].filter((x) => x != null).map(Number))];
      const projects = ids.length ? await queryAllAsync(db, `SELECT id, number, name, status, closed_at FROM projects WHERE id IN (${ids.map(() => "?").join(",")})`, ids) : [];
      let takenMinor = 0;
      for (const p of projects) {
        const q = Number(used.find((u) => Number(u.project_id) === Number(p.id))?.q ?? 0) * factor;
        const pq = Math.min(invoiced, Number(planned.find((x) => Number(x.project_id) === Number(p.id))?.q ?? 0));
        const amountMinor = Math.round(q * Number(line.unit_price_minor));
        takenMinor += amountMinor;
        const closed = p.closed_at ? new Date(p.closed_at).toISOString().slice(0, 10) : null;
        entry.shares.push({ project: { id: Number(p.id), number: p.number, name: p.name }, actual: { quantity: Math.round(q * 1e4) / 1e4, amount: amountMinor / 100 }, planned: { quantity: pq, amount: cents(pq * price) }, after_close: Boolean(closed && invoiceDay && invoiceDay > closed) });
      }
      const noProject = Number(used.find((u) => u.project_id == null)?.q ?? 0) * factor;
      const noProjectMinor = Math.round(noProject * Number(line.unit_price_minor));
      const usedQty = entry.shares.reduce((s, x) => s + x.actual.quantity, 0) + noProject;
      entry.without_project = { quantity: Math.round(noProject * 1e4) / 1e4, amount: noProjectMinor / 100 };
      entry.in_stock = { quantity: Math.round(Math.max(0, invoiced - usedQty) * 1e4) / 1e4, amount: (totalMinor - takenMinor - noProjectMinor) / 100 };
      entry.shares.sort((a, b) => a.project.number.localeCompare(b.project.number));
    }
    out.push(entry);
  }
  return { lines: out };
}

/** The projects a purchase order served: per project, the quantity planned for it and the quantity it used. */
export async function orderProjects(db, orderId) {
  const planned = await queryAllAsync(db, "SELECT a.project_id, SUM(a.quantity) AS q FROM proc_order_lines ol JOIN project_allocations a ON a.requisition_line_id = ol.requisition_line_id WHERE ol.order_id = ? GROUP BY a.project_id", [orderId]);
  const used = await queryAllAsync(
    db,
    `SELECT w.project_id, SUM(c.quantity) AS q FROM mes_purchase_receipts r JOIN mes_consumptions c ON c.lot_id = r.lot_id JOIN mes_work_orders w ON w.id = c.work_order_id
      WHERE r.order_id = ? AND w.project_id IS NOT NULL GROUP BY w.project_id`,
    [orderId]
  );
  const ids = [...new Set([...planned, ...used].map((x) => Number(x.project_id)).filter(Boolean))];
  if (!ids.length) return [];
  const projects = await queryAllAsync(db, `SELECT id, number, name FROM projects WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY number`, ids);
  return projects.map((p) => ({
    project: { id: Number(p.id), number: p.number, name: p.name },
    planned_quantity: Number(planned.find((x) => Number(x.project_id) === Number(p.id))?.q ?? 0),
    used_quantity: Number(used.find((x) => Number(x.project_id) === Number(p.id))?.q ?? 0),
  }));
}
