// PDM item service.
//
// An item is the persistent identity of a managed PDM object (part, product,
// document, assembly). Revision, dataset, CAD and rule semantics live in their
// own services. All writes record history, emit domain events and bump the read
// cache. Numbering is delegated to the shared Numbering & Identifier Service
// when a scheme is available; uniqueness is always enforced by the domain.
import { queryAll, queryOne, run, nowIso } from "../../db.js";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { requireOpenProject } from "../projects/projects.js";
import { projectFilter, projectRef, withProjects } from "../projects/refs.js";
import { updateRow, updateRowAsync, assertVersion, bumpVersion } from "./sql.js";
import { publicItem } from "./repository.js";
import { itemRef } from "./refs.js";
import { bumpEpoch, invalidate } from "./cache.js";
import { recordChange, recordChangeAsync, listHistory, listHistoryAsync } from "./history.js";
import { publishPdmEvent, publishPdmEventAsync, pdmEventCode } from "./events.js";
import { getConfig, getConfigAsync } from "./configuration.js";
import { normalizeItemInput, normalizeText, assertItemStatus, paginate } from "./validation.js";
import { itemNotFound, itemConflict, invalidItem, itemObsolete, pdmConflict } from "./errors.js";
import { SOURCE_MODULE, ITEM_STATUSES } from "./constants.js";
import { bridgeCreateObject, bridgeCreateObjectAsync } from "./bridge.js";
import { guardRecord, guardCreate, listFilter, defaultOwnerOrg } from "../access-control/engine.js";

// Access control: items are protected records. The actor comes from the request context, so every request
// path is checked and system contexts (jobs, CLI, direct service calls) are not. See docs/ACCESS_MANAGEMENT.md.
const ITEM_RESOURCE = "iam.pdm.items";
const ITEM_OBJECT = "pdm_item";

/** Throws unless the current user may `action` this item (a no-op outside a request). */
export function guardItem(db, tenantId, row, action = "read", resource = ITEM_RESOURCE) {
  return guardRecord(db, { tenantId, resource, action, objectType: ITEM_OBJECT, row });
}

/** Can the current user read this item row? (Traversals use it to leave out items the user may not see.) */
export async function canReadItemRow(db, tenantId, row) {
  try {
    await guardItem(db, tenantId, row, "read");
    return true;
  } catch (error) {
    if (error?.status === 404 || error?.status === 403) return false;
    throw error;
  }
}

/** Load an item by id and require access; for records that hang off an item (revisions, datasets...). */
export async function requireItemAccessById(db, tenantId, itemId, action = "read", resource = ITEM_RESOURCE) {
  const row = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(itemId), Number(tenantId)]);
  if (!row) throw itemNotFound(itemId);
  await guardItem(db, tenantId, row, action, resource);
  return row;
}

/** `{ sql, params }` selecting the ids of items the current user may `action`, or null in a system context. */
export async function accessibleItemIds(db, tenantId, action = "read", resource = ITEM_RESOURCE) {
  const filter = await listFilter(db, { tenantId, resource, objectType: ITEM_OBJECT, action });
  if (!filter) return null;
  return { sql: `SELECT id FROM pdm_items WHERE tenant_id = ? AND ${filter.sql}`, params: [Number(tenantId), ...filter.params] };
}

const UPDATE_COLUMNS = [
  "name",
  "description",
  "item_type",
  "owner_user_id",
  "owner_object_id",
  "organization_id",
  "plant_id",
  "site_id",
  "classification_code",
  "current_revision_id",
  "status",
  "lifecycle_state",
  "metadata_json",
  "attributes_json",
  "object_id",
  "version",
  "updated_by",
];

export function getItemRow(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = queryOne(db, "SELECT * FROM pdm_items WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOne(
    db,
    "SELECT * FROM pdm_items WHERE tenant_id = ? AND (item_ref = ? OR lower(item_number) = lower(?))",
    [Number(tenantId), String(ref), String(ref)]
  );
}

export function requireItemRow(db, tenantId, ref) {
  const row = getItemRow(db, tenantId, ref);
  if (!row) throw itemNotFound(ref);
  return row;
}

export function getItem(db, tenantId, ref) {
  return publicItem(requireItemRow(db, tenantId, ref));
}

export function listItems(db, { tenantId, status, itemType, classificationCode, organizationId, plantId, siteId, ownerUserId, q, page, pageSize, sort, order } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(assertItemStatus(status));
  }
  if (itemType) {
    clauses.push("item_type = ?");
    params.push(String(itemType).toUpperCase());
  }
  if (classificationCode) {
    clauses.push("classification_code = ?");
    params.push(normalizeText(classificationCode, { max: 200 }));
  }
  if (organizationId != null) {
    clauses.push("organization_id = ?");
    params.push(Number(organizationId));
  }
  if (plantId != null) {
    clauses.push("plant_id = ?");
    params.push(Number(plantId));
  }
  if (siteId != null) {
    clauses.push("site_id = ?");
    params.push(Number(siteId));
  }
  if (ownerUserId != null) {
    clauses.push("owner_user_id = ?");
    params.push(Number(ownerUserId));
  }
  if (q) {
    clauses.push("(item_number ILIKE ? OR name ILIKE ? OR description ILIKE ?)");
    const like = `%${normalizeText(q, { max: 120 })}%`;
    params.push(like, like, like);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 50, maxPageSize: 500 });
  const allowedSort = ["id", "item_number", "name", "status", "item_type", "updated_at", "created_at"];
  const column = allowedSort.includes(String(sort)) ? String(sort) : "updated_at";
  const direction = String(order || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  const total = Number(queryOne(db, `SELECT COUNT(*) AS c FROM pdm_items ${where}`, params)?.c || 0);
  const rows = queryAll(db, `SELECT * FROM pdm_items ${where} ORDER BY ${column} ${direction} LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicItem), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export function createItem(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeItemInput(body, {});
  const enforceUnique = getConfig(db, tenant, "enforce_unique_item_number") !== false;
  if (enforceUnique) {
    const existing = queryOne(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [tenant, normalized.item_number]);
    if (existing) throw itemConflict(normalized.item_number);
  }
  const defaultStatus = String(getConfig(db, tenant, "default_item_status") || "DRAFT").toUpperCase();
  const status = normalized.status || (ITEM_STATUSES.includes(defaultStatus) ? defaultStatus : "DRAFT");
  const ts = nowIso();
  const result = run(
    db,
    `INSERT INTO pdm_items
       (item_ref, tenant_id, organization_id, plant_id, site_id, item_number, name, description, item_type,
        owner_user_id, owner_object_id, object_id, classification_code, status, lifecycle_state,
        metadata_json, attributes_json, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      itemRef(normalized.item_number),
      tenant,
      normalized.organization_id,
      normalized.plant_id,
      normalized.site_id,
      normalized.item_number,
      normalized.name,
      normalized.description,
      normalized.item_type,
      normalized.owner_user_id,
      normalized.owner_object_id,
      null,
      normalized.classification_code,
      status,
      status,
      JSON.stringify(normalized.metadata || {}),
      JSON.stringify(normalized.attributes || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = queryOne(db, "SELECT * FROM pdm_items WHERE id = ?", [Number(result.lastInsertId)]);
  const objectId = bridgeCreateObject(
    db,
    {
      type: "pdm_item",
      code: row.item_number,
      name: row.name || row.item_number,
      description: row.description,
      data: { item_type: row.item_type, ...(normalized.metadata || {}) },
      status: row.status,
      organizationId: row.organization_id,
    },
    actor,
    tenant,
    ip
  );
  if (objectId) updateRow(db, "pdm_items", row.id, { object_id: objectId }, { columns: ["object_id"] });
  const finalRow = queryOne(db, "SELECT * FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "CREATED", version: 1, status, after: publicItem(finalRow), actor, ip });
  publishPdmEvent(db, { eventType: pdmEventCode("ITEM_CREATED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { item_ref: row.item_ref, item_number: row.item_number, item_type: row.item_type } }, actor);
  return publicItem(finalRow);
}

export function updateItem(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireItemRow(db, tenant, ref);
  if (row.status === "OBSOLETE") throw itemObsolete(row.item_number);
  assertVersion(row, body.version ?? body.expected_version ?? body.expectedVersion, (details) =>
    pdmConflict(`PDM item ${row.item_number} was modified by another user`, details));
  const before = publicItem(row);
  const normalized = normalizeItemInput(body, row);
  const enforceUnique = getConfig(db, tenant, "enforce_unique_item_number") !== false;
  if (enforceUnique && normalized.item_number !== row.item_number) {
    const clash = queryOne(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ? AND id <> ?", [tenant, normalized.item_number, row.id]);
    if (clash) throw itemConflict(normalized.item_number);
  }
  updateRow(
    db,
    "pdm_items",
    row.id,
    {
      name: normalized.name,
      description: normalized.description,
      item_type: normalized.item_type,
      owner_user_id: normalized.owner_user_id,
      owner_object_id: normalized.owner_object_id,
      organization_id: normalized.organization_id,
      plant_id: normalized.plant_id,
      site_id: normalized.site_id,
      classification_code: normalized.classification_code,
      metadata_json: JSON.stringify(normalized.metadata || {}),
      attributes_json: JSON.stringify(normalized.attributes || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: UPDATE_COLUMNS }
  );
  const updated = queryOne(db, "SELECT * FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicItem(updated), actor, ip });
  publishPdmEvent(db, { eventType: pdmEventCode("ITEM_UPDATED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { item_ref: updated.item_ref } }, actor);
  return publicItem(updated);
}

export function setItemStatus(db, tenantId, ref, status, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireItemRow(db, tenant, ref);
  const next = assertItemStatus(status);
  if (!ITEM_STATUSES.includes(next)) throw invalidItem(`Unsupported item status: ${next}`);
  const before = publicItem(row);
  updateRow(db, "pdm_items", row.id, { status: next, lifecycle_state: next, version: bumpVersion(row), updated_by: actor?.id ?? null }, { columns: UPDATE_COLUMNS });
  const updated = queryOne(db, "SELECT * FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "STATUS_CHANGED", version: updated.version, status: next, before, after: publicItem(updated), actor, ip });
  publishPdmEvent(db, { eventType: pdmEventCode("ITEM_STATUS_CHANGED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { item_ref: updated.item_ref, from: row.status, to: next } }, actor);
  return publicItem(updated);
}

export function deleteItem(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireItemRow(db, tenant, ref);
  const revisions = Number(queryOne(db, "SELECT COUNT(*) AS c FROM pdm_item_revisions WHERE item_id = ?", [row.id])?.c || 0);
  if (revisions > 0) throw invalidItem(`Item ${row.item_number} still has ${revisions} revision(s); delete them first or archive the item`, { revisions });
  const before = publicItem(row);
  run(db, "DELETE FROM pdm_relationships WHERE tenant_id = ? AND (source_id = ? OR target_id = ?)", [tenant, String(row.id), String(row.id)]);
  run(db, "DELETE FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "DELETED", version: row.version, status: row.status, before, actor, ip });
  publishPdmEvent(db, { eventType: pdmEventCode("ITEM_DELETED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { item_ref: row.item_ref, item_number: row.item_number, item_type: row.item_type } }, actor);
  return { deleted: true, id: row.id, item_ref: row.item_ref };
}

export function listItemAudit(db, { tenantId, entityId = null, entityRef = null, action = null, from = null, to = null, page = null, pageSize = null } = {}) {
  return listHistory(db, { tenantId, entityId, entityRef, action, from, to, page, pageSize });
}

export function countItems(db, tenantId) {
  return Number(queryOne(db, "SELECT COUNT(*) AS c FROM pdm_items WHERE tenant_id = ?", [Number(tenantId)])?.c || 0);
}

// ── Async twins (used by migrated read routes) ───────────────────────────────

export async function getItemRowAsync(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOneAsync(
    db,
    "SELECT * FROM pdm_items WHERE tenant_id = ? AND (item_ref = ? OR lower(item_number) = lower(?))",
    [Number(tenantId), String(ref), String(ref)]
  );
}

export async function requireItemRowAsync(db, tenantId, ref, { action = "read", resource = ITEM_RESOURCE } = {}) {
  const row = await getItemRowAsync(db, tenantId, ref);
  if (!row) throw itemNotFound(ref);
  await guardItem(db, tenantId, row, action, resource);
  return row;
}

export async function getItemAsync(db, tenantId, ref) {
  const row = await requireItemRowAsync(db, tenantId, ref);
  return { ...publicItem(row), project: await projectRef(db, row.project_id) };
}

export async function listItemsAsync(db, { tenantId, status, itemType, classificationCode, organizationId, plantId, siteId, ownerUserId, q, project, page, pageSize, sort, order } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  const byProject = await projectFilter(db, tenantId, project, "project_id");
  if (byProject) {
    clauses.push(byProject.sql);
    params.push(...byProject.params);
  }
  const access = await listFilter(db, { tenantId, resource: ITEM_RESOURCE, objectType: ITEM_OBJECT });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  if (status) {
    clauses.push("status = ?");
    params.push(assertItemStatus(status));
  }
  if (itemType) {
    clauses.push("item_type = ?");
    params.push(String(itemType).toUpperCase());
  }
  if (classificationCode) {
    clauses.push("classification_code = ?");
    params.push(normalizeText(classificationCode, { max: 200 }));
  }
  if (organizationId != null) {
    clauses.push("organization_id = ?");
    params.push(Number(organizationId));
  }
  if (plantId != null) {
    clauses.push("plant_id = ?");
    params.push(Number(plantId));
  }
  if (siteId != null) {
    clauses.push("site_id = ?");
    params.push(Number(siteId));
  }
  if (ownerUserId != null) {
    clauses.push("owner_user_id = ?");
    params.push(Number(ownerUserId));
  }
  if (q) {
    clauses.push("(item_number ILIKE ? OR name ILIKE ? OR description ILIKE ?)");
    const like = `%${normalizeText(q, { max: 120 })}%`;
    params.push(like, like, like);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 50, maxPageSize: 500 });
  const allowedSort = ["id", "item_number", "name", "status", "item_type", "updated_at", "created_at"];
  const column = allowedSort.includes(String(sort)) ? String(sort) : "updated_at";
  const direction = String(order || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM pdm_items ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM pdm_items ${where} ORDER BY ${column} ${direction} LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const named = await withProjects(db, rows);
  return { items: named.map((r) => ({ ...publicItem(r), project: r.project })), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export async function listItemAuditAsync(db, { tenantId, entityId = null, entityRef = null, action = null, from = null, to = null, page = null, pageSize = null } = {}) {
  return listHistoryAsync(db, { tenantId, entityId, entityRef, action, from, to, page, pageSize });
}

export async function countItemsAsync(db, tenantId) {
  return Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM pdm_items WHERE tenant_id = ?", [Number(tenantId)]))?.c || 0);
}

// ── Async write twins (used by migrated write routes) ────────────────────────
// Each mirrors the synchronous writer statement-for-statement: identical
// validation, optimistic-locking, history, event and cache semantics.

export async function createItemAsync(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeItemInput(body, {});
  // Every item has an owning organization: the one asked for, else the creator's own. The creator must be
  // allowed to create in it.
  normalized.organization_id = defaultOwnerOrg(normalized.organization_id);
  await guardCreate(db, { tenantId: tenant, resource: ITEM_RESOURCE, ownerOrg: normalized.organization_id });
  // a product designed for a contract belongs to its project; an item without one is a shared catalogue part (never required)
  const projectGiven = body.project_id ?? body.project;
  const projectId = projectGiven != null && String(projectGiven).trim() !== "" ? Number((await requireOpenProject(db, tenant, projectGiven)).id) : null;
  const enforceUnique = (await getConfigAsync(db, tenant, "enforce_unique_item_number")) !== false;
  if (enforceUnique) {
    const existing = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [tenant, normalized.item_number]);
    if (existing) throw itemConflict(normalized.item_number);
  }
  const defaultStatus = String((await getConfigAsync(db, tenant, "default_item_status")) || "DRAFT").toUpperCase();
  const status = normalized.status || (ITEM_STATUSES.includes(defaultStatus) ? defaultStatus : "DRAFT");
  const ts = nowIso();
  const result = await runAsync(
    db,
    `INSERT INTO pdm_items
       (item_ref, tenant_id, organization_id, plant_id, site_id, item_number, name, description, item_type,
        owner_user_id, owner_object_id, object_id, classification_code, status, lifecycle_state,
        metadata_json, attributes_json, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      itemRef(normalized.item_number),
      tenant,
      normalized.organization_id,
      normalized.plant_id,
      normalized.site_id,
      normalized.item_number,
      normalized.name,
      normalized.description,
      normalized.item_type,
      normalized.owner_user_id,
      normalized.owner_object_id,
      null,
      normalized.classification_code,
      status,
      status,
      JSON.stringify(normalized.metadata || {}),
      JSON.stringify(normalized.attributes || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ?", [Number(result.lastInsertId)]);
  const objectId = await bridgeCreateObjectAsync(
    db,
    {
      type: "pdm_item",
      code: row.item_number,
      name: row.name || row.item_number,
      description: row.description,
      data: { item_type: row.item_type, ...(normalized.metadata || {}) },
      status: row.status,
      organizationId: row.organization_id,
    },
    actor,
    tenant,
    ip
  );
  if (objectId) await updateRowAsync(db, "pdm_items", row.id, { object_id: objectId }, { columns: ["object_id"] });
  if (projectId != null) await runAsync(db, "UPDATE pdm_items SET project_id = ? WHERE id = ?", [projectId, row.id]);
  const finalRow = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "CREATED", version: 1, status, after: publicItem(finalRow), actor, ip });
  await publishPdmEventAsync(db, { eventType: pdmEventCode("ITEM_CREATED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { item_ref: row.item_ref, item_number: row.item_number, item_type: row.item_type } }, actor);
  return { ...publicItem(finalRow), project: await projectRef(db, finalRow.project_id) };
}

export async function updateItemAsync(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireItemRowAsync(db, tenant, ref, { action: "update" });
  if (row.status === "OBSOLETE") throw itemObsolete(row.item_number);
  assertVersion(row, body.version ?? body.expected_version ?? body.expectedVersion, (details) =>
    pdmConflict(`PDM item ${row.item_number} was modified by another user`, details));
  const before = publicItem(row);
  const normalized = normalizeItemInput(body, row);
  // Moving an item to another organization is a creation there: the user must be allowed to own records in it.
  if (Number(normalized.organization_id) !== Number(row.organization_id)) {
    await guardCreate(db, { tenantId: tenant, resource: ITEM_RESOURCE, ownerOrg: normalized.organization_id });
  }
  const enforceUnique = (await getConfigAsync(db, tenant, "enforce_unique_item_number")) !== false;
  if (enforceUnique && normalized.item_number !== row.item_number) {
    const clash = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ? AND id <> ?", [tenant, normalized.item_number, row.id]);
    if (clash) throw itemConflict(normalized.item_number);
  }
  await updateRowAsync(
    db,
    "pdm_items",
    row.id,
    {
      name: normalized.name,
      description: normalized.description,
      item_type: normalized.item_type,
      owner_user_id: normalized.owner_user_id,
      owner_object_id: normalized.owner_object_id,
      organization_id: normalized.organization_id,
      plant_id: normalized.plant_id,
      site_id: normalized.site_id,
      classification_code: normalized.classification_code,
      metadata_json: JSON.stringify(normalized.metadata || {}),
      attributes_json: JSON.stringify(normalized.attributes || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: UPDATE_COLUMNS }
  );
  const updated = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicItem(updated), actor, ip });
  await publishPdmEventAsync(db, { eventType: pdmEventCode("ITEM_UPDATED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { item_ref: updated.item_ref } }, actor);
  return publicItem(updated);
}

export async function setItemStatusAsync(db, tenantId, ref, status, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireItemRowAsync(db, tenant, ref, { action: "update" });
  const next = assertItemStatus(status);
  if (!ITEM_STATUSES.includes(next)) throw invalidItem(`Unsupported item status: ${next}`);
  const before = publicItem(row);
  await updateRowAsync(db, "pdm_items", row.id, { status: next, lifecycle_state: next, version: bumpVersion(row), updated_by: actor?.id ?? null }, { columns: UPDATE_COLUMNS });
  const updated = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "STATUS_CHANGED", version: updated.version, status: next, before, after: publicItem(updated), actor, ip });
  await publishPdmEventAsync(db, { eventType: pdmEventCode("ITEM_STATUS_CHANGED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { item_ref: updated.item_ref, from: row.status, to: next } }, actor);
  return publicItem(updated);
}

export async function deleteItemAsync(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireItemRowAsync(db, tenant, ref, { action: "delete" });
  const revisions = Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM pdm_item_revisions WHERE item_id = ?", [row.id]))?.c || 0);
  if (revisions > 0) throw invalidItem(`Item ${row.item_number} still has ${revisions} revision(s); delete them first or archive the item`, { revisions });
  const before = publicItem(row);
  await runAsync(db, "DELETE FROM pdm_relationships WHERE tenant_id = ? AND (source_id = ? OR target_id = ?)", [tenant, String(row.id), String(row.id)]);
  await runAsync(db, "DELETE FROM pdm_items WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "ITEM", entityId: row.id, entityRef: row.item_ref, action: "DELETED", version: row.version, status: row.status, before, actor, ip });
  await publishPdmEventAsync(db, { eventType: pdmEventCode("ITEM_DELETED"), objectType: "pdm_item", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { item_ref: row.item_ref, item_number: row.item_number, item_type: row.item_type } }, actor);
  return { deleted: true, id: row.id, item_ref: row.item_ref };
}
