// What a sourcing event gains in phase 3: attachments (on the event and on a bid), questions and answers shared with every invited vendor,
// addenda that may move the deadline, rounds of "a better offer please" with the earlier offers kept, and the cross-currency ranking.
// The event's own steps (invite, issue, bid, review, recommend, approve, award) stay in mes-core/procurement.js.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { eventRow, must, step, vendorRow } from "../mes-core/procurement.js";
import { OBJECT_TYPES } from "../mes-core/constants.js";
import { fromStore, parseInstant, toIso, toStore } from "../mes-core/time.js";
import * as v from "../mes-core/validation.js";
import { roundMajor } from "./currency.js";
import { rankBids } from "./ranking.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const EVENT_KIND = "sourcing_event";
const BID_KIND = "sourcing_bid";
const OPEN_FOR_FILES = ["DRAFT", "RFP_ISSUED", "UNDER_REVIEW", "RECOMMENDED", "APPROVED"];

// ── Attachments ───────────────────────────────────────────────────────────────

const fileOut = (a) => ({ shared_with_vendors: a.share_with_vendors === true, id: Number(a.id), kind: a.record_kind === BID_KIND ? "bid" : "event", bid_id: a.record_kind === BID_KIND ? Number(a.record_id) : null, vendor: a.vendor_code || null, title: a.title, file_reference: a.file_reference, created_by: a.created_by == null ? null : Number(a.created_by), created_at: a.created_at });

/** Files on the event and on its bids (drawings, specifications, quotations). */
export async function listFiles(db, tenantId, ref) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref);
  const rows = await queryAllAsync(
    db,
    `SELECT a.*, vd.code AS vendor_code FROM proc_attachments a
       LEFT JOIN mes_sourcing_bids b ON a.record_kind = '${BID_KIND}' AND b.id = a.record_id
       LEFT JOIN mes_vendors vd ON vd.id = b.vendor_id
      WHERE a.tenant_id = ? AND ((a.record_kind = '${EVENT_KIND}' AND a.record_id = ?) OR (a.record_kind = '${BID_KIND}' AND a.record_id IN (SELECT id FROM mes_sourcing_bids WHERE event_id = ?)))
      ORDER BY a.id`,
    [tenant, row.id, row.id]
  );
  return { items: rows.map(fileOut) };
}

export async function addFile(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  if (!OPEN_FOR_FILES.includes(row.status)) throw conflict(`Files cannot be added to a ${row.status.toLowerCase()} sourcing event`, { status: row.status });
  const file = v.text(body.file_reference, { max: 500, label: "file_reference", required: true, fail: bad });
  let kind = EVENT_KIND;
  let recordId = row.id;
  if (body.vendor) {
    const vendor = await vendorRow(db, tenant, body.vendor);
    const bid = await queryOneAsync(db, "SELECT id FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]);
    if (!bid) throw conflict(`Vendor ${vendor.code} has no bid on this event to attach a file to`);
    kind = BID_KIND;
    recordId = bid.id;
  }
  await runAsync(db, "INSERT INTO proc_attachments (tenant_id, record_kind, record_id, title, file_reference, created_by, share_with_vendors) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, kind, recordId, v.text(body.title, { max: 200, label: "title", fail: bad }), file, actor?.id ?? null, kind === EVENT_KIND && (body.share_with_vendors === true || body.share_with_vendors === "true")]);
  await writeAuditAsync(db, { actor, action: "procurement.sourcing.attach", resourceType: OBJECT_TYPES.sourcingEvent, resourceId: row.id, ip, details: { number: row.number, file_reference: file, on: kind === BID_KIND ? "bid" : "event" } });
  return listFiles(db, tenant, row.id);
}

export async function removeFile(db, tenantId, ref, fileId, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  const found = await queryOneAsync(db, `SELECT a.id FROM proc_attachments a WHERE a.id = ? AND a.tenant_id = ? AND ((a.record_kind = '${EVENT_KIND}' AND a.record_id = ?) OR (a.record_kind = '${BID_KIND}' AND a.record_id IN (SELECT id FROM mes_sourcing_bids WHERE event_id = ?)))`, [Number(fileId), tenant, row.id, row.id]);
  if (!found) throw procurementNotFound("File", fileId);
  await runAsync(db, "DELETE FROM proc_attachments WHERE id = ?", [found.id]);
  await writeAuditAsync(db, { actor, action: "procurement.sourcing.detach", resourceType: OBJECT_TYPES.sourcingEvent, resourceId: row.id, ip, details: { number: row.number, file_id: Number(fileId) } });
  return listFiles(db, tenant, row.id);
}

// ── Questions and answers ─────────────────────────────────────────────────────

const questionOut = (q) => ({ id: Number(q.id), vendor: q.vendor_code || null, question: q.question, answer: q.answer || null, shared: q.shared === true, asked_at: q.asked_at, answered_at: q.answered_at || null });

export async function listQuestions(db, tenantId, ref) {
  const row = await eventRow(db, tenantId, ref);
  const rows = await queryAllAsync(db, "SELECT q.*, vd.code AS vendor_code FROM proc_sourcing_questions q LEFT JOIN mes_vendors vd ON vd.id = q.vendor_id WHERE q.event_id = ? ORDER BY q.id", [row.id]);
  return { items: rows.map(questionOut) };
}

/** A question from an invited vendor, written down by the buyer (until the supplier portal exists). */
export async function ask(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RFP_ISSUED");
  let vendorId = null;
  if (body.vendor) {
    const vendor = await vendorRow(db, tenant, body.vendor);
    if (!(await queryOneAsync(db, "SELECT id FROM mes_sourcing_bidders WHERE event_id = ? AND vendor_id = ?", [row.id, vendor.id]))) throw conflict(`Vendor ${vendor.code} was not invited to this event`);
    vendorId = Number(vendor.id);
  }
  const text = v.text(body.question, { max: 2000, label: "question", required: true, fail: bad });
  await runAsync(db, "INSERT INTO proc_sourcing_questions (tenant_id, event_id, vendor_id, question, asked_by) VALUES (?, ?, ?, ?, ?)", [tenant, row.id, vendorId, text, actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "procurement.sourcing.question", resourceType: OBJECT_TYPES.sourcingEvent, resourceId: row.id, ip, details: { number: row.number } });
  return listQuestions(db, tenant, row.id);
}

/** The answer goes to every invited vendor unless `shared` is false (a question about one vendor's own offer). */
export async function answer(db, tenantId, ref, questionId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  const q = await queryOneAsync(db, "SELECT id FROM proc_sourcing_questions WHERE id = ? AND event_id = ?", [Number(questionId), row.id]);
  if (!q) throw procurementNotFound("Question", questionId);
  const text = v.text(body.answer, { max: 4000, label: "answer", required: true, fail: bad });
  await runAsync(db, "UPDATE proc_sourcing_questions SET answer = ?, shared = ?, answered_by = ?, answered_at = ? WHERE id = ?", [text, body.shared === false || body.shared === "false" ? false : true, actor?.id ?? null, nowIso(), q.id]);
  await writeAuditAsync(db, { actor, action: "procurement.sourcing.answer", resourceType: OBJECT_TYPES.sourcingEvent, resourceId: row.id, ip, details: { number: row.number, question_id: Number(questionId) } });
  return listQuestions(db, tenant, row.id);
}

// ── Addenda ───────────────────────────────────────────────────────────────────

export async function listAddenda(db, tenantId, ref) {
  const row = await eventRow(db, tenantId, ref);
  const rows = await queryAllAsync(db, "SELECT * FROM proc_sourcing_addenda WHERE event_id = ? ORDER BY addendum_no", [row.id]);
  const latest = rows[rows.length - 1];
  const stale = latest
    ? await queryAllAsync(db, "SELECT vd.code FROM mes_sourcing_bids b JOIN mes_vendors vd ON vd.id = b.vendor_id WHERE b.event_id = ? AND b.received_at <= ? ORDER BY vd.code", [row.id, latest.created_at])
    : [];
  return {
    items: rows.map((a) => ({ addendum_no: Number(a.addendum_no), text: a.text, new_bids_due: a.new_bids_due ? toIso(fromStore(a.new_bids_due)) : null, created_at: a.created_at })),
    bids_before_latest_addendum: stale.map((s) => s.code),
  };
}

/** A change to the request while bidding is open. With `bids_due` it also moves the deadline (later than the current one). Bids received earlier are listed so the buyer can ask for them again. */
export async function addAddendum(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "RFP_ISSUED");
  const text = v.text(body.text, { max: 4000, label: "text", required: true, fail: bad });
  let due = null;
  if (body.bids_due) {
    try {
      due = parseInstant(body.bids_due, "bids_due");
    } catch (error) {
      throw bad(error.message);
    }
    if (due.getTime() <= Date.now()) throw bad("The new due date must be in the future");
    if (row.bids_due && due.getTime() <= new Date(`${String(row.bids_due).replace(" ", "T")}Z`).getTime()) throw bad("The new due date must be later than the current one");
  }
  await transactionAsync(db, async () => {
    const n = Number((await queryOneAsync(db, "SELECT COALESCE(MAX(addendum_no), 0) + 1 AS n FROM proc_sourcing_addenda WHERE event_id = ?", [row.id])).n);
    await runAsync(db, "INSERT INTO proc_sourcing_addenda (tenant_id, event_id, addendum_no, text, new_bids_due, created_by) VALUES (?, ?, ?, ?, ?, ?)", [tenant, row.id, n, text, due ? toStore(due) : null, actor?.id ?? null]);
    await step(db, tenant, row, due ? { bids_due: toStore(due) } : {}, "addendum", actor, ip, { addendum_no: n, ...(due ? { new_bids_due: due.toISOString() } : {}) });
  });
  return listAddenda(db, tenant, row.id);
}

// ── Rounds ────────────────────────────────────────────────────────────────────

export async function listRounds(db, tenantId, ref) {
  const row = await eventRow(db, tenantId, ref);
  const rounds = await queryAllAsync(db, "SELECT * FROM proc_sourcing_rounds WHERE event_id = ? ORDER BY round", [row.id]);
  const history = await queryAllAsync(db, "SELECT h.*, vd.code AS vendor_code FROM proc_bid_history h JOIN mes_vendors vd ON vd.id = h.vendor_id WHERE h.event_id = ? ORDER BY h.round, vd.code", [row.id]);
  const current = await queryAllAsync(db, "SELECT b.currency, b.total, b.lead_time_days, vd.code AS vendor_code FROM mes_sourcing_bids b JOIN mes_vendors vd ON vd.id = b.vendor_id WHERE b.event_id = ? ORDER BY vd.code", [row.id]);
  const byVendor = new Map();
  for (const h of history) byVendor.set(h.vendor_code, [...(byVendor.get(h.vendor_code) || []), { round: Number(h.round), currency: h.currency, total: roundMajor(h.total, h.currency), lead_time_days: h.lead_time_days == null ? null : Number(h.lead_time_days) }]);
  for (const c of current) byVendor.set(c.vendor_code, [...(byVendor.get(c.vendor_code) || []), { round: Number(row.round), currency: c.currency, total: roundMajor(c.total, c.currency), lead_time_days: c.lead_time_days == null ? null : Number(c.lead_time_days), current: true }]);
  return {
    current_round: Number(row.round),
    rounds: rounds.map((r) => ({ round: Number(r.round), note: r.note, started_at: r.started_at })),
    vendors: [...byVendor].map(([vendor, offers]) => ({
      vendor, offers,
      change_percent: offers.length > 1 && offers[0].currency === offers[offers.length - 1].currency && offers[0].total ? Math.round(((offers[offers.length - 1].total - offers[0].total) / offers[0].total) * 1000) / 10 : null,
    })),
  };
}

/**
 * Ask for a better offer: bidding is closed and the offers are on the table. The offers are kept as round N, the reviews and the recommendation
 * start again, and bidding reopens until `bids_due` for a new round. A vendor that does not answer keeps its earlier offer.
 */
export async function startRound(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await eventRow(db, tenant, ref, "update");
  must(row, "UNDER_REVIEW");
  let due;
  try {
    due = parseInstant(body.bids_due, "bids_due");
  } catch (error) {
    throw bad(error.message);
  }
  if (due.getTime() <= Date.now()) throw bad("The due date of the new round must be in the future");
  const note = v.text(body.note, { max: 1000, label: "note", required: true, fail: bad });
  const bids = await queryAllAsync(db, "SELECT * FROM mes_sourcing_bids WHERE event_id = ?", [row.id]);
  if (!bids.length) throw conflict("There are no offers to ask a better price for");
  const round = Number(row.round);
  await transactionAsync(db, async () => {
    for (const b of bids) {
      const prices = await queryAllAsync(db, "SELECT line_id, unit_price FROM mes_sourcing_bid_lines WHERE bid_id = ?", [b.id]);
      await runAsync(
        db,
        "INSERT INTO proc_bid_history (tenant_id, event_id, round, vendor_id, currency, total, lead_time_days, prices_json, note, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id, round, vendor_id) DO NOTHING",
        [tenant, row.id, round, b.vendor_id, b.currency, b.total, b.lead_time_days, JSON.stringify(prices.map((p) => ({ line_id: Number(p.line_id), unit_price: Number(p.unit_price) }))), b.notes || "", b.received_at]
      );
    }
    await runAsync(db, "UPDATE mes_sourcing_bids SET technically_acceptable = NULL, commercial_reviewed = false WHERE event_id = ?", [row.id]);
    await runAsync(db, "INSERT INTO proc_sourcing_rounds (tenant_id, event_id, round, note, started_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id, round) DO NOTHING", [tenant, row.id, round + 1, note, actor?.id ?? null]);
    await runAsync(db, "UPDATE mes_sourcing_events SET round = ? WHERE id = ?", [round + 1, row.id]);
    await step(db, tenant, row, { status: "RFP_ISSUED", bids_due: toStore(due), recommended_bid_id: null, recommendation: "" }, "start_round", actor, ip, { round: round + 1, note });
  });
  return listRounds(db, tenant, row.id);
}

// ── Ranking ───────────────────────────────────────────────────────────────────

export async function ranking(db, tenantId, ref, { rateDate } = {}) {
  const row = await eventRow(db, tenantId, ref);
  let date;
  if (rateDate) date = v.dateText(rateDate, { label: "rate_date", fail: bad });
  return { event: row.number, round: Number(row.round), ...(await rankBids(db, tenantId, row.id, date ? { rateDate: date } : {})) };
}
