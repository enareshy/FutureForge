// Starter templates (docs/PROCUREMENT_PHASE10.md). The customer's real process is not known until a customer is onboarded, so the first template is
// generic: ordinary payment terms and categories, and a two-band approval path for requisitions and orders. Everything it creates is ordinary
// configuration the customer edits afterwards. Applying it is repeatable: whatever already exists (by code or by rule name) is left alone and reported.
import { queryAllAsync } from "../../db-async.js";
import { invalidProcurement } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { listRules, saveRule } from "./approval.js";
import { listCategories, listPaymentTerms, saveCategory, savePaymentTerms } from "./master.js";

const bad = (message, details) => invalidProcurement(message, details);

export const TEMPLATES = {
  GENERIC: {
    code: "GENERIC",
    name: "Generic discrete manufacturer",
    description: "Payment terms (net 30, 45 and 60, and 2% for ten days), purchase categories, and a two-band approval path: below the limit one approver, from the limit two approvers.",
    payment_terms: [
      { code: "NET30", name: "Net 30 days", net_days: 30 },
      { code: "NET45", name: "Net 45 days", net_days: 45 },
      { code: "NET60", name: "Net 60 days", net_days: 60 },
      { code: "2-10-NET30", name: "2% in 10 days, net 30", net_days: 30, discount_percent: 2, discount_days: 10 },
    ],
    categories: [
      { code: "RAW", name: "Raw material" }, { code: "COMP", name: "Components" }, { code: "PACK", name: "Packaging" },
      { code: "SERV", name: "Services and outside processing" }, { code: "TOOL", name: "Tooling" }, { code: "MRO", name: "Maintenance, repair and operations" },
    ],
    // Amounts are in minor units of the customer's currency (5,000,000 = 50,000.00).
    approval_limit_minor: 5_000_000,
  },
};

export const listTemplates = () => ({ items: Object.values(TEMPLATES).map((t) => ({ code: t.code, name: t.name, description: t.description, roles_needed: ["first_approver", "second_approver"] })) });

/** Apply a template. `roles` ({ first_approver, second_approver }) names existing roles for the approval path; without them the path is not created and says so. */
export async function applyTemplate(db, tenantId, code, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const t = TEMPLATES[String(code || "").toUpperCase()];
  if (!t) throw bad(`There is no template "${code}"; the templates are ${Object.keys(TEMPLATES).join(", ")}`);
  const first = v.text(body.roles?.first_approver, { max: 100, label: "roles.first_approver", fail: bad });
  const second = v.text(body.roles?.second_approver, { max: 100, label: "roles.second_approver", fail: bad }) || first;
  if (first) {
    const known = new Set((await queryAllAsync(db, "SELECT code FROM roles", [])).map((r) => r.code));
    for (const role of [first, second]) if (!known.has(role)) throw bad(`The role "${role}" does not exist`);
  }
  const result = { template: t.code, created: { payment_terms: [], categories: [], approval_rules: [] }, skipped: { payment_terms: [], categories: [], approval_rules: [] }, notes: [] };
  const terms = new Set((await listPaymentTerms(db, tenant)).items.map((r) => r.code));
  for (const row of t.payment_terms) {
    if (terms.has(row.code)) { result.skipped.payment_terms.push(row.code); continue; }
    await savePaymentTerms(db, tenant, row, actor, ip);
    result.created.payment_terms.push(row.code);
  }
  const cats = new Set((await listCategories(db, tenant)).items.map((r) => r.code));
  for (const row of t.categories) {
    if (cats.has(row.code)) { result.skipped.categories.push(row.code); continue; }
    await saveCategory(db, tenant, row, actor, ip);
    result.created.categories.push(row.code);
  }
  if (!first) {
    result.notes.push("The approval path was not created: name the roles in roles.first_approver (and roles.second_approver) to create it.");
    return result;
  }
  const limit = t.approval_limit_minor;
  for (const kind of ["requisition", "purchase_order"]) {
    const label = kind === "requisition" ? "Requisition" : "Purchase order";
    const existing = new Set((await listRules(db, tenant, kind)).items.map((r) => r.name));
    const rules = [
      { name: `${label}: below the limit`, priority: 200, amount_to_minor: limit, stages: [{ role: first, label: "Approver" }] },
      { name: `${label}: from the limit`, priority: 100, amount_from_minor: limit, stages: second === first ? [{ role: first, label: "Approver" }] : [{ role: first, label: "First approver" }, { role: second, label: "Second approver" }] },
    ];
    for (const rule of rules) {
      if (existing.has(rule.name)) { result.skipped.approval_rules.push(rule.name); continue; }
      await saveRule(db, tenant, { ...rule, record_kind: kind }, actor, ip);
      result.created.approval_rules.push(rule.name);
    }
  }
  if (second === first) result.notes.push("Both bands use the same role, so the higher band has one approver too: name roles.second_approver if it should need a second, different approver.");
  return result;
}
