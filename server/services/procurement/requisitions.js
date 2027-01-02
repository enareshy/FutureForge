// Purchase requisitions (docs/PROCUREMENT_PHASE2.md): a person asks to buy something; the approval matrix names the stages; the customer's
// own workflow (platform process engine) owns the statuses; approved requisitions are consolidated into sourcing events.
//
// Rules that hold whatever the customer's workflow looks like:
//   * the requester never decides their own requisition, and nobody decides two stages of the same round;
//   * approving, rejecting and returning happen only through the approval stages (never by taking the workflow step directly);
//   * submitting needs an exchange rate for every foreign currency on the lines, and a matrix rule that gives at least one stage;
//   * the budget of a cost centre, an expired vendor document and a blocked approved-list entry are warnings, never blocks.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { effectiveAccessAsync } from "../access.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { isMeaningfulReason } from "../change/decisions.js";
import { annotateAsync, availableStepsAsync, publishedWorkflowAsync, registerSpec, runStepAsync, startStatus, statusKind, stepByVerb, workflowForRowAsync } from "../change/process.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { getWorkOrderRow } from "../mes-core/work-orders.js";
import { inventoryView } from "../mes-core/inventory.js";
import { createEvent } from "../mes-core/procurement.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, REQUISITION_OBJECT, SOURCE_MODULE } from "./constants.js";
import { resolveStages } from "./approval.js";
import { committedMinor, delegatorsOf } from "./cost-centres.js";
import { runWithRequestContext } from "../../request-context.js";
import { vendorHolds } from "./eligibility.js";
import { publishProcurementEvent } from "./events.js";
import { getSettings } from "./master.js";
import { convertMinor, rateFor } from "./rates.js";
import { toMajor, toMinor } from "./currency.js";
import "./requisition-workflow.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const today = () => new Date().toISOString().slice(0, 10);
const CURRENCY = /^[A-Z]{3}$/;
const CREATABLE_SOURCES = ["MANUAL", "SHORTAGE", "SERVICE", "REORDER", "CHANGE", "PLANNING"];
const STAGE_DECISIONS = { approve: "approved", reject: "rejected", return: "returned" };
const UPDATE_COLUMNS = ["title", "status", "version", "updated_by", "approved_at", "submitted_at", "submit_round", "total_minor", "currency", "rates_json", "warnings_json", "consolidated_into"];

// ── Reading ───────────────────────────────────────────────────────────────────

const json = (raw, fallback) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

export const publicRequisition = (r) => ({
  id: Number(r.id), number: r.number, title: r.title, status: r.status, workflow_id: r.workflow_id == null ? null : Number(r.workflow_id), version: Number(r.version),
  requester_id: r.requester_id == null ? null : Number(r.requester_id), organization_id: r.organization_id == null ? null : Number(r.organization_id),
  cost_centre_id: r.cost_centre_id == null ? null : Number(r.cost_centre_id), project: r.project || "", need_by: r.need_by || null,
  source_kind: r.source_kind, source_ref: r.source_ref || "", work_order_id: r.work_order_id == null ? null : Number(r.work_order_id),
  currency: r.currency || "", total_minor: Number(r.total_minor), warnings: json(r.warnings_json, []), rates: json(r.rates_json, {}),
  is_template: r.is_template === true, template_name: r.template_name || "", submit_round: Number(r.submit_round), submitted_at: r.submitted_at || null, approved_at: r.approved_at || null,
  consolidated_into: r.consolidated_into || "", created_at: r.created_at, updated_at: r.updated_at, source_module: SOURCE_MODULE,
});

async function findRow(db, tenant, ref) {
  const key = String(ref ?? "").trim();
  return isId(key)
    ? queryOneAsync(db, "SELECT * FROM proc_requisitions WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenant)])
    : queryOneAsync(db, "SELECT * FROM proc_requisitions WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenant)]);
}

export async function requireRow(db, tenant, ref, { action = "read", resource = PR.requisitions, deputy = false } = {}) {
  const row = await findRow(db, tenant, ref);
  if (!row) throw procurementNotFound("Requisition", ref);
  if (!deputy) await guardRecord(db, { tenantId: tenant, resource, action, objectType: REQUISITION_OBJECT, row }); // a deputy's decision is checked by its stage role
  return row;
}

const lineOut = (l) => ({
  id: Number(l.id), line_no: Number(l.line_no), kind: l.kind, item_id: l.item_id == null ? null : Number(l.item_id), item_number: l.item_number || null, item_name: l.item_name || null,
  description: l.description || "", quantity: Number(l.quantity), uom: l.uom, suggested_vendor_id: l.suggested_vendor_id == null ? null : Number(l.suggested_vendor_id), vendor_code: l.vendor_code || null,
  category_id: l.category_id == null ? null : Number(l.category_id), price_minor: Number(l.price_minor), currency: l.currency, line_total_minor: Math.round(Number(l.quantity) * Number(l.price_minor)),
  spec_ref: l.spec_ref || "", operation_ref: l.operation_ref || "",
});

async function loadLines(db, id) {
  const rows = await queryAllAsync(
    db,
    `SELECT l.*, i.item_number, i.name AS item_name, vd.code AS vendor_code FROM proc_requisition_lines l
       LEFT JOIN pdm_items i ON i.id = l.item_id LEFT JOIN mes_vendors vd ON vd.id = l.suggested_vendor_id WHERE l.requisition_id = ? ORDER BY l.line_no`,
    [Number(id)]
  );
  return rows.map(lineOut);
}

const stageOut = (s) => ({
  id: Number(s.id), round: Number(s.submit_round), stage_no: Number(s.stage_no), label: s.label, role: s.role_code, state: s.state,
  decided_by: s.decided_by == null ? null : Number(s.decided_by), on_behalf_of: s.on_behalf_of == null ? null : Number(s.on_behalf_of), decided_at: s.decided_at || null, reason: s.reason || "",
});

async function loadStages(db, id) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_requisition_stages WHERE requisition_id = ? ORDER BY submit_round, stage_no", [Number(id)]);
  return rows.map(stageOut);
}

async function loadHistory(db, id) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_approvals WHERE record_kind = 'requisition' AND record_id = ? ORDER BY id", [Number(id)]);
  return rows.map((h) => ({ id: Number(h.id), action: h.action, status: h.status, actor_user_id: h.actor_user_id == null ? null : Number(h.actor_user_id), actor: h.actor_username, details: json(h.details_json, {}), at: h.created_at }));
}

async function costCentreOut(db, tenant, id) {
  if (id == null) return null;
  const c = await queryOneAsync(db, "SELECT * FROM proc_cost_centres WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenant)]);
  return c ? { id: Number(c.id), code: c.code, name: c.name } : null;
}

export async function getRequisition(db, tenantId, ref, actor = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref);
  const [pub] = await annotateAsync(db, tenant, "requisition", [publicRequisition(row)]);
  const view = {
    ...pub,
    cost_centre: await costCentreOut(db, tenant, row.cost_centre_id),
    lines: await loadLines(db, row.id),
    stages: await loadStages(db, row.id),
    history: await loadHistory(db, row.id),
    attachments: (await listAttachments(db, tenant, row.id)).items,
  };
  if (actor) {
    view.steps = (await availableStepsAsync(db, spec, tenant, row, actor)).steps;
    view.my_stage = await myPendingStage(db, tenant, row, actor);
    view.editable = ["start", "working"].includes(view.status_kind);
  }
  return view;
}

export async function listRequisitions(db, tenantId, { status, q, mine, source_kind: sourceKind, templates, page, pageSize } = {}, actor = null) {
  const tenant = Number(tenantId);
  const clauses = ["tenant_id = ?", templates ? "is_template = true" : "is_template = false"];
  const params = [tenant];
  if (status) {
    const wanted = String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    clauses.push(`status IN (${wanted.map(() => "?").join(",")})`);
    params.push(...wanted);
  }
  if (sourceKind) {
    clauses.push("source_kind = ?");
    params.push(v.oneOf(sourceKind, ["MANUAL", "SHORTAGE", "REORDER", "SERVICE", "CHANGE", "PLANNING"], { label: "source_kind", fail: bad }));
  }
  if (q) {
    clauses.push("(number ILIKE ? OR title ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  if (mine && actor?.id) {
    clauses.push("requester_id = ?");
    params.push(Number(actor.id));
  }
  const access = await listFilter(db, { tenantId: tenant, resource: PR.requisitions, objectType: REQUISITION_OBJECT });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM proc_requisitions WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM proc_requisitions WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const items = await annotateAsync(db, tenant, "requisition", rows.map(publicRequisition));
  return { items, total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// ── Lines, prices and warnings ────────────────────────────────────────────────

async function cleanLines(db, tenant, input, defaultCurrency) {
  if (!Array.isArray(input)) throw bad("lines must be a list");
  if (input.length > 500) throw bad("A requisition can have at most 500 lines");
  const out = [];
  for (const [i, l] of input.entries()) {
    const at = `Line ${i + 1}`;
    const kind = v.oneOf(l.kind || "ITEM", ["ITEM", "SERVICE"], { label: `${at} kind`, fail: bad });
    let item = null;
    if (l.item_id != null && l.item_id !== "") item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(l.item_id), tenant]);
    else if (l.item) item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE lower(item_number) = lower(?) AND tenant_id = ?", [String(l.item).trim(), tenant]);
    if ((l.item || l.item_id) && !item) throw bad(`${at}: item ${l.item ?? l.item_id} does not exist`);
    const description = v.text(l.description, { max: 1000, label: `${at} description`, fail: bad });
    if (kind === "ITEM" && !item) throw bad(`${at}: an item line needs an item (use a service line for something with no item record)`);
    if (kind === "SERVICE" && !description) throw bad(`${at}: a service line needs a description`);
    const quantity = Number(l.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9) throw bad(`${at}: quantity must be above zero`);
    const priceCurrency = String(l.currency || defaultCurrency).trim().toUpperCase();
    // `price` (major units, 12.5) is turned into minor units with the line's own currency; `price_minor` is exact.
    const price = l.price_minor == null || l.price_minor === "" ? (l.price == null || l.price === "" ? 0 : (Number.isFinite(Number(l.price)) ? toMinor(l.price, priceCurrency) : NaN)) : Number(l.price_minor);
    if (!Number.isInteger(price) || price < 0) throw bad(`${at}: price_minor must be a whole number of minor units (paise, cents) of zero or more`);
    const currency = String(l.currency || defaultCurrency).trim().toUpperCase();
    if (!CURRENCY.test(currency)) throw bad(`${at}: currency must be a three-letter code`);
    let vendorId = null;
    if (l.suggested_vendor != null && l.suggested_vendor !== "") {
      const key = String(l.suggested_vendor).trim();
      const vendor = isId(key)
        ? await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
        : await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
      if (!vendor) throw bad(`${at}: vendor ${key} does not exist`);
      vendorId = Number(vendor.id);
    }
    let categoryId = null;
    if (l.category_id != null && l.category_id !== "") {
      if (!(await queryOneAsync(db, "SELECT id FROM proc_categories WHERE id = ? AND tenant_id = ?", [Number(l.category_id), tenant]))) throw bad(`${at}: category ${l.category_id} does not exist`);
      categoryId = Number(l.category_id);
    }
    out.push({
      kind, item_id: item ? Number(item.id) : null, description, quantity: Math.round(quantity * 10000) / 10000, uom: v.text(l.uom || "EA", { max: 20, label: `${at} uom`, fail: bad }) || "EA",
      suggested_vendor_id: vendorId, category_id: categoryId, price_minor: price, currency,
      spec_ref: v.text(l.spec_ref, { max: 300, label: `${at} spec_ref`, fail: bad }), operation_ref: v.text(l.operation_ref, { max: 100, label: `${at} operation_ref`, fail: bad }),
    });
  }
  return out;
}

async function replaceLines(db, tenant, id, lines) {
  await runAsync(db, "DELETE FROM proc_requisition_lines WHERE requisition_id = ?", [Number(id)]);
  let n = 0;
  for (const l of lines) {
    n += 1;
    await runAsync(
      db,
      "INSERT INTO proc_requisition_lines (tenant_id, requisition_id, line_no, kind, item_id, description, quantity, uom, suggested_vendor_id, category_id, price_minor, currency, spec_ref, operation_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [tenant, Number(id), n, l.kind, l.item_id, l.description, l.quantity, l.uom, l.suggested_vendor_id, l.category_id, l.price_minor, l.currency, l.spec_ref, l.operation_ref]
    );
  }
}

/** The value of the lines in the customer's default currency, with the rate used for each foreign currency. `strict` fails on a missing rate; otherwise it is listed. */
export async function priceLines(db, tenant, lines, defaultCurrency, { strict = false, on = today() } = {}) {
  let total = 0;
  const rates = {};
  const missing = [];
  for (const l of lines) {
    const native = Math.round(Number(l.quantity) * Number(l.price_minor));
    if (l.currency === defaultCurrency) {
      total += native;
      continue;
    }
    const key = `${l.currency}/${defaultCurrency}`;
    if (!(key in rates)) {
      const found = await rateFor(db, tenant, l.currency, defaultCurrency, on);
      rates[key] = found ? { rate: found.rate, effective_on: found.effective_on } : null;
    }
    if (!rates[key]) {
      if (!missing.includes(key)) missing.push(key);
      continue;
    }
    total += convertMinor(native, rates[key].rate, l.currency, defaultCurrency);
  }
  if (strict && missing.length) throw bad(`There is no exchange rate for ${missing.join(", ")}. Enter it under Procurement settings, then submit again`, { missing_rates: missing });
  for (const key of Object.keys(rates)) if (!rates[key]) delete rates[key];
  return { total_minor: total, rates, missing };
}

async function computeWarnings(db, tenant, row, lines, priced) {
  const warnings = [];
  for (const key of priced.missing) warnings.push(`No exchange rate for ${key}: the total is understated until one is entered`);
  if (row.need_by && row.need_by < today()) warnings.push(`The need-by date ${row.need_by} has already passed`);
  const noPrice = lines.filter((l) => l.price_minor === 0).length;
  if (noPrice) warnings.push(`${noPrice} line${noPrice === 1 ? " has" : "s have"} no estimated price`);
  if (row.cost_centre_id) {
    const c = await queryOneAsync(db, "SELECT * FROM proc_cost_centres WHERE id = ?", [Number(row.cost_centre_id)]);
    if (c?.budget_minor != null) {
      const committed = (await committedMinor(db, tenant, c.id)) - (row.approved_at ? Number(row.total_minor) : 0);
      if (committed + priced.total_minor > Number(c.budget_minor)) warnings.push(`Cost centre ${c.code} would be over its budget: ${toMajor(committed + priced.total_minor, row.currency)} against ${toMajor(Number(c.budget_minor), row.currency)}`);
    }
  }
  const byVendor = new Map();
  for (const l of lines) if (l.suggested_vendor_id) byVendor.set(l.suggested_vendor_id, [...(byVendor.get(l.suggested_vendor_id) || []), l.item_id].filter(Boolean));
  for (const [vendorId, itemIds] of byVendor) {
    const vendor = await queryOneAsync(db, "SELECT code, status FROM mes_vendors WHERE id = ?", [vendorId]);
    if (vendor.status !== "QUALIFIED") warnings.push(`Suggested vendor ${vendor.code} is ${vendor.status.toLowerCase()}, not qualified`);
    for (const hold of await vendorHolds(db, tenant, vendorId, { itemIds })) warnings.push(`Suggested vendor ${vendor.code}: ${hold}`);
  }
  return warnings;
}

async function refreshTotals(db, tenant, id, settings = null) {
  const row = await queryOneAsync(db, "SELECT * FROM proc_requisitions WHERE id = ?", [Number(id)]);
  const defaults = settings || (await getSettings(db, tenant));
  const lines = await loadLines(db, id);
  const priced = await priceLines(db, tenant, lines, defaults.default_currency);
  const warnings = await computeWarnings(db, tenant, row, lines, priced);
  await runAsync(db, "UPDATE proc_requisitions SET currency = ?, total_minor = ?, rates_json = ?, warnings_json = ? WHERE id = ?", [defaults.default_currency, priced.total_minor, JSON.stringify(priced.rates), JSON.stringify(warnings), Number(id)]);
}

// ── Numbers and history ───────────────────────────────────────────────────────

import { numberFormat } from "./numbering.js";
export async function nextNumber(db, tenant, kind, prefix) {
  const row = await queryOneAsync(db, "INSERT INTO proc_counters (tenant_id, kind, value) VALUES (?, ?, 1) ON CONFLICT (tenant_id, kind) DO UPDATE SET value = proc_counters.value + 1 RETURNING value", [tenant, kind]);
  const format = await numberFormat(db, tenant, prefix); // the customer's own prefix and digits (numbering.js)
  return `${format.prefix}-${String(Number(row.value)).padStart(format.digits, "0")}`;
}

async function recordHistory(db, input) {
  const actor = input.actor || null;
  await runAsync(
    db,
    "INSERT INTO proc_approvals (tenant_id, record_kind, record_id, record_ref, action, status, actor_user_id, actor_username, details_json, created_at) VALUES (?, 'requisition', ?, ?, ?, ?, ?, ?, ?, ?)",
    [Number(input.tenantId), Number(input.entityId), input.entityRef || "", String(input.action || "UPDATED").toUpperCase(), input.status || "", actor?.id ?? null, actor?.username || "", JSON.stringify(input.details || {}), nowIso()]
  );
  await writeAuditAsync(db, { actor, action: `procurement.requisition.${String(input.action || "updated").toLowerCase()}`, resourceType: REQUISITION_OBJECT, resourceId: input.entityId, resourceName: input.entityRef || "", ip: input.ip || null, details: { status: input.status, ...(input.details || {}) } });
}

// ── The engine's view of a requisition ────────────────────────────────────────

async function closeStages(db, id, round, state, exceptId = null) {
  await runAsync(db, `UPDATE proc_requisition_stages SET state = ? WHERE requisition_id = ? AND submit_round = ? AND state = 'pending'${exceptId ? " AND id <> ?" : ""}`, exceptId ? [state, Number(id), Number(round), Number(exceptId)] : [state, Number(id), Number(round)]);
}

async function submitChecks(ctx) {
  const { db, tenant, row } = ctx;
  if (row.is_template) throw bad("A template cannot be submitted; copy it into a new requisition first");
  const lines = await loadLines(db, row.id);
  if (!lines.length) throw bad("Add at least one line before submitting");
  const settings = await getSettings(db, tenant);
  const priced = await priceLines(db, tenant, lines, settings.default_currency, { strict: true });
  const statuses = [];
  for (const id of [...new Set(lines.map((l) => l.suggested_vendor_id).filter(Boolean))]) statuses.push((await queryOneAsync(db, "SELECT status FROM mes_vendors WHERE id = ?", [id])).status);
  const resolved = await resolveStages(db, tenant, {
    amountMinor: priced.total_minor, categoryIds: [...new Set(lines.map((l) => l.category_id).filter(Boolean))], organizationId: row.organization_id, vendorStatuses: [...new Set(statuses)],
  });
  if (!resolved.stages.length) throw bad("No approval rule matches this requisition. Ask a procurement administrator to add one (a rule with no conditions applies to everything)", { total_minor: priced.total_minor });
  const round = Number(row.submit_round) + 1;
  let n = 0;
  for (const s of resolved.stages) {
    n += 1;
    await runAsync(db, "INSERT INTO proc_requisition_stages (tenant_id, requisition_id, submit_round, stage_no, label, role_code, rule_id) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, round, n, s.label, s.role, s.rule_id]);
  }
  const warnings = await computeWarnings(db, tenant, row, lines, priced);
  return {
    columns: { submit_round: round, submitted_at: nowIso(), total_minor: priced.total_minor, currency: settings.default_currency, rates_json: JSON.stringify(priced.rates), warnings_json: JSON.stringify(warnings) },
    details: { round, mode: resolved.mode, stages: resolved.stages.map((s) => `${s.label} (${s.role})`), total_minor: priced.total_minor, warnings },
  };
}

const spec = {
  recordKind: "requisition",
  entity: "REQUISITION",
  table: "proc_requisitions",
  refField: "number",
  objectType: REQUISITION_OBJECT,
  boardResource: PR.requisitionApproval,
  updateColumns: UPDATE_COLUMNS,
  requesterVerbs: ["withdraw"],
  requireRow: (db, tenant, ref, opts) => requireRow(db, tenant, ref, opts),
  publicRow: publicRequisition,
  subjects: async (_db, _tenant, row) => [row.requester_id, row.created_by],
  statusInvalid: (step, from) => conflict(`This requisition cannot take the step "${step}" while it is ${String(from).toLowerCase()}`, { step, from }),
  selfDecision: () => conflict("You cannot decide a requisition that you requested. Another approver must decide it"),
  eventFor: (step) => {
    if (step.verb === "submit") return "ProcRequisitionSubmitted";
    if (step.verb === "approve") return "ProcRequisitionApproved";
    if (["reject", "return", "withdraw", "cancel"].includes(step.verb)) return "ProcRequisitionDecided";
    return "ProcRequisitionStepTaken";
  },
  recordHistory,
  publishEvent: publishProcurementEvent,
  recordDenied: async (db, input) => {
    await writeAuditAsync(db, { actor: input.actor || null, action: "procurement.requisition.decision.denied", resourceType: REQUISITION_OBJECT, resourceId: input.entityId, details: { entity_ref: input.entityRef, decision: input.decision, reason: input.reason }, ip: input.ip || null }).catch(() => {});
  },
  async beforeMove(ctx) {
    const { db, step, fromKind, toKind, row } = ctx;
    if (fromKind === "decision" && ["approve", "reject", "return"].includes(step.verb) && !ctx.extra.viaStage) throw conflict("A requisition is approved, rejected or returned through its approval stages, not by taking the step directly");
    let prepared = { columns: {}, details: {} };
    if (toKind === "decision" && fromKind !== "decision") prepared = await submitChecks(ctx);
    if (fromKind === "decision" && !ctx.extra.viaStage) await closeStages(db, row.id, row.submit_round, "returned");
    if (toKind === "approved") prepared.columns.approved_at = nowIso();
    if (toKind === "closed-negative") prepared.columns.approved_at = null;
    return prepared;
  },
};
registerSpec(spec);

// ── Creating and changing ─────────────────────────────────────────────────────

async function costCentreRef(db, tenant, ref) {
  if (ref == null || ref === "") return null;
  const key = String(ref).trim();
  const c = isId(key)
    ? await queryOneAsync(db, "SELECT id, active FROM proc_cost_centres WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
    : await queryOneAsync(db, "SELECT id, active FROM proc_cost_centres WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!c) throw bad(`Cost centre ${key} does not exist`);
  if (!c.active) throw bad(`Cost centre ${key} is not in use any more`);
  return Number(c.id);
}

export async function createRequisition(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const title = v.text(body.title, { max: 200, label: "title", required: true, fail: bad });
  const sourceKind = v.oneOf(body.source_kind || "MANUAL", CREATABLE_SOURCES, { label: "source_kind", fail: bad });
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: PR.requisitions, ownerOrg: owner });
  const settings = await getSettings(db, tenant);
  const lines = body.lines === undefined ? [] : await cleanLines(db, tenant, body.lines, settings.default_currency);
  const isTemplate = body.is_template === true;
  const wf = await publishedWorkflowAsync(db, tenant, "requisition");
  const needBy = v.dateText(body.need_by, { label: "need_by", fail: bad });
  const costCentre = await costCentreRef(db, tenant, body.cost_centre);
  const id = await transactionAsync(db, async () => {
    const number = await nextNumber(db, tenant, "requisition", isTemplate ? "RQT" : "REQ");
    const ts = nowIso();
    const made = await runAsync(
      db,
      `INSERT INTO proc_requisitions (tenant_id, organization_id, number, title, requester_id, cost_centre_id, project, need_by, source_kind, source_ref, work_order_id, status, workflow_id, reason, currency, is_template, template_name, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenant, owner, number, title, actor.id, costCentre, v.text(body.project, { max: 200, label: "project", fail: bad }), needBy || null, sourceKind, v.text(body.source_ref, { max: 200, label: "source_ref", fail: bad }), body.work_order_id ?? null,
        startStatus(wf), wf.id, v.text(body.reason, { max: 2000, label: "reason", fail: bad }), settings.default_currency, isTemplate, isTemplate ? v.text(body.template_name || title, { max: 120, label: "template_name", fail: bad }) : "", actor.id, actor.id, ts, ts,
      ]
    );
    const newId = Number(made.lastInsertId);
    await replaceLines(db, tenant, newId, lines);
    await refreshTotals(db, tenant, newId, settings);
    await recordHistory(db, { tenantId: tenant, entityId: newId, entityRef: number, action: "CREATED", status: startStatus(wf), actor, ip, details: { source_kind: sourceKind, lines: lines.length, template: isTemplate } });
    return newId;
  });
  return getRequisition(db, tenant, id, actor);
}

export async function updateRequisition(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update" });
  const wf = await workflowForRowAsync(db, tenant, "requisition", row);
  if (!["start", "working"].includes(statusKind(wf, row.status))) throw conflict(`Requisition ${row.number} is ${row.status.toLowerCase().replace(/_/g, " ")} and cannot be edited`, { status: row.status });
  if (body.expected_version != null && Number(body.expected_version) !== Number(row.version)) throw conflict("Someone else has changed this requisition; open it again", { expected_version: Number(body.expected_version), actual_version: Number(row.version) });
  const settings = await getSettings(db, tenant);
  const lines = body.lines === undefined ? null : await cleanLines(db, tenant, body.lines, settings.default_currency);
  const pick = (key, fallback) => (body[key] === undefined ? fallback : body[key]);
  const costCentre = body.cost_centre === undefined ? row.cost_centre_id : await costCentreRef(db, tenant, body.cost_centre);
  await transactionAsync(db, async () => {
    await runAsync(db, "UPDATE proc_requisitions SET title = ?, project = ?, need_by = ?, reason = ?, cost_centre_id = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?", [
      v.text(pick("title", row.title), { max: 200, label: "title", required: true, fail: bad }), v.text(pick("project", row.project), { max: 200, label: "project", fail: bad }),
      v.dateText(pick("need_by", row.need_by), { label: "need_by", fail: bad }) || null, v.text(pick("reason", row.reason), { max: 2000, label: "reason", fail: bad }), costCentre, actor?.id ?? null, nowIso(), row.id,
    ]);
    if (lines) await replaceLines(db, tenant, row.id, lines);
    await refreshTotals(db, tenant, row.id, settings);
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "UPDATED", status: row.status, actor, ip, details: lines ? { lines: lines.length } : {} });
  });
  return getRequisition(db, tenant, row.id, actor);
}

const copyLines = (lines) => lines.map((l) => ({ kind: l.kind, item_id: l.item_id, description: l.description, quantity: l.quantity, uom: l.uom, suggested_vendor: l.suggested_vendor_id, category_id: l.category_id, price_minor: l.price_minor, currency: l.currency, spec_ref: l.spec_ref, operation_ref: l.operation_ref }));

/** A new draft with the same lines, from any requisition or template the person can read. */
export async function copyRequisition(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref);
  const lines = await loadLines(db, row.id);
  return createRequisition(db, tenant, {
    title: body.title || (row.is_template ? row.template_name || row.title : `Copy of ${row.title}`), organization_id: body.organization_id ?? row.organization_id, cost_centre: row.cost_centre_id, project: row.project, need_by: body.need_by ?? null, reason: row.reason,
    source_kind: row.source_kind === "SERVICE" ? "SERVICE" : "MANUAL", lines: copyLines(lines),
  }, actor, ip);
}

/** Keep a requisition as a named template others (who can read it) can copy. */
export async function saveAsTemplate(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref);
  const name = v.text(body.name || row.title, { max: 120, label: "name", required: true, fail: bad });
  const lines = await loadLines(db, row.id);
  return createRequisition(db, tenant, { title: name, template_name: name, is_template: true, organization_id: row.organization_id, cost_centre: row.cost_centre_id, project: row.project, reason: row.reason, lines: copyLines(lines) }, actor, ip);
}

// ── Taking workflow steps ─────────────────────────────────────────────────────

/** Any step of the customer's requisition workflow, by step code. Approve, reject and return are refused here: they belong to the approval stages. */
export async function takeStep(db, tenantId, ref, code, { reason = "" } = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const result = await transactionAsync(db, () => runStepAsync(db, spec, { tenantId: tenant, ref, code, reason, actor, ip }));
  return getRequisition(db, tenant, result.row.id, actor);
}

// ── Approval stages ───────────────────────────────────────────────────────────

/** role code -> null when the person holds it, or the user they stand in for (a deputy acts with the roles of whoever named them). */
export async function roleHolders(db, tenant, actor) {
  const own = new Map();
  for (const r of (await effectiveAccessAsync(db, actor.id)).roles || []) own.set(r.code, null);
  for (const from of await delegatorsOf(db, tenant, actor.id)) {
    for (const r of (await effectiveAccessAsync(db, from)).roles || []) if (!own.has(r.code)) own.set(r.code, from);
  }
  return own;
}

async function currentStage(db, row) {
  if (!row.submit_round) return null;
  const s = await queryOneAsync(db, "SELECT * FROM proc_requisition_stages WHERE requisition_id = ? AND submit_round = ? AND state = 'pending' ORDER BY stage_no LIMIT 1", [row.id, row.submit_round]);
  return s ? stageOut(s) : null;
}

const decidedEarlier = (db, row, actor) => queryOneAsync(db, "SELECT id FROM proc_requisition_stages WHERE requisition_id = ? AND submit_round = ? AND state = 'approved' AND (decided_by = ? OR on_behalf_of = ?)", [row.id, row.submit_round, actor.id, actor.id]);
const isRequester = (row, actor) => [row.requester_id, row.created_by].some((u) => u != null && Number(u) === Number(actor.id));

async function myPendingStage(db, tenant, row, actor) {
  const wf = await workflowForRowAsync(db, tenant, "requisition", row);
  if (statusKind(wf, row.status) !== "decision") return null;
  const stage = await currentStage(db, row);
  if (!stage) return null;
  const roles = await roleHolders(db, tenant, actor);
  return { ...stage, can_decide: roles.has(stage.role) && !isRequester(row, actor) && !(await decidedEarlier(db, row, actor)) };
}

/** Approve, reject or return a requisition at its current stage. The last approval takes the workflow's "approve" step. */
export async function decideStage(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const verb = String(body.decision || "").toLowerCase();
  if (!STAGE_DECISIONS[verb]) throw bad("decision must be approve, reject or return", { allowed: Object.keys(STAGE_DECISIONS) });
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (verb !== "approve" && !isMeaningfulReason(reason)) throw bad(`A reason is needed to ${verb} a requisition`);
  // a deputy decides with the rights of whoever named them: the record is loaded for them, and the stage below takes only the roles they stand in for
  const row = await requireRow(db, tenant, ref, { action: "execute", resource: PR.requisitionApproval }).catch(async (error) => {
    if (!(await delegatorsOf(db, tenant, actor.id)).length) throw error;
    return requireRow(db, tenant, ref, { action: "execute", resource: PR.requisitionApproval, deputy: true });
  });
  const wf = await workflowForRowAsync(db, tenant, "requisition", row);
  if (statusKind(wf, row.status) !== "decision") throw conflict(`Requisition ${row.number} is not waiting for approval`, { status: row.status });
  const stage = await currentStage(db, row);
  if (!stage) throw conflict(`Requisition ${row.number} has no approval stage waiting`);
  if (isRequester(row, actor)) {
    await spec.recordDenied(db, { entityId: row.id, entityRef: row.number, decision: verb, reason: "self_decision", actor, ip });
    throw spec.selfDecision();
  }
  const roles = await roleHolders(db, tenant, actor);
  if (!roles.has(stage.role)) throw conflict(`This stage (${stage.label}) can only be decided by someone holding the role ${stage.role}`, { role: stage.role });
  if (await decidedEarlier(db, row, actor)) throw conflict("You have already decided an earlier stage of this requisition. A different person must decide this one");
  const behalf = roles.get(stage.role);
  const step = stepByVerb(wf, verb, row.status);
  await transactionAsync(db, async () => {
    const done = await runAsync(db, "UPDATE proc_requisition_stages SET state = ?, decided_by = ?, on_behalf_of = ?, decided_at = ?, reason = ? WHERE id = ? AND state = 'pending'", [STAGE_DECISIONS[verb], actor.id, behalf, nowIso(), reason, stage.id]);
    if (!done.changes) throw conflict("Someone else has just decided this stage; open the requisition again");
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: `STAGE_${STAGE_DECISIONS[verb].toUpperCase()}`, status: row.status, actor, ip, details: { stage: stage.stage_no, label: stage.label, role: stage.role, round: row.submit_round, reason, ...(behalf ? { on_behalf_of: behalf } : {}) } });
    if (verb === "approve" && (await currentStage(db, row))) return;
    if (verb !== "approve") await closeStages(db, row.id, row.submit_round, STAGE_DECISIONS[verb], stage.id);
    if (!step) throw conflict(`This requisition's workflow has no "${verb}" step from ${row.status}; ask the workflow's owner to add one`);
    // a deputy has no access of their own to the record: the stage was checked against the roles they stand in for, so the step runs as the system
    const move = () => runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason, actor, ip, extra: { viaStage: true } });
    await (behalf ? asSystem(move) : move());
  });
  return behalf ? asSystem(() => getRequisition(db, tenant, row.id, actor)) : getRequisition(db, tenant, row.id, actor);
}

const asSystem = (fn) => new Promise((resolve, reject) => runWithRequestContext(() => { fn().then(resolve, reject); }));

/** Requisitions whose current approval stage this person could decide (their roles, or those of someone they stand in for). */
export async function approvalInbox(db, tenantId, actor) {
  const tenant = Number(tenantId);
  const roles = await roleHolders(db, tenant, actor);
  if (!roles.size) return { items: [] };
  const clauses = [
    "r.tenant_id = ?", "r.is_template = false", "s.state = 'pending'", "s.submit_round = r.submit_round",
    "s.stage_no = (SELECT MIN(s2.stage_no) FROM proc_requisition_stages s2 WHERE s2.requisition_id = r.id AND s2.submit_round = r.submit_round AND s2.state = 'pending')",
    `s.role_code IN (${[...roles.keys()].map(() => "?").join(",")})`,
  ];
  const params = [tenant, ...roles.keys()];
  // standing in for someone: their stages show whatever the deputy's own access (the roles they hold for the time are the approver's)
  const deputy = [...roles.values()].some((from) => from != null);
  const access = deputy ? null : await listFilter(db, { tenantId: tenant, resource: PR.requisitionApproval, objectType: REQUISITION_OBJECT, action: "execute", orgColumn: "r.organization_id", idColumn: "r.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(db, `SELECT r.*, s.stage_no, s.label AS stage_label, s.role_code FROM proc_requisitions r JOIN proc_requisition_stages s ON s.requisition_id = r.id WHERE ${clauses.join(" AND ")} ORDER BY r.submitted_at, r.id LIMIT 500`, params);
  const out = [];
  for (const r of rows) {
    if (isRequester(r, actor) || (await decidedEarlier(db, r, actor))) continue;
    out.push({ ...publicRequisition(r), stage: { stage_no: Number(r.stage_no), label: r.stage_label, role: r.role_code }, on_behalf_of: roles.get(r.role_code) });
  }
  return { items: await annotateAsync(db, tenant, "requisition", out) };
}

// ── Attachments ───────────────────────────────────────────────────────────────

export async function listAttachments(db, tenantId, id) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_attachments WHERE tenant_id = ? AND record_kind = 'requisition' AND record_id = ? ORDER BY id", [Number(tenantId), Number(id)]);
  return { items: rows.map((a) => ({ id: Number(a.id), line_id: a.line_id == null ? null : Number(a.line_id), title: a.title, file_reference: a.file_reference, created_by: a.created_by == null ? null : Number(a.created_by), created_at: a.created_at })) };
}

export async function addAttachment(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update" });
  const file = v.text(body.file_reference, { max: 500, label: "file_reference", required: true, fail: bad });
  let lineId = null;
  if (body.line_id != null && body.line_id !== "") {
    const l = await queryOneAsync(db, "SELECT id FROM proc_requisition_lines WHERE id = ? AND requisition_id = ?", [Number(body.line_id), row.id]);
    if (!l) throw bad(`Line ${body.line_id} is not on this requisition`);
    lineId = Number(l.id);
  }
  await runAsync(db, "INSERT INTO proc_attachments (tenant_id, record_kind, record_id, line_id, title, file_reference, created_by) VALUES (?, 'requisition', ?, ?, ?, ?, ?)", [tenant, row.id, lineId, v.text(body.title, { max: 200, label: "title", fail: bad }), file, actor?.id ?? null]);
  await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "ATTACHMENT_ADDED", status: row.status, actor, ip, details: { title: body.title || "", file_reference: file } });
  return listAttachments(db, tenant, row.id);
}

export async function removeAttachment(db, tenantId, ref, attachmentId, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update" });
  const done = await runAsync(db, "DELETE FROM proc_attachments WHERE id = ? AND tenant_id = ? AND record_kind = 'requisition' AND record_id = ?", [Number(attachmentId), tenant, row.id]);
  if (!done.changes) throw procurementNotFound("Attachment", attachmentId);
  await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "ATTACHMENT_REMOVED", status: row.status, actor, ip, details: { attachment_id: Number(attachmentId) } });
  return listAttachments(db, tenant, row.id);
}

// ── From a work-order shortage ────────────────────────────────────────────────

/** A draft requisition for what a work order is short of. Items already on a live requisition for the same work order are left out. */
/** An approved requisition that has been ordered takes its "convert" step and remembers the order. A workflow without that step is left alone. */
export async function markOrdered(db, tenantId, ref, orderNumber, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await findRow(db, tenant, ref);
  if (!row) return null;
  await runAsync(db, "UPDATE proc_requisitions SET consolidated_into = ? WHERE id = ?", [orderNumber, row.id]);
  const wf = await workflowForRowAsync(db, tenant, "requisition", row);
  const step = statusKind(wf, row.status) === "approved" ? stepByVerb(wf, "convert", row.status) : null;
  if (!step) return row;
  await runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason: `Purchase order ${orderNumber}`, actor, ip, approval: { system: true, decided_by: actor?.id ?? null } });
  return row;
}

export async function createFromShortages(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!body.work_order) throw bad("work_order is required");
  const wo = await getWorkOrderRow(db, tenant, body.work_order);
  if (!wo) throw procurementNotFound("Work order", body.work_order);
  const view = await inventoryView(db, tenant, { workOrder: wo.id });
  const allShort = view.lines.filter((l) => l.shortage && l.short_by > 0);
  const notSetUp = allShort.filter((l) => l.item_type === null).map((l) => l.item_number);
  const short = allShort.filter((l) => l.item_type !== null);
  if (!short.length && notSetUp.length) throw conflict(`Nothing short can be requisitioned: ${notSetUp.join(", ")} has no item record yet`, { not_set_up: notSetUp });
  if (!short.length) throw conflict(`Work order ${wo.number} is not short of anything`, { work_order: wo.number });
  const existing = await queryAllAsync(db, "SELECT * FROM proc_requisitions WHERE tenant_id = ? AND work_order_id = ? AND is_template = false", [tenant, wo.id]);
  const live = (await annotateAsync(db, tenant, "requisition", existing.map(publicRequisition))).filter((r) => r.status_kind !== "closed-negative");
  const covered = new Set();
  for (const r of live) for (const l of await loadLines(db, r.id)) if (l.item_number) covered.add(l.item_number.toLowerCase());
  const lines = short.filter((l) => !covered.has(String(l.item_number).toLowerCase()));
  const skipped = short.filter((l) => covered.has(String(l.item_number).toLowerCase())).map((l) => l.item_number);
  if (!lines.length) throw conflict(`Everything work order ${wo.number} is short of is already on a requisition`, { already_requisitioned: skipped });
  const requisition = await createRequisition(db, tenant, {
    title: body.title || `Material for ${wo.number}`, source_kind: "SHORTAGE", source_ref: wo.number, work_order_id: wo.id, organization_id: body.organization_id ?? wo.organization_id, need_by: body.need_by, cost_centre: body.cost_centre, project: body.project,
    reason: `Material short for work order ${wo.number}: ${lines.map((l) => `${l.item_number} x${l.short_by}`).join(", ")}`,
    lines: lines.map((l) => ({ kind: "ITEM", item: l.item_number, quantity: l.short_by, uom: l.uom })),
  }, actor, ip);
  return { requisition, skipped_already_requisitioned: skipped, not_set_up: notSetUp };
}

// ── Consolidation into sourcing ───────────────────────────────────────────────

/** One sourcing event for the item lines of several approved requisitions: the same item and unit are added up. The requisitions then take their "convert" step. */
export async function consolidateToSourcing(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const refs = [...new Set((Array.isArray(body.requisitions) ? body.requisitions : []).map((r) => String(r).trim()).filter(Boolean))];
  if (!refs.length) throw bad("requisitions must list the requisitions to consolidate");
  if (refs.length > 100) throw bad("Consolidate at most 100 requisitions at a time");
  const rows = [];
  for (const ref of refs) {
    const row = await requireRow(db, tenant, ref, { action: "execute" });
    const wf = await workflowForRowAsync(db, tenant, "requisition", row);
    if (statusKind(wf, row.status) !== "approved") throw conflict(`Requisition ${row.number} is not approved yet`, { requisition: row.number, status: row.status });
    if (!stepByVerb(wf, "convert", row.status)) throw conflict(`The workflow of requisition ${row.number} has no "convert" step from ${row.status}`);
    rows.push(row);
  }
  const sums = new Map();
  const noItems = [];
  for (const row of rows) {
    const lines = (await loadLines(db, row.id)).filter((l) => l.kind === "ITEM" && l.item_number);
    if (!lines.length) noItems.push(row.number);
    for (const l of lines) {
      const key = `${l.item_number.toLowerCase()}|${l.uom}`;
      const cur = sums.get(key) || { item: l.item_number, uom: l.uom, quantity: 0 };
      cur.quantity += l.quantity;
      sums.set(key, cur);
    }
  }
  if (noItems.length) throw conflict(`Requisition ${noItems.join(", ")} has no item lines to put on a sourcing event`, { requisitions: noItems });
  const event = await createEvent(db, tenant, {
    title: body.title || `Requisitions ${rows.map((r) => r.number).join(", ")}`.slice(0, 200), scope: body.scope || `Consolidated from ${rows.map((r) => r.number).join(", ")}`, organization_id: body.organization_id ?? rows[0].organization_id,
    lines: [...sums.values()].map((s) => ({ item: s.item, quantity: Math.round(s.quantity * 10000) / 10000, uom: s.uom })),
  }, actor, ip);
  const converted = [];
  for (const row of rows) {
    await runAsync(db, "UPDATE proc_requisitions SET consolidated_into = ? WHERE id = ?", [event.number, row.id]);
    const wf = await workflowForRowAsync(db, tenant, "requisition", row);
    const step = stepByVerb(wf, "convert", row.status);
    await transactionAsync(db, () => runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason: `Sourcing event ${event.number}`, actor, ip }));
    converted.push(row.number);
  }
  return { event, requisitions: converted };
}
