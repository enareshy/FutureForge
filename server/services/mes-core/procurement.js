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
import { mailVendor } from "../procurement/mail.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter, resolveScope } from "../access-control/engine.js";
import { scopeDecision } from "../access-control/scope.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { PROCUREMENT_RESOURCES as PR } from "../procurement/constants.js";
import { vendorHolds } from "../procurement/eligibility.js";
import { roundMajor } from "../procurement/currency.js";
import { rankBids } from "../procurement/ranking.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { fromStore, parseInstant, toIso, toStore } from "./time.js";
import { requireItem } from "./tracking.js";
import { receiveLot } from "./identities.js";
import { inventoryView, receiveStock, requireLocation } from "./inventory.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const VENDOR_STATUSES = ["CANDIDATE", "QUALIFIED", "SUSPENDED", "DISQUALIFIED"];
const EVENT_STATUSES = ["DRAFT", "RFP_ISSUED", "UNDER_REVIEW", "RECOMMENDED", "APPROVED", "AWARDED", "CANCELLED"];
const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const label = (s) => String(s).toLowerCase().replace(/_/g, " ");

export async function mayApprove(db, actor, tenantId, ownerOrg, resource = PR.sourcingApproval) {
  const scope = await resolveScope(db, actor, tenantId, resource, "execute");
  return scopeDecision(scope, ownerOrg) === "allow";
}
async function requireApprover(db, actor, tenant, ownerOrg, what, resource = PR.sourcingApproval) {
  if (!(await mayApprove(db, actor, tenant, ownerOrg, resource))) throw conflict(`${what} needs the procurement approval permission`, { needs: `${resource}:execute` });
}

/** An expired required document or an approved-list block stops a vendor being invited, issued to or awarded, even while its status is QUALIFIED. */
export async function requireNoHolds(db, tenant, vendor, eventId) {
  const holds = await vendorHolds(db, tenant, vendor.id, { eventId });
  if (holds.length) throw conflict(`Vendor ${vendor.code} cannot be used: ${holds.join("; ")}`, { vendor: vendor.code, holds });
}

export async function allocate(db, table, prefix, tenant, insert) {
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

export async function vendorRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw procurementNotFound("Vendor", ref);
  await guardRecord(db, { tenantId, resource: PR.vendors, action, objectType: OBJECT_TYPES.vendor, row });
  return row;
}

export async function createVendor(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: PR.vendors, ownerOrg: owner });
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
  const row = await vendorRow(db, tenant, ref, "read"); // the decision is the approver's: checked below with the vendor approval right
  const status = v.oneOf(body.status, VENDOR_STATUSES, { label: "status", fail: bad });
  if (status === row.status) throw conflict(`The vendor is already ${label(status)}`);
  if (row.status === "DISQUALIFIED" && status !== "CANDIDATE") throw conflict("A disqualified vendor can only go back to candidate, and be qualified again from there");
  await requireApprover(db, actor, tenant, row.organization_id, "Changing a vendor's qualification", PR.vendorApproval);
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
  const access = await listFilter(db, { tenantId, resource: PR.vendors, objectType: OBJECT_TYPES.vendor });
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

export async function eventRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_sourcing_events WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_sourcing_events WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw procurementNotFound("Sourcing event", ref);
  await guardRecord(db, { tenantId, resource: PR.sourcing, action, objectType: OBJECT_TYPES.sourcingEvent, row });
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
      total: roundMajor(b.total, b.currency), notes: b.notes || null,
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
  await guardCreate(db, { tenantId: tenant, resource: PR.sourcing, ownerOrg: owner });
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
export async function step(db, tenant, row, patch, action, actor, ip, extra = {}) {
  const keys = Object.keys(patch);
  if (keys.length) {
    // A change of status only applies to the status the caller saw: of two people acting at once, one wins and the other is told.
    const moves = "status" in patch;
    const done = await runAsync(db, `UPDATE mes_sourcing_events SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?${moves ? " AND status = ?" : ""}`, [...keys.map((k) => patch[k]), nowIso(), row.id, ...(moves ? [row.status] : [])]);
    if (moves && !done.changes) throw conflict("Someone else has just moved this sourcing event on; open it again to see where it stands");
  }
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
  const access = await listFilter(db, { tenantId, resource: PR.sourcing, objectType: OBJECT_TYPES.sourcingEvent });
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

export const must = (row, ...statuses) => {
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
  await requireNoHolds(db, tenant, vendor, row.id);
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
  const bidders = await queryAllAsync(db, "SELECT v.id, v.code, v.status FROM mes_sourcing_bidders b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.event_id = ?", [row.id]);
  if (!String(row.scope || "").trim()) throw bad("Write the scope of work before issuing the RFP");
  if (Number(lines.c) === 0) throw bad("List what is to be bought before issuing the RFP");
  if (!bidders.length) throw bad("Invite at least one qualified vendor before issuing the RFP");
  if (!row.bids_due) throw bad("Set the date bids are due before issuing the RFP");
  const gone = bidders.find((b) => b.status !== "QUALIFIED");
  if (gone) throw conflict(`Vendor ${gone.code} is no longer qualified; remove it from the bidders list`, { vendor: gone.code });
  for (const b of bidders) await requireNoHolds(db, tenant, b, row.id);
  const issued = await step(db, tenant, row, { status: "RFP_ISSUED" }, "issue_rfp", actor, ip);
  for (const b of bidders) await mailVendor(db, tenant, b.id, { kind: "rfq-issued", subject: `Request for quotation ${row.number}: ${row.title}`, lines: [`You are invited to bid on ${row.number} (${row.title}). Bids are due ${row.bids_due}.`], objectType: "mes_sourcing_event", objectId: row.number, key: `rfq:${row.number}` });
  return issued;
}

export async function recordBid(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id && !actor?.portal_vendor_user_id) throw bad("A user must be signed in");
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
  if (row.bids_due && new Date(`${String(row.bids_due).replace(" ", "T")}Z`).getTime() < Date.now()) {
    throw conflict(`Bidding closed on ${toIso(fromStore(row.bids_due))}; extend the due date to take a late bid`, { bids_due: toIso(fromStore(row.bids_due)) });
  }
  await transactionAsync(db, async () => {
    const locked = await queryOneAsync(db, "SELECT status FROM mes_sourcing_events WHERE id = ? FOR UPDATE", [row.id]);
    if (locked.status !== "RFP_ISSUED") throw conflict(`Bidding is closed: this event is ${label(locked.status)}`, { status: locked.status });
    const existing = await queryOneAsync(db, "SELECT id FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
    let bidId;
    if (existing) {
      bidId = Number(existing.id);
      await runAsync(db, "UPDATE mes_sourcing_bids SET currency = ?, lead_time_days = ?, total = ?, notes = ?, received_by = ?, received_at = ? WHERE id = ?", [currency, lead, total, notes, actor.id ?? null, nowIso(), bidId]);
      await runAsync(db, "DELETE FROM mes_sourcing_bid_lines WHERE bid_id = ?", [bidId]);
    } else {
      const created = await runAsync(db, "INSERT INTO mes_sourcing_bids (tenant_id, event_id, vendor_id, currency, lead_time_days, total, notes, received_by, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, vendor.id, currency, lead, total, notes, actor.id ?? null, nowIso()]);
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

/** Give bidders more time (RFP issued only): the new date must be later than the old one, with a reason. */
export async function extendBidding(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RFP_ISSUED");
  let due;
  try {
    due = parseInstant(body.bids_due, "bids_due");
  } catch (error) {
    throw bad(error.message);
  }
  if (due.getTime() <= Date.now()) throw bad("The new due date must be in the future");
  if (row.bids_due && due.getTime() <= new Date(`${String(row.bids_due).replace(" ", "T")}Z`).getTime()) throw bad("The new due date must be later than the current one");
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  return step(db, tenant, row, { bids_due: toStore(due) }, "extend_bidding", actor, ip, { reason, from: row.bids_due ? toIso(fromStore(row.bids_due)) : null, to: due.toISOString() });
}

/**
 * The bids side by side: one row per item with every vendor's unit price (the lowest marked), and one row per vendor with total, lead time and reviews.
 * Prices are compared only among bids in the same currency.
 */
export async function comparison(db, tenantId, ref) {
  const event = await eventOut(db, (await eventRow(db, tenantId, ref)).id);
  const currencies = [...new Set(event.bids.map((b) => b.currency))];
  const lowest = new Map(); // `${currency}:${line}` -> lowest unit price
  for (const bid of event.bids) {
    for (const p of bid.prices) {
      const key = `${bid.currency}:${p.line_id}`;
      if (!lowest.has(key) || p.unit_price < lowest.get(key)) lowest.set(key, p.unit_price);
    }
  }
  const cheapest = new Map(currencies.map((c) => [c, Math.min(...event.bids.filter((b) => b.currency === c).map((b) => b.total))]));
  return {
    event: { number: event.number, title: event.title, status: event.status, bids_due: event.bids_due },
    mixed_currencies: currencies.length > 1,
    ranking: await rankBids(db, tenantId, event.id),
    items: event.lines.map((l) => ({
      line_id: l.id, item_number: l.item_number, quantity: l.quantity, uom: l.uom,
      prices: event.bids.map((b) => {
        const price = b.prices.find((p) => p.line_id === l.id)?.unit_price ?? null;
        return { vendor: b.vendor.code, currency: b.currency, unit_price: price, amount: price == null ? null : roundMajor(price * l.quantity, b.currency), lowest: price != null && price === lowest.get(`${b.currency}:${l.id}`) };
      }),
    })),
    vendors: event.bids.map((b) => ({
      vendor: b.vendor.code, name: b.vendor.name, currency: b.currency, total: b.total, lead_time_days: b.lead_time_days,
      over_cheapest_percent: cheapest.get(b.currency) > 0 ? round(((b.total - cheapest.get(b.currency)) / cheapest.get(b.currency)) * 100, 1) : 0,
      technical: b.technical, commercial: b.commercial, recommended: b.recommended,
    })),
    bidders_without_bid: event.bidders.filter((b) => !event.bids.some((x) => x.vendor.id === b.vendor_id)).map((b) => ({ vendor: b.code, status: b.status })),
    source_module: SOURCE_MODULE,
  };
}

/**
 * "We need to buy this": a sourcing event drafted from what a work order is short of (required against stock and what was issued, the inventory view).
 * Items already on a sourcing event for the same order that is still alive are left out and listed, so nothing is bought twice.
 */
export async function createFromShortages(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!body.work_order) throw bad("work_order is required");
  const wo = await getWorkOrderRow(db, tenant, body.work_order);
  if (!wo) throw procurementNotFound("Work order", body.work_order);
  const view = await inventoryView(db, tenant, { workOrder: wo.id });
  const allShort = view.lines.filter((l) => l.shortage && l.short_by > 0);
  const notSetUp = allShort.filter((l) => l.item_type === null).map((l) => l.item_number); // required by the BOM but no item record: it cannot be put on an RFP
  const short = allShort.filter((l) => l.item_type !== null);
  if (!short.length && notSetUp.length) throw conflict(`Nothing short can be sourced: ${notSetUp.join(", ")} has no item record yet`, { not_set_up: notSetUp });
  if (!short.length) throw conflict(`Work order ${wo.number} is not short of anything`, { work_order: wo.number });
  const sourced = await queryAllAsync(db, `SELECT DISTINCT lower(i.item_number) AS item FROM mes_sourcing_lines l JOIN mes_sourcing_events e ON e.id = l.event_id JOIN pdm_items i ON i.id = l.item_id WHERE e.work_order_id = ? AND e.status NOT IN ('CANCELLED')`, [wo.id]);
  const already = new Set(sourced.map((r) => r.item));
  const lines = short.filter((l) => !already.has(String(l.item_number).toLowerCase()));
  const skipped = short.filter((l) => already.has(String(l.item_number).toLowerCase())).map((l) => l.item_number);
  if (!lines.length) throw conflict(`Everything work order ${wo.number} is short of is already being sourced`, { already_sourced: skipped });
  const event = await createEvent(db, tenant, {
    title: body.title || `Material for ${wo.number}`,
    scope: body.scope || `Material short for work order ${wo.number}: ${lines.map((l) => `${l.item_number} x${l.short_by}`).join(", ")}`,
    work_order: wo.number, organization_id: body.organization_id,
    lines: lines.map((l) => ({ item: l.item_number, quantity: l.short_by, uom: l.uom })),
  }, actor, ip);
  return { event, skipped_already_sourced: skipped, not_set_up: notSetUp };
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
  const row = await eventRow(db, tenant, ref, "read");
  must(row, "RECOMMENDED");
  await requireApprover(db, actor, tenant, row.organization_id, "Approving a recommendation");
  if (Number(row.recommended_by) === Number(actor.id)) throw conflict("The person who made the recommendation cannot approve it");
  return step(db, tenant, row, { status: "APPROVED", decided_by: actor.id, decided_at: nowIso(), decision_note: v.text(body.note, { max: 1000, label: "note", fail: bad }) }, "approve", actor, ip);
}

export async function returnForReview(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "read");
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

export async function agreementRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw procurementNotFound("Purchase agreement", ref);
  await guardRecord(db, { tenantId, resource: PR.agreements, action, objectType: OBJECT_TYPES.purchaseAgreement, row });
  return row;
}

const todayText = () => new Date().toISOString().slice(0, 10);
const daysLeft = (to) => (to ? Math.ceil((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${todayText()}T00:00:00Z`)) / 86400000) : null);

export async function agreementOut(db, id) {
  const a = await queryOneAsync(db, "SELECT a.*, e.number AS event_number, e.title AS event_title, v.code AS vendor_code, v.name AS vendor_name FROM mes_purchase_agreements a LEFT JOIN mes_sourcing_events e ON e.id = a.event_id JOIN mes_vendors v ON v.id = a.vendor_id WHERE a.id = ?", [Number(id)]);
  const lines = await queryAllAsync(db, "SELECT l.id, i.item_number, i.name AS item_name, l.quantity, l.min_quantity, l.uom, l.unit_price FROM proc_agreement_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.agreement_id = ? ORDER BY l.id", [a.id]);
  const breaks = lines.length ? await queryAllAsync(db, `SELECT agreement_line_id, from_quantity, unit_price FROM proc_price_breaks WHERE agreement_line_id IN (${lines.map(() => "?").join(",")}) ORDER BY from_quantity`, lines.map((l) => l.id)) : [];
  const left = daysLeft(a.valid_to);
  return {
    id: Number(a.id), number: a.number, kind: a.kind, title: a.title || null, status: a.status, event: a.event_number ? { number: a.event_number, title: a.event_title } : null, vendor: { code: a.vendor_code, name: a.vendor_name },
    total: roundMajor(a.total, a.currency), currency: a.currency, terms: a.terms || null, erp_reference: a.erp_reference || null,
    valid_from: a.valid_from || null, valid_to: a.valid_to || null, days_left: left, expired: left != null && left < 0,
    sent_at: a.sent_at || null, executed_at: a.executed_at || null, cancel_reason: a.cancel_reason || null,
    lines: lines.map((l) => ({
      id: Number(l.id), item_number: l.item_number, item_name: l.item_name, quantity: l.quantity == null ? null : Number(l.quantity), min_quantity: l.min_quantity == null ? null : Number(l.min_quantity), uom: l.uom, unit_price: Number(l.unit_price),
      amount: l.quantity == null ? null : roundMajor(Number(l.quantity) * Number(l.unit_price), a.currency),
      breaks: breaks.filter((b) => Number(b.agreement_line_id) === Number(l.id)).map((b) => ({ from_quantity: Number(b.from_quantity), unit_price: Number(b.unit_price) })),
    })),
    organization_id: a.organization_id == null ? null : Number(a.organization_id), created_at: a.created_at, updated_at: a.updated_at, source_module: SOURCE_MODULE,
  };
}

export async function agreementStep(db, tenant, row, patch, action, actor, ip, payload = {}) {
  const keys = Object.keys(patch);
  if (keys.length) {
    const moves = "status" in patch;
    const done = await runAsync(db, `UPDATE mes_purchase_agreements SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?${moves ? " AND status = ?" : ""}`, [...keys.map((k) => patch[k]), nowIso(), row.id, ...(moves ? [row.status] : [])]);
    if (moves && !done.changes) throw conflict("Someone else has just moved this agreement on; open it again to see where it stands");
  }
  const out = await agreementOut(db, row.id);
  await writeAuditAsync(db, { actor, action: `mes.purchase_agreement.${action}`, resourceType: OBJECT_TYPES.purchaseAgreement, resourceId: row.id, ip, details: { number: out.number, from: row.status, to: out.status, erp_reference: out.erp_reference } });
  await publishMesEvent(db, { eventType: EVENT_CODES.AGREEMENT_CHANGED, objectType: OBJECT_TYPES.purchaseAgreement, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: out.number, status: out.status, action, ...payload } }, actor);
  return out;
}

/** Writes one agreement (with its lines) for a winning bid. Runs inside the award's transaction. */
async function makeAgreement(db, tenant, row, entry, terms, actor) {
  const total = entry.shares.reduce((sum, s) => sum + s.quantity * s.unit_price, 0);
  return allocate(db, "mes_purchase_agreements", "PA", tenant, async (seq, number) => {
    const ts = nowIso();
    const created = await runAsync(db, "INSERT INTO mes_purchase_agreements (tenant_id, organization_id, seq, number, event_id, vendor_id, bid_id, status, total, currency, terms, kind, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, 'AWARD', ?, ?, ?)", [tenant, row.organization_id, seq, number, row.id, entry.bid.vendor_id, entry.bid.id, entry.whole ? entry.bid.total : total, entry.bid.currency, terms, actor.id, ts, ts]);
    const agreementId = Number(created.lastInsertId);
    for (const s of entry.shares) {
      await runAsync(db, "INSERT INTO proc_agreement_lines (tenant_id, agreement_id, item_id, uom, quantity, unit_price, event_line_id) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, agreementId, s.line.item_id, s.line.uom, s.quantity, s.unit_price, s.line.id]);
      await runAsync(db, "INSERT INTO proc_award_shares (tenant_id, event_id, agreement_id, line_id, vendor_id, quantity, unit_price, lowest, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, agreementId, s.line.id, entry.bid.vendor_id, s.quantity, s.unit_price, s.lowest, s.reason || ""]);
    }
    return agreementId;
  });
}

/**
 * Award an approved sourcing event.
 *   - Without `splits`: one agreement from the recommended bid, at that bid's prices. When the recommended bid is not the lowest acceptable one
 *     (converted into the default currency with the entered rates), `reason` says why; it is recorded with the award.
 *   - With `splits` ([{ item, vendor, quantity, reason }]): the quantity of each item is shared between vendors that bid, one agreement per
 *     vendor. It needs the approval permission and a `reason`; a share that does not go to the lowest bid for that item needs its own reason.
 * Every winner must be qualified, free of holds and technically acceptable.
 */
export async function award(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "APPROVED");
  const terms = v.text(body.terms, { max: 4000, label: "terms", fail: bad });
  const reason = v.text(body.reason, { max: 1000, label: "reason", fail: bad });
  const lines = await queryAllAsync(db, "SELECT l.id, l.item_id, l.quantity, l.uom, i.item_number FROM mes_sourcing_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.event_id = ? ORDER BY l.id", [row.id]);
  const ranking = await rankBids(db, tenant, row.id);
  const rateOf = new Map(ranking.items.map((r) => [r.bid_id, r.rate]));
  const priceRows = await queryAllAsync(db, "SELECT bl.bid_id, bl.line_id, bl.unit_price FROM mes_sourcing_bid_lines bl JOIN mes_sourcing_bids b ON b.id = bl.bid_id WHERE b.event_id = ?", [row.id]);
  const priceOf = (bidId, lineId) => Number(priceRows.find((p) => Number(p.bid_id) === Number(bidId) && Number(p.line_id) === Number(lineId))?.unit_price);
  // The lowest unit price per item among the bids that can be compared (a bid with no rate for its currency cannot be).
  const lowestPrice = (lineId) => {
    const all = priceRows.filter((p) => Number(p.line_id) === Number(lineId) && rateOf.get(Number(p.bid_id)) != null).map((p) => Number(p.unit_price) * rateOf.get(Number(p.bid_id)));
    return all.length ? Math.min(...all) : null;
  };
  const isLowest = (bidId, lineId) => {
    const low = lowestPrice(lineId);
    const rate = rateOf.get(Number(bidId));
    return low == null || rate == null ? true : Number(priceOf(bidId, lineId)) * rate <= low + 1e-9;
  };
  const plan = [];
  if (Array.isArray(body.splits) && body.splits.length) {
    await requireApprover(db, actor, tenant, row.organization_id, "A split award");
    if (Number(row.recommended_by) === Number(actor.id)) throw conflict("The person who made the recommendation cannot split the award");
    if (reason.length < 3) throw bad("Say why the award is split (reason)");
    const byVendor = new Map();
    const given = new Map();
    for (const s of body.splits) {
      const line = lines.find((l) => String(l.item_number).toLowerCase() === String(s.item ?? "").trim().toLowerCase());
      if (!line) throw bad(`${s.item} is not on this request`);
      const quantity = Number(s.quantity);
      if (!(quantity > 0)) throw bad(`The quantity of ${line.item_number} given to ${s.vendor} must be above 0`);
      const vendor = await vendorRow(db, tenant, s.vendor);
      const bid = await queryOneAsync(db, "SELECT * FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
      if (!bid) throw conflict(`Vendor ${vendor.code} did not bid on this event`);
      const shareReason = v.text(s.reason, { max: 500, label: "split reason", fail: bad });
      const lowest = isLowest(bid.id, line.id);
      if (!lowest && shareReason.length < 3) throw bad(`Say why ${line.item_number} goes to ${vendor.code}, who is not the lowest bid for it`);
      const entry = byVendor.get(Number(vendor.id)) || { bid, vendor, shares: [], whole: false };
      if (entry.shares.some((x) => Number(x.line.id) === Number(line.id))) throw bad(`${line.item_number} is listed twice for ${vendor.code}`);
      entry.shares.push({ line, quantity, unit_price: priceOf(bid.id, line.id), lowest, reason: shareReason });
      byVendor.set(Number(vendor.id), entry);
      given.set(Number(line.id), (given.get(Number(line.id)) || 0) + quantity);
    }
    for (const l of lines) {
      const got = given.get(Number(l.id)) || 0;
      if (Math.abs(got - Number(l.quantity)) > 1e-6) throw bad(`The shares of ${l.item_number} add up to ${got}, but ${Number(l.quantity)} are needed`, { item: l.item_number, given: got, needed: Number(l.quantity) });
    }
    plan.push(...byVendor.values());
  } else {
    const bid = await queryOneAsync(db, "SELECT * FROM mes_sourcing_bids WHERE id = ?", [row.recommended_bid_id]);
    if (!bid) throw conflict("The recommended bid is missing");
    const vendor = await queryOneAsync(db, "SELECT id, code, status FROM mes_vendors WHERE id = ?", [bid.vendor_id]);
    const mine = ranking.items.find((r) => r.bid_id === Number(bid.id));
    const lowest = ranking.items.find((r) => r.vendor === ranking.lowest_vendor);
    if (mine?.converted_total != null && lowest && lowest.vendor !== vendor.code && mine.converted_total > lowest.converted_total && reason.length < 3) {
      throw bad(`This award is not to the lowest acceptable bid (${lowest.vendor}, ${lowest.converted_total} ${ranking.default_currency}); say why in "reason"`, { lowest_vendor: lowest.vendor });
    }
    plan.push({ bid, vendor, whole: true, shares: lines.map((l) => ({ line: l, quantity: Number(l.quantity), unit_price: priceOf(bid.id, l.id), lowest: isLowest(bid.id, l.id), reason: "" })) });
  }
  for (const entry of plan) {
    const winner = await queryOneAsync(db, "SELECT v.id, v.code, v.status, b.technically_acceptable FROM mes_sourcing_bids b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.id = ?", [entry.bid.id]);
    if (winner.status !== "QUALIFIED") throw conflict(`Vendor ${winner.code} is ${label(winner.status)} now; send the recommendation back for review`, { vendor: winner.code, status: winner.status });
    await requireNoHolds(db, tenant, winner, row.id);
    if (winner.technically_acceptable !== true) throw conflict(`The bid of ${winner.code} is not technically acceptable`);
  }
  const ids = await transactionAsync(db, async () => {
    // Two people awarding at once: the second waits here, then finds the event already awarded.
    const locked = await queryOneAsync(db, "SELECT status FROM mes_sourcing_events WHERE id = ? FOR UPDATE", [row.id]);
    if (locked.status !== "APPROVED") throw conflict(`This event is ${label(locked.status)}; it was awarded or changed by someone else`, { status: locked.status });
    const made = [];
    for (const entry of plan) made.push(await makeAgreement(db, tenant, row, entry, terms, actor));
    await runAsync(db, "UPDATE mes_sourcing_events SET status = 'AWARDED', award_reason = ?, updated_at = ? WHERE id = ?", [reason, nowIso(), row.id]);
    return made;
  });
  const event = await step(db, tenant, { ...row, status: "APPROVED" }, {}, "award", actor, ip, plan.length > 1 ? { split: plan.length, reason } : reason ? { reason } : {});
  const agreements = [];
  for (const id of ids) agreements.push(await agreementStep(db, tenant, await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE id = ?", [id]), {}, "create", actor, ip));
  return { event, agreement: agreements[0], agreements };
}

export async function getAgreement(db, tenantId, ref) {
  return agreementOut(db, (await agreementRow(db, tenantId, ref)).id);
}

export async function listAgreements(db, tenantId, { status, q, kind, expiringWithin, page, pageSize } = {}) {
  const clauses = ["a.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    const s = String(status).trim().toUpperCase();
    if (!["DRAFT", "SENT", "EXECUTED", "CANCELLED"].includes(s)) throw bad("status must be DRAFT, SENT, EXECUTED or CANCELLED");
    clauses.push("a.status = ?");
    params.push(s);
  }
  if (kind) {
    clauses.push("a.kind = ?");
    params.push(v.oneOf(kind, ["AWARD", "CONTRACT"], { label: "kind", fail: bad }));
  }
  if (expiringWithin !== undefined && expiringWithin !== null && expiringWithin !== "") {
    const days = v.wholeNumber(expiringWithin, { label: "expiring_within", min: 0, max: 3650, fail: bad });
    clauses.push("a.valid_to IS NOT NULL AND a.valid_to <= ? AND a.status IN ('SENT', 'EXECUTED')");
    params.push(new Date(Date.now() + days * 86400000).toISOString().slice(0, 10));
  }
  if (q) {
    clauses.push("(a.number ILIKE ? OR v.name ILIKE ? OR a.erp_reference ILIKE ? OR a.title ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like, like);
  }
  const access = await listFilter(db, { tenantId, resource: PR.agreements, objectType: OBJECT_TYPES.purchaseAgreement, orgColumn: "a.organization_id", idColumn: "a.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = "FROM mes_purchase_agreements a JOIN mes_vendors v ON v.id = a.vendor_id LEFT JOIN mes_sourcing_events e ON e.id = a.event_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from} WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT a.id, a.number, a.kind, a.title, a.valid_from, a.valid_to, a.status, a.total, a.currency, a.erp_reference, v.code AS vendor_code, v.name AS vendor_name, e.number AS event_number ${from} WHERE ${clauses.join(" AND ")} ORDER BY a.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return {
    items: rows.map((r) => ({ id: Number(r.id), number: r.number, status: r.status, total: roundMajor(r.total, r.currency), currency: r.currency, erp_reference: r.erp_reference || null, vendor: { code: r.vendor_code, name: r.vendor_name }, event: r.event_number || null, kind: r.kind, title: r.title || null, valid_from: r.valid_from || null, valid_to: r.valid_to || null, days_left: daysLeft(r.valid_to), expired: r.valid_to ? daysLeft(r.valid_to) < 0 : false })),
    total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE,
  };
}

// ── Goods received against an executed agreement ─────────────────────────────

const RECEIVED = "COALESCE((SELECT SUM(r.quantity) FROM mes_purchase_receipts r WHERE r.agreement_id = ? AND r.item_id = l.item_id), 0)";

/** Per item: ordered, received and still open, and the receipts themselves. */
export async function receiptsOf(db, tenantId, ref) {
  const row = await agreementRow(db, tenantId, ref);
  const lines = await queryAllAsync(db, `SELECT i.item_number, l.quantity, l.uom, ${RECEIVED} AS received FROM proc_agreement_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.agreement_id = ? ORDER BY l.id`, [row.id, row.id]);
  const receipts = await queryAllAsync(db, "SELECT r.id, r.quantity, r.uom, r.note, r.received_at, i.item_number, lt.lot_number, u.display_name AS by FROM mes_purchase_receipts r JOIN pdm_items i ON i.id = r.item_id LEFT JOIN mes_lots lt ON lt.id = r.lot_id LEFT JOIN users u ON u.id = r.received_by WHERE r.agreement_id = ? ORDER BY r.id", [row.id]);
  const items = lines.map((l) => ({ item_number: l.item_number, ordered: l.quantity == null ? null : Number(l.quantity), received: Number(l.received), open: l.quantity == null ? null : Math.max(0, round(Number(l.quantity) - Number(l.received))), uom: l.uom }));
  const all = items.some((i) => i.open != null) && items.every((i) => i.open == null || i.open <= 1e-9);
  const any = items.some((i) => i.received > 0);
  return {
    agreement: row.number, status: row.status, receipt_status: all ? "COMPLETE" : any ? "PARTIAL" : "NONE", items,
    receipts: receipts.map((r) => ({ id: Number(r.id), item_number: r.item_number, lot_number: r.lot_number ?? null, quantity: Number(r.quantity), uom: r.uom, note: r.note || null, received_by: r.by ?? null, received_at: r.received_at })),
    source_module: SOURCE_MODULE,
  };
}

/**
 * Goods arrive against an executed agreement: a lot is received (the vendor and agreement are its supplier reference) and, when a location is given, put in stock.
 * More than was ordered is refused, so a delivery that is too large is noticed at the door, not in the books.
 */
export async function receiveAgainstAgreement(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await agreementRow(db, tenant, ref, "update");
  if (row.status !== "EXECUTED") throw conflict(`Goods are received against an executed agreement; this one is ${label(row.status)}`, { status: row.status });
  const item = await requireItem(db, tenant, body.item);
  const quantity = Number(body.quantity);
  if (!(quantity > 0)) throw bad("quantity must be a number above 0");
  const line = await queryOneAsync(db, `SELECT l.quantity, l.uom, ${RECEIVED} AS received FROM proc_agreement_lines l WHERE l.agreement_id = ? AND l.item_id = ?`, [row.id, row.id, item.id]);
  if (!line) throw bad(`${item.item_number} is not on agreement ${row.number}`);
  const open = line.quantity == null ? Infinity : Number(line.quantity) - Number(line.received);
  if (quantity > open + 1e-9) throw conflict(`${item.item_number} has ${Math.max(0, open)} ${line.uom} still to arrive on ${row.number}; ${quantity} offered`, { open: Math.max(0, open) });
  const location = body.location ? await requireLocation(db, tenant, body.location, "update") : null;
  if (location && location.status !== "ACTIVE") throw bad(`Location ${location.code} is inactive`);
  const vendor = await queryOneAsync(db, "SELECT code FROM mes_vendors WHERE id = ?", [row.vendor_id]);
  const lot = await receiveLot(db, tenant, { item: item.item_number, lot_number: body.lot_number, quantity, uom: line.uom, expires_on: body.expires_on, supplier_ref: `${vendor.code} ${row.number}`, notes: body.note, organization_id: row.organization_id }, actor, ip);
  if (location) await receiveStock(db, tenant, { item: item.item_number, lot_number: lot.lot_number, quantity, location: location.code, reason: `Received on ${row.number}` }, actor, ip);
  await runAsync(db, "INSERT INTO mes_purchase_receipts (tenant_id, agreement_id, item_id, lot_id, quantity, uom, note, received_by, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, item.id, lot.id, quantity, line.uom, v.text(body.note, { max: 500, label: "note", fail: bad }), actor?.id ?? null, nowIso()]);
  const result = await receiptsOf(db, tenant, row.id);
  await writeAuditAsync(db, { actor, action: "mes.purchase_agreement.receive", resourceType: OBJECT_TYPES.purchaseAgreement, resourceId: row.id, ip, details: { number: row.number, item: item.item_number, lot: lot.lot_number, quantity } });
  await publishMesEvent(db, { eventType: EVENT_CODES.AGREEMENT_CHANGED, objectType: OBJECT_TYPES.purchaseAgreement, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, status: row.status, action: "receive", item: item.item_number, quantity, receipt_status: result.receipt_status } }, actor);
  return result;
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
