// The engineering view (D11): the parts, revisions, bills of material and engineering changes behind the flow, with where each came from, and for a change the
// open orders and plans it touches. Nothing here is a second copy of engineering data: it reads the PDM items and revisions, the BOM engine (its where-used) and
// Change Management. Where it came from is the customer's PDM switch (module mod-pdm): on, the data is FutureForge's own; off, it is read-only and comes from the
// engineering system the customer names (Teamcenter, 3DEXPERIENCE) through the import path, and each part says which system it came from.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { WhereUsed } from "../bom/index.js";
import { isExplicitlyOff } from "../records/modules.ts";
import { getTowerSettings } from "./settings.ts";

type Db = any;
const OWN = "FutureForge PDM";
const num = (x: unknown) => Number(x ?? 0);
const json = (v: unknown, fallback: any = {}) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);
const OPEN_ORDER = ["RELEASED", "IN_PROGRESS"];
const OPEN_PLAN = ["PROPOSED", "FIRM"];
const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

export async function engineeringSource(db: Db, tenant: number) {
  const off = await isExplicitlyOff(db, tenant, "mod-pdm");
  const s = await getTowerSettings(db, tenant);
  const name = off ? s.external_system : OWN;
  return { source: name, badge: `Source: ${name}`, own_pdm: !off, read_only: off, why: off ? `The PDM module is switched off for this customer: engineering data comes from ${name} and is read-only here.` : "Engineering data is kept in FutureForge's own PDM." };
}

/** Which PDM item a change's affected-item line names: by item number, item ref, id or framework object id. */
function itemIndex(items: any[]) {
  const by = new Map<string, any>();
  for (const i of items) for (const k of [i.item_number, i.item_ref, String(i.id), i.object_id == null ? "" : String(i.object_id)]) if (k) by.set(String(k).toLowerCase(), i);
  return (a: any) => by.get(String(a.object_id ?? "").toLowerCase()) ?? by.get(String(a.object_label ?? "").toLowerCase()) ?? null;
}

const allItems = (db: Db, tenant: number) => queryAllAsync(db, "SELECT id, item_ref, item_number, name, item_type, status, lifecycle_state, object_id, current_revision_id, attributes_json FROM pdm_items WHERE tenant_id = ? ORDER BY item_number", [tenant]);

export async function engineeringOverview(db: Db, tenant: number, { q = "", limit = 200 }: { q?: string; limit?: number } = {}) {
  const source = await engineeringSource(db, tenant);
  const items = await allItems(db, tenant);
  const needle = q.trim().toLowerCase();
  const shown = items.filter((i: any) => !needle || `${i.item_number} ${i.name}`.toLowerCase().includes(needle)).slice(0, Math.max(1, Math.min(limit, 500)));

  const revs = new Map<number, any>();
  const revIds = shown.map((i: any) => i.current_revision_id).filter((x: any) => x != null);
  if (revIds.length) for (const r of await queryAllAsync(db, `SELECT id, revision_number, status FROM pdm_item_revisions WHERE tenant_id = ? AND id IN (${placeholders(revIds.length)})`, [tenant, ...revIds])) revs.set(num(r.id), r);

  const boms = new Map<string, any>();
  const objIds = shown.map((i: any) => i.object_id).filter((x: any) => x != null);
  if (objIds.length) {
    for (const b of await queryAllAsync(
      db,
      `SELECT h.owner_object_id, h.bom_number, h.status AS bom_status, r.revision_number, r.status AS revision_status
         FROM bom_headers h LEFT JOIN bom_revisions r ON r.id = h.current_revision_id WHERE h.tenant_id = ? AND h.owner_object_id IN (${placeholders(objIds.length)}) ORDER BY h.bom_number`,
      [tenant, ...objIds]
    )) if (!boms.has(String(b.owner_object_id))) boms.set(String(b.owner_object_id), b);
  }

  const changes = await changeList(db, tenant, items);
  const changeOf = new Map<number, any[]>();
  for (const c of changes) for (const it of c.items) changeOf.set(it.id, [...(changeOf.get(it.id) ?? []), { number: c.number, title: c.title, status: c.status }]);

  return {
    source,
    items: shown.map((i: any) => {
      const attrs = json(i.attributes_json, {});
      const rev = revs.get(num(i.current_revision_id));
      const bom = boms.get(String(i.object_id));
      return {
        id: num(i.id), item_number: i.item_number, name: i.name, item_type: i.item_type, status: i.status,
        revision: rev ? { number: rev.revision_number, status: rev.status } : null,
        bom: bom ? { number: bom.bom_number, revision: bom.revision_number ?? null, status: bom.revision_status ?? bom.bom_status } : null,
        changes: changeOf.get(num(i.id)) ?? [],
        source: attrs.source_system ? String(attrs.source_system) : source.source,
        sample: attrs.sample_data === true || attrs.sample_data === "true",
      };
    }),
    total: items.length,
    changes: changes.map(({ items: _items, ...c }) => c),
  };
}

/** The changes that are not closed out (cancelled or rejected are gone), newest first, with the parts each names. */
async function changeList(db: Db, tenant: number, items: any[]) {
  const orders = await queryAllAsync(db, "SELECT id, order_number, title, status, released_at FROM change_orders WHERE tenant_id = ? AND status NOT IN ('CANCELLED','REJECTED') ORDER BY id DESC LIMIT 100", [tenant]);
  const find = itemIndex(items);
  const out: any[] = [];
  for (const o of orders) {
    const aff = await queryAllAsync(db, "SELECT object_type, object_id, object_label FROM change_affected_items WHERE change_order_id = ? ORDER BY id", [o.id]);
    const parts = aff.map(find).filter(Boolean);
    out.push({ id: num(o.id), number: o.order_number, title: o.title, status: o.status, released: o.status === "RELEASED", released_at: o.released_at ? new Date(o.released_at).toISOString() : null, items: parts, parts: [...new Set(parts.map((p: any) => p.item_number))] });
  }
  return out;
}

/**
 * What an engineering change touches. The parts it names, and every assembly that uses them (the BOM engine's multi-level where-used); then the open work orders for
 * those parts or built from a bill that lists them, and the open plan: planned orders for them, and the customer orders those are pegged to.
 */
export async function changeImpact(db: Db, tenant: number, ref: string | number) {
  const order = await queryOneAsync(db, "SELECT id, order_number, title, status FROM change_orders WHERE tenant_id = ? AND (order_number = ? OR order_ref = ? OR CAST(id AS text) = ?)", [tenant, String(ref), String(ref), String(ref)]);
  if (!order) throw new HttpError(404, "Change not found");
  const items = await allItems(db, tenant);
  const find = itemIndex(items);
  const named = (await queryAllAsync(db, "SELECT object_type, object_id, object_label FROM change_affected_items WHERE change_order_id = ? ORDER BY id", [order.id])).map(find).filter(Boolean);
  const changed = new Map<number, any>(named.map((i: any) => [num(i.id), i]));

  // every assembly that uses a named part, at any level
  const byObject = new Map<string, any>(items.filter((i: any) => i.object_id != null).map((i: any) => [String(i.object_id), i]));
  const uses = new Map<number, { item: any; via: string }>();
  for (const part of named) {
    if (part.object_id == null) continue;
    const tree = await WhereUsed.multiLevelWhereUsedAsync(db, tenant, String(part.object_id), { maxDepth: 8 });
    for (const level of tree.levels ?? []) for (const rec of level.items ?? []) {
      const parent = byObject.get(String(rec.parent_object_id));
      if (parent && !changed.has(num(parent.id)) && !uses.has(num(parent.id))) uses.set(num(parent.id), { item: parent, via: part.item_number });
    }
  }
  const touched = [...changed.values(), ...[...uses.values()].map((u) => u.item)];
  const ids = touched.map((i: any) => num(i.id));
  const objs = touched.map((i: any) => i.object_id).filter((x: any) => x != null).map(String);

  const workOrders = ids.length
    ? await queryAllAsync(
        db,
        `SELECT DISTINCT w.number, w.customer, w.reference, w.status, w.due_date, w.quantity, i.item_number
           FROM mes_work_orders w LEFT JOIN pdm_items i ON i.id = w.item_id
          WHERE w.tenant_id = ? AND w.status IN (${placeholders(OPEN_ORDER.length)})
            AND (w.item_id IN (${placeholders(ids.length)})${objs.length ? ` OR w.mbom_revision_id IN (SELECT bom_revision_id FROM bom_lines WHERE tenant_id = ? AND child_object_id IN (${placeholders(objs.length)}))` : ""})
          ORDER BY w.due_date, w.number`,
        [tenant, ...OPEN_ORDER, ...ids, ...(objs.length ? [tenant, ...objs] : [])]
      )
    : [];
  const planned = ids.length
    ? await queryAllAsync(db, `SELECT p.number, p.kind, p.quantity, p.due_date, p.status, p.pegging_json, i.item_number FROM ap_planned_orders p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ? AND p.status IN (${placeholders(OPEN_PLAN.length)}) AND p.item_id IN (${placeholders(ids.length)}) ORDER BY p.due_date, p.number`, [tenant, ...OPEN_PLAN, ...ids])
    : [];
  const demandNumbers = new Set<string>();
  for (const p of planned) for (const g of json(p.pegging_json, [])) if (g?.number) demandNumbers.add(String(g.number));
  const customerOrders = (ids.length
    ? await queryAllAsync(db, `SELECT d.number, d.external_ref, d.customer, d.due_date, d.quantity, d.status, i.item_number FROM ap_demand d LEFT JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND d.status NOT IN ('CANCELLED','CLOSED','FULFILLED') ORDER BY d.due_date, d.number`, [tenant])
    : []).filter((d: any) => ids.includes(num(items.find((i: any) => i.item_number === d.item_number)?.id)) || demandNumbers.has(String(d.number)) || demandNumbers.has(String(d.external_ref)));

  const summary = `${order.order_number} touches ${named.length} part${named.length === 1 ? "" : "s"}, ${uses.size} assembl${uses.size === 1 ? "y" : "ies"} that use ${uses.size === 1 ? "it" : "them"}, ${workOrders.length} open work order${workOrders.length === 1 ? "" : "s"}, ${planned.length} planned order${planned.length === 1 ? "" : "s"} and ${customerOrders.length} customer order${customerOrders.length === 1 ? "" : "s"}.`;
  return {
    change: { id: num(order.id), number: order.order_number, title: order.title, status: order.status, released: order.status === "RELEASED" },
    parts: named.map((i: any) => ({ item_number: i.item_number, name: i.name })),
    used_in: [...uses.values()].map((u) => ({ item_number: u.item.item_number, name: u.item.name, via: u.via })),
    work_orders: workOrders.map((w: any) => ({ number: w.number, item: w.item_number, customer: w.customer, status: w.status, due: day(w.due_date), quantity: num(w.quantity) })),
    planned_orders: planned.map((p: any) => ({ number: p.number, kind: p.kind, item: p.item_number, quantity: num(p.quantity), due: day(p.due_date), status: p.status })),
    customer_orders: customerOrders.map((d: any) => ({ number: d.number, customer: d.customer, item: d.item_number, due: day(d.due_date), quantity: num(d.quantity) })),
    summary,
  };
}
