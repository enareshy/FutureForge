// Custom properties on existing records (docs/CUSTOM_PROPERTIES.md).
//
// A property definition adds one field to one kind of record (a part, a change request, ...).
//   tenant_id NULL  a global property, added by the platform team: every customer sees it
//   tenant_id set   added by that customer's administrator: only that customer sees it
// Values are always stored per customer. Reading or writing a value goes through the record's own access check, so a
// user who may not see the record cannot see its properties.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { nowIso } from "../../db.js";
import { isPlatformAdminAsync } from "../tenants.js";
import { writeAuditAsync } from "../audit.js";
import { requireItemRowAsync } from "../pdm/items.js";
import { requireRequestRowAsync } from "../change/requests.js";
import { requireOrderRowAsync } from "../change/orders.js";
import { requireNoticeRowAsync } from "../change/notices.js";

export const DATA_TYPES = ["text", "number", "date", "boolean", "list"];

// The kinds of record that can carry custom properties. Adding a kind is one line here.
export const KINDS = Object.freeze({
  pdm_item: { label: "Part / item", require: requireItemRowAsync },
  change_request: { label: "Change request", require: requireRequestRowAsync },
  change_order: { label: "Change order", require: requireOrderRowAsync },
  change_notice: { label: "Change notice", require: requireNoticeRowAsync },
});

const CODE = /^[a-z][a-z0-9_]{1,62}$/;
const MAX_TEXT = 4000;

function kindOf(kind) {
  if (!Object.hasOwn(KINDS, kind)) throw new HttpError(400, `Unknown record kind "${kind}"`, { kinds: Object.keys(KINDS) });
  return KINDS[kind];
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function publicDefinition(row) {
  return {
    id: row.id,
    scope: row.tenant_id == null ? "global" : "customer",
    object_kind: row.object_kind,
    code: row.code,
    label: row.label,
    data_type: row.data_type,
    options: parseJson(row.options_json, []),
    required: row.required === 1,
    show_in_list: row.show_in_list === 1,
    sort_order: Number(row.sort_order),
    active: row.active === 1,
  };
}

export function kinds() {
  return Object.entries(KINDS).map(([code, k]) => ({ code, label: k.label }));
}

/** The properties a customer sees for a kind: the global ones plus its own. */
export async function listDefinitionsAsync(db, tenantId, kind, { includeInactive = false } = {}) {
  kindOf(kind);
  const rows = await queryAllAsync(
    db,
    `SELECT * FROM property_definitions WHERE object_kind = ? AND (tenant_id IS NULL OR tenant_id = ?) ${includeInactive ? "" : "AND active = 1"}
      ORDER BY sort_order, label, id`,
    [kind, Number(tenantId)]
  );
  return rows.map(publicDefinition);
}

function normalizeOptions(dataType, options) {
  if (dataType !== "list") return [];
  const list = Array.isArray(options) ? options.map((o) => String(o).trim()).filter(Boolean) : [];
  if (!list.length) throw new HttpError(400, "A list property needs at least one option", { field: "options" });
  if (new Set(list).size !== list.length) throw new HttpError(400, "List options must be different from each other", { field: "options" });
  return list;
}

/**
 * Add a property. scope "global" needs a platform administrator; scope "customer" (the default) adds it for the caller's own customer.
 * A customer cannot reuse the code of a global property of the same kind.
 */
export async function createDefinitionAsync(db, tenantId, actor, body = {}, ip = null) {
  kindOf(body.object_kind);
  const code = String(body.code ?? "").trim();
  const label = String(body.label ?? "").trim();
  if (!CODE.test(code)) throw new HttpError(400, "code must be lower case letters, digits and underscores, starting with a letter", { field: "code" });
  if (!label) throw new HttpError(400, "label is required", { field: "label" });
  const dataType = String(body.data_type ?? "text");
  if (!DATA_TYPES.includes(dataType)) throw new HttpError(400, `data_type must be one of ${DATA_TYPES.join(", ")}`, { field: "data_type" });
  const options = normalizeOptions(dataType, body.options);

  const global = body.scope === "global";
  if (global && !(await isPlatformAdminAsync(db, actor?.id))) throw new HttpError(403, "Only the platform team can add a global property");
  const owner = global ? null : Number(tenantId);
  const clash = await queryOneAsync(
    db,
    "SELECT id FROM property_definitions WHERE object_kind = ? AND code = ? AND (tenant_id IS NULL OR tenant_id = ?)",
    [body.object_kind, code, owner ?? 0]
  );
  if (clash) throw new HttpError(409, `A property with code "${code}" already exists for this kind of record`, { field: "code" });
  if (global) {
    const taken = await queryOneAsync(db, "SELECT id FROM property_definitions WHERE object_kind = ? AND code = ?", [body.object_kind, code]);
    if (taken) throw new HttpError(409, `A customer already uses code "${code}" on this kind of record; choose another`, { field: "code" });
  }
  const ts = nowIso();
  const result = await runAsync(
    db,
    `INSERT INTO property_definitions (tenant_id, object_kind, code, label, data_type, options_json, required, show_in_list, sort_order, active, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [owner, body.object_kind, code, label, dataType, JSON.stringify(options), body.required ? 1 : 0, body.show_in_list ? 1 : 0, Number(body.sort_order) || 0, actor?.id ?? null, ts, ts]
  );
  const row = await queryOneAsync(db, "SELECT * FROM property_definitions WHERE id = ?", [Number(result.lastInsertId)]);
  await writeAuditAsync(db, { actor, action: "properties.definition.created", resourceType: "property_definition", resourceId: row.id, ip, details: { kind: row.object_kind, code, scope: global ? "global" : "customer" } });
  return publicDefinition(row);
}

async function mutableDefinition(db, tenantId, actor, id) {
  const row = await queryOneAsync(db, "SELECT * FROM property_definitions WHERE id = ?", [Number(id)]);
  if (!row || (row.tenant_id != null && Number(row.tenant_id) !== Number(tenantId))) throw new HttpError(404, "Property not found");
  if (row.tenant_id == null && !(await isPlatformAdminAsync(db, actor?.id))) throw new HttpError(403, "Only the platform team can change a global property");
  return row;
}

/** Change label, required, list column, order, active. The code, kind and type stay fixed (values already depend on them); list options may only grow. */
export async function updateDefinitionAsync(db, tenantId, actor, id, body = {}, ip = null) {
  const row = await mutableDefinition(db, tenantId, actor, id);
  const label = body.label === undefined ? row.label : String(body.label).trim();
  if (!label) throw new HttpError(400, "label is required", { field: "label" });
  let options = parseJson(row.options_json, []);
  if (body.options !== undefined && row.data_type === "list") {
    const next = normalizeOptions("list", body.options);
    const dropped = options.filter((o) => !next.includes(o));
    if (dropped.length) throw new HttpError(409, `Options cannot be removed once added (${dropped.join(", ")}); deactivate the property instead`, { field: "options" });
    options = next;
  }
  const flag = (v, current) => (v === undefined ? current : v ? 1 : 0);
  await runAsync(
    db,
    "UPDATE property_definitions SET label = ?, options_json = ?, required = ?, show_in_list = ?, sort_order = ?, active = ?, updated_at = ? WHERE id = ?",
    [label, JSON.stringify(options), flag(body.required, row.required), flag(body.show_in_list, row.show_in_list), body.sort_order === undefined ? row.sort_order : Number(body.sort_order) || 0, flag(body.active, row.active), nowIso(), row.id]
  );
  await writeAuditAsync(db, { actor, action: "properties.definition.updated", resourceType: "property_definition", resourceId: row.id, ip, details: { kind: row.object_kind, code: row.code } });
  return publicDefinition(await queryOneAsync(db, "SELECT * FROM property_definitions WHERE id = ?", [row.id]));
}

function coerce(def, raw) {
  const blank = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
  if (blank) {
    if (def.required) throw new HttpError(400, `${def.label} is required`, { field: def.code });
    return null;
  }
  switch (def.data_type) {
    case "number": {
      const n = typeof raw === "number" ? raw : Number(String(raw).trim());
      if (!Number.isFinite(n)) throw new HttpError(400, `${def.label} must be a number`, { field: def.code });
      return n;
    }
    case "boolean": {
      if (raw === true || raw === "true") return true;
      if (raw === false || raw === "false") return false;
      throw new HttpError(400, `${def.label} must be true or false`, { field: def.code });
    }
    case "date": {
      const text = String(raw).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(text))) throw new HttpError(400, `${def.label} must be a date (YYYY-MM-DD)`, { field: def.code });
      return text;
    }
    case "list": {
      const text = String(raw).trim();
      if (!def.options.includes(text)) throw new HttpError(400, `${def.label} must be one of: ${def.options.join(", ")}`, { field: def.code });
      return text;
    }
    default: {
      const text = String(raw);
      if (text.length > MAX_TEXT) throw new HttpError(400, `${def.label} is too long (at most ${MAX_TEXT} characters)`, { field: def.code });
      return text;
    }
  }
}

/** The record and its property values: { definitions, values: { code: value } }. */
export async function getValuesAsync(db, tenantId, kind, ref) {
  const record = await kindOf(kind).require(db, tenantId, ref, { action: "read" });
  const definitions = await listDefinitionsAsync(db, tenantId, kind);
  const rows = await queryAllAsync(db, "SELECT definition_id, value_json FROM property_values WHERE tenant_id = ? AND object_kind = ? AND object_id = ?", [Number(tenantId), kind, record.id]);
  const byId = new Map(rows.map((r) => [Number(r.definition_id), parseJson(r.value_json, null)]));
  const values = {};
  for (const d of definitions) values[d.code] = byId.has(d.id) ? byId.get(d.id) : null;
  return { object_kind: kind, object_id: record.id, definitions, values };
}

/** Set values by property code. Unknown codes are refused, so a typo is never silently lost; codes not sent are left alone. */
export async function setValuesAsync(db, tenantId, actor, kind, ref, input = {}, ip = null) {
  const record = await kindOf(kind).require(db, tenantId, ref, { action: "update" });
  const definitions = await listDefinitionsAsync(db, tenantId, kind);
  const byCode = new Map(definitions.map((d) => [d.code, d]));
  const unknown = Object.keys(input).filter((c) => !byCode.has(c));
  if (unknown.length) throw new HttpError(400, `Unknown propert${unknown.length > 1 ? "ies" : "y"}: ${unknown.join(", ")}`, { unknown });
  const existing = await queryAllAsync(db, "SELECT definition_id FROM property_values WHERE tenant_id = ? AND object_kind = ? AND object_id = ?", [Number(tenantId), kind, record.id]);
  const hasValue = new Set(existing.map((r) => Number(r.definition_id)));
  const prepared = [];
  for (const def of definitions) {
    const sent = Object.hasOwn(input, def.code);
    // A required property must have a value after this save, whether it was sent now or earlier.
    if (!sent && def.required && !hasValue.has(def.id)) throw new HttpError(400, `${def.label} is required`, { field: def.code });
    if (sent) prepared.push([def, coerce(def, input[def.code])]);
  }
  const ts = nowIso();
  for (const [def, value] of prepared) {
    await runAsync(
      db,
      `INSERT INTO property_values (tenant_id, object_kind, object_id, definition_id, value_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, object_kind, object_id, definition_id) DO UPDATE SET value_json = EXCLUDED.value_json, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [Number(tenantId), kind, record.id, def.id, JSON.stringify(value), actor?.id ?? null, ts]
    );
  }
  await writeAuditAsync(db, { actor, action: "properties.values.updated", resourceType: kind, resourceId: record.id, ip, details: { properties: prepared.map(([d]) => d.code) } });
  return getValuesAsync(db, tenantId, kind, record.id);
}

/**
 * Property values for many records at once (a list screen). Returns every active property (so the user can choose columns) and the
 * values of the chosen ones: `codes` if given, else the ones the administrator marked "show in list". Only the customer's own values.
 */
export async function listColumnValuesAsync(db, tenantId, kind, ids, codes = null) {
  kindOf(kind);
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isInteger))].slice(0, 500);
  const definitions = await listDefinitionsAsync(db, tenantId, kind);
  const chosen = Array.isArray(codes) ? definitions.filter((d) => codes.includes(d.code)) : definitions.filter((d) => d.show_in_list);
  const defaults = definitions.filter((d) => d.show_in_list).map((d) => d.code);
  if (!wanted.length || !chosen.length) return { definitions, defaults, values: {} };
  const marks = wanted.map(() => "?").join(",");
  const defIds = chosen.map((d) => d.id);
  const rows = await queryAllAsync(
    db,
    `SELECT object_id, definition_id, value_json FROM property_values
      WHERE tenant_id = ? AND object_kind = ? AND object_id IN (${marks}) AND definition_id IN (${defIds.map(() => "?").join(",")})`,
    [Number(tenantId), kind, ...wanted, ...defIds]
  );
  const byDef = new Map(chosen.map((d) => [d.id, d.code]));
  const values = {};
  for (const r of rows) (values[r.object_id] ||= {})[byDef.get(Number(r.definition_id))] = parseJson(r.value_json, null);
  return { definitions, defaults, values };
}
