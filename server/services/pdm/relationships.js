// PDM typed relationship service.
//
// PDM relationships are typed, directional edges between PDM objects
// (ITEM_HAS_REVISION, REVISION_HAS_DATASET, PRODUCT_HAS_PART, ...). They are
// indexed in the PDM relationship table for batched traversal and, where the
// endpoints expose a generic object id, mirrored into the shared Object &
// Relationship Framework. No service defines its own foreign-key traversal.
import { queryAll, queryOne, run, nowIso } from "../../db.js";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { updateRow, updateRowAsync, bumpVersion } from "./sql.js";
import { publicRelationship } from "./repository.js";
import { relationshipRef } from "./refs.js";
import { bumpEpoch, invalidate } from "./cache.js";
import { recordChange, recordChangeAsync } from "./history.js";
import { recordReference, recordReferenceAsync, removeReference, removeReferenceAsync } from "./references.js";
import { normalizeRelationshipInput, paginate } from "./validation.js";
import { relationshipNotFound, relationshipConflict, invalidRelationship } from "./errors.js";
import { SOURCE_MODULE, RELATIONSHIP_TYPES } from "./constants.js";
import { bridgeCreateRelationship, bridgeCreateRelationshipAsync } from "./bridge.js";
import { requireItemAccessById, accessibleItemIds } from "./items.js";

// Linking items together changes the source item (its structure) and exposes the target: the user must be able to
// modify the one and see the other. Only item-to-item ends are access-controlled here; other object types are
// governed by their own modules. A no-op outside a request.
const REL_RESOURCE = "iam.pdm.items";
async function guardRelationshipEnds(db, tenant, sourceType, sourceId, targetType, targetId, sourceAction = "update") {
  if (String(sourceType).toUpperCase() === "ITEM" && Number.isInteger(Number(sourceId))) await requireItemAccessById(db, tenant, sourceId, sourceAction, REL_RESOURCE);
  if (String(targetType).toUpperCase() === "ITEM" && Number.isInteger(Number(targetId))) await requireItemAccessById(db, tenant, targetId, "read", REL_RESOURCE);
}

export function relationshipDefinition(code) {
  return RELATIONSHIP_TYPES.find((entry) => entry.code === String(code || "").toUpperCase()) || null;
}

export function getRelationshipRow(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = queryOne(db, "SELECT * FROM pdm_relationships WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOne(db, "SELECT * FROM pdm_relationships WHERE tenant_id = ? AND relationship_ref = ?", [Number(tenantId), String(ref)]);
}

export function requireRelationshipRow(db, tenantId, ref) {
  const row = getRelationshipRow(db, tenantId, ref);
  if (!row) throw relationshipNotFound(ref);
  return row;
}

export function getRelationship(db, tenantId, ref) {
  return publicRelationship(requireRelationshipRow(db, tenantId, ref));
}

export function listRelationships(db, { tenantId, relationshipType, sourceType, sourceId, targetType, targetId, status, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (relationshipType) {
    clauses.push("relationship_type = ?");
    params.push(String(relationshipType).toUpperCase());
  }
  if (sourceType) {
    clauses.push("source_type = ?");
    params.push(String(sourceType).toUpperCase());
  }
  if (sourceId != null) {
    clauses.push("source_id = ?");
    params.push(String(sourceId));
  }
  if (targetType) {
    clauses.push("target_type = ?");
    params.push(String(targetType).toUpperCase());
  }
  if (targetId != null) {
    clauses.push("target_id = ?");
    params.push(String(targetId));
  }
  if (status) {
    clauses.push("status = ?");
    params.push(String(status).toUpperCase());
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 100, maxPageSize: 1000 });
  const total = Number(queryOne(db, `SELECT COUNT(*) AS c FROM pdm_relationships ${where}`, params)?.c || 0);
  const rows = queryAll(db, `SELECT * FROM pdm_relationships ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicRelationship), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export function createRelationship(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeRelationshipInput(body);
  if (!relationshipDefinition(normalized.relationship_type)) throw invalidRelationship(`Unknown relationship type: ${normalized.relationship_type}`);
  const duplicate = queryOne(
    db,
    "SELECT id FROM pdm_relationships WHERE tenant_id = ? AND relationship_type = ? AND source_type = ? AND source_id = ? AND target_type = ? AND target_id = ?",
    [tenant, normalized.relationship_type, normalized.source_type, normalized.source_id, normalized.target_type, normalized.target_id]
  );
  if (duplicate) throw relationshipConflict({ relationship_type: normalized.relationship_type, source_id: normalized.source_id, target_id: normalized.target_id });
  const ts = nowIso();
  const result = run(
    db,
    `INSERT INTO pdm_relationships
       (relationship_ref, tenant_id, organization_id, relationship_type, source_type, source_id, target_type, target_id, direction,
        cardinality, status, valid_from, valid_to, object_relationship_id, attributes_json, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    [
      relationshipRef(),
      tenant,
      normalized.organization_id,
      normalized.relationship_type,
      normalized.source_type,
      normalized.source_id,
      normalized.target_type,
      normalized.target_id,
      normalized.direction,
      normalized.cardinality,
      normalized.status,
      normalized.valid_from,
      normalized.valid_to,
      JSON.stringify(normalized.attributes || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = queryOne(db, "SELECT * FROM pdm_relationships WHERE id = ?", [Number(result.lastInsertId)]);
  const genericId = bridgeCreateRelationship(
    db,
    { type: row.relationship_type, sourceId: row.source_id, targetId: row.target_id, attributes: normalized.attributes },
    actor,
    tenant,
    ip
  );
  if (genericId) updateRow(db, "pdm_relationships", row.id, { object_relationship_id: genericId }, { columns: ["object_relationship_id"] });
  recordReference(db, tenant, {
    source_type: "RELATIONSHIP",
    source_id: String(row.id),
    source_ref: row.relationship_ref,
    target_type: "OBJECT",
    target_id: row.target_id,
    target_ref: "",
    category: "RELATIONSHIP",
    relationship_type: row.relationship_type,
    organization_id: row.organization_id,
  });
  const finalRow = queryOne(db, "SELECT * FROM pdm_relationships WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "RELATIONSHIP", entityId: row.id, entityRef: row.relationship_ref, action: "CREATED", version: 1, status: row.status, after: publicRelationship(finalRow), actor, ip, details: { relationship_type: row.relationship_type } });
  return publicRelationship(finalRow);
}

export function updateRelationship(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireRelationshipRow(db, tenant, ref);
  const before = publicRelationship(row);
  const normalized = normalizeRelationshipInput({ ...rowToInput(row), ...body });
  updateRow(
    db,
    "pdm_relationships",
    row.id,
    {
      direction: normalized.direction,
      cardinality: normalized.cardinality,
      status: normalized.status,
      valid_from: normalized.valid_from,
      valid_to: normalized.valid_to,
      attributes_json: JSON.stringify(normalized.attributes || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: ["direction", "cardinality", "status", "valid_from", "valid_to", "attributes_json", "version", "updated_by"] }
  );
  const updated = queryOne(db, "SELECT * FROM pdm_relationships WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "RELATIONSHIP", entityId: row.id, entityRef: row.relationship_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicRelationship(updated), actor, ip });
  return publicRelationship(updated);
}

export function deleteRelationship(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireRelationshipRow(db, tenant, ref);
  const before = publicRelationship(row);
  removeReference(db, tenant, { source_type: "RELATIONSHIP", source_id: String(row.id), target_type: "OBJECT", target_id: row.target_id, category: "RELATIONSHIP" });
  run(db, "DELETE FROM pdm_relationships WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  recordChange(db, { tenantId: tenant, entityType: "RELATIONSHIP", entityId: row.id, entityRef: row.relationship_ref, action: "DELETED", version: row.version, status: row.status, before, actor, ip });
  return { deleted: true, id: row.id, relationship_ref: row.relationship_ref };
}

export function relationshipsFrom(db, tenantId, sourceType, sourceId, options = {}) {
  return listRelationships(db, { tenantId, sourceType, sourceId, ...options });
}

export function relationshipsTo(db, tenantId, targetType, targetId, options = {}) {
  return listRelationships(db, { tenantId, targetType, targetId, ...options });
}

// Batch adjacency for graph consumers (Digital Thread). `nodes` is a list of
// { type, id } references; every active relationship touching one of them is
// loaded in a single query per direction so traversal does not issue one query
// per node.
export function adjacency(db, nodes = [], options = {}) {
  const { tenantId, direction = "both", status = "ACTIVE", relationshipTypes = null, limit = 2000 } = options || {};
  const pairs = nodes
    .map((node) => ({ type: String(node?.type ?? node?.sourceType ?? "").toUpperCase(), id: String(node?.id ?? "") }))
    .filter((node) => node.type && node.id !== "");
  if (!pairs.length) return [];
  const dir = ["out", "in", "both"].includes(direction) ? direction : "both";
  const where = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  const outClause = pairs.map(() => "(source_type = ? AND source_id = ?)").join(" OR ");
  const inClause = pairs.map(() => "(target_type = ? AND target_id = ?)").join(" OR ");
  const flat = () => pairs.flatMap((node) => [node.type, node.id]);
  if (dir === "out") {
    where.push(`(${outClause})`);
    params.push(...flat());
  } else if (dir === "in") {
    where.push(`(${inClause})`);
    params.push(...flat());
  } else {
    where.push(`((${outClause}) OR (${inClause}))`);
    params.push(...flat(), ...flat());
  }
  if (status) {
    where.push("status = ?");
    params.push(String(status).toUpperCase());
  }
  if (Array.isArray(relationshipTypes) && relationshipTypes.length) {
    where.push(`relationship_type IN (${relationshipTypes.map(() => "?").join(",")})`);
    params.push(...relationshipTypes.map((code) => String(code).toUpperCase()));
  }
  const cap = Math.min(20000, Math.max(1, Number(limit) || 2000));
  return queryAll(db, `SELECT * FROM pdm_relationships WHERE ${where.join(" AND ")} ORDER BY id ASC LIMIT ?`, [...params, cap]).map(publicRelationship);
}

function rowToInput(row) {
  return {
    relationship_type: row.relationship_type,
    source_type: row.source_type,
    source_id: row.source_id,
    target_type: row.target_type,
    target_id: row.target_id,
    direction: row.direction,
    cardinality: row.cardinality,
    status: row.status,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    attributes: row.attributes_json ? JSON.parse(row.attributes_json) : {},
    organization_id: row.organization_id,
  };
}

// ── Async twins (used by migrated read routes) ───────────────────────────────

export async function getRelationshipRowAsync(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = await queryOneAsync(db, "SELECT * FROM pdm_relationships WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOneAsync(db, "SELECT * FROM pdm_relationships WHERE tenant_id = ? AND relationship_ref = ?", [Number(tenantId), String(ref)]);
}

export async function requireRelationshipRowAsync(db, tenantId, ref) {
  const row = await getRelationshipRowAsync(db, tenantId, ref);
  if (!row) throw relationshipNotFound(ref);
  return row;
}

export async function getRelationshipAsync(db, tenantId, ref) {
  return publicRelationship(await requireRelationshipRowAsync(db, tenantId, ref));
}

export async function listRelationshipsAsync(db, { tenantId, relationshipType, sourceType, sourceId, targetType, targetId, status, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  // Leave out links that touch an item the user may not read.
  const visible = await accessibleItemIds(db, tenantId, "read", REL_RESOURCE);
  if (visible) {
    clauses.push(`(source_type <> 'ITEM' OR source_id IN (SELECT CAST(id AS TEXT) FROM (${visible.sql}) v1))`);
    params.push(...visible.params);
    clauses.push(`(target_type <> 'ITEM' OR target_id IN (SELECT CAST(id AS TEXT) FROM (${visible.sql}) v2))`);
    params.push(...visible.params);
  }
  if (relationshipType) {
    clauses.push("relationship_type = ?");
    params.push(String(relationshipType).toUpperCase());
  }
  if (sourceType) {
    clauses.push("source_type = ?");
    params.push(String(sourceType).toUpperCase());
  }
  if (sourceId != null) {
    clauses.push("source_id = ?");
    params.push(String(sourceId));
  }
  if (targetType) {
    clauses.push("target_type = ?");
    params.push(String(targetType).toUpperCase());
  }
  if (targetId != null) {
    clauses.push("target_id = ?");
    params.push(String(targetId));
  }
  if (status) {
    clauses.push("status = ?");
    params.push(String(status).toUpperCase());
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 100, maxPageSize: 1000 });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM pdm_relationships ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM pdm_relationships ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicRelationship), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export async function relationshipsFromAsync(db, tenantId, sourceType, sourceId, options = {}) {
  return listRelationshipsAsync(db, { tenantId, sourceType, sourceId, ...options });
}

export async function relationshipsToAsync(db, tenantId, targetType, targetId, options = {}) {
  return listRelationshipsAsync(db, { tenantId, targetType, targetId, ...options });
}

export async function adjacencyAsync(db, nodes = [], options = {}) {
  const { tenantId, direction = "both", status = "ACTIVE", relationshipTypes = null, limit = 2000 } = options || {};
  const pairs = nodes
    .map((node) => ({ type: String(node?.type ?? node?.sourceType ?? "").toUpperCase(), id: String(node?.id ?? "") }))
    .filter((node) => node.type && node.id !== "");
  if (!pairs.length) return [];
  const dir = ["out", "in", "both"].includes(direction) ? direction : "both";
  const where = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  const outClause = pairs.map(() => "(source_type = ? AND source_id = ?)").join(" OR ");
  const inClause = pairs.map(() => "(target_type = ? AND target_id = ?)").join(" OR ");
  const flat = () => pairs.flatMap((node) => [node.type, node.id]);
  if (dir === "out") {
    where.push(`(${outClause})`);
    params.push(...flat());
  } else if (dir === "in") {
    where.push(`(${inClause})`);
    params.push(...flat());
  } else {
    where.push(`((${outClause}) OR (${inClause}))`);
    params.push(...flat(), ...flat());
  }
  if (status) {
    where.push("status = ?");
    params.push(String(status).toUpperCase());
  }
  if (Array.isArray(relationshipTypes) && relationshipTypes.length) {
    where.push(`relationship_type IN (${relationshipTypes.map(() => "?").join(",")})`);
    params.push(...relationshipTypes.map((code) => String(code).toUpperCase()));
  }
  const cap = Math.min(20000, Math.max(1, Number(limit) || 2000));
  const rows = await queryAllAsync(db, `SELECT * FROM pdm_relationships WHERE ${where.join(" AND ")} ORDER BY id ASC LIMIT ?`, [...params, cap]);
  return rows.map(publicRelationship);
}

// ── Async write twins (used by migrated write routes) ───────────────────────

export async function createRelationshipAsync(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeRelationshipInput(body);
  if (!relationshipDefinition(normalized.relationship_type)) throw invalidRelationship(`Unknown relationship type: ${normalized.relationship_type}`);
  await guardRelationshipEnds(db, tenant, normalized.source_type, normalized.source_id, normalized.target_type, normalized.target_id);
  const duplicate = await queryOneAsync(
    db,
    "SELECT id FROM pdm_relationships WHERE tenant_id = ? AND relationship_type = ? AND source_type = ? AND source_id = ? AND target_type = ? AND target_id = ?",
    [tenant, normalized.relationship_type, normalized.source_type, normalized.source_id, normalized.target_type, normalized.target_id]
  );
  if (duplicate) throw relationshipConflict({ relationship_type: normalized.relationship_type, source_id: normalized.source_id, target_id: normalized.target_id });
  const ts = nowIso();
  const result = await runAsync(
    db,
    `INSERT INTO pdm_relationships
       (relationship_ref, tenant_id, organization_id, relationship_type, source_type, source_id, target_type, target_id, direction,
        cardinality, status, valid_from, valid_to, object_relationship_id, attributes_json, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    [
      relationshipRef(),
      tenant,
      normalized.organization_id,
      normalized.relationship_type,
      normalized.source_type,
      normalized.source_id,
      normalized.target_type,
      normalized.target_id,
      normalized.direction,
      normalized.cardinality,
      normalized.status,
      normalized.valid_from,
      normalized.valid_to,
      JSON.stringify(normalized.attributes || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = await queryOneAsync(db, "SELECT * FROM pdm_relationships WHERE id = ?", [Number(result.lastInsertId)]);
  const genericId = await bridgeCreateRelationshipAsync(
    db,
    { type: row.relationship_type, sourceId: row.source_id, targetId: row.target_id, attributes: normalized.attributes },
    actor,
    tenant,
    ip
  );
  if (genericId) await updateRowAsync(db, "pdm_relationships", row.id, { object_relationship_id: genericId }, { columns: ["object_relationship_id"] });
  await recordReferenceAsync(db, tenant, {
    source_type: "RELATIONSHIP",
    source_id: String(row.id),
    source_ref: row.relationship_ref,
    target_type: "OBJECT",
    target_id: row.target_id,
    target_ref: "",
    category: "RELATIONSHIP",
    relationship_type: row.relationship_type,
    organization_id: row.organization_id,
  });
  const finalRow = await queryOneAsync(db, "SELECT * FROM pdm_relationships WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "RELATIONSHIP", entityId: row.id, entityRef: row.relationship_ref, action: "CREATED", version: 1, status: row.status, after: publicRelationship(finalRow), actor, ip, details: { relationship_type: row.relationship_type } });
  return publicRelationship(finalRow);
}

export async function updateRelationshipAsync(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRelationshipRowAsync(db, tenant, ref);
  await guardRelationshipEnds(db, tenant, row.source_type, row.source_id, row.target_type, row.target_id);
  const before = publicRelationship(row);
  const normalized = normalizeRelationshipInput({ ...rowToInput(row), ...body });
  await updateRowAsync(
    db,
    "pdm_relationships",
    row.id,
    {
      direction: normalized.direction,
      cardinality: normalized.cardinality,
      status: normalized.status,
      valid_from: normalized.valid_from,
      valid_to: normalized.valid_to,
      attributes_json: JSON.stringify(normalized.attributes || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: ["direction", "cardinality", "status", "valid_from", "valid_to", "attributes_json", "version", "updated_by"] }
  );
  const updated = await queryOneAsync(db, "SELECT * FROM pdm_relationships WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "RELATIONSHIP", entityId: row.id, entityRef: row.relationship_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicRelationship(updated), actor, ip });
  return publicRelationship(updated);
}

export async function deleteRelationshipAsync(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRelationshipRowAsync(db, tenant, ref);
  await guardRelationshipEnds(db, tenant, row.source_type, row.source_id, row.target_type, row.target_id);
  const before = publicRelationship(row);
  await removeReferenceAsync(db, tenant, { source_type: "RELATIONSHIP", source_id: String(row.id), target_type: "OBJECT", target_id: row.target_id, category: "RELATIONSHIP" });
  await runAsync(db, "DELETE FROM pdm_relationships WHERE id = ?", [row.id]);
  bumpEpoch(tenant);
  invalidate(tenant);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "RELATIONSHIP", entityId: row.id, entityRef: row.relationship_ref, action: "DELETED", version: row.version, status: row.status, before, actor, ip });
  return { deleted: true, id: row.id, relationship_ref: row.relationship_ref };
}
