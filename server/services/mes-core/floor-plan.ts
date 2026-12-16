// The floor-plan picture of a factory node (D8): the ground texture of the plant world. One per node, small, stored with the customer's data.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { requireNode } from "./factory.js";
import { OBJECT_TYPES } from "./constants.js";

type Db = any;
const MIMES = ["image/png", "image/jpeg", "image/webp"];
export const MAX_BYTES = 716800; // 700 KB: it must also fit the 1 MB JSON body as base64

export async function getFloorPlan(db: Db, tenantId: number, ref: unknown) {
  const node = await requireNode(db, tenantId, ref, { action: "read" });
  const row = await queryOneAsync(db, "SELECT mime, data, width_m, depth_m, updated_at FROM floor_plan_images WHERE tenant_id = ? AND node_id = ?", [Number(tenantId), Number(node.id)]);
  if (!row) throw new HttpError(404, "This node has no floor plan picture");
  return { mime: row.mime as string, data: row.data as Buffer, width_m: row.width_m == null ? null : Number(row.width_m), depth_m: row.depth_m == null ? null : Number(row.depth_m), updated_at: row.updated_at };
}

export async function floorPlanInfo(db: Db, tenantId: number, ref: unknown) {
  const node = await requireNode(db, tenantId, ref, { action: "read" });
  const row = await queryOneAsync(db, "SELECT mime, octet_length(data) AS bytes, width_m, depth_m, updated_at FROM floor_plan_images WHERE tenant_id = ? AND node_id = ?", [Number(tenantId), Number(node.id)]);
  return row ? { has_picture: true, mime: row.mime, bytes: Number(row.bytes), width_m: row.width_m == null ? null : Number(row.width_m), depth_m: row.depth_m == null ? null : Number(row.depth_m), updated_at: row.updated_at } : { has_picture: false };
}

export async function setFloorPlan(db: Db, tenantId: number, ref: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const node = await requireNode(db, tenantId, ref, { action: "update" });
  const mime = String(body.mime ?? "");
  if (!MIMES.includes(mime)) throw new HttpError(422, `mime must be one of ${MIMES.join(", ")}`);
  const text = String(body.data_base64 ?? "").replace(/^data:[^,]*,/, "");
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new HttpError(422, "data_base64 must be the picture, base64 encoded");
  const data = Buffer.from(text, "base64");
  if (!data.length) throw new HttpError(422, "The picture is empty");
  if (data.length > MAX_BYTES) throw new HttpError(422, `The picture is too large (${Math.round(data.length / 1024)} KB); at most ${Math.round(MAX_BYTES / 1024)} KB. Make it smaller first.`);
  const size = (v: unknown, label: string) => {
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > 100000) throw new HttpError(422, `${label} must be a number of metres above 0`);
    return n;
  };
  const width = size(body.width_m, "width_m");
  const depth = size(body.depth_m, "depth_m");
  await runAsync(
    db,
    `INSERT INTO floor_plan_images (tenant_id, node_id, mime, data, width_m, depth_m, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, now())
     ON CONFLICT (tenant_id, node_id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, width_m = EXCLUDED.width_m, depth_m = EXCLUDED.depth_m, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [Number(tenantId), Number(node.id), mime, data, width, depth, actor?.id ?? null]
  );
  await writeAuditAsync(db, { actor, action: "mes.floor_plan.set", resourceType: OBJECT_TYPES.node, resourceId: node.id, ip, details: { node: node.code, bytes: data.length } });
  return floorPlanInfo(db, tenantId, node.id);
}

export async function clearFloorPlan(db: Db, tenantId: number, ref: unknown, actor: any = null, ip: string | null = null) {
  const node = await requireNode(db, tenantId, ref, { action: "update" });
  const done = await runAsync(db, "DELETE FROM floor_plan_images WHERE tenant_id = ? AND node_id = ?", [Number(tenantId), Number(node.id)]);
  if (done.changes) await writeAuditAsync(db, { actor, action: "mes.floor_plan.clear", resourceType: OBJECT_TYPES.node, resourceId: node.id, ip, details: { node: node.code } });
  return { cleared: Boolean(done.changes) };
}
