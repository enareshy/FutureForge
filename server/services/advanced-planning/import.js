// Demand import (docs/superpowers/specs/2026-12-06-advanced-planning-design.md): a CSV file or JSON rows. An order line with an external reference is identified by
// (external_ref, line_ref), so sending the same file twice changes nothing; every row is reported with its outcome and, if refused, the field and the reason. A dry run
// reports exactly what a real run would do and saves nothing.
import { queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { parseCsv } from "./csv.js";
import { checkDemandBody, createDemand, updateDemand } from "./demand.js";

const bad = (message) => new HttpError(422, message);
const SYNONYMS = {
  item: ["item", "part", "part no", "part number", "item number", "item no", "sku", "material"],
  quantity: ["quantity", "qty", "order qty", "ordered"],
  due_date: ["due date", "due", "required", "required date", "needed by", "delivery date", "ship date"],
  external_ref: ["external ref", "order", "sales order", "so", "order no", "order number", "customer order", "po"],
  line_ref: ["line ref", "line", "line no", "line number", "po line"],
  customer: ["customer", "customer name", "client"],
  priority: ["priority", "prio"],
  uom: ["uom", "unit", "unit of measure"],
  notes: ["notes", "note", "remarks", "comment"],
  variant: ["variant", "variant code", "configuration", "option"],
};
const norm = (s) => String(s ?? "").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();

function bodiesFromCsv(text, mapping = {}) {
  const { rows } = parseCsv(text);
  if (!rows.length) throw bad("The file is empty");
  if (rows.length < 2) throw bad("The file has no rows below the header");
  const header = rows[0].map(norm);
  const col = {};
  for (const field of Object.keys(SYNONYMS)) {
    const wanted = mapping[field] ? [norm(mapping[field])] : SYNONYMS[field];
    const at = header.findIndex((h) => wanted.includes(h));
    if (at >= 0) col[field] = at;
  }
  for (const need of ["item", "quantity", "due_date"]) if (col[need] === undefined) throw bad(`The file has no column for ${need} (looked for: ${(mapping[need] ? [mapping[need]] : SYNONYMS[need]).join(", ")}); name it in the mapping`);
  return rows.slice(1).map((r, i) => ({ row: i + 2, body: Object.fromEntries(Object.entries(col).map(([f, at]) => [f, String(r[at] ?? "").trim()]).filter(([, v]) => v !== "")) }));
}

/**
 * @param input { format: "csv"|"json", text?, rows?, mapping?, dryRun? }
 * @returns {{ dry_run, total, created, updated, unchanged, failed, rows: Array<{ row, status, number?, message? }> }}
 */
export async function importDemand(db, tenantId, input = {}, actor = null, ip = null, { source = "IMPORT" } = {}) {
  const tenant = Number(tenantId);
  const dryRun = input.dryRun === true || input.dry_run === true;
  let rows;
  if (input.format === "csv") {
    if (typeof input.text !== "string" || !input.text.trim()) throw bad("The file is empty");
    rows = bodiesFromCsv(input.text, input.mapping || {});
  } else if (input.format === "json") {
    let list = input.rows;
    if (list === undefined && typeof input.text === "string") {
      try { list = JSON.parse(input.text); } catch { throw bad("The file is not valid JSON"); }
      if (list && !Array.isArray(list) && Array.isArray(list.rows)) list = list.rows;
    }
    if (!Array.isArray(list) || !list.length) throw bad("rows must be a non-empty list of demand lines");
    if (list.length > 20000) throw bad("A call may carry at most 20,000 rows");
    rows = list.map((b, i) => ({ row: i + 1, body: b && typeof b === "object" && !Array.isArray(b) ? b : {} }));
  } else throw bad("format must be csv or json");

  const seen = new Map();
  const report = [];
  const summary = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  for (const { row, body } of rows) {
    const fail = (message) => { summary.failed += 1; report.push({ row, status: "failed", message }); };
    try {
      const { values } = await checkDemandBody(db, tenant, body);
      const key = values.external_ref ? `${values.external_ref}\u0000${values.line_ref}` : null;
      if (key && seen.has(key)) { fail(`duplicate of row ${seen.get(key)}: the same order line twice in one file`); continue; }
      if (key) seen.set(key, row);
      const existing = key ? await queryOneAsync(db, "SELECT d.*, i.item_number FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND d.external_ref = ? AND d.line_ref = ?", [tenant, values.external_ref, values.line_ref]) : null;
      if (existing) {
        if (existing.status !== "OPEN") { fail(`the line ${existing.number} is already ${existing.status.toLowerCase()} and was not changed`); continue; }
        const same = Number(existing.item_id) === values.item_id && Number(existing.quantity) === Math.round(values.quantity * 1e4) / 1e4 && existing.due_date === values.due_date && (body.priority === undefined || Number(existing.priority) === values.priority) && (body.customer === undefined || existing.customer === values.customer) && (body.uom === undefined || existing.uom === values.uom) && (body.notes === undefined || existing.notes === values.notes) && (body.variant === undefined || (existing.variant || "").toLowerCase() === values.variant.toLowerCase());
        if (same) { summary.unchanged += 1; report.push({ row, status: "unchanged", number: existing.number }); continue; }
        if (!dryRun) await transactionAsync(db, () => updateDemand(db, tenant, existing.id, body, actor, ip));
        summary.updated += 1; report.push({ row, status: "updated", number: existing.number });
        continue;
      }
      if (dryRun) { summary.created += 1; report.push({ row, status: "created" }); continue; }
      const made = await transactionAsync(db, () => createDemand(db, tenant, body, actor, ip, { source }));
      summary.created += 1; report.push({ row, status: "created", number: made.number });
    } catch (error) {
      fail(String(error.message || error).slice(0, 300));
    }
  }
  if (!dryRun) await writeAuditAsync(db, { actor, action: "advanced_planning.demand.import", resourceType: "ap_demand", resourceId: null, ip, details: { source, total: rows.length, ...summary } });
  return { dry_run: dryRun, total: rows.length, ...summary, rows: report };
}
