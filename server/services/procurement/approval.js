// The approval matrix: which stages (one role each, in order) a purchase requisition goes through, chosen from its value, categories,
// owning department and the status of the vendors suggested on it. The customer's workflow (statuses, steps) is separate and stays the
// customer's; the matrix only says WHO approves. How rules combine is the customer's setting (proc_settings.approval_rule_match):
//   PRIORITY  the first matching rule by priority wins (lowest number first)
//   SPECIFIC  the matching rule with the most conditions wins; a tie goes to priority
//   ALL       every matching rule applies; their stages follow each other, a role is asked once
// Amount bands include the lower limit and exclude the upper one (0 to 50 000, then 50 000 to 200 000), in the customer's default currency.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";

const bad = (message, details) => invalidProcurement(message, details);
export const RULE_KINDS = ["requisition", "purchase_order"];
export const MATCH_MODES = ["PRIORITY", "SPECIFIC", "ALL"];
const VENDOR_STATUSES = ["CANDIDATE", "QUALIFIED", "SUSPENDED", "DISQUALIFIED"];

const minor = (value, label) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw bad(`${label} must be a whole number of minor units (paise, cents) of zero or more`);
  return n;
};

const publicRule = (r) => ({
  id: Number(r.id), name: r.name, priority: Number(r.priority),
  amount_from_minor: r.amount_from_minor == null ? null : Number(r.amount_from_minor), amount_to_minor: r.amount_to_minor == null ? null : Number(r.amount_to_minor),
  category_id: r.category_id == null ? null : Number(r.category_id), organization_id: r.organization_id == null ? null : Number(r.organization_id), vendor_status: r.vendor_status || "",
  stages: JSON.parse(r.stages_json || "[]"), active: r.active === true, conditions: specificity(r),
});

const specificity = (r) => (r.amount_from_minor != null || r.amount_to_minor != null ? 1 : 0) + (r.category_id != null ? 1 : 0) + (r.organization_id != null ? 1 : 0) + (r.vendor_status ? 1 : 0);

const ruleKind = (kind) => {
  const k = kind || "requisition";
  if (!RULE_KINDS.includes(k)) throw bad(`record_kind must be one of ${RULE_KINDS.join(", ")}`);
  return k;
};

export async function listRules(db, tenantId, kind = "requisition") {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = ? ORDER BY priority, id", [Number(tenantId), ruleKind(kind)]);
  return { items: rows.map(publicRule) };
}

async function cleanStages(db, stages) {
  if (!Array.isArray(stages) || !stages.length) throw bad("A rule needs at least one approval stage");
  if (stages.length > 8) throw bad("A rule can have at most 8 stages");
  const roles = new Set((await queryAllAsync(db, "SELECT code FROM roles", [])).map((r) => r.code));
  return stages.map((s, i) => {
    const role = v.text(s?.role, { max: 100, label: `stage ${i + 1} role`, required: true, fail: bad });
    if (!roles.has(role)) throw bad(`Stage ${i + 1} names the role "${role}", which does not exist`);
    return { role, label: v.text(s.label, { max: 80, label: `stage ${i + 1} label`, fail: bad }) || role };
  });
}

async function own(db, tenant, table, id, what) {
  if (id == null || id === "") return null;
  if (!(await queryOneAsync(db, `SELECT id FROM ${table} WHERE id = ? AND tenant_id = ?`, [Number(id), tenant]))) throw bad(`${what} ${id} does not exist`);
  return Number(id);
}

export async function saveRule(db, tenantId, body = {}, actor = null, ip = null, id = null) {
  const tenant = Number(tenantId);
  const current = id == null ? null : await queryOneAsync(db, "SELECT * FROM proc_approval_rules WHERE id = ? AND tenant_id = ?", [Number(id), tenant]);
  if (id != null && !current) throw procurementNotFound("Approval rule", id);
  const pick = (key, fallback) => (body[key] === undefined ? fallback : body[key]);
  const name = v.text(pick("name", current?.name), { max: 120, label: "name", required: true, fail: bad });
  const priority = v.wholeNumber(pick("priority", current?.priority ?? 100), { label: "priority", min: 0, max: 100000, fail: bad });
  const from = minor(pick("amount_from_minor", current?.amount_from_minor), "amount_from_minor");
  const to = minor(pick("amount_to_minor", current?.amount_to_minor), "amount_to_minor");
  if (from != null && to != null && to <= from) throw bad("The upper limit must be above the lower limit");
  const category = await own(db, tenant, "proc_categories", pick("category_id", current?.category_id), "Category");
  const org = await own(db, tenant, "organizations", pick("organization_id", current?.organization_id), "Department");
  const vendorStatus = String(pick("vendor_status", current?.vendor_status) || "").toUpperCase();
  if (vendorStatus && !VENDOR_STATUSES.includes(vendorStatus)) throw bad(`vendor_status must be one of ${VENDOR_STATUSES.join(", ")}`);
  const stages = body.stages === undefined && current ? JSON.parse(current.stages_json) : await cleanStages(db, body.stages);
  const active = body.active === undefined ? current?.active ?? true : body.active === true || body.active === "true";
  const kind = current ? current.record_kind : ruleKind(body.record_kind);
  const ts = nowIso();
  let ruleId = id == null ? null : Number(id);
  if (current) {
    await runAsync(db, "UPDATE proc_approval_rules SET name = ?, priority = ?, amount_from_minor = ?, amount_to_minor = ?, category_id = ?, organization_id = ?, vendor_status = ?, stages_json = ?, active = ?, updated_at = ? WHERE id = ?", [name, priority, from, to, category, org, vendorStatus, JSON.stringify(stages), active, ts, current.id]);
  } else {
    ruleId = Number((await runAsync(db, "INSERT INTO proc_approval_rules (tenant_id, record_kind, name, priority, amount_from_minor, amount_to_minor, category_id, organization_id, vendor_status, stages_json, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, kind, name, priority, from, to, category, org, vendorStatus, JSON.stringify(stages), active, ts, ts])).lastInsertId);
  }
  await writeAuditAsync(db, { actor, action: current ? "procurement.approval_rule.update" : "procurement.approval_rule.create", resourceType: "proc_approval_rule", resourceId: ruleId, ip, details: { name, priority } });
  return publicRule(await queryOneAsync(db, "SELECT * FROM proc_approval_rules WHERE id = ?", [ruleId]));
}

export async function deleteRule(db, tenantId, id, actor = null, ip = null) {
  const row = await queryOneAsync(db, "SELECT * FROM proc_approval_rules WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  if (!row) throw procurementNotFound("Approval rule", id);
  await runAsync(db, "DELETE FROM proc_approval_rules WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.approval_rule.delete", resourceType: "proc_approval_rule", resourceId: row.id, ip, details: { name: row.name } });
  return { deleted: true };
}

/** Does a rule's every condition hold for this requisition? `facts`: { amountMinor, categoryIds, organizationId, vendorStatuses }. */
export function ruleMatches(rule, facts) {
  if (!rule.active) return false;
  if (rule.amount_from_minor != null && facts.amountMinor < rule.amount_from_minor) return false;
  if (rule.amount_to_minor != null && facts.amountMinor >= rule.amount_to_minor) return false;
  if (rule.category_id != null && !facts.categoryIds.includes(rule.category_id)) return false;
  if (rule.organization_id != null && Number(facts.organizationId) !== rule.organization_id) return false;
  if (rule.vendor_status && !facts.vendorStatuses.includes(rule.vendor_status)) return false;
  return true;
}

/** Pure choice of rules and stages, so the screen can show exactly what the server would do. */
export function chooseStages(rules, facts, mode) {
  const matching = rules.filter((r) => ruleMatches(r, facts));
  let used = [];
  if (mode === "ALL") used = [...matching].sort((a, b) => a.priority - b.priority || a.id - b.id);
  else if (mode === "SPECIFIC") used = matching.length ? [[...matching].sort((a, b) => b.conditions - a.conditions || a.priority - b.priority || a.id - b.id)[0]] : [];
  else used = matching.length ? [[...matching].sort((a, b) => a.priority - b.priority || a.id - b.id)[0]] : [];
  const stages = [];
  const seen = new Set();
  for (const rule of used) {
    for (const s of rule.stages) {
      if (seen.has(s.role)) continue;
      seen.add(s.role);
      stages.push({ role: s.role, label: s.label, rule_id: rule.id, rule_name: rule.name });
    }
  }
  return { matching: matching.map((r) => ({ id: r.id, name: r.name, priority: r.priority, conditions: r.conditions })), used: used.map((r) => ({ id: r.id, name: r.name })), stages };
}

export async function matchMode(db, tenantId) {
  const row = await queryOneAsync(db, "SELECT approval_rule_match FROM proc_settings WHERE tenant_id = ?", [Number(tenantId)]);
  return row?.approval_rule_match || "PRIORITY";
}

export async function resolveStages(db, tenantId, facts, kind = "requisition") {
  const rules = (await listRules(db, tenantId, kind)).items;
  const mode = await matchMode(db, tenantId);
  return { mode, ...chooseStages(rules, facts, mode) };
}

/** "Test a requisition": what the matrix would do for the facts given, under the customer's current setting. */
export async function testRules(db, tenantId, body = {}) {
  const facts = {
    amountMinor: minor(body.amount_minor ?? 0, "amount_minor") ?? 0,
    categoryIds: (Array.isArray(body.category_ids) ? body.category_ids : body.category_id ? [body.category_id] : []).map(Number),
    organizationId: body.organization_id == null || body.organization_id === "" ? null : Number(body.organization_id),
    vendorStatuses: (Array.isArray(body.vendor_statuses) ? body.vendor_statuses : body.vendor_status ? [body.vendor_status] : []).map((s) => String(s).toUpperCase()),
  };
  return resolveStages(db, tenantId, facts, ruleKind(body.record_kind));
}
