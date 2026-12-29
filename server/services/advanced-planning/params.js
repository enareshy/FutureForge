// Item planning parameters: how an item is supplied and the numbers planning runs use. Saved per item; a partial save keeps what was not sent.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { publishApEvent } from "./events.js";
import { moduleLicenseDecision } from "../deployment/module-licenses.js";

const bad = (message) => new HttpError(422, message);
const num = (x) => Number(x);
const SUPPLY = ["MAKE", "BUY", "STOCK"];

async function itemOf(db, tenant, ref) {
  const key = String(ref ?? "").trim();
  const row = await queryOneAsync(db, "SELECT id, item_number, name FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, key]);
  if (!row) throw bad(`item ${key || "(none)"} is not one of the customer's items`);
  return row;
}

const out = (item, p, vendorCode = "") => p
  ? { item: item.item_number, item_name: item.name, configured: true, supply: p.supply, make_plan_code: p.make_plan_code, preferred_vendor: vendorCode, lead_time_days: num(p.lead_time_days), min_lot: num(p.min_lot), lot_multiple: num(p.lot_multiple), safety_stock: num(p.safety_stock), yield_percent: num(p.yield_percent), phantom: p.phantom === true, updated_at: p.updated_at }
  : { item: item.item_number, item_name: item.name, configured: false, supply: null, make_plan_code: "", preferred_vendor: "", lead_time_days: 0, min_lot: 0, lot_multiple: 0, safety_stock: 0, yield_percent: 100, phantom: false, updated_at: null };

async function vendorCodeOf(db, id) {
  return id == null ? "" : (await queryOneAsync(db, "SELECT code FROM mes_vendors WHERE id = ?", [id]))?.code || "";
}

export async function getParams(db, tenantId, itemRef) {
  const tenant = Number(tenantId);
  const item = await itemOf(db, tenant, itemRef);
  const p = await queryOneAsync(db, "SELECT * FROM ap_item_params WHERE tenant_id = ? AND item_id = ?", [tenant, item.id]);
  return out(item, p, p ? await vendorCodeOf(db, p.preferred_vendor_id) : "");
}

export async function saveParams(db, tenantId, itemRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await itemOf(db, tenant, itemRef);
  const cur = await queryOneAsync(db, "SELECT * FROM ap_item_params WHERE tenant_id = ? AND item_id = ?", [tenant, item.id]);
  const pick = (k, c) => (body[k] !== undefined ? body[k] : cur ? c : undefined);
  // An item planned for the first time that a released process plan makes is made, on that plan (a new part designed with its routing), unless told otherwise.
  const madeBy = !cur && body.supply === undefined ? await queryOneAsync(db, "SELECT code FROM mes_process_plans WHERE tenant_id = ? AND item_id = ? AND status = 'RELEASED' ORDER BY revision DESC, id DESC LIMIT 1", [tenant, item.id]) : null;
  if (madeBy && body.make_plan_code === undefined) body = { ...body, make_plan_code: madeBy.code };
  const supply = String(pick("supply", cur?.supply) ?? (madeBy ? "MAKE" : "STOCK")).toUpperCase();
  if (!SUPPLY.includes(supply)) throw bad(`supply must be one of ${SUPPLY.join(", ")}`);
  let plan = String(pick("make_plan_code", cur?.make_plan_code) ?? "").trim().toUpperCase();
  if (supply === "MAKE") {
    if (!plan) throw bad("make_plan_code is required for an item that is made");
    if (!(await queryOneAsync(db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND upper(code) = ?", [tenant, plan]))) throw bad(`make_plan_code ${plan} is not a process plan`);
  } else if (body.make_plan_code === undefined && supply !== cur?.supply) plan = "";
  const number = (k, c, { min = 0, max = 1e12, whole = false } = {}) => {
    const v = Number(pick(k, c) ?? 0);
    if (!Number.isFinite(v) || v < min || v > max || (whole && !Number.isInteger(v))) throw bad(`${k} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}`);
    return v;
  };
  const lead = number("lead_time_days", cur?.lead_time_days, { max: 3650, whole: true });
  const minLot = number("min_lot", cur?.min_lot);
  const multiple = number("lot_multiple", cur?.lot_multiple);
  const safety = number("safety_stock", cur?.safety_stock);
  const yieldPct = Number(pick("yield_percent", cur?.yield_percent) ?? 100);
  if (!Number.isFinite(yieldPct) || yieldPct <= 0 || yieldPct > 100) throw bad("yield_percent must be above 0 and at most 100");
  const phantomIn = pick("phantom", cur?.phantom);
  if (phantomIn !== undefined && phantomIn !== null && typeof phantomIn !== "boolean") throw bad("phantom must be true or false");
  const phantom = phantomIn === true;
  if (phantom && supply !== "MAKE") throw bad("only a make item can be a phantom assembly");
  let vendorId = cur?.preferred_vendor_id ?? null;
  if (body.preferred_vendor !== undefined) {
    const code = String(body.preferred_vendor ?? "").trim().toUpperCase();
    if (!code) vendorId = null;
    else {
      if (!(await moduleLicenseDecision(db, tenant, "procurement")).allowed) throw bad("preferred_vendor needs the Procurement module");
      const v = await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE tenant_id = ? AND upper(code) = ?", [tenant, code]);
      if (!v) throw bad(`preferred_vendor ${code} is not a vendor`);
      vendorId = Number(v.id);
    }
  }
  await runAsync(db, "INSERT INTO ap_item_params (tenant_id, item_id, supply, make_plan_code, preferred_vendor_id, lead_time_days, min_lot, lot_multiple, safety_stock, yield_percent, phantom, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, item_id) DO UPDATE SET supply = EXCLUDED.supply, make_plan_code = EXCLUDED.make_plan_code, preferred_vendor_id = EXCLUDED.preferred_vendor_id, lead_time_days = EXCLUDED.lead_time_days, min_lot = EXCLUDED.min_lot, lot_multiple = EXCLUDED.lot_multiple, safety_stock = EXCLUDED.safety_stock, yield_percent = EXCLUDED.yield_percent, phantom = EXCLUDED.phantom, updated_at = EXCLUDED.updated_at",
    [tenant, item.id, supply, supply === "MAKE" ? plan : "", vendorId, lead, minLot, multiple, safety, yieldPct, phantom, nowIso()]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.params.save", resourceType: "ap_item_params", resourceId: item.id, ip, details: { item: item.item_number, supply } });
  await publishApEvent(db, { eventType: "ApItemParamsChanged", objectType: "ap_item_params", objectId: item.id, tenantId: tenant, payload: { event: "item_params.changed", item: item.item_number, supply, lead_time_days: lead, min_lot: minLot, safety_stock: safety } }, actor);
  return getParams(db, tenant, item.item_number);
}

export async function listParams(db, tenantId, { q, supply, missing, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const size = Math.min(500, Math.max(1, Number(pageSize) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const like = q ? `%${String(q).trim()}%` : null;
  if (missing === true || missing === "true") {
    const rows = await queryAllAsync(db, `SELECT i.id, i.item_number, i.name, SUM(d.quantity) AS open_demand FROM pdm_items i JOIN ap_demand d ON d.item_id = i.id AND d.tenant_id = i.tenant_id AND d.status IN ('OPEN', 'PLANNED')
       WHERE i.tenant_id = ? AND NOT EXISTS (SELECT 1 FROM ap_item_params p WHERE p.tenant_id = i.tenant_id AND p.item_id = i.id) ${like ? "AND (i.item_number ILIKE ? OR i.name ILIKE ?)" : ""} GROUP BY i.id, i.item_number, i.name ORDER BY i.item_number LIMIT ? OFFSET ?`, [tenant, ...(like ? [like, like] : []), size, (pg - 1) * size]);
    return { items: rows.map((r) => ({ ...out({ item_number: r.item_number, name: r.name }, null), open_demand: num(r.open_demand) })), total: Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM (SELECT 1 FROM pdm_items i JOIN ap_demand d ON d.item_id = i.id AND d.tenant_id = i.tenant_id AND d.status IN ('OPEN', 'PLANNED') WHERE i.tenant_id = ? AND NOT EXISTS (SELECT 1 FROM ap_item_params p WHERE p.tenant_id = i.tenant_id AND p.item_id = i.id) ${like ? "AND (i.item_number ILIKE ? OR i.name ILIKE ?)" : ""} GROUP BY i.id) t`, [tenant, ...(like ? [like, like] : [])])).c), page: pg, page_size: size };
  }
  const clauses = ["p.tenant_id = ?"];
  const params = [tenant];
  if (supply) { clauses.push("p.supply = ?"); params.push(String(supply).toUpperCase()); }
  if (like) { clauses.push("(i.item_number ILIKE ? OR i.name ILIKE ? OR p.make_plan_code ILIKE ?)"); params.push(like, like, like); }
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM ap_item_params p JOIN pdm_items i ON i.id = p.item_id WHERE ${clauses.join(" AND ")}`, params)).c);
  const rows = await queryAllAsync(db, `SELECT p.*, i.item_number, i.name, vd.code AS vendor_code FROM ap_item_params p JOIN pdm_items i ON i.id = p.item_id LEFT JOIN mes_vendors vd ON vd.id = p.preferred_vendor_id WHERE ${clauses.join(" AND ")} ORDER BY i.item_number LIMIT ? OFFSET ?`, [...params, size, (pg - 1) * size]);
  return { items: rows.map((r) => out({ item_number: r.item_number, name: r.name }, r, r.vendor_code || "")), total, page: pg, page_size: size };
}
