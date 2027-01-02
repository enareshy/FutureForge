// The late orders (D11): customer orders that are already late, and the ones the plan now says will be late, each with the cause in plain words.
// Nothing is calculated again here: the forecast comes from the alerts the plan watcher (D5) already raised, the rest from the work orders themselves.
import { queryAllAsync } from "../../db-async.js";

type Db = any;
const DAY = 86400000;
const num = (x: unknown) => Number(x ?? 0);
const json = (v: unknown, fallback: any = {}) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

export interface Cause { text: string; route?: string }
export interface LateOrder {
  key: string;
  number: string;
  customer: string;
  item: string | null;
  due: string | null;
  state: "late" | "will_be_late";
  state_label: string;
  days_late: number | null;
  causes: Cause[];
  work_orders: { number: string; status: string; due: string | null }[];
  alert_id: number | null;
  fix_preview_id: number | null;
}

/** The open supply for an item, latest first: who is delivering it and when (the supplier delay that makes an order late is found here). */
async function supplyOf(db: Db, tenant: number, itemNumber: string) {
  return queryAllAsync(
    db,
    `SELECT o.number AS order_number, vd.name AS vendor_name, COALESCE(s.expected_on, s.confirmed_date, s.due_date) AS arrives, s.due_date AS first_promised, s.quantity - s.received_quantity AS open_quantity
       FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id JOIN proc_orders o ON o.id = l.order_id JOIN pdm_items i ON i.id = l.item_id LEFT JOIN mes_vendors vd ON vd.id = o.vendor_id
      WHERE s.tenant_id = ? AND i.item_number = ? AND o.closed_at IS NULL AND o.sent_at IS NOT NULL AND s.quantity - s.received_quantity > 0
      ORDER BY COALESCE(s.expected_on, s.confirmed_date, s.due_date) DESC LIMIT 3`,
    [tenant, itemNumber]
  );
}

export async function lateOrders(db: Db, tenant: number, today: string): Promise<LateOrder[]> {
  const out = new Map<string, LateOrder>();
  const demand = async (ref: string) => (await queryAllAsync(
    db, "SELECT d.number, d.external_ref, d.customer, d.due_date, i.item_number FROM ap_demand d LEFT JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND (d.number = ? OR d.external_ref = ?) LIMIT 1", [tenant, ref, ref]
  ))[0] ?? null;
  const woByRef = async (refs: string[]) => {
    const rows = await queryAllAsync(db, "SELECT number, reference, status, due_date FROM mes_work_orders WHERE tenant_id = ? AND status NOT IN ('COMPLETED','CLOSED','CANCELLED') ORDER BY number", [tenant]);
    return rows.filter((w: any) => String(w.reference ?? "").split(",").some((r) => refs.includes(r.trim())));
  };

  // 1. what the plan now says will be late (the open alerts, newest first)
  const alerts = await queryAllAsync(db, "SELECT id, title, cause, impacted_json, fix_preview_id FROM plan_alerts WHERE tenant_id = ? AND status = 'open' ORDER BY created_at DESC, id DESC", [tenant]);
  for (const a of alerts) {
    const imp = json(a.impacted_json, {});
    const refs: string[] = [...new Set<string>((imp.customer_orders ?? []).map(String))];
    for (const ref of refs) {
      const key = `order|${ref}`;
      if (out.has(key)) continue;
      const d = await demand(ref);
      const lateWo = (imp.work_orders ?? []).filter((w: any) => (w.customer_orders ?? []).includes(ref));
      const shorts = (imp.shortages ?? []).filter((s: any) => (s.customer_orders ?? []).includes(ref));
      const causes: Cause[] = [{ text: a.cause || "Something the plan depends on changed.", route: "/planning/alerts" }];
      for (const s of shorts) {
        const supply = await supplyOf(db, tenant, String(s.item));
        if (supply.length) {
          const sp = supply[0];
          const moved = sp.first_promised && day(sp.arrives) !== day(sp.first_promised) ? ` (first promised ${day(sp.first_promised)})` : "";
          causes.push({ text: `${s.item} is delivered by ${sp.vendor_name ?? "the supplier"} on order ${sp.order_number}, now due ${day(sp.arrives)}${moved}.`, route: "/procurement/orders" });
        } else {
          // a part made here is short because nothing is making it, not because nothing was bought
          const made = await queryAllAsync(db, "SELECT 1 FROM ap_item_params p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ? AND i.item_number = ? AND p.supply = 'MAKE' LIMIT 1", [tenant, String(s.item)]);
          causes.push(made.length ? { text: `${s.item} is short and no work order is making it.`, route: "/production" } : { text: `${s.item} is short and no delivery is on order.`, route: "/procurement/buying-list" });
        }
      }
      for (const w of lateWo) causes.push({ text: `Work order ${w.number} will finish ${w.days_late ? `${w.days_late} day${w.days_late === 1 ? "" : "s"} late` : "late"}.`, route: "/production" });
      const days = lateWo.reduce((m: number, w: any) => Math.max(m, num(w.days_late)), 0);
      out.set(key, {
        key, number: d?.number ?? ref, customer: d?.customer ?? "", item: d?.item_number ?? shorts[0]?.item ?? null, due: day(d?.due_date),
        state: "will_be_late", state_label: "Will be late", days_late: days || null, causes,
        work_orders: (await woByRef([ref, d?.number ?? ref, d?.external_ref ?? ref])).map((w: any) => ({ number: w.number, status: w.status, due: day(w.due_date) })),
        alert_id: Number(a.id), fix_preview_id: a.fix_preview_id == null ? null : Number(a.fix_preview_id),
      });
    }
  }

  // 2. what is already late: open work orders past their due date
  const past = await queryAllAsync(db, "SELECT number, reference, customer, status, due_date, item_id FROM mes_work_orders WHERE tenant_id = ? AND status IN ('RELEASED','IN_PROGRESS') AND due_date IS NOT NULL AND due_date <> '' AND due_date < ? ORDER BY due_date, number", [tenant, today]);
  for (const w of past) {
    const refs = String(w.reference ?? "").split(",").map((r) => r.trim()).filter(Boolean);
    const lateBy = daysBetween(day(w.due_date)!, today);
    const known = refs.map((r) => out.get(`order|${r}`)).find(Boolean);
    if (known) { known.state = "late"; known.state_label = "Late"; known.days_late = Math.max(known.days_late ?? 0, lateBy); continue; }
    const key = `wo|${w.number}`;
    if (out.has(key)) continue;
    out.set(key, {
      key, number: refs[0] ?? w.number, customer: w.customer ?? "", item: null, due: day(w.due_date), state: "late", state_label: "Late", days_late: lateBy,
      causes: [{ text: `Work order ${w.number} is ${w.status === "IN_PROGRESS" ? "in progress" : "released"} and was due ${day(w.due_date)}.`, route: "/production" }],
      work_orders: [{ number: w.number, status: w.status, due: day(w.due_date) }], alert_id: null, fix_preview_id: null,
    });
  }
  return [...out.values()].sort((a, b) => (a.state === b.state ? 0 : a.state === "late" ? -1 : 1) || (b.days_late ?? 0) - (a.days_late ?? 0) || a.number.localeCompare(b.number));
}
