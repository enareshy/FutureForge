// The project graph (docs/superpowers/specs/2026-12-30-projects-design.md, "The project page"): the project and everything linked to it, by stage:
//
//   project | requirements | quotes and orders | products (owned and used, their bills and plans) | production (work orders, quality issues)
//   | purchasing (orders it planned or used, shared) | costs (supplier invoices, shared; expenses) | dispatch
//
// Shared records (purchases, their invoices, products other projects own) are marked shared and their edge carries the project's share. A record
// the person may not read is not shown: it is counted as hidden in its stage. Edges only join shown records.
import { queryAllAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { checkPermissionAsync } from "../authorization.js";
import { findProject } from "./projects.js";
import { invoiceShares } from "./cost.js";

export const STAGES = [
  { key: "project", label: "Project" },
  { key: "requirements", label: "Requirements" },
  { key: "sales", label: "Quotes and orders" },
  { key: "products", label: "Products" },
  { key: "production", label: "Production" },
  { key: "purchasing", label: "Purchasing" },
  { key: "costs", label: "Costs" },
  { key: "dispatch", label: "Dispatch" },
];

// The right that lets a person read each kind of record (the same the record's own screen asks for).
const READ = {
  project: "iam.projects.projects",
  requirement: "iam.requirements.items",
  sales_quote: "iam.sales.quotes",
  ap_demand: "iam.advanced-planning.demand",
  pdm_item: "iam.pdm.items",
  bom_header: "iam.bom.boms",
  mes_process_plan: "iam.mes-core.plans",
  mes_work_order: "iam.mes-core.work-orders",
  quality_issue: "iam.manufacturing-quality.issues",
  proc_order: "iam.procurement.orders",
  proc_invoice: "iam.procurement.invoices",
  project_expense: "iam.projects.costs",
  mes_dispatch_list: "iam.mes-core.dispatch",
};
const q = encodeURIComponent;

export async function projectGraph(db, tenantId, projectRef, actor = null) {
  const tenant = Number(tenantId);
  const project = await findProject(db, tenant, projectRef);
  if (!project) throw new HttpError(404, `Project ${projectRef} not found`);
  const pid = Number(project.id);
  const may = new Map();
  const canRead = async (type) => {
    if (!may.has(type)) may.set(type, !actor?.id ? true : Boolean((await checkPermissionAsync(db, { id: actor.id }, READ[type], "read"))?.allowed));
    return may.get(type);
  };
  const nodes = new Map();
  const edges = [];
  const hidden = Object.fromEntries(STAGES.map((s) => [s.key, 0]));
  const id = (type, rowId) => `${type}:${rowId}`;
  const add = async (type, row, stage, { number, label, status = "", shared = false, href }) => {
    const key = id(type, row.id);
    if (nodes.has(key)) return key;
    if (!(await canRead(type))) { hidden[stage] += 1; return null; }
    nodes.set(key, { id: key, type, number: String(number), label: String(label ?? ""), status: String(status ?? ""), stage, shared, href });
    return key;
  };
  const link = (from, to, kind, share) => { if (from && to) edges.push({ from, to, kind, ...(share ? { share } : {}) }); };

  const root = await add("project", project, "project", { number: project.number, label: project.name, status: project.status, href: `/projects/${project.number}` });

  for (const r of await queryAllAsync(db, "SELECT id, requirement_ref, requirement_number, title, status FROM requirements WHERE tenant_id = ? AND project_id = ? ORDER BY id", [tenant, pid])) {
    link(root, await add("requirement", r, "requirements", { number: r.requirement_number, label: r.title, status: r.status, href: `/requirements?req=${q(r.requirement_ref)}` }), "owns");
  }
  for (const r of await queryAllAsync(db, "SELECT id, number, customer, status FROM sales_quotes WHERE tenant_id = ? AND project_id = ? ORDER BY id", [tenant, pid])) {
    link(root, await add("sales_quote", r, "sales", { number: r.number, label: r.customer, status: r.status, href: `/quotes/${q(r.number)}` }), "orders");
  }
  for (const r of await queryAllAsync(db, "SELECT d.id, d.number, d.status, i.item_number FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND d.project_id = ? ORDER BY d.id", [tenant, pid])) {
    link(root, await add("ap_demand", r, "sales", { number: r.number, label: r.item_number, status: r.status, href: `/planning/demand?project=${q(project.number)}` }), "orders");
  }

  // products: owned, and used unchanged (shared); with the plans that make them and the bills those build
  const owned = await queryAllAsync(db, "SELECT id, item_number, name, status, false AS shared FROM pdm_items WHERE tenant_id = ? AND project_id = ? ORDER BY item_number", [tenant, pid]);
  const used = await queryAllAsync(db, "SELECT i.id, i.item_number, i.name, i.status, true AS shared FROM project_products pp JOIN pdm_items i ON i.id = pp.item_id WHERE pp.project_id = ? ORDER BY i.item_number", [pid]);
  for (const r of [...owned, ...used]) {
    const item = await add("pdm_item", r, "products", { number: r.item_number, label: r.name, status: r.status, shared: r.shared === true, href: `/pdm?q=${q(r.item_number)}` });
    link(root, item, r.shared === true ? "uses" : "owns");
    for (const p of await queryAllAsync(db, "SELECT p.id, p.code, p.revision, p.status, p.mbom_revision_id, h.id AS bom_id, h.bom_number FROM mes_process_plans p LEFT JOIN bom_revisions br ON br.id = p.mbom_revision_id LEFT JOIN bom_headers h ON h.id = br.bom_id WHERE p.tenant_id = ? AND p.item_id = ? AND p.status = 'RELEASED'", [tenant, r.id])) {
      link(item, await add("mes_process_plan", p, "products", { number: `${p.code} r${p.revision}`, label: "Process plan", status: p.status, shared: r.shared === true, href: `/plans?plan=${q(p.code)}` }), "builds");
      if (p.bom_id != null) link(item, await add("bom_header", { id: p.bom_id }, "products", { number: p.bom_number, label: "Bill of materials", shared: r.shared === true, href: `/bom?bom=${q(p.bom_number)}` }), "builds");
    }
  }

  const wos = await queryAllAsync(db, "SELECT w.id, w.number, w.status, w.quantity, i.item_number FROM mes_work_orders w LEFT JOIN pdm_items i ON i.id = w.item_id WHERE w.tenant_id = ? AND w.project_id = ? ORDER BY w.id", [tenant, pid]);
  const woNode = new Map();
  for (const w of wos) {
    const n = await add("mes_work_order", w, "production", { number: w.number, label: `${w.item_number ?? ""} x ${Number(w.quantity)}`, status: w.status, href: `/production?wo=${q(w.number)}` });
    woNode.set(Number(w.id), n);
    link(root, n, "makes");
  }
  for (const r of await queryAllAsync(db, "SELECT id, code, title, status FROM quality_issues WHERE tenant_id = ? AND project_id = ? ORDER BY id", [tenant, pid])) {
    link(root, await add("quality_issue", r, "production", { number: r.code, label: r.title, status: r.status, href: `/manufacturing-quality?issue=${q(r.code)}` }), "raises");
  }

  // purchasing: the orders planned for the project or whose deliveries its work orders used (shared), and their supplier invoices
  const orders = await queryAllAsync(
    db,
    `SELECT o.id, o.number, o.status, v.code AS vendor,
       COALESCE((SELECT SUM(c.quantity * ol.unit_price_minor) FROM proc_order_lines ol JOIN mes_purchase_receipts r ON r.order_line_id = ol.id JOIN mes_consumptions c ON c.lot_id = r.lot_id JOIN mes_work_orders w ON w.id = c.work_order_id WHERE ol.order_id = o.id AND w.project_id = ?), 0) AS used_minor,
       COALESCE((SELECT SUM(c.quantity) FROM proc_order_lines ol JOIN mes_purchase_receipts r ON r.order_line_id = ol.id JOIN mes_consumptions c ON c.lot_id = r.lot_id JOIN mes_work_orders w ON w.id = c.work_order_id WHERE ol.order_id = o.id AND w.project_id = ?), 0) AS used_quantity,
       COALESCE((SELECT SUM(a.quantity) FROM proc_order_lines ol JOIN project_allocations a ON a.requisition_line_id = ol.requisition_line_id WHERE ol.order_id = o.id AND a.project_id = ?), 0) AS planned_quantity
     FROM proc_orders o JOIN mes_vendors v ON v.id = o.vendor_id
     WHERE o.tenant_id = ? AND o.id IN (
       SELECT ol.order_id FROM proc_order_lines ol JOIN project_allocations a ON a.requisition_line_id = ol.requisition_line_id WHERE a.project_id = ?
       UNION SELECT r.order_id FROM mes_purchase_receipts r JOIN mes_consumptions c ON c.lot_id = r.lot_id JOIN mes_work_orders w ON w.id = c.work_order_id WHERE w.project_id = ? AND r.order_id IS NOT NULL)
     ORDER BY o.id`,
    [pid, pid, pid, tenant, pid, pid]
  );
  for (const o of orders) {
    const po = await add("proc_order", o, "purchasing", { number: o.number, label: o.vendor, status: o.status, shared: true, href: `/procurement/orders?order=${q(o.number)}` });
    link(root, po, "buys", { quantity: Number(o.used_quantity) || Number(o.planned_quantity), amount: Number(o.used_minor) / 100, planned: Number(o.used_quantity) === 0 });
    const invoices = await queryAllAsync(db, "SELECT DISTINCT i.id, i.number, i.status, i.invoice_date, i.vendor_invoice_number FROM proc_invoice_lines il JOIN proc_invoices i ON i.id = il.invoice_id WHERE il.order_id = ? AND i.status <> 'CANCELLED' ORDER BY i.id", [o.id]);
    for (const inv of invoices) {
      const shares = await invoiceShares(db, tenant, inv);
      const mine = shares.lines.flatMap((l) => l.shares).filter((s) => Number(s.project.id) === pid);
      const share = { quantity: mine.reduce((s, x) => s + x.actual.quantity, 0), amount: Math.round(mine.reduce((s, x) => s + x.actual.amount, 0) * 100) / 100 };
      link(po, await add("proc_invoice", inv, "costs", { number: inv.number, label: inv.vendor_invoice_number, status: inv.status, shared: true, href: `/procurement/invoices?invoice=${q(inv.number)}` }), "bills", share);
    }
  }
  for (const e of await queryAllAsync(db, "SELECT id, kind, description, amount, planned FROM project_expenses WHERE project_id = ? ORDER BY spent_on, id", [pid])) {
    link(root, await add("project_expense", e, "costs", { number: `${e.kind.toLowerCase()} ${Number(e.amount).toFixed(2)}`, label: e.description, status: e.planned ? "PLANNED" : "SPENT", href: `/projects/${q(project.number)}?tab=expenses` }), "spends");
  }
  for (const d of await queryAllAsync(db, "SELECT id, number, status, customer FROM mes_dispatch_lists WHERE tenant_id = ? AND project_id = ? ORDER BY id", [tenant, pid])) {
    link(root, await add("mes_dispatch_list", d, "dispatch", { number: d.number, label: d.customer, status: d.status, href: `/dispatch?list=${q(d.number)}` }), "ships");
  }

  const list = [...nodes.values()];
  return {
    project: { id: pid, number: project.number, name: project.name },
    stages: STAGES.map((s) => ({ ...s, count: list.filter((n) => n.stage === s.key).length, hidden: hidden[s.key] })),
    nodes: list,
    edges: edges.filter((e) => nodes.has(e.from) && nodes.has(e.to)),
  };
}
