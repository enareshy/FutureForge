// The customer administrator's setup guide (docs/PROCUREMENT_CONFIGURATION.md): what the customer has configured and what is still missing, each with the screen to do it on.
// It only reads; nothing here changes a setting. "Required" items are those without which a normal purchase cannot go through or be approved; the others are choices.
import { queryOneAsync } from "../../db-async.js";

const count = async (db, sql, params) => Number((await queryOneAsync(db, sql, params))?.c || 0);

export async function setupStatus(db, tenantId) {
  const t = Number(tenantId);
  const rules = async (kind) => count(db, "SELECT COUNT(*) AS c FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = ? AND COALESCE(active, true)", [t, kind]).catch(() => count(db, "SELECT COUNT(*) AS c FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = ?", [t, kind]));
  const portal = await queryOneAsync(db, "SELECT portal_base_url, vendor_mail, require_two_factor FROM proc_portal_settings WHERE tenant_id = ?", [t]);
  const mail = await queryOneAsync(db, "SELECT code, type, last_test_status, last_test_message FROM notification_providers WHERE channel = 'email' AND enabled = 1 AND COALESCE(status, 'active') = 'active' AND type <> 'store' AND (tenant_id = ? OR tenant_id IS NULL) ORDER BY (tenant_id IS NULL), is_default DESC, priority LIMIT 1", [t]);
  const numbering = await queryOneAsync(db, "SELECT number_formats_json FROM proc_settings WHERE tenant_id = ?", [t]);
  const n = {
    reqRules: await rules("requisition"), poRules: await rules("purchase_order"),
    costCentres: await count(db, "SELECT COUNT(*) AS c FROM proc_cost_centres WHERE tenant_id = ?", [t]),
    categories: await count(db, "SELECT COUNT(*) AS c FROM proc_categories WHERE tenant_id = ?", [t]),
    terms: await count(db, "SELECT COUNT(*) AS c FROM proc_payment_terms WHERE tenant_id = ?", [t]),
    taxCodes: await count(db, "SELECT COUNT(*) AS c FROM proc_tax_codes WHERE tenant_id = ?", [t]),
    rates: await count(db, "SELECT COUNT(*) AS c FROM proc_exchange_rates WHERE tenant_id = ?", [t]),
    vendors: await count(db, "SELECT COUNT(*) AS c FROM mes_vendors WHERE tenant_id = ?", [t]),
    qualified: await count(db, "SELECT COUNT(*) AS c FROM mes_vendors WHERE tenant_id = ? AND status = 'QUALIFIED'", [t]),
    plans: await count(db, "SELECT COUNT(*) AS c FROM proc_inspection_plans WHERE tenant_id = ?", [t]),
  };
  const item = (key, group, label, done, required, detail, link) => ({ key, group, label, done, required, detail, link });
  const items = [
    item("req-rules", "Approvals", "Requisition approval rules", n.reqRules > 0, true, n.reqRules ? `${n.reqRules} rule(s)` : "No rule: a requisition cannot be approved. Add the approvers and limits for your company.", "/procurement/approval-setup"),
    item("po-rules", "Approvals", "Purchase order approval rules", n.poRules > 0, true, n.poRules ? `${n.poRules} rule(s)` : "No rule: a purchase order cannot be approved. Add the approvers and limits for your company.", "/procurement/approval-setup"),
    item("cost-centres", "Approvals", "Cost centres and budgets", n.costCentres > 0, false, n.costCentres ? `${n.costCentres} cost centre(s)` : "Optional: add them to track budgets (they warn, never block).", "/procurement/approval-setup"),
    item("categories", "Master data", "Vendor and item categories", n.categories > 0, false, n.categories ? `${n.categories} categor(ies)` : "Optional: group vendors and spend.", "/procurement/settings"),
    item("terms", "Master data", "Payment terms", n.terms > 0, true, n.terms ? `${n.terms} term(s)` : "Add the payment terms you use (for example Net 30).", "/procurement/settings"),
    item("tax", "Master data", "Tax profiles and codes", n.taxCodes > 0, true, n.taxCodes ? `${n.taxCodes} code(s)` : "Add the tax codes (GST, VAT) your orders and invoices use.", "/procurement/settings"),
    item("rates", "Master data", "Exchange rates", n.rates > 0, false, n.rates ? `${n.rates} rate(s)` : "Needed only if you buy in more than one currency.", "/procurement/approval-setup"),
    item("vendors", "Vendors", "Vendors", n.vendors > 0, true, n.vendors ? `${n.vendors} vendor(s), ${n.qualified} qualified` : "Add your vendors, or import them.", "/procurement/vendors"),
    item("plans", "Receiving", "Inspection plans", n.plans > 0, false, n.plans ? `${n.plans} plan(s)` : "Optional: inspect incoming items by plan.", "/procurement/receiving"),
    item("numbering", "Documents", "Document numbers", true, false, numbering && numbering.number_formats_json && numbering.number_formats_json !== "{}" ? "Your own formats are in use." : "The shipped formats are in use (REQ-000123). Change them if you want.", "/procurement/settings"),
    item("portal-address", "Vendor portal", "Portal address", Boolean(portal?.portal_base_url), false, portal?.portal_base_url ? portal.portal_base_url : "The address vendors use, put in the links of messages. Set it once the portal has a public address.", "/procurement/portal"),
    item("mail", "Vendor portal", "E-mail delivery", Boolean(mail && mail.last_test_status === "ok"), false, mail ? (mail.last_test_status === "ok" ? `Provider ${mail.code} (${mail.type}) tested OK` : `Provider ${mail.code} (${mail.type}) is set up but not tested: send a test message`) : "No mail provider: messages to vendors stay queued. Set one up under Delivery (SMTP host, sender address, login).", "/delivery/admin"),
    item("vendor-mail", "Vendor portal", "Send mail to vendors", portal?.vendor_mail === true, false, portal?.vendor_mail === true ? "On" : "Off: switch it on under Supplier portal, Settings, once e-mail delivery works.", "/procurement/portal"),
    item("two-factor", "Vendor portal", "Two-factor for vendor users", portal?.require_two_factor === true, false, portal?.require_two_factor === true ? "Required for every vendor user" : "Not required (vendors may still turn it on for themselves).", "/procurement/portal"),
  ];
  const required = items.filter((i) => i.required);
  return { items, required_done: required.filter((i) => i.done).length, required_total: required.length, ready: required.every((i) => i.done) };
}
