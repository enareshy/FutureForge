// Co-products: what a made item also yields, per unit made (a co-product has value of its own, a by-product less so; the planning treats both as supply of their item).
// They are planning expectations: MES does not record the output of a second item from one work order, so the stock appears only when someone receives it. A need for a
// co-product never makes the main item be made.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";

const bad = (message) => new HttpError(422, message);
const KINDS = ["CO", "BY"];
const out = (r) => ({ item: r.item_number, item_name: r.name, quantity: Number(r.quantity), kind: r.kind });

async function mainItem(db, tenant, ref) {
  const item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, String(ref ?? "").trim()]);
  if (!item) throw new HttpError(404, "Item not found");
  return item;
}

export async function listCoproducts(db, tenantId, itemRef) {
  const tenant = Number(tenantId);
  const item = await mainItem(db, tenant, itemRef);
  const rows = await queryAllAsync(db, "SELECT c.quantity, c.kind, i.item_number, i.name FROM ap_coproducts c JOIN pdm_items i ON i.id = c.co_item_id WHERE c.tenant_id = ? AND c.item_id = ? ORDER BY i.item_number", [tenant, item.id]);
  return { item: item.item_number, items: rows.map(out) };
}

/** Replaces the co-products of a made item with the given list ([{ item, quantity, kind? }]); an empty list clears them. */
export async function saveCoproducts(db, tenantId, itemRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await mainItem(db, tenant, itemRef);
  const params = await queryOneAsync(db, "SELECT supply FROM ap_item_params WHERE tenant_id = ? AND item_id = ?", [tenant, item.id]);
  const list = body.items;
  if (!Array.isArray(list)) throw bad("items must be a list of { item, quantity, kind }");
  if (list.length > 20) throw bad("An item has at most 20 co-products");
  if (list.length && params?.supply !== "MAKE") throw bad(`${item.item_number} is not set as made: only a made item has co-products`);
  const seen = new Set();
  const rows = [];
  for (const [i, c] of list.entries()) {
    const at = `Co-product ${i + 1}`;
    const key = String(c?.item ?? "").trim();
    const co = key ? await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, key]) : null;
    if (!co) throw bad(`${at}: item ${key || "(none)"} is not one of the customer's items`);
    if (Number(co.id) === Number(item.id)) throw bad(`${at}: an item cannot be its own co-product`);
    if (seen.has(Number(co.id))) throw bad(`${at}: ${co.item_number} is listed twice`);
    seen.add(Number(co.id));
    const quantity = typeof c.quantity === "number" ? c.quantity : Number(c.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e6) throw bad(`${at}: quantity per unit made must be a number above zero`);
    const kind = String(c.kind ?? "CO").toUpperCase();
    if (!KINDS.includes(kind)) throw bad(`${at}: kind must be CO (co-product) or BY (by-product)`);
    rows.push({ id: Number(co.id), quantity, kind });
  }
  await transactionAsync(db, async () => {
    await runAsync(db, "DELETE FROM ap_coproducts WHERE tenant_id = ? AND item_id = ?", [tenant, item.id]);
    for (const r of rows) await runAsync(db, "INSERT INTO ap_coproducts (tenant_id, item_id, co_item_id, quantity, kind, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [tenant, item.id, r.id, r.quantity, r.kind, nowIso()]);
  });
  await writeAuditAsync(db, { actor, action: "advanced_planning.coproducts.save", resourceType: "ap_item_params", resourceId: Number(item.id), ip, details: { item: item.item_number, count: rows.length } });
  return listCoproducts(db, tenant, item.item_number);
}

/** The co-products of the made items with ids `mainIds`: Map of main item number to [{ item, quantity }]. */
export async function loadCoproducts(db, tenant, mainIds) {
  const out = new Map();
  if (!mainIds.length) return out;
  const rows = await queryAllAsync(db, `SELECT m.item_number AS main, c.quantity, i.item_number AS item, c.co_item_id FROM ap_coproducts c JOIN pdm_items m ON m.id = c.item_id JOIN pdm_items i ON i.id = c.co_item_id WHERE c.tenant_id = ? AND c.item_id IN (${mainIds.map(() => "?").join(",")}) ORDER BY m.item_number, i.item_number`, [tenant, ...mainIds]);
  for (const r of rows) { if (!out.has(r.main)) out.set(r.main, []); out.get(r.main).push({ item: r.item, itemId: Number(r.co_item_id), quantity: Number(r.quantity) }); }
  return out;
}
