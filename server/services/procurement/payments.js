// Payment proposals (docs/PROCUREMENT_PHASE7.md): what is due and may be paid, for the finance system to pay. The platform does not pay. An invoice is proposed
// when it has been handed to finance, is not on hold, its three-way match is clean or waived, it falls due by the date asked, and no earlier proposal has it.
// Everything left out is listed with the reason. The amount is the invoice total less the tax deducted at source.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { listFilter } from "../access-control/engine.js";
import { invalidProcurement, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, INVOICE_OBJECT } from "./constants.js";
import { nextNumber } from "./requisitions.js";
import { csvCell } from "./csv.js";
import { exponent, toMajor } from "./currency.js";

const bad = (message, details) => invalidProcurement(message, details);
const today = () => new Date().toISOString().slice(0, 10);
const json = (raw, fallback) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

async function proposalOut(db, row) {
  const lines = await queryAllAsync(db, "SELECT pl.*, i.number AS invoice_number, i.vendor_invoice_number, vd.code AS vendor_code FROM proc_payment_proposal_lines pl JOIN proc_invoices i ON i.id = pl.invoice_id JOIN mes_vendors vd ON vd.id = i.vendor_id WHERE pl.proposal_id = ? ORDER BY pl.id", [row.id]);
  const totals = {};
  for (const l of lines) totals[l.currency] = (totals[l.currency] || 0) + Number(l.amount_minor);
  return {
    id: Number(row.id), number: row.number, due_by: row.due_by, status: row.status, created_at: row.created_at, exported_at: row.exported_at || null, excluded: json(row.excluded_json, []),
    lines: lines.map((l) => ({ invoice: l.invoice_number, vendor: l.vendor_code, vendor_invoice_number: l.vendor_invoice_number, amount_minor: Number(l.amount_minor), currency: l.currency, due_date: l.due_date || null })),
    totals: Object.entries(totals).map(([currency, amount_minor]) => ({ currency, amount_minor })),
  };
}

export async function createProposal(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const dueBy = v.dateText(body.due_by || today(), { label: "due_by", fail: bad });
  const access = await listFilter(db, { tenantId: tenant, resource: PR.invoices, objectType: INVOICE_OBJECT, orgColumn: "i.organization_id", idColumn: "i.id" });
  const rows = await queryAllAsync(
    db,
    `SELECT i.*, vd.code AS vendor_code, (SELECT COUNT(*) FROM proc_payment_proposal_lines pl WHERE pl.invoice_id = i.id) AS proposed FROM proc_invoices i JOIN mes_vendors vd ON vd.id = i.vendor_id
      WHERE i.tenant_id = ? AND i.status = 'HANDED_OFF'${access ? ` AND ${access.sql}` : ""} ORDER BY i.due_date, i.id`,
    [tenant, ...(access ? access.params : [])]
  );
  const included = [];
  const excluded = [];
  for (const i of rows) {
    const why = [];
    if (i.hold) why.push(`on hold: ${i.hold_reason}`);
    if (!["MATCHED", "WAIVED"].includes(i.match_status)) why.push(i.match_status === "MISMATCH" ? "the three-way match found differences" : "not matched");
    if (i.due_date && i.due_date > dueBy) why.push(`due ${i.due_date}, after ${dueBy}`);
    if (Number(i.proposed) > 0) why.push("already in a payment proposal");
    if (why.length) excluded.push({ invoice: i.number, vendor: i.vendor_code, vendor_invoice_number: i.vendor_invoice_number, reasons: why });
    else included.push(i);
  }
  if (!included.length) throw bad("There is nothing to propose for payment by that date", { excluded });
  const id = await transactionAsync(db, async () => {
    const number = await nextNumber(db, tenant, "payment_proposal", "PAY");
    const made = await runAsync(db, "INSERT INTO proc_payment_proposals (tenant_id, number, due_by, excluded_json, created_by) VALUES (?, ?, ?, ?, ?)", [tenant, number, dueBy, JSON.stringify(excluded), actor?.id ?? null]);
    const proposalId = Number(made.lastInsertId);
    for (const i of included) await runAsync(db, "INSERT INTO proc_payment_proposal_lines (tenant_id, proposal_id, invoice_id, amount_minor, currency, due_date) VALUES (?, ?, ?, ?, ?, ?)", [tenant, proposalId, i.id, Number(i.total_minor) - Number(i.tds_minor), i.currency, i.due_date]);
    return proposalId;
  });
  await writeAuditAsync(db, { actor, action: "procurement.payment_proposal.create", resourceType: "proc_payment_proposal", resourceId: id, ip, details: { due_by: dueBy, invoices: included.length, excluded: excluded.length } });
  return proposalOut(db, await queryOneAsync(db, "SELECT * FROM proc_payment_proposals WHERE id = ?", [id]));
}

export async function listProposals(db, tenantId) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_payment_proposals WHERE tenant_id = ? ORDER BY id DESC LIMIT 200", [Number(tenantId)]);
  const items = [];
  for (const r of rows) items.push(await proposalOut(db, r));
  return { items };
}

async function proposalRow(db, tenant, ref) {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key) ? await queryOneAsync(db, "SELECT * FROM proc_payment_proposals WHERE id = ? AND tenant_id = ?", [Number(key), tenant]) : await queryOneAsync(db, "SELECT * FROM proc_payment_proposals WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!row) throw procurementNotFound("Payment proposal", ref);
  return row;
}

export async function getProposal(db, tenantId, ref) {
  return proposalOut(db, await proposalRow(db, Number(tenantId), ref));
}


/** The proposal as a file for the finance system. Exporting marks it exported (and says when) but changes nothing else. */
export async function exportProposal(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await proposalRow(db, tenant, ref);
  if (row.status !== "EXPORTED") await runAsync(db, "UPDATE proc_payment_proposals SET status = 'EXPORTED', exported_at = ? WHERE id = ?", [nowIso(), row.id]);
  const out = await proposalOut(db, await queryOneAsync(db, "SELECT * FROM proc_payment_proposals WHERE id = ?", [row.id]));
  const header = ["proposal", "invoice", "vendor", "vendor_invoice_number", "due_date", "currency", "amount"];
  const csv = [header.join(","), ...out.lines.map((l) => [out.number, l.invoice, l.vendor, l.vendor_invoice_number, l.due_date, l.currency, toMajor(l.amount_minor, l.currency).toFixed(exponent(l.currency))].map(csvCell).join(","))].join("\n");
  await writeAuditAsync(db, { actor, action: "procurement.payment_proposal.export", resourceType: "proc_payment_proposal", resourceId: row.id, ip, details: { number: row.number, lines: out.lines.length } });
  return { ...out, csv };
}
