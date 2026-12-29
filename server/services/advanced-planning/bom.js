// What multi-level planning reads from the platform: each item's planning parameters, and the bill of materials of each made item. The bill of materials of an item
// is the MBOM revision of the latest released process plan of its make route (the platform has no direct link from an item to its bill); lines that are active, not
// optional and not substitutes count, with the child named by item number and the quantity per one parent. Effectivity and variants are not interpreted.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { loadCoproducts } from "./coproducts.js";
import { loadSupply } from "./coverage-data.js";

const num = (x) => Number(x ?? 0);
const START_KEYS = ["start", "start_date", "valid_from", "effective_from"];
const END_KEYS = ["end", "end_date", "valid_to", "effective_to"];

function parsed(json) {
  try { return typeof json === "string" ? JSON.parse(json || "{}") : json || {}; } catch { return {}; }
}
const isoDate = (v) => { if (!v) return null; const text = String(v); if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10); const t = Date.parse(text); return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10); }; // a stored date is read as written, not shifted by the host's time zone

/** The change numbers a line's effectivity names, and whether it has serial or lot ranges (which planning does not use). */
export function effectivityRefs(json) {
  const o = parsed(json);
  const changes = [...new Set([o.change_number ?? o.changeNumber ?? o.change, ...(Array.isArray(o.changes) ? o.changes : [])].map((x) => String(x ?? "").trim()).filter(Boolean))];
  return { changes, serialOrLot: !!(o.serial_from || o.serial_to || o.lot_from || o.lot_to || o.serialFrom || o.serialTo || o.lotFrom || o.lotTo) };
}

/** The date a change order is in force from: the date in its effective context, else the day it was released; null when it is neither dated nor released. */
export function changeInForceFrom(order) {
  if (!order.released_at && String(order.status || "").toUpperCase() !== "RELEASED") return null; // a change that was never released is not in force, whatever date it carries
  const c = parsed(order.effective_context_json);
  return isoDate(c.date ?? c.effective_date ?? c.effective_from ?? c.start) || isoDate(order.released_at);
}

/** The date window of a line's effectivity ({ from, to } as YYYY-MM-DD, either may be null). Serial, lot and change effectivity are not interpreted. */
export function effectivityWindow(json) {
  let o = {};
  try { o = typeof json === "string" ? JSON.parse(json || "{}") : json || {}; } catch { o = {}; }
  const pick = (keys) => { for (const k of keys) if (o[k]) { const t = Date.parse(String(o[k])); if (!Number.isNaN(t)) return new Date(t).toISOString().slice(0, 10); } return null; };
  return { from: pick(START_KEYS), to: pick(END_KEYS) };
}

/** Planning parameters of the items with ids `ids`, keyed by item number, in the shape the engines read; vendors maps item number to the preferred vendor id. */
export async function loadParams(db, tenant, ids) {
  const byItem = {};
  const vendors = new Map();
  if (!ids.length) return { byItem, vendors };
  const rows = await queryAllAsync(db, `SELECT i.id AS item_id, i.item_number, p.supply, p.make_plan_code, p.lead_time_days, p.min_lot, p.lot_multiple, p.safety_stock, p.yield_percent, p.phantom, p.preferred_vendor_id, v.code AS vendor_code
      FROM pdm_items i LEFT JOIN ap_item_params p ON p.item_id = i.id AND p.tenant_id = i.tenant_id LEFT JOIN mes_vendors v ON v.id = p.preferred_vendor_id WHERE i.tenant_id = ? AND i.id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids]);
  for (const r of rows) {
    if (r.supply == null) continue; // no parameters: the engines plan it with a warning
    byItem[r.item_number] = { supply: r.supply, make_plan_code: r.make_plan_code, lead_time_days: num(r.lead_time_days), min_lot: num(r.min_lot), lot_multiple: num(r.lot_multiple), safety_stock: num(r.safety_stock), yield_percent: num(r.yield_percent), phantom: r.phantom === true, vendor: r.vendor_code || "" };
    if (r.preferred_vendor_id != null) vendors.set(r.item_number, Number(r.preferred_vendor_id));
  }
  return { byItem, vendors };
}

/**
 * Bills of materials for the made items given ([{ item_number, make_plan_code }]): { bom: { [item]: [{ child, quantity }] }, warnings: { [item]: string[] },
 * `withOptional` (the quote configurator) also returns the optional lines, each with `optional` and `replaces` (child items a line takes the place of, from its attributes),
 * children: Map(item number -> { id, name }) of the components that are items }.
 */
export async function loadBoms(db, tenant, made, { withOptional = false } = {}) {
  const bom = {};
  const warnings = {};
  const children = new Map();
  const warn = (item, text) => { (warnings[item] ||= []).push(text); };
  const codes = [...new Set(made.map((m) => String(m.make_plan_code || "").toUpperCase()).filter(Boolean))];
  for (const m of made) bom[m.item_number] = [];
  if (!codes.length) return { bom, warnings, children };
  // An optional line with a variant is a choice of the customer (the stainless casing): planning reads it, and uses it for the orders that name its variant
  // in place of the line it replaces. An optional line with no variant is not planned. Three reads for all the made items: their plans, the lines of those plans' bills, and the items the lines name.
  const plans = await queryAllAsync(db, `SELECT DISTINCT ON (upper(code)) upper(code) AS code, mbom_revision_id FROM mes_process_plans WHERE tenant_id = ? AND upper(code) IN (${codes.map(() => "?").join(",")}) AND status = 'RELEASED' ORDER BY upper(code), revision DESC`, [tenant, ...codes]);
  const revisionOf = new Map(plans.filter((p) => p.mbom_revision_id != null).map((p) => [p.code, Number(p.mbom_revision_id)]));
  const revisions = [...new Set(revisionOf.values())];
  const lines = revisions.length ? await queryAllAsync(db, `SELECT bom_revision_id, child_object_id, quantity, effectivity_json, variant_code, optional, attributes_json FROM bom_lines WHERE tenant_id = ? AND bom_revision_id IN (${revisions.map(() => "?").join(",")}) AND line_status = 'ACTIVE'${withOptional ? "" : " AND (optional = 0 OR variant_code <> '')"} AND substitute = 0 ORDER BY bom_revision_id, sequence, id`, [tenant, ...revisions]) : [];
  const keys = [...new Set(lines.map((l) => String(l.child_object_id ?? "").trim().toLowerCase()).filter(Boolean))];
  const found = keys.length ? await queryAllAsync(db, `SELECT id, item_number, name FROM pdm_items WHERE tenant_id = ? AND lower(item_number) IN (${keys.map(() => "?").join(",")})`, [tenant, ...keys]) : [];
  const byKey = new Map(found.map((f) => [f.item_number.toLowerCase(), f]));
  const changeNumbers = [...new Set(lines.flatMap((l) => effectivityRefs(l.effectivity_json).changes))];
  const changeRows = changeNumbers.length ? await queryAllAsync(db, `SELECT order_number, status, effective_context_json, released_at FROM change_orders WHERE tenant_id = ? AND order_number IN (${changeNumbers.map(() => "?").join(",")})`, [tenant, ...changeNumbers]) : [];
  const forceFrom = new Map(changeRows.map((c) => [c.order_number, changeInForceFrom(c)]));
  const linesOf = new Map();
  for (const l of lines) { const k = Number(l.bom_revision_id); if (!linesOf.has(k)) linesOf.set(k, []); linesOf.get(k).push(l); }
  for (const m of made) {
    const revision = revisionOf.get(String(m.make_plan_code || "").toUpperCase());
    if (revision == null) continue;
    for (const l of linesOf.get(revision) || []) {
      const raw = String(l.child_object_id ?? "").trim();
      const item = byKey.get(raw.toLowerCase());
      if (!item) { if (raw && !(warnings[m.item_number] || []).includes(`component ${raw} is not an item`)) warn(m.item_number, `component ${raw} is not an item`); continue; }
      const refs = effectivityRefs(l.effectivity_json);
      const window = effectivityWindow(l.effectivity_json);
      const missing = refs.changes.find((c) => !forceFrom.get(c));
      if (missing) { warn(m.item_number, `change ${missing} is not in force: line ${raw} not used`); continue; } // not released, or no date to plan by
      for (const c of refs.changes) if (!window.from || forceFrom.get(c) > window.from) window.from = forceFrom.get(c); // in force from the latest of its changes
      if (refs.serialOrLot) warn(m.item_number, `line ${raw} has serial or lot effectivity, which planning does not use`);
      bom[m.item_number].push({ child: item.item_number, quantity: num(l.quantity), from: window.from, to: window.to, variant: String(l.variant_code || "").trim(), replaces: [].concat(parsed(l.attributes_json).replaces ?? []).map(String), ...(withOptional ? { optional: Number(l.optional) === 1 } : {}) });
      children.set(item.item_number, { id: Number(item.id), name: item.name });
    }
  }
  return { bom, warnings, children };
}

/**
 * Everything the multi-level engine needs for the items in `seed` (Map of item number to id) and every component below them: supply, parameters, bills of
 * materials and the warnings found on the way. Components are followed to the end (at most 25 levels deep, which also stops a loop).
 */
export async function loadModel(db, tenant, seed, ctx) {
  const items = new Map(seed);
  const params = {};
  const vendors = new Map();
  const bom = {};
  const warnings = {};
  const coproducts = {};
  let batch = new Map(seed);
  for (let depth = 0; depth < 25 && batch.size; depth += 1) {
    const { byItem, vendors: v } = await loadParams(db, tenant, [...batch.values()]);
    Object.assign(params, byItem);
    for (const [k, x] of v) vendors.set(k, x);
    const made = [...batch.keys()].filter((i) => byItem[i]?.supply === "MAKE").map((i) => ({ item_number: i, make_plan_code: byItem[i].make_plan_code }));
    const found = await loadBoms(db, tenant, made);
    const prevBatch = batch;
    Object.assign(bom, found.bom);
    for (const [k, w] of Object.entries(found.warnings)) warnings[k] = w;
    batch = new Map();
    // what the made items also yield: those items are part of the picture too
    const madeIds = made.map((m) => prevBatch.get(m.item_number));
    for (const [main, list] of await loadCoproducts(db, tenant, madeIds)) { coproducts[main] = list.map((c) => ({ item: c.item, quantity: c.quantity })); for (const c of list) if (!items.has(c.item)) { items.set(c.item, c.itemId); batch.set(c.item, c.itemId); } }
    for (const [number, c] of found.children) if (!items.has(number)) { items.set(number, c.id); batch.set(number, c.id); }
  }
  const supply = await loadSupply(db, tenant, items, ctx);
  return { items, params, vendors, bom, warnings, supply, coproducts };
}
