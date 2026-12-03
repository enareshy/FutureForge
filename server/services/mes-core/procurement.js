// Procurement (FR-036, docs/MES_CORE.md "Procurement"): the steps from "we need to buy this" to a purchase agreement in the customer's ERP, in
// generic terms (no customer or ERP is named in the code):
//
//   scope of work -> qualified vendors become the bidders list -> RFP issued -> bids recorded -> bidding closed
//   -> technical review and commercial review of every bid -> recommendation (the letter) -> approval -> purchase agreement
//   -> handed to the ERP -> confirmed back with the ERP's own reference (executed)
//
//   DRAFT -> RFP_ISSUED -> UNDER_REVIEW -> RECOMMENDED -> APPROVED -> AWARDED      (CANCELLED from anything before AWARDED; an approver can send a
//                                                                                    recommendation back to UNDER_REVIEW with a reason)
// Separation of duties: the person who recommends cannot approve, and approving (and qualifying a vendor) needs the specific permission
// `iam.mes-core.procurement-approval:execute`. Only a QUALIFIED vendor can be invited. The ERP is reached through the event bus: the agreement is
// published (MesPurchaseAgreementChanged, status SENT) with everything the ERP needs, and the ERP's own reference is recorded when it confirms.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter, resolveScope } from "../access-control/engine.js";
import { scopeDecision } from "../access-control/scope.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { fromStore, parseInstant, toIso, toStore } from "./time.js";
import { requireItem } from "./tracking.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const VENDOR_STATUSES = ["CANDIDATE", "QUALIFIED", "SUSPENDED", "DISQUALIFIED"];
const EVENT_STATUSES = ["DRAFT", "RFP_ISSUED", "UNDER_REVIEW", "RECOMMENDED", "APPROVED", "AWARDED", "CANCELLED"];
const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const label = (s) => String(s).toLowerCase().replace(/_/g, " ");

export async function mayApprove(db, actor, tenantId, ownerOrg) {
  const scope = await resolveScope(db, actor, tenantId, R.procurementApproval, "execute");
  return scopeDecision(scope, ownerOrg) === "allow";
}
async function requireApprover(db, actor, tenant, ownerOrg, what) {
  if (!(await mayApprove(db, actor, tenant, ownerOrg))) throw conflict(`${what} needs the procurement approval permission`, { needs: `${R.procurementApproval}:execute` });
}

async function allocate(db, table, prefix, tenant, insert) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await transactionAsync(db, async () => {
        const max = await queryOneAsync(db, `SELECT COALESCE(MAX(seq), 0) AS m FROM ${table} WHERE tenant_id = ?`, [tenant]);
        const seq = Number(max.m) + 1;
        return insert(seq, `${prefix}-${String(seq).padStart(6, "0")}`);
      });
    } catch (error) {
      if (!v.isUniqueViolation(error)) throw error;
    }
  }
  throw conflict("Could not allocate a number; try again");
}

// ── Vendors ───────────────────────────────────────────────────────────────────

const publicVendor = (r) => ({
  id: Number(r.id), code: r.code, name: r.name, status: r.status, contact: r.contact || null, notes: r.notes || null, status_reason: r.status_reason || null,
  qualified_at: r.qualified_at || null, organization_id: r.organization_id == null ? null : Number(r.organization_id), created_at: r.created_at, updated_at: r.updated_at, source_module: SOURCE_MODULE,
});

async function vendorRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw procurementNotFound("Vendor", ref);
  await guardRecord(db, { tenantId, resource: R.procurement, action, objectType: OBJECT_TYPES.vendor, row });
  return row;
}

export async function createVendor(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.procurement, ownerOrg: owner });
  if (await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = ?", [tenant, code])) throw conflict(`Vendor ${code} already exists`);
  const ts = nowIso();
  const created = await runAsync(db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status, contact, notes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'CANDIDATE', ?, ?, ?, ?, ?)", [tenant, owner, code, name, v.text(body.contact, { max: 500, label: "contact", fail: bad }), v.text(body.notes, { max: 2000, label: "notes", fail: bad }), actor?.id ?? null, ts, ts]);
  const row = await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ?", [Number(created.lastInsertId)]);
  await writeAuditAsync(db, { actor, action: "mes.vendor.create", resourceType: OBJECT_TYPES.vendor, resourceId: row.id, ip, details: { code } });
  await publishMesEvent(db, { eventType: EVENT_CODES.VENDOR_CHANGED, objectType: OBJECT_TYPES.vendor, objectId: row.id, tenantId: tenant, organizationId: owner, payload: { code, status: "CANDIDATE" } }, actor);
  return publicVendor(row);
}

export async function getVendor(db, tenantId, ref) {
  return publicVendor(await vendorRow(db, tenantId, ref));
}

export async function updateVendor(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const row = await vendorRow(db, tenantId, ref, "update");
  const name = body.name === undefined ? row.name : v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const contact = body.contact === undefined ? row.contact : v.text(body.contact, { max: 500, label: "contact", fail: bad });
  const notes = body.notes === undefined ? row.notes : v.text(body.notes, { max: 2000, label: "notes", fail: bad });
  await runAsync(db, "UPDATE mes_vendors SET name = ?, contact = ?, notes = ?, updated_at = ? WHERE id = ?", [name, contact, notes, nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "mes.vendor.update", resourceType: OBJECT_TYPES.vendor, resourceId: row.id, ip, details: { code: row.code } });
  return publicVendor(await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ?", [row.id]));
}

/** Qualify, suspend, disqualify or return to candidate. Any change needs the approval permission; the harsher ones need a reason. */
export async function setVendorStatus(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await vendorRow(db, tenant, ref, "update");
  const status = v.oneOf(body.status, VENDOR_STATUSES, { label: "status", fail: bad });
  if (status === row.status) throw conflict(`The vendor is already ${label(status)}`);
  if (row.status === "DISQUALIFIED" && status !== "CANDIDATE") throw conflict("A disqualified vendor can only go back to candidate, and be qualified again from there");
  await requireApprover(db, actor, tenant, row.organization_id, "Changing a vendor's qualification");
  const reason = v.text(body.reason, { max: 500, label: "reason", fail: bad });
  if (["SUSPENDED", "DISQUALIFIED"].includes(status) && reason.length < 3) throw bad(`A ${label(status)} vendor needs a reason`);
  const ts = nowIso();
  await runAsync(db, "UPDATE mes_vendors SET status = ?, status_reason = ?, qualified_by = ?, qualified_at = ?, updated_at = ? WHERE id = ?", [status, reason, status === "QUALIFIED" ? actor.id : null, status === "QUALIFIED" ? ts : null, ts, row.id]);
  await writeAuditAsync(db, { actor, action: `mes.vendor.${status.toLowerCase()}`, resourceType: OBJECT_TYPES.vendor, resourceId: row.id, ip, details: { code: row.code, from: row.status, to: status, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.VENDOR_CHANGED, objectType: OBJECT_TYPES.vendor, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { code: row.code, status } }, actor);
  return publicVendor(await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ?", [row.id]));
}

export async function listVendors(db, tenantId, { status, q, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(v.oneOf(status, VENDOR_STATUSES, { label: "status", fail: bad }));
  }
  if (q) {
    clauses.push("(code ILIKE ? OR name ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: R.procurement, objectType: OBJECT_TYPES.vendor });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_vendors WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM mes_vendors WHERE ${clauses.join(" AND ")} ORDER BY code LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicVendor), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// ── Sourcing events ───────────────────────────────────────────────────────────

async function eventRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_sourcing_events WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_sourcing_events WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw procurementNotFound("Sourcing event", ref);
  await guardRecord(db, { tenantId, resource: R.procurement, action, objectType: OBJECT_TYPES.sourcingEvent, row });
  return row;
}

async function eventOut(db, id) {
  const e = await queryOneAsync(
    db,
    `SELECT e.*, w.number AS wo_number, cu.display_name AS created_name, ru.display_name AS recommended_name, du.display_name AS decided_name FROM mes_sourcing_events e
     LEFT JOIN mes_work_orders w ON w.id = e.work_order_id LEFT JOIN users cu ON cu.id = e.created_by LEFT JOIN users ru ON ru.id = e.recommended_by LEFT JOIN users du ON du.id = e.decided_by WHERE e.id = ?`,
    [Number(id)]
  );
  const lines = await queryAllAsync(db, "SELECT l.id, l.quantity, l.uom, i.item_number, i.name AS item_name FROM mes_sourcing_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.event_id = ? ORDER BY l.id", [e.id]);
  const bidders = await queryAllAsync(db, "SELECT b.id, b.status, b.invited_at, v.id AS vendor_id, v.code, v.name, v.status AS vendor_status FROM mes_sourcing_bidders b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.event_id = ? ORDER BY b.id", [e.id]);
  const bids = await queryAllAsync(db, "SELECT b.*, v.code AS vendor_code, v.name AS vendor_name FROM mes_sourcing_bids b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.event_id = ? ORDER BY b.id", [e.id]);
  const prices = await queryAllAsync(db, "SELECT bl.bid_id, bl.line_id, bl.unit_price FROM mes_sourcing_bid_lines bl JOIN mes_sourcing_bids b ON b.id = bl.bid_id WHERE b.event_id = ?", [e.id]);
  // Commercial ranking: among the technically acceptable bids, the cheapest is 1 (bids in different currencies are not ranked against each other).
  const ranked = bids.filter((b) => b.technically_acceptable === true).sort((a, b) => Number(a.total) - Number(b.total));
  const rankOf = new Map(ranked.map((b, i) => [Number(b.id), i + 1]));
  const sameCurrency = new Set(bids.map((b) => b.currency)).size <= 1;
  return {
    id: Number(e.id), number: e.number, title: e.title, scope: e.scope || null, status: e.status,
    work_order: e.wo_number ?? null, bids_due: e.bids_due ? toIso(fromStore(e.bids_due)) : null,
    recommendation: e.recommendation || null, recommended_bid_id: e.recommended_bid_id == null ? null : Number(e.recommended_bid_id),
    recommended_by: e.recommended_name ?? null, recommended_at: e.recommended_at || null, decided_by: e.decided_name ?? null, decided_at: e.decided_at || null,
    decision_note: e.decision_note || null, cancel_reason: e.cancel_reason || null, created_by: e.created_name ?? null,
    organization_id: e.organization_id == null ? null : Number(e.organization_id), created_at: e.created_at, updated_at: e.updated_at,
    lines: lines.map((l) => ({ id: Number(l.id), item_number: l.item_number, item_name: l.item_name, quantity: Number(l.quantity), uom: l.uom })),
    bidders: bidders.map((b) => ({ id: Number(b.id), vendor_id: Number(b.vendor_id), code: b.code, name: b.name, vendor_status: b.vendor_status, status: b.status, invited_at: b.invited_at })),
    bids: bids.map((b) => ({
      id: Number(b.id), vendor: { id: Number(b.vendor_id), code: b.vendor_code, name: b.vendor_name }, currency: b.currency, lead_time_days: b.lead_time_days == null ? null : Number(b.lead_time_days),
      total: round(Number(b.total), 2), notes: b.notes || null,
      prices: prices.filter((p) => Number(p.bid_id) === Number(b.id)).map((p) => ({ line_id: Number(p.line_id), unit_price: Number(p.unit_price) })),
      technical: { acceptable: b.technically_acceptable, score: b.technical_score == null ? null : Number(b.technical_score), note: b.technical_note || null },
      commercial: { reviewed: b.commercial_reviewed === true, note: b.commercial_note || null, rank: sameCurrency ? rankOf.get(Number(b.id)) ?? null : null },
      recommended: Number(e.recommended_bid_id) === Number(b.id), received_at: b.received_at,
    })),
    source_module: SOURCE_MODULE,
  };
}

async function eventLines(db, tenant, rawLines) {
  if (!Array.isArray(rawLines) || !rawLines.length) throw bad("lines is required: [{ item, quantity }]");
  const out = [];
  const seen = new Set();
  for (const l of rawLines) {
    const item = await requireItem(db, tenant, l.item);
    if (seen.has(Number(item.id))) throw bad(`Item ${item.item_number} is on the request twice`);
    seen.add(Number(item.id));
    const quantity = Number(l.quantity);
    if (!(quantity > 0) || quantity > 1_000_000_000) throw bad(`quantity of ${item.item_number} must be above 0`);
    out.push({ item, quantity, uom: v.text(l.uom || "EA", { max: 20, label: "uom", fail: bad }) });
  }
  return out;
}

export async function createEvent(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const title = v.text(body.title, { max: 200, label: "title", required: true, fail: bad });
  const lines = await eventLines(db, tenant, body.lines);
  const wo = body.work_order ? await getWorkOrderRow(db, tenant, body.work_order) : null;
  if (body.work_order && !wo) throw procurementNotFound("Work order", body.work_order);
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : wo?.organization_id ?? defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.procurement, ownerOrg: owner });
  const scope = v.text(body.scope, { max: 4000, label: "scope", fail: bad });
  const id = await allocate(db, "mes_sourcing_events", "SRC", tenant, async (seq, number) => {
    const ts = nowIso();
    const created = await runAsync(db, "INSERT INTO mes_sourcing_events (tenant_id, organization_id, seq, number, title, scope, work_order_id, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)", [tenant, owner, seq, number, title, scope, wo?.id ?? null, actor.id, ts, ts]);
    const eventId = Number(created.lastInsertId);
    for (const l of lines) await runAsync(db, "INSERT INTO mes_sourcing_lines (tenant_id, event_id, item_id, quantity, uom) VALUES (?, ?, ?, ?, ?)", [tenant, eventId, l.item.id, l.quantity, l.uom]);
    return eventId;
  });
  return step(db, tenant, await queryOneAsync(db, "SELECT * FROM mes_sourcing_events WHERE id = ?", [id]), {}, "create", actor, ip);
}

/** Apply a change to an event, audit it, publish it, return it. */
async function step(db, tenant, row, patch, action, actor, ip, extra = {}) {
  const keys = Object.keys(patch);
  if (keys.length) await runAsync(db, `UPDATE mes_sourcing_events SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, [...keys.map((k) => patch[k]), nowIso(), row.id]);
  const out = await eventOut(db, row.id);
  await writeAuditAsync(db, { actor, action: `mes.sourcing.${action}`, resourceType: OBJECT_TYPES.sourcingEvent, resourceId: row.id, ip, details: { number: out.number, from: row.status, to: out.status, ...extra } });
  await publishMesEvent(db, { eventType: EVENT_CODES.SOURCING_CHANGED, objectType: OBJECT_TYPES.sourcingEvent, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: out.number, status: out.status, action } }, actor);
  return out;
}

export async function getEvent(db, tenantId, ref) {
  return eventOut(db, (await eventRow(db, tenantId, ref)).id);
}

export async function listEvents(db, tenantId, { status, q, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    const wanted = String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (wanted.some((s) => !EVENT_STATUSES.includes(s))) throw bad(`status must be one of ${EVENT_STATUSES.join(", ")}`);
    clauses.push(`status IN (${wanted.map(() => "?").join(",")})`);
    params.push(...wanted);
  }
  if (q) {
    clauses.push("(number ILIKE ? OR title ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: R.procurement, objectType: OBJECT_TYPES.sourcingEvent });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_sourcing_events WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(
    db,
    `SELECT id, number, title, status, bids_due, created_at, (SELECT COUNT(*) FROM mes_sourcing_bidders b WHERE b.event_id = mes_sourcing_events.id) AS bidders,
            (SELECT COUNT(*) FROM mes_sourcing_bids b WHERE b.event_id = mes_sourcing_events.id) AS bids FROM mes_sourcing_events WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return {
    items: rows.map((r) => ({ id: Number(r.id), number: r.number, title: r.title, status: r.status, bids_due: r.bids_due ? toIso(fromStore(r.bids_due)) : null, bidders: Number(r.bidders), bids: Number(r.bids), created_at: r.created_at })),
    total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE,
  };
}

const must = (row, ...statuses) => {
  if (!statuses.includes(row.status)) throw conflict(`This step needs a sourcing event that is ${statuses.map(label).join(" or ")}; it is ${label(row.status)}`, { status: row.status });
};

export async function updateEvent(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "DRAFT");
  const patch = {};
  if (body.title !== undefined) patch.title = v.text(body.title, { max: 200, label: "title", required: true, fail: bad });
  if (body.scope !== undefined) patch.scope = v.text(body.scope, { max: 4000, label: "scope", fail: bad });
  if (body.bids_due !== undefined) {
    try {
      patch.bids_due = body.bids_due ? toStore(parseInstant(body.bids_due, "bids_due")) : null;
    } catch (error) {
      throw bad(error.message);
    }
  }
  if (body.lines !== undefined) {
    const lines = await eventLines(db, tenant, body.lines);
    await transactionAsync(db, async () => {
      await runAsync(db, "DELETE FROM mes_sourcing_lines WHERE event_id = ?", [row.id]);
      for (const l of lines) await runAsync(db, "INSERT INTO mes_sourcing_lines (tenant_id, event_id, item_id, quantity, uom) VALUES (?, ?, ?, ?, ?)", [tenant, row.id, l.item.id, l.quantity, l.uom]);
    });
  }
  return step(db, tenant, row, patch, "update", actor, ip);
}

export async function addBidder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "DRAFT");
  const vendor = await vendorRow(db, tenant, body.vendor);
  if (vendor.status !== "QUALIFIED") throw conflict(`Vendor ${vendor.code} is ${label(vendor.status)}; only a qualified vendor can be invited`, { status: vendor.status });
  if (await queryOneAsync(db, "SELECT id FROM mes_sourcing_bidders WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id])) throw conflict(`Vendor ${vendor.code} is already on the bidders list`);
  await runAsync(db, "INSERT INTO mes_sourcing_bidders (tenant_id, event_id, vendor_id, status, invited_at) VALUES (?, ?, ?, 'INVITED', ?)", [tenant, row.id, vendor.id, nowIso()]);
  return step(db, tenant, row, {}, "add_bidder", actor, ip, { vendor: vendor.code });
}

export async function removeBidder(db, tenantId, ref, vendorRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "DRAFT");
  const vendor = await vendorRow(db, tenant, vendorRef);
  await runAsync(db, "DELETE FROM mes_sourcing_bidders WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
  return step(db, tenant, row, {}, "remove_bidder", actor, ip, { vendor: vendor.code });
}

export async function issueRfp(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "DRAFT");
  const lines = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_sourcing_lines WHERE event_id = ?", [row.id]);
  const bidders = await queryAllAsync(db, "SELECT v.code, v.status FROM mes_sourcing_bidders b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.event_id = ?", [row.id]);
  if (!String(row.scope || "").trim()) throw bad("Write the scope of work before issuing the RFP");
  if (Number(lines.c) === 0) throw bad("List what is to be bought before issuing the RFP");
  if (!bidders.length) throw bad("Invite at least one qualified vendor before issuing the RFP");
  if (!row.bids_due) throw bad("Set the date bids are due before issuing the RFP");
  const gone = bidders.find((b) => b.status !== "QUALIFIED");
  if (gone) throw conflict(`Vendor ${gone.code} is no longer qualified; remove it from the bidders list`, { vendor: gone.code });
  return step(db, tenant, row, { status: "RFP_ISSUED" }, "issue_rfp", actor, ip);
}

export async function recordBid(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RFP_ISSUED");
  const vendor = await vendorRow(db, tenant, body.vendor);
  const bidder = await queryOneAsync(db, "SELECT id, status FROM mes_sourcing_bidders WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
  if (!bidder) throw conflict(`Vendor ${vendor.code} was not invited to this event`);
  if (vendor.status !== "QUALIFIED") throw conflict(`Vendor ${vendor.code} is ${label(vendor.status)}`, { status: vendor.status });
  const lines = await queryAllAsync(db, "SELECT l.id, l.quantity, i.item_number FROM mes_sourcing_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.event_id = ? ORDER BY l.id", [row.id]);
  if (!Array.isArray(body.lines)) throw bad("lines is required: a unit price for every item, [{ item, unit_price }]");
  const priceOf = new Map();
  for (const l of body.lines) {
    const line = lines.find((x) => String(x.item_number).toLowerCase() === String(l.item ?? "").trim().toLowerCase());
    if (!line) throw bad(`${l.item} is not on this request`);
    const price = Number(l.unit_price);
    if (!Number.isFinite(price) || price < 0 || price > 1e12) throw bad(`unit_price of ${line.item_number} must be a number from 0`);
    priceOf.set(Number(line.id), price);
  }
  const missing = lines.filter((l) => !priceOf.has(Number(l.id)));
  if (missing.length) throw bad(`Price every item: missing ${missing.map((m) => m.item_number).join(", ")}`);
  const total = lines.reduce((sum, l) => sum + Number(l.quantity) * priceOf.get(Number(l.id)), 0);
  const currency = String(body.currency || "INR").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw bad("currency must be a three-letter code");
  const lead = body.lead_time_days === undefined || body.lead_time_days === "" || body.lead_time_days === null ? null : v.wholeNumber(body.lead_time_days, { label: "lead_time_days", min: 0, max: 3650, fail: bad });
  const notes = v.text(body.notes, { max: 2000, label: "notes", fail: bad });
  await transactionAsync(db, async () => {
    const existing = await queryOneAsync(db, "SELECT id FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
    let bidId;
    if (existing) {
      bidId = Number(existing.id);
      await runAsync(db, "UPDATE mes_sourcing_bids SET currency = ?, lead_time_days = ?, total = ?, notes = ?, received_by = ?, received_at = ? WHERE id = ?", [currency, lead, total, notes, actor.id, nowIso(), bidId]);
      await runAsync(db, "DELETE FROM mes_sourcing_bid_lines WHERE bid_id = ?", [bidId]);
    } else {
      const created = await runAsync(db, "INSERT INTO mes_sourcing_bids (tenant_id, event_id, vendor_id, currency, lead_time_days, total, notes, received_by, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, vendor.id, currency, lead, total, notes, actor.id, nowIso()]);
      bidId = Number(created.lastInsertId);
    }
    for (const [lineId, price] of priceOf) await runAsync(db, "INSERT INTO mes_sourcing_bid_lines (tenant_id, bid_id, line_id, unit_price) VALUES (?, ?, ?, ?)", [tenant, bidId, lineId, price]);
    await runAsync(db, "UPDATE mes_sourcing_bidders SET status = 'BID_RECEIVED' WHERE id = ?", [bidder.id]);
  });
  await publishMesEvent(db, { eventType: EVENT_CODES.SOURCING_BID_RECEIVED, objectType: OBJECT_TYPES.sourcingEvent, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, vendor: vendor.code } }, actor);
  return step(db, tenant, row, {}, "record_bid", actor, ip, { vendor: vendor.code, total });
}

export async function declineBidder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RFP_ISSUED");
  const vendor = await vendorRow(db, tenant, body.vendor);
  const bidder = await queryOneAsync(db, "SELECT id, status FROM mes_sourcing_bidders WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
  if (!bidder) throw conflict(`Vendor ${vendor.code} was not invited to this event`);
  if (bidder.status === "BID_RECEIVED") throw conflict(`Vendor ${vendor.code} has already bid`);
  await runAsync(db, "UPDATE mes_sourcing_bidders SET status = 'DECLINED' WHERE id = ?", [bidder.id]);
  return step(db, tenant, row, {}, "decline_bidder", actor, ip, { vendor: vendor.code });
}

export async function closeBidding(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RFP_ISSUED");
  const bids = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_sourcing_bids WHERE event_id = ?", [row.id]);
  if (Number(bids.c) === 0) throw bad("No bid has been received yet");
  return step(db, tenant, row, { status: "UNDER_REVIEW" }, "close_bidding", actor, ip);
}

async function bidOf(db, row, vendorRef, tenant) {
  const vendor = await vendorRow(db, tenant, vendorRef);
  const bid = await queryOneAsync(db, "SELECT * FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
  if (!bid) throw procurementNotFound("Bid", vendor.code);
  return { vendor, bid };
}

export async function technicalReview(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "UNDER_REVIEW");
  const { vendor, bid } = await bidOf(db, row, body.vendor, tenant);
  if (typeof body.acceptable !== "boolean") throw bad("acceptable must be true or false");
  const score = body.score === undefined || body.score === null || body.score === "" ? null : Number(body.score);
  if (score !== null && !(score >= 0 && score <= 100)) throw bad("score must be from 0 to 100");
  const note = v.text(body.note, { max: 2000, label: "note", fail: bad });
  if (body.acceptable === false && note.trim().length < 3) throw bad("Say why the bid is not technically acceptable");
  await runAsync(db, "UPDATE mes_sourcing_bids SET technically_acceptable = ?, technical_score = ?, technical_note = ?, technical_by = ? WHERE id = ?", [body.acceptable, score, note, actor.id, bid.id]);
  return step(db, tenant, row, {}, "technical_review", actor, ip, { vendor: vendor.code, acceptable: body.acceptable });
}

export async function commercialReview(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "UNDER_REVIEW");
  const { vendor, bid } = await bidOf(db, row, body.vendor, tenant);
  await runAsync(db, "UPDATE mes_sourcing_bids SET commercial_reviewed = true, commercial_note = ?, commercial_by = ? WHERE id = ?", [v.text(body.note, { max: 2000, label: "note", fail: bad }), actor.id, bid.id]);
  return step(db, tenant, row, {}, "commercial_review", actor, ip, { vendor: vendor.code });
}

export async function recommend(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "UNDER_REVIEW");
  const { vendor, bid } = await bidOf(db, row, body.vendor, tenant);
  const text = v.text(body.recommendation, { max: 4000, label: "recommendation", required: true, fail: bad });
  const bids = await queryAllAsync(db, "SELECT b.technically_acceptable, b.commercial_reviewed, v.code FROM mes_sourcing_bids b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.event_id = ?", [row.id]);
  const open = bids.filter((b) => b.technically_acceptable === null || b.commercial_reviewed !== true);
  if (open.length) throw conflict(`Every bid needs a technical and a commercial review first: ${open.map((b) => b.code).join(", ")}`, { unreviewed: open.map((b) => b.code) });
  if (bid.technically_acceptable !== true) throw conflict(`The bid of ${vendor.code} is not technically acceptable and cannot be recommended`);
  if (vendor.status !== "QUALIFIED") throw conflict(`Vendor ${vendor.code} is ${label(vendor.status)}`, { status: vendor.status });
  return step(db, tenant, row, { status: "RECOMMENDED", recommended_bid_id: bid.id, recommendation: text, recommended_by: actor.id, recommended_at: nowIso(), decision_note: "" }, "recommend", actor, ip, { vendor: vendor.code });
}

export async function approve(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RECOMMENDED");
  await requireApprover(db, actor, tenant, row.organization_id, "Approving a recommendation");
  if (Number(row.recommended_by) === Number(actor.id)) throw conflict("The person who made the recommendation cannot approve it");
  return step(db, tenant, row, { status: "APPROVED", decided_by: actor.id, decided_at: nowIso(), decision_note: v.text(body.note, { max: 1000, label: "note", fail: bad }) }, "approve", actor, ip);
}

export async function returnForReview(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RECOMMENDED");
  await requireApprover(db, actor, tenant, row.organization_id, "Returning a recommendation");
  const reason = v.text(body.reason, { max: 1000, label: "reason", required: true, fail: bad });
  return step(db, tenant, row, { status: "UNDER_REVIEW", recommended_bid_id: null, recommendation: "", decided_by: actor.id, decided_at: nowIso(), decision_note: reason }, "return", actor, ip, { reason });
}

export async function cancelEvent(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  if (["AWARDED", "CANCELLED"].includes(row.status)) throw conflict(`A ${label(row.status)} sourcing event cannot be cancelled`, { status: row.status });
  return step(db, tenant, row, { status: "CANCELLED", cancel_reason: v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad }) }, "cancel", actor, ip);
}

// ── Purchase agreements ───────────────────────────────────────────────────────

async function agreementRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw procurementNotFound("Purchase agreement", ref);
  await guardRecord(db, { tenantId, resource: R.procurement, action, objectType: OBJECT_TYPES.purchaseAgreement, row });
  return row;
}

async function agreementOut(db, id) {
  const a = await queryOneAsync(db, "SELECT a.*, e.number AS event_number, e.title AS event_title, v.code AS vendor_code, v.name AS vendor_name FROM mes_purchase_agreements a JOIN mes_sourcing_events e ON e.id = a.event_id JOIN mes_vendors v ON v.id = a.vendor_id WHERE a.id = ?", [Number(id)]);
  const lines = await queryAllAsync(db, "SELECT i.item_number, l.quantity, l.uom, bl.unit_price FROM mes_sourcing_lines l JOIN pdm_items i ON i.id = l.item_id JOIN mes_sourcing_bid_lines bl ON bl.line_id = l.id AND bl.bid_id = ? WHERE l.event_id = ? ORDER BY l.id", [a.bid_id, a.event_id]);
  return {
    id: Number(a.id), number: a.number, status: a.status, event: { number: a.event_number, title: a.event_title }, vendor: { code: a.vendor_code, name: a.vendor_name },
    total: round(Number(a.total), 2), currency: a.currency, terms: a.terms || null, erp_reference: a.erp_reference || null,
    sent_at: a.sent_at || null, executed_at: a.executed_at || null, cancel_reason: a.cancel_reason || null,
    lines: lines.map((l) => ({ item_number: l.item_number, quantity: Number(l.quantity), uom: l.uom, unit_price: Number(l.unit_price), amount: round(Number(l.quantity) * Number(l.unit_price), 2) })),
    organization_id: a.organization_id == null ? null : Number(a.organization_id), created_at: a.created_at, updated_at: a.updated_at, source_module: SOURCE_MODULE,
  };
}

async function agreementStep(db, tenant, row, patch, action, actor, ip, payload = {}) {
  const keys = Object.keys(patch);
  if (keys.length) await runAsync(db, `UPDATE mes_purchase_agreements SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, [...keys.map((k) => patch[k]), nowIso(), row.id]);
  const out = await agreementOut(db, row.id);
  await writeAuditAsync(db, { actor, action: `mes.purchase_agreement.${action}`, resourceType: OBJECT_TYPES.purchaseAgreement, resourceId: row.id, ip, details: { number: out.number, from: row.status, to: out.status, erp_reference: out.erp_reference } });
  await publishMesEvent(db, { eventType: EVENT_CODES.AGREEMENT_CHANGED, objectType: OBJECT_TYPES.purchaseAgreement, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: out.number, status: out.status, action, ...payload } }, actor);
  return out;
}

/** Award an approved sourcing event: the agreement is made from the recommended bid, at the prices of that bid. */
export async function award(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "APPROVED");
  const bid = await queryOneAsync(db, "SELECT * FROM mes_sourcing_bids WHERE id = ?", [row.recommended_bid_id]);
  if (!bid) throw conflict("The recommended bid is missing");
  const terms = v.text(body.terms, { max: 4000, label: "terms", fail: bad });
  const id = await allocate(db, "mes_purchase_agreements", "PA", tenant, async (seq, number) => {
    const ts = nowIso();
    const created = await runAsync(db, "INSERT INTO mes_purchase_agreements (tenant_id, organization_id, seq, number, event_id, vendor_id, bid_id, status, total, currency, terms, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?)", [tenant, row.organization_id, seq, number, row.id, bid.vendor_id, bid.id, bid.total, bid.currency, terms, actor.id, ts, ts]);
    await runAsync(db, "UPDATE mes_sourcing_events SET status = 'AWARDED', updated_at = ? WHERE id = ?", [ts, row.id]);
    return Number(created.lastInsertId);
  });
  const event = await step(db, tenant, { ...row, status: "APPROVED" }, {}, "award", actor, ip);
  const agreement = await agreementStep(db, tenant, await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE id = ?", [id]), {}, "create", actor, ip);
  return { event, agreement };
}

export async function getAgreement(db, tenantId, ref) {
  return agreementOut(db, (await agreementRow(db, tenantId, ref)).id);
}

export async function listAgreements(db, tenantId, { status, q, page, pageSize } = {}) {
  const clauses = ["a.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    const s = String(status).trim().toUpperCase();
    if (!["DRAFT", "SENT", "EXECUTED", "CANCELLED"].includes(s)) throw bad("status must be DRAFT, SENT, EXECUTED or CANCELLED");
    clauses.push("a.status = ?");
    params.push(s);
  }
  if (q) {
    clauses.push("(a.number ILIKE ? OR v.name ILIKE ? OR a.erp_reference ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like);
  }
  const access = await listFilter(db, { tenantId, resource: R.procurement, objectType: OBJECT_TYPES.purchaseAgreement, orgColumn: "a.organization_id", idColumn: "a.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = "FROM mes_purchase_agreements a JOIN mes_vendors v ON v.id = a.vendor_id JOIN mes_sourcing_events e ON e.id = a.event_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from} WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT a.id, a.number, a.status, a.total, a.currency, a.erp_reference, v.code AS vendor_code, v.name AS vendor_name, e.number AS event_number ${from} WHERE ${clauses.join(" AND ")} ORDER BY a.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return {
    items: rows.map((r) => ({ id: Number(r.id), number: r.number, status: r.status, total: round(Number(r.total), 2), currency: r.currency, erp_reference: r.erp_reference || null, vendor: { code: r.vendor_code, name: r.vendor_name }, event: r.event_number })),
    total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE,
  };
}

/** Hand the agreement to the ERP: it is published with everything the ERP needs; nothing in this system calls a particular ERP. */
export async function sendToErp(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await agreementRow(db, tenant, ref, "update");
  if (row.status !== "DRAFT") throw conflict(`A ${label(row.status)} agreement cannot be sent`, { status: row.status });
  const draft = await agreementOut(db, row.id);
  return agreementStep(db, tenant, row, { status: "SENT", sent_at: nowIso(), sent_by: actor?.id ?? null }, "send", actor, ip, {
    vendor: draft.vendor.code, total: draft.total, currency: draft.currency, terms: draft.terms, lines: draft.lines.map((l) => ({ item: l.item_number, quantity: l.quantity, uom: l.uom, unit_price: l.unit_price })),
  });
}

export async function confirmExecuted(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await agreementRow(db, tenant, ref, "update");
  if (row.status !== "SENT") throw conflict(`Only an agreement that was sent to the ERP can be confirmed; this one is ${label(row.status)}`, { status: row.status });
  const reference = v.text(body.erp_reference, { max: 200, label: "erp_reference", required: true, fail: bad });
  return agreementStep(db, tenant, row, { status: "EXECUTED", erp_reference: reference, executed_at: nowIso() }, "execute", actor, ip);
}

export async function cancelAgreement(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await agreementRow(db, tenant, ref, "update");
  if (!["DRAFT", "SENT"].includes(row.status)) throw conflict(`A ${label(row.status)} agreement cannot be cancelled`, { status: row.status });
  return agreementStep(db, tenant, row, { status: "CANCELLED", cancel_reason: v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad }) }, "cancel", actor, ip);
}
