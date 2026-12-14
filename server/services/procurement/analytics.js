// Procurement analytics (docs/PROCUREMENT_PHASE8.md): spend, open commitments, savings, cycle times, vendor scorecards with their trend, and the read-only
// lookups an assistant needs ("what is on order for this work order", "who is the cheapest approved vendor for this item", "trace this order").
// Everything is computed from the records themselves, never stored, so it is always as current as the records. It answers only for what the caller may
// read (the department rules of the orders and invoices), reports money in the customer's default currency with the rate used, and lists the currencies
// it could not convert instead of leaving them out silently.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { listFilter } from "../access-control/engine.js";
import { loadWorkflowAsync, statusKind } from "../change/process.js";
import { invalidProcurement, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, INVOICE_OBJECT, ORDER_OBJECT } from "./constants.js";
import { vendorHolds } from "./eligibility.js";
import { getSettings } from "./master.js";
import { rateFor } from "./rates.js";
import { currentListPrice } from "./vendor-catalogue.js";
import { scaleMinor, toMinor } from "./currency.js";
import { bigEnough, builtMonths, ensureMonths, lastSettledMonth, nextMonth, splitPeriod } from "./summary.js";

const bad = (message, details) => invalidProcurement(message, details);
const EPS = 1e-6;
const DAY = 86400000;
const today = () => new Date().toISOString().slice(0, 10);
const round1 = (n) => Math.round(Number(n) * 10) / 10;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const daysBetween = (a, b) => Math.round((Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / DAY);

function period({ from, to } = {}) {
  const end = to ? v.dateText(to, { label: "to", fail: bad }) : today();
  const start = from ? v.dateText(from, { label: "from", fail: bad }) : `${end.slice(0, 4)}-01-01`;
  if (start > end) throw bad("from must not be after to");
  return { from: start, to: end };
}

/** True when the caller sees only some orders: anything but "everywhere" with no order hidden from them (a hidden order would be in the summary). */
async function limited(db, tenant, access) {
  if (!access) return false;
  if (!access.sql.startsWith("(1 = 1) AND ") || access.sql.includes("IS NULL OR NOT")) return true;
  const denied = await queryOneAsync(db, "SELECT 1 AS x FROM access_record_shares WHERE tenant_id = ? AND object_type = ? AND effect = 'deny' LIMIT 1", [tenant, ORDER_OBJECT]);
  return Boolean(denied);
}

/** Orders that count: approved (or from the ERP) and not cancelled or rejected, inside the caller's departments. */
async function orderScope(db, tenant, alias = "o", { live = true, unrestricted = false } = {}) {
  if (!live) {
    const clauses = [`${alias}.tenant_id = ?`];
    const params = [tenant];
    const access = unrestricted ? null : await listFilter(db, { tenantId: tenant, resource: PR.analytics, objectType: ORDER_OBJECT, orgColumn: `${alias}.organization_id`, idColumn: `${alias}.id` });
    if (access) {
      clauses.push(access.sql);
      params.push(...access.params);
    }
    return { sql: clauses.join(" AND "), params, restricted: await limited(db, tenant, access) };
  }
  const pairs = await queryAllAsync(db, "SELECT DISTINCT workflow_id, status FROM proc_orders WHERE tenant_id = ?", [tenant]);
  const dead = [];
  const cache = new Map();
  for (const p of pairs) {
    if (p.workflow_id == null) continue;
    if (!cache.has(p.workflow_id)) cache.set(p.workflow_id, await loadWorkflowAsync(db, tenant, p.workflow_id));
    const wf = cache.get(p.workflow_id);
    if (wf && statusKind(wf, p.status) === "closed-negative") dead.push(p);
  }
  const clauses = [`${alias}.tenant_id = ?`, `${alias}.approved_at IS NOT NULL`];
  const params = [tenant];
  if (dead.length) {
    clauses.push(`(${alias}.workflow_id, ${alias}.status) NOT IN (${dead.map(() => "(?, ?)").join(", ")})`);
    for (const d of dead) params.push(Number(d.workflow_id), d.status);
  }
  const access = unrestricted ? null : await listFilter(db, { tenantId: tenant, resource: PR.analytics, objectType: ORDER_OBJECT, orgColumn: `${alias}.organization_id`, idColumn: `${alias}.id` });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  return { sql: clauses.join(" AND "), params, restricted: await limited(db, tenant, access) };
}

/** Converts into the default currency with the newest rate on or before the date; remembers what could not be converted. */
function converter(db, tenant, base) {
  const cache = new Map();
  const used = {};
  const missing = new Set();
  return {
    used, missing,
    async to(amountMinor, currency, date) {
      const n = Number(amountMinor);
      if (!currency || currency === base) return n;
      const key = `${currency}|${date}`;
      if (!cache.has(key)) cache.set(key, await rateFor(db, tenant, currency, base, date));
      const found = cache.get(key);
      if (!found) { missing.add(`${currency}/${base}`); return 0; }
      used[`${currency}/${base}`] = { rate: found.rate, effective_on: found.effective_on };
      return scaleMinor(n, found.rate, currency, base);
    },
  };
}

const note = (conv, base) => ({ currency: base, rates_used: conv.used, missing_rates: [...conv.missing], note: conv.missing.size ? `Amounts in ${[...conv.missing].join(", ")} have no exchange rate and are not counted` : "" });

// ── Spend ─────────────────────────────────────────────────────────────────────

const GROUPS = {
  vendor: { key: "vd.code", label: "vd.name", joins: "" },
  category: { key: "COALESCE(pc.name, '(no category)')", label: "COALESCE(pc.name, '(no category)')", joins: "LEFT JOIN proc_categories pc ON pc.id = vd.category_id" },
  item: { key: "COALESCE(i.item_number, l.description, '(service)')", label: "COALESCE(i.name, l.description, '(service)')", joins: "LEFT JOIN pdm_items i ON i.id = l.item_id" },
  department: { key: "COALESCE(og.name, '(none)')", label: "COALESCE(og.name, '(none)')", joins: "LEFT JOIN organizations og ON og.id = o.organization_id" },
  month: { key: "to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM')", label: "to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM')", joins: "" },
};

// The same groups over the stored summary rows (alias s); the category is the vendor's.
const SUMMARY_GROUPS = {
  vendor: { key: "vd.code", label: "vd.name", joins: "" },
  category: { key: "COALESCE(pc.name, '(no category)')", label: "COALESCE(pc.name, '(no category)')", joins: "LEFT JOIN proc_categories pc ON pc.id = vd.category_id" },
  item: { key: "s.item_key", label: "s.item_label", joins: "" },
  department: { key: "COALESCE(og.name, '(none)')", label: "COALESCE(og.name, '(none)')", joins: "LEFT JOIN organizations og ON og.id = s.org_id" },
  month: { key: "s.order_month", label: "s.order_month", joins: "" },
};

/** What was ordered, received and invoiced in the period, grouped by vendor, category, item, department or month. */
export async function spend(db, tenantId, { from, to, group = "vendor", vendor, source } = {}) {
  const tenant = Number(tenantId);
  const p = period({ from, to });
  const g = GROUPS[group];
  if (!g) throw bad(`group must be one of ${Object.keys(GROUPS).join(", ")}`);
  const base = (await getSettings(db, tenant)).default_currency;
  const scope = await orderScope(db, tenant);
  const conv = converter(db, tenant, base);
  const vendorFilter = vendor ? " AND vd.code = ?" : "";
  const vendorParams = vendor ? [String(vendor).trim().toUpperCase()] : [];
  const need = (joins) => `FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id ${g.joins} ${joins}`;
  const keyed = `${g.key} AS k, ${g.label} AS label, o.currency AS currency`;
  const live = async (a, b) => {
    const ordered = await queryAllAsync(db, `SELECT ${keyed}, SUM(l.line_total_minor) AS amount, COUNT(DISTINCT o.id) AS orders ${need("")} WHERE ${scope.sql} AND to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${vendorFilter} GROUP BY 1, 2, 3`, [...scope.params, a, b, ...vendorParams]);
    const received = await queryAllAsync(db, `SELECT ${keyed}, SUM(ROUND(rc.quantity * l.unit_price_minor)) AS amount ${need("JOIN mes_purchase_receipts rc ON rc.order_line_id = l.id")} WHERE ${scope.sql} AND to_char(rc.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${vendorFilter} GROUP BY 1, 2, 3`, [...scope.params, a, b, ...vendorParams]);
    const invoiced = await queryAllAsync(db, `SELECT ${keyed}, SUM(il.line_total_minor) AS amount ${need("JOIN proc_invoice_lines il ON il.order_line_id = l.id JOIN proc_invoices inv ON inv.id = il.invoice_id")} WHERE ${scope.sql} AND inv.status <> 'CANCELLED' AND inv.invoice_date BETWEEN ? AND ?${vendorFilter} GROUP BY 1, 2, 3`, [...scope.params, a, b, ...vendorParams]);
    return { ordered, received, invoiced };
  };
  const rows = new Map();
  const rowFor = (r) => rows.get(r.k) || { key: r.k, label: r.label, ordered_minor: 0, received_minor: 0, invoiced_minor: 0, orders: 0 };
  // `countHere` is false for summary rows grouped other than by item: their order counts come from the separate "orders" rows.
  const add = async (list, field, countHere = true) => {
    for (const r of list) {
      const row = rowFor(r);
      row[field] += await conv.to(r.amount, r.currency, p.to);
      if (field === "ordered_minor" && countHere) row.orders += Number(r.orders);
      rows.set(r.k, row);
    }
  };
  const countOrders = async (list) => { for (const r of list) { const row = rowFor(r); row.orders += Number(r.orders); rows.set(r.k, row); } };
  // Whole months that ended long ago may come from the stored summary (see summary.js); the rest is read live.
  const mode = String(source || "auto").toLowerCase();
  const unrestricted = await orderScope(db, tenant, "o", { unrestricted: true });
  let ranges = [[p.from, p.to]];
  let summarised = [];
  if (!scope.restricted && (mode === "summary" || (mode === "auto" && await bigEnough(db, tenant)))) {
    const split = splitPeriod(p.from, p.to);
    if (split.months.length) {
      await ensureMonths(db, tenant, split.months, unrestricted);
      ranges = split.live;
      summarised = split.months;
    }
  }
  for (const [a, b] of ranges) {
    const got = await live(a, b);
    await add(got.ordered, "ordered_minor");
    await add(got.received, "received_minor");
    await add(got.invoiced, "invoiced_minor");
  }
  if (summarised.length) {
    const sg = SUMMARY_GROUPS[group];
    const vend = vendor ? " AND vd.code = ?" : "";
    const sq = (metric, extra = "") => queryAllAsync(db, `SELECT ${sg.key} AS k, ${sg.label} AS label, s.currency AS currency, SUM(s.amount_minor) AS amount, SUM(s.orders) AS orders FROM proc_spend_summary s JOIN mes_vendors vd ON vd.id = s.vendor_id ${sg.joins} WHERE s.tenant_id = ? AND s.metric = ? AND s.month IN (${summarised.map(() => "?").join(", ")})${vend} GROUP BY 1, 2, 3`, [tenant, metric, ...summarised, ...vendorParams]);
    await add(await sq("ordered"), "ordered_minor", group === "item");
    if (group !== "item") await countOrders(await sq("orders"));
    await add(await sq("received"), "received_minor");
    await add(await sq("invoiced"), "invoiced_minor");
  }
  const items = [...rows.values()].sort((a, b) => b.ordered_minor - a.ordered_minor || String(a.key).localeCompare(String(b.key)));
  const total = items.reduce((t, r) => ({ ordered_minor: t.ordered_minor + r.ordered_minor, received_minor: t.received_minor + r.received_minor, invoiced_minor: t.invoiced_minor + r.invoiced_minor }), { ordered_minor: 0, received_minor: 0, invoiced_minor: 0 });
  return { ...p, group, source: summarised.length ? "summary" : "live", summary_months: summarised.length, ...note(conv, base), items: items.map((r) => ({ ...r, share_percent: total.ordered_minor ? round1((r.ordered_minor / total.ordered_minor) * 100) : 0 })), total };
}

/** What is committed and not yet received: the value of the quantity still to come on orders that have been sent, by vendor and by month due. */
export async function commitments(db, tenantId, { vendor } = {}) {
  const tenant = Number(tenantId);
  const base = (await getSettings(db, tenant)).default_currency;
  const scope = await orderScope(db, tenant);
  const conv = converter(db, tenant, base);
  const rows = await queryAllAsync(
    db,
    `SELECT vd.code AS vendor, o.currency, o.number AS order_number, l.line_no, l.unit_price_minor, l.quantity, l.received_quantity,
            (SELECT MIN(COALESCE(s.confirmed_date, s.due_date)) FROM proc_order_schedules s WHERE s.order_line_id = l.id AND s.received_quantity < s.quantity) AS due
       FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id
      WHERE ${scope.sql} AND o.sent_at IS NOT NULL AND o.closed_at IS NULL AND l.received_quantity < l.quantity${vendor ? " AND vd.code = ?" : ""}`,
    [...scope.params, ...(vendor ? [String(vendor).trim().toUpperCase()] : [])]
  );
  const byVendor = new Map();
  const byMonth = new Map();
  let total = 0;
  for (const r of rows) {
    const open = Math.round((Number(r.quantity) - Number(r.received_quantity)) * Number(r.unit_price_minor));
    const value = await conv.to(open, r.currency, today());
    total += value;
    byVendor.set(r.vendor, (byVendor.get(r.vendor) || 0) + value);
    const month = r.due ? String(r.due).slice(0, 7) : "(no date)";
    byMonth.set(month, (byMonth.get(month) || 0) + value);
  }
  const sorted = (m) => [...m.entries()].map(([key, value_minor]) => ({ key, value_minor })).sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return { as_of: today(), ...note(conv, base), total_minor: total, lines: rows.length, by_vendor: sorted(byVendor).sort((a, b) => b.value_minor - a.value_minor), by_month_due: sorted(byMonth) };
}

// The price the same vendor was last given for the same item, in the same currency, on an earlier approved order (any department: it is a reference price,
// not a figure shown). One pass with a window function: a lookup per order line is quadratic and took seconds at a year of purchasing.
const lastPriceCte = (vendorFilter = false) => `WITH per_order AS (
    SELECT po.id AS order_id, pl.item_id, po.vendor_id, po.currency, po.approved_at, (array_agg(pl.unit_price_minor ORDER BY pl.id DESC))[1] AS price
      FROM proc_order_lines pl JOIN proc_orders po ON po.id = pl.order_id
     WHERE po.tenant_id = ? AND po.approved_at IS NOT NULL AND pl.item_id IS NOT NULL${vendorFilter ? " AND po.vendor_id = ?" : ""}
     GROUP BY po.id, pl.item_id, po.vendor_id, po.currency, po.approved_at
  ), last_prices AS (
    SELECT order_id, item_id, LAG(price) OVER (PARTITION BY item_id, vendor_id, currency ORDER BY approved_at, order_id) AS last_price FROM per_order
  )`;

/** Savings (and overspend) against the last price paid to the same vendor for the same item, and against the contract price an order line was priced from. */
export async function savings(db, tenantId, { from, to } = {}) {
  const tenant = Number(tenantId);
  const p = period({ from, to });
  const base = (await getSettings(db, tenant)).default_currency;
  const scope = await orderScope(db, tenant);
  const conv = converter(db, tenant, base);
  const rows = await queryAllAsync(
    db,
    `${lastPriceCte()}
     SELECT vd.code AS vendor, o.number AS order_number, o.currency, l.line_no, i.item_number, l.quantity, l.unit_price_minor, l.contract_price_minor,
            h.last_price
       FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN pdm_items i ON i.id = l.item_id
       LEFT JOIN last_prices h ON h.order_id = o.id AND h.item_id = l.item_id
      WHERE ${scope.sql} AND to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ? ORDER BY o.approved_at, l.id`,
    [tenant, ...scope.params, p.from, p.to]
  );
  const out = { vs_last: { saved_minor: 0, overspent_minor: 0, lines: 0 }, vs_contract: { saved_minor: 0, overspent_minor: 0, lines: 0 } };
  const lines = [];
  for (const r of rows) {
    for (const [basis, ref] of [["vs_last", r.last_price], ["vs_contract", r.contract_price_minor]]) {
      if (ref == null || Number(ref) <= 0) continue;
      const diff = await conv.to(Math.round((Number(ref) - Number(r.unit_price_minor)) * Number(r.quantity)), r.currency, p.to);
      out[basis].lines += 1;
      if (diff >= 0) out[basis].saved_minor += diff;
      else out[basis].overspent_minor += -diff;
      if (diff !== 0) lines.push({ basis, order: r.order_number, line_no: Number(r.line_no), vendor: r.vendor, item: r.item_number, quantity: Number(r.quantity), price_minor: Number(r.unit_price_minor), reference_minor: Number(ref), difference_minor: diff });
    }
  }
  lines.sort((a, b) => Math.abs(b.difference_minor) - Math.abs(a.difference_minor));
  return { ...p, ...note(conv, base), ...out, net_vs_last_minor: out.vs_last.saved_minor - out.vs_last.overspent_minor, net_vs_contract_minor: out.vs_contract.saved_minor - out.vs_contract.overspent_minor, biggest: lines.slice(0, 20) };
}

// ── Cycle times ───────────────────────────────────────────────────────────────

function stats(values) {
  const a = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { n: 0, average_days: null, median_days: null, p90_days: null };
  const at = (q) => a[Math.min(a.length - 1, Math.floor(q * (a.length - 1) + 0.5))];
  return { n: a.length, average_days: round1(a.reduce((s, x) => s + x, 0) / a.length), median_days: round1(at(0.5)), p90_days: round1(at(0.9)) };
}

/** How long each step takes (requisition to order, approval, dispatch, acknowledgement, first receipt) and where open orders are waiting now. */
export async function cycleTimes(db, tenantId, { from, to } = {}) {
  const tenant = Number(tenantId);
  const p = period({ from, to });
  const scope = await orderScope(db, tenant);
  const rows = await queryAllAsync(
    db,
    `SELECT o.id, o.created_at, o.submitted_at, o.approved_at, o.sent_at, o.acknowledged_at, o.source_kind, o.source_ref,
            (SELECT MIN(rc.received_at) FROM mes_purchase_receipts rc WHERE rc.order_id = o.id) AS first_received
       FROM proc_orders o WHERE ${scope.sql} AND to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?`,
    [...scope.params, p.from, p.to]
  );
  const steps = { requisition_to_order: [], order_approval: [], approval_to_dispatch: [], dispatch_to_acknowledgement: [], dispatch_to_first_receipt: [], order_to_first_receipt: [] };
  for (const r of rows) {
    if (r.source_kind === "REQUISITION" && r.source_ref) {
      const req = await queryOneAsync(db, "SELECT created_at FROM proc_requisitions WHERE tenant_id = ? AND number = ?", [tenant, r.source_ref]);
      if (req) steps.requisition_to_order.push(daysBetween(req.created_at, r.created_at));
    }
    if (r.submitted_at && r.approved_at) steps.order_approval.push(daysBetween(r.submitted_at, r.approved_at));
    if (r.approved_at && r.sent_at) steps.approval_to_dispatch.push(daysBetween(r.approved_at, r.sent_at));
    if (r.sent_at && r.acknowledged_at) steps.dispatch_to_acknowledgement.push(daysBetween(r.sent_at, r.acknowledged_at));
    if (r.sent_at && r.first_received) steps.dispatch_to_first_receipt.push(daysBetween(r.sent_at, r.first_received));
    if (r.created_at && r.first_received) steps.order_to_first_receipt.push(daysBetween(r.created_at, r.first_received));
  }
  // Where open orders stand now: not period bound.
  const open = await queryAllAsync(db, "SELECT o.status, o.workflow_id, o.updated_at FROM proc_orders o WHERE o.tenant_id = ? AND o.closed_at IS NULL", [tenant]);
  const waiting = new Map();
  const cache = new Map();
  for (const r of open) {
    if (r.workflow_id != null && !cache.has(r.workflow_id)) cache.set(r.workflow_id, await loadWorkflowAsync(db, tenant, r.workflow_id));
    const wf = cache.get(r.workflow_id);
    const label = wf?.statuses.find((s) => s.code === r.status)?.label || r.status;
    const w = waiting.get(label) || { status: label, orders: 0, ages: [] };
    w.orders += 1;
    w.ages.push(daysBetween(r.updated_at, today()));
    waiting.set(label, w);
  }
  return {
    ...p, orders: rows.length,
    steps: Object.fromEntries(Object.entries(steps).map(([k, vals]) => [k, stats(vals)])),
    waiting_now: [...waiting.values()].map((w) => ({ status: w.status, orders: w.orders, average_age_days: round1(w.ages.reduce((s, x) => s + x, 0) / w.ages.length), oldest_days: Math.max(...w.ages) })).sort((a, b) => b.average_age_days - a.average_age_days),
  };
}

// ── Vendor scorecards ─────────────────────────────────────────────────────────

const score = (value, n, scoreOf) => (n > 0 && value != null ? { value, score: Math.round(scoreOf(value)), n } : { value: null, score: null, n: 0 });

/** The scorecard of every vendor with orders in the period: on-time delivery, quality, price against contract or last price, clean invoices, acknowledgement. */
export async function scorecards(db, tenantId, { from, to, vendor } = {}) {
  const tenant = Number(tenantId);
  const p = period({ from, to });
  const settings = await getSettings(db, tenant);
  const scope = await orderScope(db, tenant);
  const only = vendor ? " AND vd.code = ?" : "";
  const onlyParams = vendor ? [String(vendor).trim().toUpperCase()] : [];
  const vendorId = vendor ? (await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = ?", [tenant, onlyParams[0]]))?.id ?? -1 : null;
  const byVendor = new Map();
  const slot = (code, name) => {
    if (!byVendor.has(code)) byVendor.set(code, { vendor: code, name, orders: 0, delivery: { on: 0, late: 0, daysLate: 0 }, received: 0, rejected: 0, returned: 0, acceptedLots: 0, decidedLots: 0, price: { paid: 0, ref: 0, lines: 0 }, invoices: { matched: 0, mismatch: 0, waived: 0, disputed: 0 }, ack: { sent: 0, quick: 0 } });
    return byVendor.get(code);
  };
  const orderRows = await queryAllAsync(db, `SELECT vd.code, vd.name, o.sent_at, o.acknowledged_at, o.mode FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE ${scope.sql} AND to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${only}`, [...scope.params, p.from, p.to, ...onlyParams]);
  for (const r of orderRows) {
    const s = slot(r.code, r.name);
    s.orders += 1;
    if (r.sent_at && r.mode !== "ERP") { s.ack.sent += 1; if (r.acknowledged_at && daysBetween(r.sent_at, r.acknowledged_at) <= 3) s.ack.quick += 1; }
  }
  const lineRows = await queryAllAsync(
    db,
    `${lastPriceCte(vendorId != null)}
     SELECT vd.code, vd.name, l.id, l.quantity, l.received_quantity, l.unit_price_minor, l.contract_price_minor,
            (SELECT MAX(s.due_date) FROM proc_order_schedules s WHERE s.order_line_id = l.id) AS due,
            (SELECT MAX(to_char(rc.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM mes_purchase_receipts rc WHERE rc.order_line_id = l.id) AS last_received,
            h.last_price
       FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id
       LEFT JOIN last_prices h ON h.order_id = o.id AND h.item_id = l.item_id
      WHERE ${scope.sql} AND l.item_id IS NOT NULL AND to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${only}`,
    [tenant, ...(vendorId != null ? [vendorId] : []), ...scope.params, p.from, p.to, ...onlyParams]
  );
  for (const r of lineRows) {
    const s = slot(r.code, r.name);
    const full = Number(r.received_quantity) >= Number(r.quantity) - EPS;
    if (r.due) {
      if (full && r.last_received) {
        const late = daysBetween(r.due, r.last_received);
        if (late <= 0) s.delivery.on += 1;
        else { s.delivery.late += 1; s.delivery.daysLate += late; }
      } else if (today() > r.due) { s.delivery.late += 1; s.delivery.daysLate += daysBetween(r.due, today()); }
    }
    const ref = r.contract_price_minor != null ? Number(r.contract_price_minor) : r.last_price != null ? Number(r.last_price) : null;
    if (ref && ref > 0) {
      s.price.paid += Number(r.unit_price_minor) * Number(r.quantity);
      s.price.ref += ref * Number(r.quantity);
      s.price.lines += 1;
    }
  }
  const receipts = await queryAllAsync(db, `SELECT vd.code, vd.name, SUM(rc.quantity) AS q FROM mes_purchase_receipts rc JOIN proc_orders o ON o.id = rc.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE ${scope.sql} AND to_char(rc.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${only} GROUP BY 1, 2`, [...scope.params, p.from, p.to, ...onlyParams]);
  for (const r of receipts) slot(r.code, r.name).received += Number(r.q);
  const inspections = await queryAllAsync(db, `SELECT vd.code, vd.name, x.status, COUNT(*) AS c, SUM(x.quantity) AS q FROM proc_receipt_inspections x JOIN proc_orders o ON o.id = x.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE ${scope.sql} AND x.status <> 'PENDING' AND to_char(x.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${only} GROUP BY 1, 2, 3`, [...scope.params, p.from, p.to, ...onlyParams]);
  for (const r of inspections) {
    const s = slot(r.code, r.name);
    s.decidedLots += Number(r.c);
    if (r.status === "REJECTED") s.rejected += Number(r.q); else s.acceptedLots += Number(r.c);
  }
  const returns = await queryAllAsync(db, `SELECT vd.code, vd.name, SUM(rl.quantity) AS q FROM proc_returns r JOIN proc_return_lines rl ON rl.return_id = r.id JOIN proc_orders o ON o.id = r.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE ${scope.sql} AND r.status IN ('SHIPPED', 'CLOSED') AND r.inspection_id IS NULL AND to_char(r.shipped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') BETWEEN ? AND ?${only} GROUP BY 1, 2`, [...scope.params, p.from, p.to, ...onlyParams]);
  for (const r of returns) slot(r.code, r.name).returned += Number(r.q);
  const access = await listFilter(db, { tenantId: tenant, resource: PR.analytics, objectType: INVOICE_OBJECT, orgColumn: "inv.organization_id", idColumn: "inv.id" });
  const invoices = await queryAllAsync(db, `SELECT vd.code, vd.name, inv.match_status, inv.site_status, COUNT(*) AS c FROM proc_invoices inv JOIN mes_vendors vd ON vd.id = inv.vendor_id WHERE inv.tenant_id = ? AND inv.status <> 'CANCELLED' AND inv.invoice_date BETWEEN ? AND ?${only}${access ? ` AND ${access.sql}` : ""} GROUP BY 1, 2, 3, 4`, [tenant, p.from, p.to, ...onlyParams, ...(access ? access.params : [])]);
  for (const r of invoices) {
    const s = slot(r.code, r.name);
    if (r.match_status === "MATCHED") s.invoices.matched += Number(r.c);
    else if (r.match_status === "MISMATCH") s.invoices.mismatch += Number(r.c);
    else if (r.match_status === "WAIVED") s.invoices.waived += Number(r.c);
    if (r.site_status === "DISPUTED" || r.site_status === "RESOLVED") s.invoices.disputed += Number(r.c);
  }
  const weights = settings.scorecard_weights;
  const items = [];
  for (const s of byVendor.values()) {
    const dn = s.delivery.on + s.delivery.late;
    const badQty = s.rejected + s.returned;
    const invoiceN = s.invoices.matched + s.invoices.mismatch + s.invoices.waived;
    const variance = s.price.ref > 0 ? ((s.price.paid - s.price.ref) / s.price.ref) * 100 : null;
    const metrics = {
      delivery: { ...score(dn ? s.delivery.on / dn : null, dn, (x) => x * 100), average_days_late: s.delivery.late ? round1(s.delivery.daysLate / s.delivery.late) : 0, on_time: s.delivery.on, late: s.delivery.late },
      quality: { ...score(s.received > 0 ? clamp(1 - badQty / s.received, 0, 1) : null, s.received > 0 ? 1 : 0, (x) => x * 100), received: round1(s.received), rejected: round1(s.rejected), returned: round1(s.returned), lots_inspected: s.decidedLots, lots_accepted: s.acceptedLots },
      price: { ...score(variance == null ? null : round1(variance), s.price.lines, (x) => clamp(100 - x * 5, 0, 100)), unit: "percent above the reference (contract, else last price)" },
      invoices: { ...score(invoiceN ? s.invoices.matched / invoiceN : null, invoiceN, (x) => x * 100), matched: s.invoices.matched, mismatched: s.invoices.mismatch, waived: s.invoices.waived, disputed_by_plant: s.invoices.disputed },
      acknowledgement: { ...score(s.ack.sent ? s.ack.quick / s.ack.sent : null, s.ack.sent, (x) => x * 100), sent: s.ack.sent, within_3_days: s.ack.quick },
    };
    let weighted = 0;
    let total = 0;
    for (const [k, m] of Object.entries(metrics)) if (m.score != null && weights[k] > 0) { weighted += m.score * weights[k]; total += weights[k]; }
    items.push({ vendor: s.vendor, name: s.name, orders: s.orders, score: total ? Math.round(weighted / total) : null, metrics });
  }
  items.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.vendor.localeCompare(b.vendor));
  items.forEach((x, i) => { x.rank = x.score == null ? null : i + 1; });
  return { ...p, weights, items };
}

/** A vendor's score month by month, for the last `months` months. */
export async function vendorTrend(db, tenantId, vendorRef, { months = 12 } = {}) {
  const tenant = Number(tenantId);
  const code = String(vendorRef ?? "").trim().toUpperCase();
  const vendor = await queryOneAsync(db, "SELECT code, name FROM mes_vendors WHERE tenant_id = ? AND code = ?", [tenant, code]);
  if (!vendor) throw procurementNotFound("Vendor", vendorRef);
  const n = v.wholeNumber(months, { label: "months", min: 1, max: 36, fail: bad });
  const series = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const start = d.toISOString().slice(0, 10);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    const card = (await scorecards(db, tenant, { from: start, to: end, vendor: code })).items[0];
    series.push({ month: start.slice(0, 7), orders: card?.orders ?? 0, score: card?.score ?? null, delivery: card?.metrics.delivery.score ?? null, quality: card?.metrics.quality.score ?? null, price: card?.metrics.price.score ?? null, invoices: card?.metrics.invoices.score ?? null });
  }
  return { vendor: vendor.code, name: vendor.name, months: series };
}

// ── Lookups for an assistant ──────────────────────────────────────────────────

/** Everything bought for a work order: requisitions raised from its shortages, sourcing events, and orders (outside processing and orders made from those requisitions). */
export async function onOrderForWorkOrder(db, tenantId, workOrder) {
  const tenant = Number(tenantId);
  const key = String(workOrder ?? "").trim();
  const wo = /^[0-9]+$/.test(key) ? await queryOneAsync(db, "SELECT id, number, status FROM mes_work_orders WHERE id = ? AND tenant_id = ?", [Number(key), tenant]) : await queryOneAsync(db, "SELECT id, number, status FROM mes_work_orders WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!wo) throw procurementNotFound("Work order", workOrder);
  const scope = await orderScope(db, tenant, "o", { live: false });
  const orders = await queryAllAsync(
    db,
    `SELECT DISTINCT o.id, o.number, o.status, o.currency, o.total_minor, o.sent_at, vd.code AS vendor
       FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id
      WHERE ${scope.sql} AND (o.id IN (SELECT l.order_id FROM proc_order_lines l JOIN proc_outside_ops oo ON oo.order_line_id = l.id WHERE oo.work_order_id = ?)
         OR o.source_ref IN (SELECT number FROM proc_requisitions WHERE tenant_id = ? AND work_order_id = ?)) ORDER BY o.number`,
    [...scope.params, wo.id, tenant, wo.id]
  );
  const lines = orders.length
    ? await queryAllAsync(
        db,
        `SELECT o.number AS order_number, l.line_no, i.item_number, l.quantity, l.received_quantity,
                (SELECT MIN(COALESCE(s.confirmed_date, s.due_date)) FROM proc_order_schedules s WHERE s.order_line_id = l.id AND s.received_quantity < s.quantity) AS due
           FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id LEFT JOIN pdm_items i ON i.id = l.item_id
          WHERE o.id IN (${orders.map(() => "?").join(",")}) ORDER BY o.number, l.line_no`,
        orders.map((o) => o.id)
      )
    : [];
  const requisitions = await queryAllAsync(db, "SELECT number, title, status, total_minor, currency FROM proc_requisitions WHERE tenant_id = ? AND work_order_id = ? AND is_template = false ORDER BY number", [tenant, wo.id]);
  const sourcing = await queryAllAsync(db, "SELECT number, title, status FROM mes_sourcing_events WHERE tenant_id = ? AND work_order_id = ? ORDER BY number", [tenant, wo.id]);
  const outside = await queryAllAsync(db, `SELECT o.number AS order_number, op.code AS operation, i.item_number,
      COALESCE((SELECT SUM(quantity) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'OUT'), 0) AS sent,
      COALESCE((SELECT SUM(quantity + rejected) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'IN'), 0) AS back
    FROM proc_outside_ops oo JOIN proc_order_lines l ON l.id = oo.order_line_id JOIN proc_orders o ON o.id = l.order_id JOIN mes_work_order_operations op ON op.id = oo.work_order_operation_id JOIN pdm_items i ON i.id = l.item_id WHERE oo.work_order_id = ? AND o.tenant_id = ?`, [wo.id, tenant]);
  return {
    work_order: wo.number, status: wo.status, requisitions: requisitions.map((r) => ({ number: r.number, title: r.title, status: r.status, total_minor: Number(r.total_minor), currency: r.currency })),
    sourcing_events: sourcing, orders: orders.map((o) => ({ number: o.number, vendor: o.vendor, status: o.status, currency: o.currency, total_minor: Number(o.total_minor), sent: Boolean(o.sent_at) })),
    open_lines: lines.filter((l) => Number(l.received_quantity) < Number(l.quantity) - EPS).map((l) => ({ order: l.order_number, line_no: Number(l.line_no), item: l.item_number, ordered: Number(l.quantity), received: Number(l.received_quantity), due: l.due || null })),
    outside_processing: outside.map((o) => ({ order: o.order_number, operation: o.operation, item: o.item_number, sent: Number(o.sent), back_or_spoiled: Number(o.back), at_vendor: Math.round((Number(o.sent) - Number(o.back)) * 10000) / 10000 })),
  };
}

/** Who can supply an item, cheapest first: the vendor's executed in-date contract price, else its last order price, in the default currency. Blocked or unqualified vendors are shown, not ranked. */
export async function cheapestVendors(db, tenantId, itemRef) {
  const tenant = Number(tenantId);
  const key = String(itemRef ?? "").trim();
  const item = /^[0-9]+$/.test(key) ? await queryOneAsync(db, "SELECT id, item_number, name FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), tenant]) : await queryOneAsync(db, "SELECT id, item_number, name FROM pdm_items WHERE lower(item_number) = lower(?) AND tenant_id = ?", [key, tenant]);
  if (!item) throw procurementNotFound("Item", itemRef);
  const base = (await getSettings(db, tenant)).default_currency;
  const conv = converter(db, tenant, base);
  const scope = await orderScope(db, tenant);
  const vendors = await queryAllAsync(
    db,
    `SELECT DISTINCT vd.id, vd.code, vd.name, vd.status FROM mes_vendors vd WHERE vd.tenant_id = ? AND (
       vd.id IN (SELECT vendor_id FROM proc_vendor_items WHERE item_id = ? AND tenant_id = ?)
       OR vd.id IN (SELECT vendor_id FROM proc_vendor_catalogue WHERE item_id = ? AND tenant_id = ?)
       OR vd.id IN (SELECT a.vendor_id FROM mes_purchase_agreements a JOIN proc_agreement_lines al ON al.agreement_id = a.id WHERE al.item_id = ? AND a.status = 'EXECUTED')
       OR vd.id IN (SELECT o.vendor_id FROM proc_orders o JOIN proc_order_lines l ON l.order_id = o.id WHERE l.item_id = ? AND o.tenant_id = ?))`,
    [tenant, item.id, tenant, item.id, tenant, item.id, item.id, tenant]
  );
  const out = [];
  for (const vd of vendors) {
    const listed = await queryOneAsync(db, "SELECT status FROM proc_vendor_items WHERE tenant_id = ? AND vendor_id = ? AND item_id = ?", [tenant, vd.id, item.id]);
    const contract = await queryOneAsync(db, "SELECT al.unit_price, a.currency, a.number FROM proc_agreement_lines al JOIN mes_purchase_agreements a ON a.id = al.agreement_id WHERE a.vendor_id = ? AND al.item_id = ? AND a.status = 'EXECUTED' AND (a.valid_to IS NULL OR a.valid_to >= ?) AND (a.valid_from IS NULL OR a.valid_from <= ?) ORDER BY a.id DESC LIMIT 1", [vd.id, item.id, today(), today()]);
    const last = await queryOneAsync(db, `SELECT l.unit_price_minor, o.currency, o.number FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id WHERE ${scope.sql} AND o.vendor_id = ? AND l.item_id = ? ORDER BY o.approved_at DESC LIMIT 1`, [...scope.params, vd.id, item.id]);
    const holds = await vendorHolds(db, tenant, vd.id, { itemIds: [item.id] });
    const listPrice = contract ? null : await currentListPrice(db, tenant, vd.id, item.id);
    const source = contract ? { kind: "contract", ref: contract.number, currency: contract.currency, minor: toMinor(contract.unit_price, contract.currency) } : listPrice ? { kind: "vendor catalogue", ref: listPrice.vendor_part_number || null, currency: listPrice.currency, minor: Number(listPrice.unit_price_minor) } : last ? { kind: "last order", ref: last.number, currency: last.currency, minor: Number(last.unit_price_minor) } : null;
    const usable = vd.status === "QUALIFIED" && listed?.status !== "BLOCKED" && !holds.length;
    out.push({ vendor: vd.code, name: vd.name, status: vd.status, approved_list: listed?.status || null, usable, holds, price_source: source ? source.kind : null, price_ref: source?.ref || null, currency: source?.currency || null, unit_price_minor: source?.minor ?? null, unit_price_default_minor: source ? await conv.to(source.minor, source.currency, today()) : null });
  }
  out.sort((a, b) => Number(b.usable) - Number(a.usable) || (a.unit_price_default_minor ?? Infinity) - (b.unit_price_default_minor ?? Infinity) || a.vendor.localeCompare(b.vendor));
  return { item: item.item_number, name: item.name, ...note(conv, base), vendors: out, cheapest: out.find((o) => o.usable && o.unit_price_default_minor != null)?.vendor ?? null };
}

// ── Trace ─────────────────────────────────────────────────────────────────────

/** An order and everything linked to it, both ways: what it came from, what was received, inspected, returned, invoiced and paid, and the work orders it serves. */
export async function traceOrder(db, tenantId, orderRef) {
  const tenant = Number(tenantId);
  const key = String(orderRef ?? "").trim();
  const scope = await orderScope(db, tenant, "o", { live: false });
  const filter = /^[0-9]+$/.test(key) ? "o.id = ?" : "o.number = ?";
  const order = await queryOneAsync(db, `SELECT o.*, vd.code AS vendor_code FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE ${scope.sql} AND ${filter}`, [...scope.params, /^[0-9]+$/.test(key) ? Number(key) : key.toUpperCase()]);
  if (!order) throw procurementNotFound("Purchase order", orderRef);
  const nodes = [{ type: "purchase_order", ref: order.number, status: order.status, vendor: order.vendor_code }];
  const links = [];
  const link = (from, to, kind) => links.push({ from, to, kind });
  const self = { type: "purchase_order", ref: order.number };
  if (order.source_kind === "REQUISITION" && order.source_ref) {
    nodes.push({ type: "requisition", ref: order.source_ref });
    link({ type: "requisition", ref: order.source_ref }, self, "ordered as");
    const req = await queryOneAsync(db, "SELECT source_kind, source_ref FROM proc_requisitions WHERE tenant_id = ? AND number = ?", [tenant, order.source_ref]);
    if (req?.source_kind === "SHORTAGE" && req.source_ref) { nodes.push({ type: "work_order", ref: req.source_ref }); link({ type: "work_order", ref: req.source_ref }, { type: "requisition", ref: order.source_ref }, "short of material for"); }
  }
  if (order.agreement_id) {
    const a = await queryOneAsync(db, "SELECT number, kind FROM mes_purchase_agreements WHERE id = ?", [order.agreement_id]);
    if (a) { nodes.push({ type: a.kind === "CONTRACT" ? "contract" : "agreement", ref: a.number }); link({ type: a.kind === "CONTRACT" ? "contract" : "agreement", ref: a.number }, self, a.kind === "CONTRACT" ? "released as" : "awarded as"); }
  }
  const outside = await queryAllAsync(db, "SELECT w.number AS wo, op.code FROM proc_outside_ops oo JOIN proc_order_lines l ON l.id = oo.order_line_id JOIN mes_work_orders w ON w.id = oo.work_order_id JOIN mes_work_order_operations op ON op.id = oo.work_order_operation_id WHERE l.order_id = ?", [order.id]);
  for (const o of outside) { nodes.push({ type: "work_order", ref: o.wo, operation: o.code }); link(self, { type: "work_order", ref: o.wo }, `does operation ${o.code} of`); }
  const receipts = await queryAllAsync(db, "SELECT rc.id, rc.quantity, lt.lot_number, i.item_number FROM mes_purchase_receipts rc JOIN pdm_items i ON i.id = rc.item_id LEFT JOIN mes_lots lt ON lt.id = rc.lot_id WHERE rc.order_id = ? ORDER BY rc.id", [order.id]);
  for (const r of receipts) {
    nodes.push({ type: "receipt", ref: `R${r.id}`, item: r.item_number, quantity: Number(r.quantity) });
    link(self, { type: "receipt", ref: `R${r.id}` }, "received as");
    if (r.lot_number) { nodes.push({ type: "lot", ref: r.lot_number, item: r.item_number }); link({ type: "receipt", ref: `R${r.id}` }, { type: "lot", ref: r.lot_number }, "created lot"); }
  }
  const inspections = await queryAllAsync(db, "SELECT x.id, x.status, x.lot_number, x.quality_issue_ref FROM proc_receipt_inspections x WHERE x.order_id = ? ORDER BY x.id", [order.id]);
  for (const x of inspections) {
    nodes.push({ type: "inspection", ref: `I${x.id}`, status: x.status });
    if (x.lot_number) link({ type: "lot", ref: x.lot_number }, { type: "inspection", ref: `I${x.id}` }, "inspected as");
    if (x.quality_issue_ref) { nodes.push({ type: "quality_issue", ref: x.quality_issue_ref }); link({ type: "inspection", ref: `I${x.id}` }, { type: "quality_issue", ref: x.quality_issue_ref }, "raised"); }
  }
  for (const r of await queryAllAsync(db, "SELECT number, status FROM proc_returns WHERE order_id = ? ORDER BY id", [order.id])) { nodes.push({ type: "return", ref: r.number, status: r.status }); link(self, { type: "return", ref: r.number }, "partly returned in"); }
  for (const i of await queryAllAsync(db, "SELECT DISTINCT inv.number, inv.status, inv.payment_reference FROM proc_invoices inv JOIN proc_invoice_lines il ON il.invoice_id = inv.id WHERE il.order_id = ? AND inv.status <> 'CANCELLED' ORDER BY inv.number", [order.id])) { nodes.push({ type: "invoice", ref: i.number, status: i.status, payment_reference: i.payment_reference || null }); link(self, { type: "invoice", ref: i.number }, "invoiced in"); }
  return { order: order.number, nodes, links };
}

// ── Stored summaries ──────────────────────────────────────────────────────────

/** Which months are summarised, when, and whether the summary answers by default for this customer. */
export async function summaryStatus(db, tenantId) {
  const tenant = Number(tenantId);
  return { months: await builtMonths(db, tenant), used_by_default: await bigEnough(db, tenant), default_from_orders: Number(process.env.PROC_SUMMARY_MIN_ORDERS || 100000) };
}

/** Rebuilds the summary for every settled month (or just `months` when given): use after a late change to an old order, receipt or invoice. */
export async function rebuildSummaries(db, tenantId, { months } = {}) {
  const tenant = Number(tenantId);
  const scope = await orderScope(db, tenant, "o", { unrestricted: true });
  let list = Array.isArray(months) ? months.map((m) => String(m)) : [];
  for (const m of list) if (!/^\d{4}-\d{2}$/.test(m)) throw bad("months must be like 2026-03");
  if (!list.length) {
    const first = (await queryOneAsync(db, "SELECT MIN(to_char(approved_at AT TIME ZONE 'UTC', 'YYYY-MM')) AS m FROM proc_orders WHERE tenant_id = ? AND approved_at IS NOT NULL", [tenant]))?.m;
    if (first) {
      const last = lastSettledMonth();
      for (let m = first; m <= last; m = nextMonth(m)) list.push(m);
    }
  }
  const built = await ensureMonths(db, tenant, list, scope, { force: true });
  return { rebuilt: built, months: built.length };
}
