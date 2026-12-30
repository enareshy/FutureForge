// Semantic layer (§22).
//
// Reports, dashboards, KPIs and BI datasets talk to *business entities* and
// *business attributes*, never to database tables. This module declares the
// reusable semantic model and resolves each entity into flat, authorized
// records that the query engine can filter, group and aggregate without any
// knowledge of the underlying storage.
//
// The layer never becomes a source of truth: it reads the owning platform
// tables (object model, PDM, BOM, workflow) through fixed, parameterized
// queries and always applies centralized authorization before returning rows.
import { queryAll } from "../../db.js";
import { queryAllAsync } from "../../db-async.js";
import { SEMANTIC_ENTITIES } from "./constants.js";
import { unknownEntity, unknownAttribute } from "./errors.js";
import { createRecordAuthorizer, createRecordAuthorizerAsync } from "./security.js";
import { parseJson } from "./repository.js";
import { listFilter } from "../access-control/engine.js";
import { checkPermissionAsync } from "../authorization.js";
import { projectCost } from "../projects/cost.js";

const ENTITY_BY_CODE = new Map(SEMANTIC_ENTITIES.map((entry) => [entry.code, entry]));

// Purchasing sources: dates are stored as 'YYYY-MM-DD' text, so "today" is compared as text in UTC, as the purchase-order lists do.
const TODAY_SQL = "to_char(now() at time zone 'utc', 'YYYY-MM-DD')";
const LATE_SCHEDULE = `o.sent_at IS NOT NULL AND o.closed_at IS NULL AND s.received_quantity < s.quantity AND COALESCE(s.confirmed_date, s.due_date) < ${TODAY_SQL}`;
const PURCHASE_ORDER_SQL = `SELECT o.id, o.organization_id, o.number, o.status, o.currency, o.source_kind, o.created_at, o.sent_at, o.total_minor / 100.0 AS total,
    v.code AS vendor_code, v.name AS vendor_name,
    CASE WHEN o.sent_at IS NOT NULL AND o.closed_at IS NULL THEN 'yes' ELSE 'no' END AS is_open,
    (SELECT COUNT(*) FROM proc_order_lines l JOIN proc_order_schedules s ON s.order_line_id = l.id WHERE l.order_id = o.id AND ${LATE_SCHEDULE}) AS late_lines
  FROM proc_orders o JOIN mes_vendors v ON v.id = o.vendor_id WHERE o.tenant_id = ? /*ACCESS*/ ORDER BY o.id LIMIT ?`;
const PURCHASE_LINE_SQL = `SELECT s.id, o.organization_id, o.number AS order_number, l.line_no, o.status, v.code AS vendor_code, v.name AS vendor_name, i.item_number,
    COALESCE(s.confirmed_date, s.due_date) AS due, s.quantity, s.received_quantity, GREATEST(s.quantity - s.received_quantity, 0) AS outstanding,
    CASE WHEN o.sent_at IS NOT NULL AND o.closed_at IS NULL THEN 'yes' ELSE 'no' END AS is_open,
    CASE WHEN ${LATE_SCHEDULE} THEN 'yes' ELSE 'no' END AS is_late,
    CASE WHEN ${LATE_SCHEDULE} THEN (${TODAY_SQL})::date - (COALESCE(s.confirmed_date, s.due_date))::date ELSE 0 END AS days_late
  FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id JOIN proc_orders o ON o.id = l.order_id
  JOIN mes_vendors v ON v.id = o.vendor_id LEFT JOIN pdm_items i ON i.id = l.item_id WHERE o.tenant_id = ? /*ACCESS*/ ORDER BY s.id LIMIT ?`;
const withLate = (rows) => rows.map((row) => ({ ...row, is_late: Number(row.late_lines) > 0 ? "yes" : "no" }));
// Purchasing rows are read as the purchase-order list reads them: the person needs the orders right, and the department rules and record shares of
// that list apply (access-control listFilter, in the SQL). The generic record check below is not used for them.
const withAccess = (sql, access) => sql.replace("/*ACCESS*/", access ? `AND (${access.sql})` : "");
async function purchasingAccess(db, entity, tenant, actor, organizationId) {
  if (!actor?.id) return { sql: "1 = 0", params: [] };
  const allowed = await checkPermissionAsync(db, { id: actor.id }, entity.auth_resource, "read", { organizationId: organizationId || 0 });
  if (!allowed?.allowed) return { sql: "1 = 0", params: [] };
  return (await listFilter(db, { tenantId: tenant, resource: entity.auth_resource, objectType: entity.auth_type, orgColumn: entity.auth_columns?.org ?? "o.organization_id", idColumn: entity.auth_columns?.id ?? "o.id" })) ?? null;
}


export function listEntities() {
  return SEMANTIC_ENTITIES.map((entity) => ({
    code: entity.code,
    name: entity.name,
    domain: entity.domain,
    source: entity.source,
    object_type: entity.object_type,
    description: entity.description,
    attributes: entity.attributes.map((attribute) => ({ ...attribute })),
  }));
}

export function getEntity(code) {
  const entity = ENTITY_BY_CODE.get(String(code || ""));
  if (!entity) throw unknownEntity(code);
  return entity;
}

export function entityAttributeMap(code) {
  const entity = getEntity(code);
  return new Map(entity.attributes.map((attribute) => [attribute.code, attribute]));
}

export function requireAttribute(entityCode, attributeCode) {
  const map = entityAttributeMap(entityCode);
  const attribute = map.get(String(attributeCode || ""));
  if (!attribute) throw unknownAttribute(entityCode, attributeCode);
  return attribute;
}

function nestedValue(source, path) {
  return String(path || "")
    .split(".")
    .filter(Boolean)
    .reduce((current, key) => (current === null || current === undefined ? undefined : current[key]), source);
}

function readAttribute(row, attribute) {
  if (!attribute) return undefined;
  if (attribute.derived) return row._derived?.[attribute.derived];
  if (attribute.json_path) return nestedValue(row.data_values || {}, attribute.json_path);
  if (attribute.column) return row[attribute.column];
  return undefined;
}

function baseRecord(entity, row) {
  return {
    object_type: entity.source === "object" ? row.type_code || entity.object_type || "object" : entity.auth_type || entity.source,
    object_id: String(row.id),
    organization_id: row.organization_id ?? null,
    classification: row.classification_code || "",
    _row: row,
    _derived: {},
  };
}

// Resolves an entity to a list of authorized flat records. `limit` bounds the
// number of operational rows read before authorization; the query engine
// applies the tenant's configured row limit on top.
export function resolveEntityRows(db, entityCode, { tenantId, actor, organizationId = null, ip = null, context = null, limit = 50000, system = false } = {}) {
  const entity = getEntity(entityCode);
  const tenant = Number(tenantId);
  const cappedLimit = Math.min(100000, Math.max(1, Number(limit) || 50000));
  const rawRows = readSource(db, entity, tenant, cappedLimit);

  const records = rawRows.map((row) => baseRecord(entity, row));
  attachDerived(db, entity, tenant, rawRows, records);

  const attributes = entityAttributeMap(entity.code);
  const projected = records.map((record) => {
    const values = {};
    for (const attribute of attributes.values()) values[attribute.code] = normalizeValue(attribute.derived ? record._derived?.[attribute.derived] : readAttribute(record._row, attribute), attribute);
    return {
      object_type: record.object_type,
      object_id: record.object_id,
      organization_id: record.organization_id,
      classification: record.classification,
      attributes: values,
    };
  });

  // The read-model builder runs as the platform, not as a subject: it copies
  // every row; per-subject authorization is applied when the model is queried.
  if (system) return { records: projected, denied: 0, total_before_security: projected.length };

  const authorizer = createRecordAuthorizer(db, actor, { tenantId: tenant, action: "read", organizationId, ip, context });
  return { records: authorizer.filter(projected), denied: authorizer.deniedCount(projected), total_before_security: projected.length };
}

export async function resolveEntityRowsAsync(db, entityCode, { tenantId, actor, organizationId = null, ip = null, context = null, limit = 50000, system = false } = {}) {
  const entity = getEntity(entityCode);
  const tenant = Number(tenantId);
  const cappedLimit = Math.min(100000, Math.max(1, Number(limit) || 50000));
  const access = entity.auth_resource && !system ? await purchasingAccess(db, entity, tenant, actor, organizationId) : null;
  const rawRows = await readSourceAsync(db, entity, tenant, cappedLimit, access);

  const records = rawRows.map((row) => baseRecord(entity, row));
  await attachDerivedAsync(db, entity, tenant, rawRows, records);

  const attributes = entityAttributeMap(entity.code);
  const projected = records.map((record) => {
    const values = {};
    for (const attribute of attributes.values()) values[attribute.code] = normalizeValue(attribute.derived ? record._derived?.[attribute.derived] : readAttribute(record._row, attribute), attribute);
    return {
      object_type: record.object_type,
      object_id: record.object_id,
      organization_id: record.organization_id,
      classification: record.classification,
      attributes: values,
    };
  });

  // The read-model builder runs as the platform, not as a subject: it copies
  // every row; per-subject authorization is applied when the model is queried.
  if (system) return { records: projected, denied: 0, total_before_security: projected.length };
  if (entity.auth_resource) return { records: projected, denied: 0, total_before_security: projected.length }; // filtered in the SQL above

  const authorizer = await createRecordAuthorizerAsync(db, actor, { tenantId: tenant, action: "read", organizationId, ip, context });
  return { records: await authorizer.filter(projected), denied: await authorizer.deniedCount(projected), total_before_security: projected.length };
}

function readSource(db, entity, tenant, limit) {
  if (entity.source === "object") {
    if (entity.object_type) {
      return queryAll(
        db,
        `SELECT o.*, t.code AS type_code FROM objects o
           JOIN metadata_types t ON t.id = o.object_type_id
          WHERE o.tenant_id = ? AND o.deleted_at IS NULL AND t.code = ?
          ORDER BY o.id LIMIT ?`,
        [tenant, entity.object_type, limit]
      );
    }
    return queryAll(
      db,
      `SELECT o.*, t.code AS type_code FROM objects o
         JOIN metadata_types t ON t.id = o.object_type_id
        WHERE o.tenant_id = ? AND o.deleted_at IS NULL
        ORDER BY o.id LIMIT ?`,
      [tenant, limit]
    );
  }
  if (entity.source === "pdm_item") {
    return queryAll(db, "SELECT * FROM pdm_items WHERE tenant_id = ? ORDER BY id LIMIT ?", [tenant, limit]);
  }
  if (entity.source === "bom_line") {
    return queryAll(db, "SELECT * FROM bom_lines WHERE tenant_id = ? ORDER BY id LIMIT ?", [tenant, limit]);
  }
  if (entity.source === "workflow_instance") {
    return queryAll(db, "SELECT * FROM workflow_instances WHERE tenant_id = ? ORDER BY id LIMIT ?", [tenant, limit]);
  }
  // purchasing (proc_order, proc_order_line) is read only on the asynchronous path, with the purchase-order list's access: none here
  return [];
}

// Projects: one row per project with its cost and margin, or one row per cost line (worked out as the project page does).
async function projectRowsAsync(db, source, tenant, limit, access) {
  const projects = await queryAllAsync(db, withAccess("SELECT p.*, u.display_name AS manager_name FROM projects p LEFT JOIN users u ON u.id = p.manager_user_id WHERE p.tenant_id = ? /*ACCESS*/ ORDER BY p.id LIMIT ?", access), [tenant, ...(access?.params ?? []), limit]);
  const out = [];
  for (const p of projects) {
    const cost = await projectCost(db, tenant, p.id);
    const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
    if (source === "project") {
      out.push({ ...p, start_date: day(p.start_date), due_date: day(p.due_date), contract_won: cost.contract.won, cost_actual: cost.total.actual, cost_planned: cost.total.planned, margin_actual: cost.margin.actual, margin_planned: cost.margin.planned });
      continue;
    }
    let n = 0;
    for (const kind of ["material", "labour", "other"]) {
      for (const l of cost[kind].lines) {
        n += 1;
        out.push({ id: `${p.id}-${n}`, organization_id: p.organization_id, project_number: p.number, customer: p.customer, kind, basis: l.basis, source_ref: l.source_ref, label: l.label, quantity: l.quantity, amount: l.amount, planned_or_actual: l.planned ? "planned" : "actual" });
      }
    }
  }
  return out;
}

async function readSourceAsync(db, entity, tenant, limit, access = null) {
  if (entity.source === "object") {
    if (entity.object_type) {
      return await queryAllAsync(
        db,
        `SELECT o.*, t.code AS type_code FROM objects o
           JOIN metadata_types t ON t.id = o.object_type_id
          WHERE o.tenant_id = ? AND o.deleted_at IS NULL AND t.code = ?
          ORDER BY o.id LIMIT ?`,
        [tenant, entity.object_type, limit]
      );
    }
    return await queryAllAsync(
      db,
      `SELECT o.*, t.code AS type_code FROM objects o
         JOIN metadata_types t ON t.id = o.object_type_id
        WHERE o.tenant_id = ? AND o.deleted_at IS NULL
        ORDER BY o.id LIMIT ?`,
      [tenant, limit]
    );
  }
  if (entity.source === "pdm_item") {
    return await queryAllAsync(db, "SELECT * FROM pdm_items WHERE tenant_id = ? ORDER BY id LIMIT ?", [tenant, limit]);
  }
  if (entity.source === "bom_line") {
    return await queryAllAsync(db, "SELECT * FROM bom_lines WHERE tenant_id = ? ORDER BY id LIMIT ?", [tenant, limit]);
  }
  if (entity.source === "workflow_instance") {
    return await queryAllAsync(db, "SELECT * FROM workflow_instances WHERE tenant_id = ? ORDER BY id LIMIT ?", [tenant, limit]);
  }
  if (entity.source === "proc_order") return withLate(await queryAllAsync(db, withAccess(PURCHASE_ORDER_SQL, access), [tenant, ...(access?.params ?? []), limit]));
  if (entity.source === "proc_order_line") return await queryAllAsync(db, withAccess(PURCHASE_LINE_SQL, access), [tenant, ...(access?.params ?? []), limit]);
  if (entity.source === "project" || entity.source === "project_cost_line") return await projectRowsAsync(db, entity.source, tenant, limit, access);
  return [];
}

function attachDerived(db, entity, tenant, rawRows, records) {
  const dataValues = rawRows.map((row) => parseJson(row.data_json, {}));
  rawRows.forEach((row, index) => {
    if (row.data_json !== undefined) row.data_values = dataValues[index];
  });

  const derivedCodes = new Set(entity.attributes.filter((attribute) => attribute.derived).map((attribute) => attribute.derived));
  if (!derivedCodes.size) return;
  if (derivedCodes.has("object_type")) {
    for (const record of records) record._derived.object_type = record._row.type_code || entity.object_type || entity.source;
  }
  if (derivedCodes.has("bom_component_count")) {
    const counts = new Map(
      queryAll(db, "SELECT parent_object_id AS pid, COUNT(*) AS c FROM bom_lines WHERE tenant_id = ? GROUP BY parent_object_id", [tenant]).map((row) => [
        String(row.pid),
        Number(row.c),
      ])
    );
    for (const record of records) record._derived.bom_component_count = counts.get(record.object_id) ?? 0;
  }
  if (derivedCodes.has("open_change_count")) {
    const counts = new Map(
      queryAll(
        db,
        "SELECT object_id AS oid, COUNT(*) AS c FROM workflow_instances WHERE tenant_id = ? AND status IN ('running','paused','pending') GROUP BY object_id",
        [tenant]
      ).map((row) => [String(row.oid), Number(row.c)])
    );
    for (const record of records) record._derived.open_change_count = counts.get(record.object_id) ?? 0;
  }
}

async function attachDerivedAsync(db, entity, tenant, rawRows, records) {
  const dataValues = rawRows.map((row) => parseJson(row.data_json, {}));
  rawRows.forEach((row, index) => {
    if (row.data_json !== undefined) row.data_values = dataValues[index];
  });

  const derivedCodes = new Set(entity.attributes.filter((attribute) => attribute.derived).map((attribute) => attribute.derived));
  if (!derivedCodes.size) return;
  if (derivedCodes.has("object_type")) {
    for (const record of records) record._derived.object_type = record._row.type_code || entity.object_type || entity.source;
  }
  if (derivedCodes.has("bom_component_count")) {
    const counts = new Map(
      (await queryAllAsync(db, "SELECT parent_object_id AS pid, COUNT(*) AS c FROM bom_lines WHERE tenant_id = ? GROUP BY parent_object_id", [tenant])).map((row) => [
        String(row.pid),
        Number(row.c),
      ])
    );
    for (const record of records) record._derived.bom_component_count = counts.get(record.object_id) ?? 0;
  }
  if (derivedCodes.has("open_change_count")) {
    const counts = new Map(
      (await queryAllAsync(
        db,
        "SELECT object_id AS oid, COUNT(*) AS c FROM workflow_instances WHERE tenant_id = ? AND status IN ('running','paused','pending') GROUP BY object_id",
        [tenant]
      )).map((row) => [String(row.oid), Number(row.c)])
    );
    for (const record of records) record._derived.open_change_count = counts.get(record.object_id) ?? 0;
  }
}

function normalizeValue(value, attribute) {
  if (value === null || value === undefined) return null;
  if (attribute.type === "NUMBER") {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  if (attribute.type === "BOOL") return Boolean(value);
  return value;
}
