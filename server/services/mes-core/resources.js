// Resource master data: machines, tools, fixtures, gauges and operators.
//
// A resource may stand at a factory node (where it is), is owned by an organization (default: the node's, else the
// creator's department) and is protected like every record (docs/ACCESS_MANAGEMENT.md). An OPERATOR resource may point at a
// platform user of the same customer. RETIRED is final. Availability, booking and capacity come with scheduling.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES, OBJECT_TYPES, RESOURCE_STATUSES, RESOURCE_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidResource, resourceConflict, resourceInUse, resourceNotFound } from "./errors.js";
import { worldPersonaIds } from "./progress.ts";
import { publishMesEvent } from "./events.js";
import { requireNode, subtreeIds } from "./factory.js";
import * as v from "./validation.js";

const RESOURCE = MES_CORE_RESOURCES.resources;
const OBJECT_TYPE = OBJECT_TYPES.resource;
const bad = (message, details) => invalidResource(message, details);

export function publicResource(row) {
  return {
    id: Number(row.id),
    node_id: row.node_id == null ? null : Number(row.node_id),
    organization_id: row.organization_id == null ? null : Number(row.organization_id),
    code: row.code,
    name: row.name,
    resource_type: row.resource_type,
    status: row.status,
    description: row.description,
    manufacturer: row.manufacturer,
    model: row.model,
    serial_number: row.serial_number,
    capacity_per_hour: row.capacity_per_hour == null ? null : Number(row.capacity_per_hour),
    calibration_due_on: row.calibration_due_on || null,
    user_id: row.user_id == null ? null : Number(row.user_id),
    skills: v.parseJson(row.skills_json, []),
    metadata: v.parseJson(row.metadata_json, {}),
    created_by: row.created_by == null ? null : Number(row.created_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
    source_module: SOURCE_MODULE,
  };
}

const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());

export async function getResourceRow(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  return isId(key)
    ? queryOneAsync(db, "SELECT * FROM mes_resources WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : queryOneAsync(db, "SELECT * FROM mes_resources WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
}

export async function requireResource(db, tenantId, ref, { action = "read" } = {}) {
  const row = await getResourceRow(db, tenantId, ref);
  if (!row) throw resourceNotFound(ref);
  await guardRecord(db, { tenantId, resource: RESOURCE, action, objectType: OBJECT_TYPE, row });
  return row;
}

export async function listResources(db, { tenantId, type, status, nodeId, includeDescendants, q, calibrationDueBefore, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (type) {
    clauses.push("resource_type = ?");
    params.push(v.oneOf(type, RESOURCE_TYPES, { label: "type", fail: bad }));
  }
  if (status) {
    clauses.push("status = ?");
    params.push(v.oneOf(status, RESOURCE_STATUSES, { label: "status", fail: bad }));
  }
  if (nodeId !== undefined && nodeId !== null && nodeId !== "") {
    const node = await requireNode(db, tenantId, nodeId);
    const ids = String(includeDescendants) === "true" ? await subtreeIds(db, tenantId, node.id) : [Number(node.id)];
    clauses.push(`node_id IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  }
  if (q) {
    clauses.push("(code ILIKE ? OR name ILIKE ? OR serial_number ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like);
  }
  if (calibrationDueBefore) {
    clauses.push("calibration_due_on <> '' AND calibration_due_on <= ?");
    params.push(v.dateText(calibrationDueBefore, { label: "calibration_due_before", fail: bad }));
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_resources ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM mes_resources ${where} ORDER BY code LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicResource), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

async function assertUserInTenant(db, tenantId, userId) {
  const user = await queryOneAsync(db, "SELECT id FROM users WHERE id = ? AND tenant_id = ?", [Number(userId), Number(tenantId)]);
  if (!user) throw bad("user_id is not a user of this customer");
}

function normalizeInput(body, current = null) {
  const pick = (key) => (body[key] !== undefined ? body[key] : current ? current[key] : undefined);
  const skills = body.skills !== undefined ? body.skills : current ? v.parseJson(current.skills_json, []) : [];
  return {
    name: v.text(pick("name"), { max: 200, label: "name", required: true, fail: bad }),
    description: v.text(pick("description"), { max: 2000, label: "description", fail: bad }),
    resource_type: v.oneOf(pick("resource_type") ?? pick("type"), RESOURCE_TYPES, { label: "resource_type", fail: bad }),
    status: v.oneOf(pick("status") ?? "ACTIVE", RESOURCE_STATUSES, { label: "status", fail: bad }),
    manufacturer: v.text(pick("manufacturer"), { max: 200, label: "manufacturer", fail: bad }),
    model: v.text(pick("model"), { max: 200, label: "model", fail: bad }),
    serial_number: v.text(pick("serial_number"), { max: 200, label: "serial_number", fail: bad }),
    capacity_per_hour: v.nonNegative(pick("capacity_per_hour"), { label: "capacity_per_hour", fail: bad }),
    calibration_due_on: v.dateText(pick("calibration_due_on"), { label: "calibration_due_on", fail: bad }),
    skills: v.stringList(skills, { label: "skills", fail: bad }),
    metadata: v.withValidLayout(v.jsonObject(body.metadata !== undefined ? body.metadata : current ? v.parseJson(current.metadata_json, {}) : {}, { fail: bad }), { fail: bad }),
  };
}

function assertTypeRules(input, userId) {
  if (userId != null && input.resource_type !== "OPERATOR") throw bad("Only an operator resource can point at a user");
  // An operator's skills are what they can do; a machine's are what it takes to run it (an operator is qualified on a machine that asks for nothing they lack).
  if (input.skills.length && !["OPERATOR", "MACHINE"].includes(input.resource_type)) throw bad("Skills belong to operator and machine resources");
  if (input.calibration_due_on && !["GAUGE", "TOOL", "MACHINE"].includes(input.resource_type)) {
    throw bad("A calibration date belongs to a gauge, tool or machine");
  }
}

export async function createResource(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const input = normalizeInput(body);
  const userId = body.user_id != null && body.user_id !== "" ? Number(body.user_id) : null;
  assertTypeRules(input, userId);
  if (userId != null) await assertUserInTenant(db, tenant, userId);
  let node = null;
  if (body.node_id != null && body.node_id !== "") {
    node = await requireNode(db, tenant, body.node_id);
    if (node.status !== "ACTIVE") throw bad("The factory node is inactive");
  }
  if (input.status === "RETIRED") throw bad("A new resource cannot start retired");
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : node?.organization_id ?? defaultOwnerOrg(null);
  if (owner != null) {
    const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [owner, tenant, tenant]);
    if (!org) throw bad("organization_id is not an organization of this customer");
  }
  await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  if (await queryOneAsync(db, "SELECT id FROM mes_resources WHERE tenant_id = ? AND code = ?", [tenant, code])) throw resourceConflict(code);
  const ts = nowIso();
  let id;
  try {
    const result = await runAsync(
      db,
      `INSERT INTO mes_resources
         (tenant_id, organization_id, node_id, code, name, resource_type, status, description, manufacturer, model, serial_number,
          capacity_per_hour, calibration_due_on, user_id, skills_json, metadata_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, owner, node?.id ?? null, code, input.name, input.resource_type, input.status, input.description, input.manufacturer, input.model, input.serial_number,
        input.capacity_per_hour, input.calibration_due_on, userId, JSON.stringify(input.skills), JSON.stringify(input.metadata), actor?.id ?? null, ts, ts]
    );
    id = Number(result.lastInsertId);
  } catch (error) {
    if (v.isUniqueViolation(error)) throw resourceConflict(code);
    throw error;
  }
  const row = await queryOneAsync(db, "SELECT * FROM mes_resources WHERE id = ?", [id]);
  await writeAuditAsync(db, { actor, action: "mes.resource.create", resourceType: OBJECT_TYPE, resourceId: id, ip, details: { code, resource_type: input.resource_type, node_id: node?.id ?? null, organization_id: owner } });
  await publishMesEvent(db, { eventType: EVENT_CODES.RESOURCE_CREATED, objectType: OBJECT_TYPE, objectId: id, tenantId: tenant, organizationId: owner, payload: { code, resource_type: input.resource_type } }, actor);
  return publicResource(row);
}

export async function getResource(db, tenantId, ref) {
  return publicResource(await requireResource(db, tenantId, ref));
}

export async function updateResource(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireResource(db, tenant, ref, { action: "update" });
  if (body.code !== undefined && String(body.code).trim().toUpperCase() !== row.code) throw bad("The code of a resource cannot be changed");
  if (row.status === "RETIRED") throw bad("A retired resource cannot be changed");
  const input = normalizeInput(body, row);
  if (input.resource_type !== row.resource_type) throw bad("The type of a resource cannot be changed");
  let userId = row.user_id == null ? null : Number(row.user_id);
  if (body.user_id !== undefined) userId = body.user_id === null || body.user_id === "" ? null : Number(body.user_id);
  assertTypeRules(input, userId);
  if (userId != null && userId !== Number(row.user_id)) await assertUserInTenant(db, tenant, userId);
  let nodeId = row.node_id == null ? null : Number(row.node_id);
  if (body.node_id !== undefined) {
    if (body.node_id === null || body.node_id === "") nodeId = null;
    else {
      const node = await requireNode(db, tenant, body.node_id);
      if (node.status !== "ACTIVE") throw bad("The factory node is inactive");
      nodeId = Number(node.id);
    }
  }
  let owner = row.organization_id == null ? null : Number(row.organization_id);
  if (body.organization_id !== undefined && Number(body.organization_id) !== owner) {
    owner = body.organization_id === null || body.organization_id === "" ? null : Number(body.organization_id);
    if (owner != null) {
      const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [owner, tenant, tenant]);
      if (!org) throw bad("organization_id is not an organization of this customer");
    }
    await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  }
  const before = publicResource(row);
  await runAsync(
    db,
    `UPDATE mes_resources SET node_id = ?, organization_id = ?, name = ?, status = ?, description = ?, manufacturer = ?, model = ?, serial_number = ?,
       capacity_per_hour = ?, calibration_due_on = ?, user_id = ?, skills_json = ?, metadata_json = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ?`,
    [nodeId, owner, input.name, input.status, input.description, input.manufacturer, input.model, input.serial_number, input.capacity_per_hour,
      input.calibration_due_on, userId, JSON.stringify(input.skills), JSON.stringify(input.metadata), nowIso(), row.id, tenant]
  );
  const updated = await queryOneAsync(db, "SELECT * FROM mes_resources WHERE id = ?", [row.id]);
  const after = publicResource(updated);
  await writeAuditAsync(db, { actor, action: "mes.resource.update", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, before, after } });
  const statusChanged = before.status !== after.status;
  await publishMesEvent(
    db,
    { eventType: statusChanged ? EVENT_CODES.RESOURCE_STATUS_CHANGED : EVENT_CODES.RESOURCE_UPDATED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: owner,
      payload: { code: row.code, ...(statusChanged ? { from: before.status, to: after.status, event: "machine.state", resource_id: Number(row.id), persona_ids: await worldPersonaIds(db, tenant).catch(() => []) } : {}) } },
    actor
  );
  return after;
}

export async function deleteResource(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireResource(db, tenant, ref, { action: "delete" });
  const used = await queryOneAsync(
    db,
    `SELECT COUNT(*) AS c, MIN(p.code) AS plan FROM mes_operation_resources n
       JOIN mes_operations o ON o.id = n.operation_id JOIN mes_process_plans p ON p.id = o.plan_id WHERE n.resource_id = ?`,
    [row.id]
  );
  if (Number(used.c) > 0) throw resourceInUse("A resource used by a process plan cannot be deleted; retire it instead", { operations: Number(used.c), example_plan: used.plan });
  await runAsync(db, "DELETE FROM mes_resources WHERE id = ? AND tenant_id = ?", [row.id, tenant]);
  await writeAuditAsync(db, { actor, action: "mes.resource.delete", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, resource_type: row.resource_type } });
  await publishMesEvent(db, { eventType: EVENT_CODES.RESOURCE_DELETED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { code: row.code } }, actor);
  return { deleted: true, id: Number(row.id) };
}
