// Document numbers (docs/PROCUREMENT_CONFIGURATION.md). Each customer chooses the prefix and the number of digits of its own requisition, order, invoice, payment proposal and
// return numbers; the shipped format is REQ-000123. Changing a format affects numbers from then on: numbers already issued are never renamed, and the counter carries on, so a
// number is never used twice. Prefixes must differ from each other so a number always says what it is.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement } from "../mes-core/errors.js";

export const KINDS = [
  { key: "REQ", label: "Requisition", default: "REQ" },
  { key: "RQT", label: "Requisition template", default: "RQT" },
  { key: "PO", label: "Purchase order", default: "PO" },
  { key: "INV", label: "Invoice", default: "INV" },
  { key: "PAY", label: "Payment proposal", default: "PAY" },
  { key: "RTV", label: "Return to vendor", default: "RTV" },
];
const DEFAULT_DIGITS = 6;
const PREFIX = /^[A-Z][A-Z0-9]{0,9}$/;
const parse = (text) => { try { return JSON.parse(text || "{}") || {}; } catch { return {}; } };

/** The format in force for a document kind, keyed by its shipped prefix (REQ, PO, INV...). */
export async function numberFormat(db, tenant, shipped) {
  const row = await queryOneAsync(db, "SELECT number_formats_json FROM proc_settings WHERE tenant_id = ?", [Number(tenant)]);
  const own = parse(row?.number_formats_json)[shipped] || {};
  return { prefix: own.prefix || shipped, digits: Number(own.digits) || DEFAULT_DIGITS };
}

export async function getNumbering(db, tenantId) {
  const row = await queryOneAsync(db, "SELECT number_formats_json FROM proc_settings WHERE tenant_id = ?", [Number(tenantId)]);
  const own = parse(row?.number_formats_json);
  return {
    items: KINDS.map((k) => {
      const prefix = own[k.key]?.prefix || k.default;
      const digits = Number(own[k.key]?.digits) || DEFAULT_DIGITS;
      return { key: k.key, label: k.label, prefix, digits, example: `${prefix}-${"1".padStart(digits, "0")}`, shipped: prefix === k.default && digits === DEFAULT_DIGITS };
    }),
  };
}

export async function updateNumbering(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const given = Array.isArray(body.items) ? body.items : [];
  if (!given.length) throw invalidProcurement("items is required: [{ key, prefix, digits }]");
  const current = Object.fromEntries((await getNumbering(db, tenant)).items.map((i) => [i.key, { prefix: i.prefix, digits: i.digits }]));
  for (const g of given) {
    const kind = KINDS.find((k) => k.key === String(g.key));
    if (!kind) throw invalidProcurement(`${g.key} is not a document kind (${KINDS.map((k) => k.key).join(", ")})`);
    const prefix = String(g.prefix ?? current[kind.key].prefix).trim().toUpperCase();
    if (!PREFIX.test(prefix)) throw invalidProcurement(`${kind.label}: the prefix must start with a letter and have up to 10 letters or digits`);
    const digits = Number(g.digits ?? current[kind.key].digits);
    if (!Number.isInteger(digits) || digits < 3 || digits > 10) throw invalidProcurement(`${kind.label}: digits must be a whole number from 3 to 10`);
    current[kind.key] = { prefix, digits };
  }
  const prefixes = Object.values(current).map((c) => c.prefix);
  const dup = prefixes.find((p, i) => prefixes.indexOf(p) !== i);
  if (dup) throw invalidProcurement(`Two document kinds would use the prefix ${dup}; each kind needs its own`);
  const stored = Object.fromEntries(KINDS.filter((k) => current[k.key].prefix !== k.default || current[k.key].digits !== DEFAULT_DIGITS).map((k) => [k.key, current[k.key]]));
  await runAsync(db, "INSERT INTO proc_settings (tenant_id, number_formats_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET number_formats_json = EXCLUDED.number_formats_json, updated_at = EXCLUDED.updated_at", [tenant, JSON.stringify(stored), nowIso()]);
  await writeAuditAsync(db, { actor, action: "procurement.numbering", resourceType: "proc_settings", resourceId: tenant, ip, details: stored });
  return getNumbering(db, tenant);
}
