// Factory structure: sites, areas, floors, lines and cells.
//
// One table, one tree. A node's type decides where it may sit (constants.js: a child outranks its parent, only a SITE is a
// root), which also makes loops impossible. Every node is a protected record owned by an organization of the platform
// (the PDM department model): a department user sees and changes the nodes of their department, a parent organization
// sees the nodes below it (docs/ACCESS_MANAGEMENT.md). Departments are never copied into the factory model.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES, NODE_STATUSES, NODE_TYPES, OBJECT_TYPES, ROOT_NODE_TYPE, SOURCE_MODULE } from "./constants.js";
import { invalidNode, nodeConflict, nodeInUse, nodeNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import * as v from "./validation.js";

const RESOURCE = MES_CORE_RESOURCES.factory;
const OBJECT_TYPE = OBJECT_TYPES.node;
const bad = (message, details) => invalidNode(message, details);

export function publicNode(row) {
  return {
    id: Number(row.id),
    parent_id: row.parent_id == null ? null : Number(row.parent_id),
    organization_id: row.organization_id == null ? null : Number(row.organization_id),
    node_type: row.node_type,
    code: row.code,
    name: row.name,
    description: row.description,
    status: row.status,
    time_zone: row.time_zone,
    sort_order: Number(row.sort_order),
    metadata: v.parseJson(row.metadata_json, {}),
    created_by: row.created_by == null ? null : Number(row.created_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
    source_module: SOURCE_MODULE,
  };
}

const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());

export async function getNodeRow(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  return isId(key)
    ? queryOneAsync(db, "SELECT * FROM mes_factory_nodes WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : queryOneAsync(db, "SELECT * FROM mes_factory_nodes WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
}

/** Load a node by id or code and check the caller may act on it. A node the caller cannot see is reported as not found. */
export async function requireNode(db, tenantId, ref, { action = "read" } = {}) {
  const row = await getNodeRow(db, tenantId, ref);
  if (!row) throw nodeNotFound(ref);
  await guardRecord(db, { tenantId, resource: RESOURCE, action, objectType: OBJECT_TYPE, row });
  return row;
}

async function assertOrganizationInTenant(db, tenantId, organizationId) {
  if (organizationId == null) return;
  const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [Number(organizationId), Number(tenantId), Number(tenantId)]);
  if (!org) throw bad("organization_id is not an organization of this customer");
}

function rankOf(type) {
  return NODE_TYPES[type];
}

/** Rule for where a node of `type` may sit under `parent` (a row or null). */
export function assertPlacement(type, parent) {
  if (type === ROOT_NODE_TYPE) {
    if (parent) throw bad("A site is a root: it cannot have a parent");
    return;
  }
  if (!parent) throw bad(`A ${type.toLowerCase()} needs a parent`);
  if (rankOf(parent.node_type) >= rankOf(type)) {
    throw bad(`A ${type.toLowerCase()} cannot sit under a ${parent.node_type.toLowerCase()}`, { parent_type: parent.node_type });
  }
}

export async function listNodes(db, { tenantId, type, parentId, status, q, root, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (type) {
    clauses.push("node_type = ?");
    params.push(v.oneOf(type, Object.keys(NODE_TYPES), { label: "type", fail: bad }));
  }
  if (parentId !== undefined && parentId !== null && parentId !== "") {
    clauses.push("parent_id = ?");
    params.push(Number(parentId));
  }
  if (String(root) === "true") clauses.push("parent_id IS NULL");
  if (status) {
    clauses.push("status = ?");
    params.push(v.oneOf(status, NODE_STATUSES, { label: "status", fail: bad }));
  }
  if (q) {
    clauses.push("(code ILIKE ? OR name ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset } = v.pageOf({ page, pageSize });
  const current = Math.floor(offset / limit) + 1;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_factory_nodes ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM mes_factory_nodes ${where} ORDER BY sort_order, code LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicNode), total, page: current, page_size: limit, source_module: SOURCE_MODULE };
}

/**
 * The factory as a nested tree, limited to what the caller may read. A node whose parent the caller cannot read is returned at
 * the top with `parent_hidden: true` (so a department user sees their own line even when the site above belongs to someone else).
 */
export async function factoryTree(db, { tenantId, rootRef } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(db, `SELECT * FROM mes_factory_nodes WHERE ${clauses.join(" AND ")} ORDER BY sort_order, code`, params);
  const byId = new Map(rows.map((r) => [Number(r.id), { ...publicNode(r), children: [] }]));
  const roots = [];
  for (const node of byId.values()) {
    const parent = node.parent_id == null ? null : byId.get(node.parent_id);
    if (parent) parent.children.push(node);
    else {
      if (node.parent_id != null) node.parent_hidden = true;
      roots.push(node);
    }
  }
  if (rootRef) {
    const start = await requireNode(db, tenantId, rootRef);
    const found = byId.get(Number(start.id));
    return { items: found ? [found] : [], total: byId.size, source_module: SOURCE_MODULE };
  }
  return { items: roots, total: byId.size, source_module: SOURCE_MODULE };
}

/** Ids of a node and everything below it (no access filter: callers filter the records they then look up). */
export async function subtreeIds(db, tenantId, nodeId) {
  const rows = await queryAllAsync(
    db,
    `WITH RECURSIVE sub AS (
       SELECT id FROM mes_factory_nodes WHERE id = ? AND tenant_id = ?
       UNION ALL
       SELECT n.id FROM mes_factory_nodes n JOIN sub ON n.parent_id = sub.id WHERE n.tenant_id = ?
     ) SELECT id FROM sub`,
    [Number(nodeId), Number(tenantId), Number(tenantId)]
  );
  return rows.map((r) => Number(r.id));
}

function normalizeInput(body, current = null) {
  const pick = (key) => (body[key] !== undefined ? body[key] : current ? current[key] : undefined);
  return {
    name: v.text(pick("name"), { max: 200, label: "name", required: true, fail: bad }),
    description: v.text(pick("description"), { max: 2000, label: "description", fail: bad }),
    status: v.oneOf(pick("status") ?? "ACTIVE", NODE_STATUSES, { label: "status", fail: bad }),
    time_zone: v.timeZone(pick("time_zone"), { fail: bad }),
    sort_order: v.wholeNumber(pick("sort_order") ?? 0, { label: "sort_order", min: -100000, max: 100000, fail: bad }),
    metadata: v.withValidLayout(v.jsonObject(body.metadata !== undefined ? body.metadata : current ? v.parseJson(current.metadata_json, {}) : {}, { fail: bad }), { fail: bad }),
  };
}

export async function createNode(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const type = v.oneOf(body.node_type ?? body.type, Object.keys(NODE_TYPES), { label: "node_type", fail: bad });
  const code = v.code(body.code, { fail: bad });
  const parent = body.parent_id != null && body.parent_id !== "" ? await requireNode(db, tenant, body.parent_id) : null;
  assertPlacement(type, parent);
  const input = normalizeInput(body);
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : parent?.organization_id ?? defaultOwnerOrg(null);
  await assertOrganizationInTenant(db, tenant, owner);
  await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  if (await queryOneAsync(db, "SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND code = ?", [tenant, code])) throw nodeConflict(code);
  const ts = nowIso();
  let id;
  try {
    const result = await runAsync(
      db,
      `INSERT INTO mes_factory_nodes
         (tenant_id, organization_id, parent_id, node_type, code, name, description, status, time_zone, sort_order, metadata_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, owner, parent?.id ?? null, type, code, input.name, input.description, input.status, input.time_zone, input.sort_order, JSON.stringify(input.metadata), actor?.id ?? null, ts, ts]
    );
    id = Number(result.lastInsertId);
  } catch (error) {
    if (v.isUniqueViolation(error)) throw nodeConflict(code);
    throw error;
  }
  const row = await queryOneAsync(db, "SELECT * FROM mes_factory_nodes WHERE id = ?", [id]);
  await writeAuditAsync(db, { actor, action: "mes.factory_node.create", resourceType: OBJECT_TYPE, resourceId: id, ip, details: { code, node_type: type, parent_id: parent?.id ?? null, organization_id: owner } });
  await publishMesEvent(db, { eventType: EVENT_CODES.NODE_CREATED, objectType: OBJECT_TYPE, objectId: id, tenantId: tenant, organizationId: owner, payload: { code, node_type: type, parent_id: parent?.id ?? null } }, actor);
  return publicNode(row);
}

export async function getNode(db, tenantId, ref) {
  return publicNode(await requireNode(db, tenantId, ref));
}

export async function updateNode(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireNode(db, tenant, ref, { action: "update" });
  if (body.code !== undefined && String(body.code).trim().toUpperCase() !== row.code) throw bad("The code of a node cannot be changed");
  const askedType = body.node_type ?? body.type;
  if (askedType !== undefined && String(askedType).trim().toUpperCase() !== row.node_type) throw bad("The type of a node cannot be changed");
  const input = normalizeInput(body, row);

  let parentId = row.parent_id == null ? null : Number(row.parent_id);
  if (body.parent_id !== undefined) {
    const parent = body.parent_id === null || body.parent_id === "" ? null : await requireNode(db, tenant, body.parent_id);
    assertPlacement(row.node_type, parent);
    parentId = parent ? Number(parent.id) : null;
  }
  let owner = row.organization_id == null ? null : Number(row.organization_id);
  if (body.organization_id !== undefined && Number(body.organization_id) !== owner) {
    owner = body.organization_id === null || body.organization_id === "" ? null : Number(body.organization_id);
    await assertOrganizationInTenant(db, tenant, owner);
    // Moving a record to another department is a creation there.
    await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  }
  if (input.status === "INACTIVE" && row.status !== "INACTIVE") {
    const live = await queryOneAsync(
      db,
      `SELECT (SELECT COUNT(*) FROM mes_factory_nodes WHERE parent_id = ? AND status = 'ACTIVE') AS nodes,
              (SELECT COUNT(*) FROM mes_resources WHERE node_id = ? AND status <> 'RETIRED') AS resources`,
      [row.id, row.id]
    );
    if (Number(live.nodes) > 0 || Number(live.resources) > 0) {
      throw nodeInUse("A node with active children or live resources cannot be deactivated", { active_children: Number(live.nodes), live_resources: Number(live.resources) });
    }
  }
  const before = publicNode(row);
  await runAsync(
    db,
    `UPDATE mes_factory_nodes SET parent_id = ?, organization_id = ?, name = ?, description = ?, status = ?, time_zone = ?, sort_order = ?, metadata_json = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ?`,
    [parentId, owner, input.name, input.description, input.status, input.time_zone, input.sort_order, JSON.stringify(input.metadata), nowIso(), row.id, tenant]
  );
  const updated = await queryOneAsync(db, "SELECT * FROM mes_factory_nodes WHERE id = ?", [row.id]);
  const after = publicNode(updated);
  await writeAuditAsync(db, { actor, action: "mes.factory_node.update", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, before, after } });
  await publishMesEvent(db, { eventType: EVENT_CODES.NODE_UPDATED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: owner, payload: { code: row.code, moved: parentId !== before.parent_id } }, actor);
  return after;
}

export async function deleteNode(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireNode(db, tenant, ref, { action: "delete" });
  const used = await queryOneAsync(
    db,
    `SELECT (SELECT COUNT(*) FROM mes_factory_nodes WHERE parent_id = ?) AS nodes,
            (SELECT COUNT(*) FROM mes_resources WHERE node_id = ?) AS resources,
            (SELECT COUNT(*) FROM mes_operations WHERE node_id = ?) + (SELECT COUNT(*) FROM mes_work_order_operations WHERE node_id = ?) AS operations`,
    [row.id, row.id, row.id, row.id]
  );
  if (Number(used.nodes) > 0 || Number(used.resources) > 0 || Number(used.operations) > 0) {
    throw nodeInUse("A node with children, resources or operations cannot be deleted", { children: Number(used.nodes), resources: Number(used.resources), operations: Number(used.operations) });
  }
  await runAsync(db, "DELETE FROM mes_factory_nodes WHERE id = ? AND tenant_id = ?", [row.id, tenant]);
  await writeAuditAsync(db, { actor, action: "mes.factory_node.delete", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, node_type: row.node_type } });
  await publishMesEvent(db, { eventType: EVENT_CODES.NODE_DELETED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { code: row.code } }, actor);
  return { deleted: true, id: Number(row.id) };
}
