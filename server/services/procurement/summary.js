// Stored spend summaries. Spend over a year of orders is normally computed from the order lines each time; over hundreds of thousands of orders a year that is
// slow, so whole months that ended long enough ago are summarised once (by month, metric, vendor, item, department and currency) and the spend figures add the
// summary rows to a live read of the recent weeks. The summary holds what the live read would have found at build time; a month is rebuilt on request after a
// late change (a cancelled old order, a receipt booked late). It is used for callers who may see everything; anyone limited to some departments or records is
// answered live. The answer says which source it came from.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";

const SETTLE_DAYS = 45;
const monthOf = (d) => d.toISOString().slice(0, 7);

/** The last month that may be taken from the summary: it ended more than SETTLE_DAYS ago. */
export function lastSettledMonth(now = new Date()) {
  const cutoff = new Date(now.getTime() - SETTLE_DAYS * 86400000);
  // the month before the cutoff's month is wholly past the cutoff only if the cutoff is beyond its end; the month of the cutoff itself is not
  return monthOf(new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() - 1, 1)));
}

export const nextMonth = (m) => { const [y, mo] = m.split("-").map(Number); return monthOf(new Date(Date.UTC(y, mo, 1))); };

/** The whole months inside [from, to] that the summary may answer, and the live ranges left on either side. */
export function splitPeriod(from, to, now = new Date()) {
  const settled = lastSettledMonth(now);
  let first = from.slice(0, 7);
  if (from.slice(8, 10) !== "01") first = nextMonth(first);
  let last = to.slice(0, 7);
  const endOfLast = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 0)).toISOString().slice(0, 10);
  if (to < endOfLast) last = monthOf(new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - 2, 1)));
  if (last > settled) last = settled;
  if (first > last) return { months: [], live: [[from, to]] };
  const months = [];
  for (let m = first; m <= last; m = nextMonth(m)) months.push(m);
  const start = `${first}-01`;
  const end = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const live = [];
  if (from < start) live.push([from, new Date(Date.parse(`${start}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)]);
  if (to > end) live.push([new Date(Date.parse(`${end}T00:00:00Z`) + 86400000).toISOString().slice(0, 10), to]);
  return { months, live };
}

const KEY = "COALESCE(i.item_number, l.description, '(service)')";
const LABEL = "COALESCE(i.name, l.description, '(service)')";

async function buildMonth(db, tenant, month, scope) {
  const t = Number(tenant);
  const base = `FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id LEFT JOIN pdm_items i ON i.id = l.item_id`;
  const cols = "tenant_id, metric, month, order_month, vendor_id, item_key, item_label, org_id, currency, amount_minor, orders";
  const om = "to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM')";
  await runAsync(db, `INSERT INTO proc_spend_summary (${cols}) SELECT ${t}, 'ordered', ${om}, ${om}, o.vendor_id, ${KEY}, ${LABEL}, o.organization_id, o.currency, SUM(l.line_total_minor), COUNT(DISTINCT o.id) ${base} WHERE ${scope.sql} AND ${om} = ? GROUP BY 3, 4, 5, 6, 7, 8, 9`, [...scope.params, month]);
  await runAsync(db, `INSERT INTO proc_spend_summary (${cols}) SELECT ${t}, 'orders', ${om}, ${om}, o.vendor_id, '', '', o.organization_id, o.currency, 0, COUNT(DISTINCT o.id) ${base} WHERE ${scope.sql} AND ${om} = ? GROUP BY 3, 4, 5, 6, 7, 8, 9`, [...scope.params, month]);
  await runAsync(db, `INSERT INTO proc_spend_summary (${cols}) SELECT ${t}, 'received', to_char(rc.received_at AT TIME ZONE 'UTC', 'YYYY-MM'), ${om}, o.vendor_id, ${KEY}, ${LABEL}, o.organization_id, o.currency, SUM(ROUND(rc.quantity * l.unit_price_minor)), 0 ${base} JOIN mes_purchase_receipts rc ON rc.order_line_id = l.id WHERE ${scope.sql} AND to_char(rc.received_at AT TIME ZONE 'UTC', 'YYYY-MM') = ? GROUP BY 3, 4, 5, 6, 7, 8, 9`, [...scope.params, month]);
  await runAsync(db, `INSERT INTO proc_spend_summary (${cols}) SELECT ${t}, 'invoiced', substr(inv.invoice_date, 1, 7), ${om}, o.vendor_id, ${KEY}, ${LABEL}, o.organization_id, o.currency, SUM(il.line_total_minor), 0 ${base} JOIN proc_invoice_lines il ON il.order_line_id = l.id JOIN proc_invoices inv ON inv.id = il.invoice_id WHERE ${scope.sql} AND inv.status <> 'CANCELLED' AND substr(inv.invoice_date, 1, 7) = ? GROUP BY 3, 4, 5, 6, 7, 8, 9`, [...scope.params, month]);
}

/** Builds the months not yet summarised (all of `months` when `force`). `scope` is the unrestricted order scope. */
export async function ensureMonths(db, tenant, months, scope, { force = false } = {}) {
  const have = new Set((await queryAllAsync(db, "SELECT month FROM proc_spend_summary_months WHERE tenant_id = ?", [Number(tenant)])).map((r) => r.month));
  const todo = months.filter((m) => force || !have.has(m));
  for (const m of todo) {
    await transactionAsync(db, async () => {
      await runAsync(db, "DELETE FROM proc_spend_summary WHERE tenant_id = ? AND month = ?", [Number(tenant), m]);
      await buildMonth(db, tenant, m, scope);
      await runAsync(db, "INSERT INTO proc_spend_summary_months (tenant_id, month, built_at) VALUES (?, ?, now()) ON CONFLICT (tenant_id, month) DO UPDATE SET built_at = excluded.built_at", [Number(tenant), m]);
    });
  }
  return todo;
}

export async function builtMonths(db, tenant) {
  return queryAllAsync(db, "SELECT month, built_at FROM proc_spend_summary_months WHERE tenant_id = ? ORDER BY month", [Number(tenant)]);
}

/** Whether the summary should answer by default: the customer has this many orders or more (PROC_SUMMARY_MIN_ORDERS, default 100000). */
export async function bigEnough(db, tenant, env = process.env) {
  const limit = Number(env.PROC_SUMMARY_MIN_ORDERS || 100000);
  const n = Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM proc_orders WHERE tenant_id = ?", [Number(tenant)]))?.c || 0);
  return n >= limit;
}
