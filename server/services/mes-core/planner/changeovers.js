// The changeover matrix: how long a machine takes to move from one setup group to another, per work centre or as a default for all (docs/MES_PLANNING.md). The scheduler
// reads it with the operations' setup groups; a pair that is not in the matrix costs nothing.
import { queryAllAsync, queryOneAsync, runAsync } from "../../../db-async.js";
import { nowIso } from "../../../db.js";
import { HttpError } from "../../../validation.js";
import { writeAuditAsync } from "../../audit.js";

const bad = (message) => new HttpError(422, message);
const out = (r) => ({ id: Number(r.id), node_id: r.node_id == null ? null : Number(r.node_id), node_code: r.node_code ?? null, from_group: r.from_group, to_group: r.to_group, minutes: Number(r.minutes) });
const SELECT = "SELECT c.*, n.code AS node_code FROM mes_changeovers c LEFT JOIN mes_factory_nodes n ON n.id = c.node_id";

export async function listChangeovers(db, tenantId, { node_id: nodeId } = {}) {
  const clauses = ["c.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (nodeId !== undefined && nodeId !== null && nodeId !== "") { clauses.push("c.node_id = ?"); params.push(Number(nodeId)); }
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${clauses.join(" AND ")} ORDER BY n.code NULLS FIRST, lower(c.from_group), lower(c.to_group)`, params);
  return { items: rows.map(out) };
}

export async function saveChangeover(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const from = String(body.from_group ?? "").trim();
  const to = String(body.to_group ?? "").trim();
  if (!from || !to) throw bad("from_group and to_group are required");
  if (from.length > 40 || to.length > 40) throw bad("a setup group is at most 40 characters");
  if (from.toLowerCase() === to.toLowerCase()) throw bad("from_group and to_group must differ: staying in one group costs nothing");
  const minutes = typeof body.minutes === "number" ? body.minutes : Number(body.minutes);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10080) throw bad("minutes must be a number from 0 to 10080");
  let nodeId = null;
  if (body.node_id !== undefined && body.node_id !== null && body.node_id !== "") {
    const node = await queryOneAsync(db, "SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND id = ?", [tenant, Number(body.node_id)]);
    if (!node) throw bad(`work centre ${body.node_id} does not exist`);
    nodeId = Number(node.id);
  } else if (body.node !== undefined && body.node !== null && String(body.node).trim() !== "") {
    const node = await queryOneAsync(db, "SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND lower(code) = lower(?)", [tenant, String(body.node).trim()]);
    if (!node) throw bad(`work centre ${body.node} does not exist`);
    nodeId = Number(node.id);
  }
  const existing = await queryOneAsync(db, "SELECT id FROM mes_changeovers WHERE tenant_id = ? AND COALESCE(node_id, 0) = ? AND lower(from_group) = lower(?) AND lower(to_group) = lower(?)", [tenant, nodeId ?? 0, from, to]);
  let id;
  if (existing) { id = Number(existing.id); await runAsync(db, "UPDATE mes_changeovers SET minutes = ?, updated_at = ? WHERE id = ?", [minutes, nowIso(), id]); }
  else id = Number((await runAsync(db, "INSERT INTO mes_changeovers (tenant_id, node_id, from_group, to_group, minutes, created_by) VALUES (?, ?, ?, ?, ?, ?)", [tenant, nodeId, from, to, minutes, actor?.id ?? null])).lastInsertId);
  await writeAuditAsync(db, { actor, action: "mes.changeover.save", resourceType: "mes_changeover", resourceId: id, ip, details: { node_id: nodeId, from, to, minutes } });
  return out(await queryOneAsync(db, `${SELECT} WHERE c.id = ?`, [id]));
}

export async function deleteChangeover(db, tenantId, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await queryOneAsync(db, `${SELECT} WHERE c.id = ? AND c.tenant_id = ?`, [Number(id), tenant]);
  if (!row) throw new HttpError(404, "Changeover not found");
  await runAsync(db, "DELETE FROM mes_changeovers WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.changeover.delete", resourceType: "mes_changeover", resourceId: Number(row.id), ip, details: { from: row.from_group, to: row.to_group } });
  return out(row);
}
