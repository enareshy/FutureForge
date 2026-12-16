// The material outlook: for each stock-controlled material line an operation consumes, what is required, issued and on hand, and what purchasing has on the way
// (open purchase order schedules, outside-processing lines, and optionally approved requisitions), with the date the material will be available and the risks.
// Purchasing is read only when the Procurement module is licensed for the customer; otherwise the outlook is stock only. Start enforcement on the shop floor is not
// touched: this only says whether material will be there.
import { queryAllAsync, queryOneAsync } from "../../../db-async.js";
import { loadWorkflowAsync, statusKind } from "../../change/process.js";
import { moduleLicenseDecision } from "../../deployment/module-licenses.js";
import { getPlanningSettings } from "./settings.js";

const EPS = 1e-9;
const num = (x) => Number(x ?? 0);
const dateOf = (instant) => (instant instanceof Date ? instant.toISOString() : String(instant)).slice(0, 10);
const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const DEAD_STATUSES = new Set(["CANCELLED", "REJECTED"]);

/** Stock allocated to work orders in the order the caller asks (earliest need first); calculated for one run, never stored. */
export function createAllocationLedger() {
  const used = new Map();
  const promised = new Map(); // incoming supply already promised to an earlier work order in this run, by supply id
  const cache = new Map(); // facts that do not change inside one run (stock, supply, settings), kept so 200 operations do not ask 200 times
  return {
    cache,
    /** How much of a supply line is still free after what earlier requests in this run were promised. */
    supplyLeft(uid, quantity) { return Math.max(0, num(quantity) - (promised.get(uid) || 0)); },
    promise(uid, quantity) { promised.set(uid, (promised.get(uid) || 0) + num(quantity)); },
    /** How much of `onHand` this request gets after what was already given to earlier requests for the same item. */
    take(itemId, onHand, wanted) {
      const key = Number(itemId);
      const left = Math.max(0, num(onHand) - (used.get(key) || 0));
      const got = Math.max(0, Math.min(left, num(wanted)));
      used.set(key, (used.get(key) || 0) + got);
      return got;
    },
  };
}

const cached = async (ledger, key, load) => {
  if (!ledger) return load();
  if (!ledger.cache.has(key)) ledger.cache.set(key, await load());
  return ledger.cache.get(key);
};

/** Stock of an item that can be used: not in quarantine, never below zero. */
export async function onHandOf(db, tenant, itemId) {
  return Math.max(0, num((await queryOneAsync(db, "SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND item_id = ? AND (lot_id IS NULL OR lot_id IN (SELECT id FROM mes_lots WHERE status = 'AVAILABLE'))", [Number(tenant), Number(itemId)])).q));
}

async function isLive(db, tenant, order, cache) {
  if (!order.sent_at || order.closed_at) return false;
  if (order.workflow_id != null) {
    if (!cache.has(order.workflow_id)) cache.set(order.workflow_id, await loadWorkflowAsync(db, tenant, order.workflow_id));
    const kind = cache.get(order.workflow_id) ? statusKind(cache.get(order.workflow_id), order.status) : "";
    if (kind === "closed-negative" || kind === "done") return false;
  }
  return !DEAD_STATUSES.has(String(order.status).toUpperCase());
}

export async function purchaseSupply(db, tenant, itemId, { today, buffer }) {
  const rows = await queryAllAsync(
    db,
    `SELECT o.id AS order_id, o.number, o.sent_at, o.closed_at, o.status, o.workflow_id, vd.status AS vendor_status, l.id AS line_id, l.quantity, l.received_quantity, l.operation_ref
       FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id
      WHERE l.tenant_id = ? AND l.item_id = ? AND o.sent_at IS NOT NULL ORDER BY o.id`,
    [tenant, Number(itemId)]
  );
  const cache = new Map();
  const live = [];
  for (const r of rows) {
    if (!(await isLive(db, tenant, r, cache))) continue;
    if (num(r.quantity) - num(r.received_quantity) > EPS) live.push(r);
  }
  const schedules = new Map();
  if (live.length) {
    for (const s of await queryAllAsync(db, `SELECT order_line_id, due_date, confirmed_date, quantity, received_quantity, shipped_at, expected_at FROM proc_order_schedules WHERE order_line_id IN (${live.map(() => "?").join(",")}) ORDER BY due_date, id`, live.map((r) => r.line_id))) {
      if (!schedules.has(Number(s.order_line_id))) schedules.set(Number(s.order_line_id), []);
      schedules.get(Number(s.order_line_id)).push({ due: s.due_date, confirmed: s.confirmed_date, open: num(s.quantity) - num(s.received_quantity), shipped: Boolean(s.shipped_at), expected: s.expected_at || null });
    }
  }
  const out = [];
  for (const r of live) {
    const open = num(r.quantity) - num(r.received_quantity);
    const mine = (schedules.get(Number(r.line_id)) || []).filter((s) => s.open > EPS);
    const source = r.operation_ref ? "OUTSIDE_PROCESSING" : "PURCHASE_ORDER";
    const hold = r.vendor_status !== "QUALIFIED";
    const parts = mine.length ? mine : [{ due: null, confirmed: null, open }];
    for (const s of parts) {
      let expectedDate = null;
      let dateBasis = "none";
      // A delivery that has left the supplier is in transit: it counts on the date the carrier is expected, and it is not "unconfirmed".
      if (s.shipped && (s.expected || s.confirmed)) { expectedDate = String(s.expected || s.confirmed).slice(0, 10); dateBasis = "in transit"; }
      else if (s.confirmed) { expectedDate = String(s.confirmed).slice(0, 10); dateBasis = "confirmed"; }
      else if (s.due) { expectedDate = buffer > 0 ? addDays(String(s.due).slice(0, 10), buffer) : String(s.due).slice(0, 10); dateBasis = buffer > 0 ? "buffered" : "due"; }
      const risks = [];
      if (expectedDate && expectedDate < today) risks.push("late");
      if (!s.confirmed && !s.shipped) risks.push("unconfirmed");
      if (hold) risks.push("vendor on hold");
      out.push({ uid: `${source}:${r.number}:${r.line_id}:${out.length}`, source, ref: r.number, quantity: s.open, expectedDate, dateBasis, risks, ...(s.shipped ? { inTransit: true } : {}) });
    }
  }
  return out;
}

export async function requisitionSupply(db, tenant, itemId, { excludeOutside = false } = {}) {
  const rows = await queryAllAsync(
    db,
    `SELECT r.number, l.quantity FROM proc_requisition_lines l JOIN proc_requisitions r ON r.id = l.requisition_id
      WHERE r.tenant_id = ? AND r.is_template = false AND r.approved_at IS NOT NULL AND r.status NOT IN ('CANCELLED', 'REJECTED') AND l.item_id = ?
        AND NOT EXISTS (SELECT 1 FROM proc_order_lines ol WHERE ol.requisition_line_id = l.id)${excludeOutside ? " AND l.operation_ref = ''" : ""} ORDER BY r.id`,
    [tenant, Number(itemId)]
  );
  return rows.map((r, i) => ({ uid: `REQUISITION:${r.number}:${i}`, source: "REQUISITION", ref: r.number, quantity: num(r.quantity), expectedDate: null, dateBasis: "none", risks: ["requisition not ordered"] }));
}

/**
 * @returns {{ status: "ready"|"expected"|"at_risk"|"short"|"not_checked", availableBy: string|null, purchasingAvailable: boolean, notes: string[],
 *   lines: Array<{ item, required, issued, onHand, allocated, shortfall, availableBy, status, supply, risks }> }}
 */
export async function materialOutlook(db, tenantId, workOrder, op, { asOf = new Date(), ledger = null } = {}) {
  const tenant = Number(tenantId);
  const lines = await cached(ledger, `lines:${op.plan_operation_id}`, () => queryAllAsync(
    db,
    `SELECT l.child_object_id, l.quantity, i.id AS item_id
       FROM mes_operation_materials m JOIN bom_lines l ON l.id = m.bom_line_id
       JOIN pdm_items i ON i.tenant_id = l.tenant_id AND lower(i.item_number) = lower(l.child_object_id)
       JOIN mes_item_tracking t ON t.item_id = i.id AND t.stock_controlled = true
      WHERE m.operation_id = ?`,
    [op.plan_operation_id]
  ));
  if (!lines.length) return { status: "not_checked", availableBy: null, purchasingAvailable: false, notes: [], lines: [] };
  const purchasing = await cached(ledger, "purchasing", async () => (await moduleLicenseDecision(db, tenant, "procurement")).allowed);
  const settings = await cached(ledger, "settings", () => getPlanningSettings(db, tenant));
  const today = dateOf(asOf);
  const out = [];
  for (const l of lines) {
    const required = num(l.quantity) * num(workOrder.quantity);
    const issued = num((await queryOneAsync(db, "SELECT COALESCE(-SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND work_order_id = ? AND item_id = ? AND kind IN ('ISSUE', 'RETURN')", [tenant, workOrder.id, l.item_id])).q);
    const onHand = await cached(ledger, `onhand:${l.item_id}`, () => onHandOf(db, tenant, l.item_id));
    const held = await cached(ledger, `held:${l.item_id}`, async () => num((await queryOneAsync(db, "SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND item_id = ? AND lot_id IN (SELECT id FROM mes_lots WHERE status = 'QUARANTINED')", [tenant, l.item_id])).q));
    const need = Math.max(0, required - issued);
    const allocated = need <= EPS ? 0 : ledger ? ledger.take(l.item_id, onHand, need) : Math.min(onHand, need);
    let remaining = Math.max(0, need - allocated);
    const supply = [];
    if (remaining > EPS && purchasing) {
      supply.push(...(await cached(ledger, `supply:${l.item_id}`, async () => [...(await purchaseSupply(db, tenant, l.item_id, { today, buffer: settings.no_date_buffer_days })), ...(settings.count_requisitions ? await requisitionSupply(db, tenant, l.item_id) : [])])));
    }
    // Dated supply first (earliest date first), then supply with no date.
    const ordered = [...supply].sort((a, b) => (a.expectedDate && b.expectedDate ? a.expectedDate.localeCompare(b.expectedDate) : a.expectedDate ? -1 : b.expectedDate ? 1 : 0));
    let availableBy = null;
    const used = [];
    let covered = remaining <= EPS;
    for (const s of ordered) {
      if (covered) break;
      const free = ledger ? ledger.supplyLeft(s.uid, s.quantity) : s.quantity; // a purchase order is promised once within a run
      if (free <= EPS) continue;
      const take = Math.min(free, remaining);
      if (ledger) ledger.promise(s.uid, take);
      used.push(s);
      remaining -= take;
      if (remaining <= EPS) { covered = true; availableBy = s.expectedDate; }
    }
    const shortfall = covered ? 0 : Math.max(0, remaining);
    const risks = [...new Set(used.flatMap((s) => s.risks))];
    let status;
    if (need <= EPS || (covered && !used.length)) status = "ready";
    else if (!covered) {
      status = "short";
      if (!supply.length && purchasing) risks.push("nothing on order");
      if (held > EPS) risks.push("in inspection");
    } else status = risks.length || availableBy == null ? "at_risk" : "expected";
    out.push({ item: l.child_object_id, required, issued, onHand, allocated, shortfall, availableBy: status === "ready" ? null : availableBy, status, supply, risks });
  }
  const rank = ["ready", "expected", "at_risk", "short"];
  const status = out.length ? rank[Math.max(...out.map((o) => rank.indexOf(o.status)))] : "not_checked";
  const dated = out.map((o) => o.availableBy).filter(Boolean);
  const availableBy = status === "expected" && dated.length ? dated.sort().at(-1) : null;
  const notes = out.filter((o) => o.status !== "ready").map((o) => {
    const refs = [...new Set(o.supply.map((s) => s.ref))].join(", ");
    if (o.status === "short") return `material ${o.item}: short by ${o.shortfall}${refs ? ` (on order ${refs})` : ", nothing on order"}`;
    return o.availableBy ? `material ${o.item}: expected ${o.availableBy} on ${refs}` : `material ${o.item}: ${refs} has no date`;
  });
  return { status, availableBy, purchasingAvailable: purchasing, notes, lines: out };
}
