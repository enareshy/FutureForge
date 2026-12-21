// The parts library of the factory layout editor (D8): the built-in parts (shared/layout/library.json, drawn by the CC0 models in web/public/models) and a
// customer's own parts, each with its own GLB model, added by the customer's administrator. A customer's part key always starts with "custom_", so it can
// never shadow a built-in part.
import { readFileSync } from "node:fs";
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { publishMesEvent } from "./events.js";
import { EVENT_CODES, OBJECT_TYPES } from "./constants.js";
import { OBJECT_TYPES as LAYOUT_TYPES, type LibraryItem, type PortDef } from "../../../shared/layout/geometry.ts";

type Db = any;
const BUILT_IN = JSON.parse(readFileSync(new URL("../../../shared/layout/library.json", import.meta.url), "utf8"));
export const CATEGORIES: Array<{ key: string; label: string }> = BUILT_IN.categories;
const BUILT_IN_ITEMS: LibraryItem[] = BUILT_IN.items;
const BUILT_IN_BY_KEY = new Map(BUILT_IN_ITEMS.map((i) => [i.key, i]));
export const MAX_MODEL_BYTES = 5 * 1024 * 1024;
const bad = (m: string) => new HttpError(422, m);
const num = (v: unknown) => Number(v);
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

const modelUrl = (key: string) => `/api/v1/mes-core/layouts/library/${key}/model`;

function customItem(r: any): LibraryItem & { model_url: string; created_at: unknown } {
  const ports = parse(r.ports_json) ?? [];
  return {
    key: r.item_key, label: r.label, category: r.category, type: r.object_type, size: { w: num(r.w), d: num(r.d), h: num(r.h) },
    parts: [{ model: r.item_key }], ports, link: r.link ?? undefined, defaults: parse(r.defaults_json) ?? {}, custom: true, model_url: modelUrl(r.item_key), created_at: r.created_at,
  };
}

/** The library of a customer: built-in parts and its own, with a lookup by key (what the checks use). */
export async function libraryFor(db: Db, tenantId: number) {
  const rows = await queryAllAsync(db, "SELECT item_key, label, category, object_type, w, d, h, ports_json, defaults_json, link, created_at FROM layout_library_items WHERE tenant_id = ? AND status = 'ACTIVE' ORDER BY label", [Number(tenantId)]);
  const custom = rows.map(customItem);
  const byKey = new Map<string, LibraryItem>([...BUILT_IN_BY_KEY, ...custom.map((c) => [c.key, c] as [string, LibraryItem])]);
  return { items: [...BUILT_IN_ITEMS, ...custom], custom, lookup: (key: string) => byKey.get(key) ?? null };
}

export async function listLibrary(db: Db, tenantId: number) {
  const lib = await libraryFor(db, tenantId);
  return { categories: CATEGORIES, items: lib.items };
}

/**
 * Check that a file is a GLB the editor can draw: glTF 2.0 binary, everything inside the file (no links to other files or sites), and no Draco compression
 * (its decoder would have to be fetched from the internet; meshopt is fine). Returns a short description.
 */
export function checkGlb(bytes: Buffer) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 28) throw bad("The model is empty or not a GLB file");
  if (bytes.length > MAX_MODEL_BYTES) throw bad(`The model is too large (${(bytes.length / 1048576).toFixed(1)} MB); at most ${MAX_MODEL_BYTES / 1048576} MB. Compress it first (for example with gltf-transform).`);
  if (bytes.readUInt32LE(0) !== 0x46546c67) throw bad("This is not a GLB file (a binary glTF 2.0 model)");
  if (bytes.readUInt32LE(4) !== 2) throw bad("Only glTF 2.0 models are supported");
  if (bytes.readUInt32LE(8) !== bytes.length) throw bad("The GLB file is cut short or damaged");
  const jsonLength = bytes.readUInt32LE(12);
  if (bytes.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLength > bytes.length) throw bad("The GLB file has no readable description");
  let json: any;
  try { json = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString("utf8")); } catch { throw bad("The GLB file has no readable description"); }
  if (!Array.isArray(json.meshes) || !json.meshes.length) throw bad("The model has no mesh to draw");
  const external = [...(json.buffers ?? []), ...(json.images ?? [])].filter((x: any) => x.uri && !String(x.uri).startsWith("data:"));
  if (external.length) throw bad("The model links to other files; pack everything into the one GLB file first");
  const used = [...(json.extensionsUsed ?? [])];
  if (used.includes("KHR_draco_mesh_compression")) throw bad("Draco compressed models are not supported; compress with meshopt instead (gltf-transform meshopt)");
  return { meshes: json.meshes.length, bytes: bytes.length };
}

const KEY = /^[a-z0-9_]{1,48}$/;
const size = (v: unknown, label: string, min: number, max: number) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${label} must be a number of metres from ${min} to ${max}`);
  return n;
};

/** Ports a new part gets when none are given: material comes in on the left and leaves on the right (machines, workstations, conveyors). */
function defaultPorts(type: string, w: number): PortDef[] {
  if (!["machine", "workstation", "conveyor"].includes(type)) return [];
  return [{ id: "in", kind: "in", x: -w / 2, y: 0, dir: 0 }, { id: "out", kind: "out", x: w / 2, y: 0, dir: 0 }];
}

/** Add a customer's own part. `meta` comes from the query: key, label, category, type, w, d, h (metres), link; the body is the GLB file. */
export async function addLibraryItem(db: Db, tenantId: number, meta: any, bytes: Buffer, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const key = String(meta.key ?? "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!KEY.test(key)) throw bad("key must be 1 to 48 letters, digits or _");
  const itemKey = `custom_${key}`;
  const label = String(meta.label ?? "").trim();
  if (!label || label.length > 80) throw bad("label must be 1 to 80 characters");
  const category = String(meta.category ?? "");
  if (!CATEGORIES.some((c) => c.key === category)) throw bad(`category must be one of ${CATEGORIES.map((c) => c.key).join(", ")}`);
  const type = String(meta.type ?? "");
  if (!(LAYOUT_TYPES as readonly string[]).includes(type)) throw bad(`type must be one of ${LAYOUT_TYPES.join(", ")}`);
  const w = size(meta.w, "w", 0.05, 200), d = size(meta.d, "d", 0.05, 200), h = size(meta.h, "h", 0, 50);
  const link = meta.link ? String(meta.link) : ["machine", "workstation"].includes(type) ? "work_centre" : null;
  if (link && !["work_centre", "storage"].includes(link)) throw bad("link must be work_centre or storage");
  const info = checkGlb(bytes);
  if (await queryOneAsync(db, "SELECT 1 FROM layout_library_items WHERE tenant_id = ? AND item_key = ?", [tenant, itemKey])) throw new HttpError(409, `There is already a part ${itemKey}`);
  const row = await queryOneAsync(
    db,
    `INSERT INTO layout_library_items (tenant_id, item_key, label, category, object_type, w, d, h, ports_json, defaults_json, link, model, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, '{}'::jsonb, ?, ?, ?) RETURNING *`,
    [tenant, itemKey, label, category, type, w, d, h, JSON.stringify(defaultPorts(type, w)), link, bytes, actor?.id ?? null]
  );
  await publishMesEvent(db, { eventType: EVENT_CODES.LAYOUT_LIBRARY_CHANGED, objectType: OBJECT_TYPES.layout, objectId: num(row.id), tenantId: tenant, payload: { event: "layout.library.added", key: itemKey, label, type } }, actor);
  await writeAuditAsync(db, { actor, action: "mes.layout.library.add", resourceType: "layout_library_item", resourceId: num(row.id), ip, details: { key: itemKey, bytes: info.bytes } });
  return customItem(row);
}

/** Retire a customer's own part: it leaves the library; layouts that use it keep it until they are next saved (where it is refused). */
export async function retireLibraryItem(db: Db, tenantId: number, key: string, actor: any = null, ip: string | null = null) {
  const row = await queryOneAsync(db, "UPDATE layout_library_items SET status = 'RETIRED' WHERE tenant_id = ? AND item_key = ? AND status = 'ACTIVE' RETURNING id", [Number(tenantId), String(key)]);
  if (!row) throw new HttpError(404, `No part ${String(key)}`);
  await publishMesEvent(db, { eventType: EVENT_CODES.LAYOUT_LIBRARY_CHANGED, objectType: OBJECT_TYPES.layout, objectId: num(row.id), tenantId: Number(tenantId), payload: { event: "layout.library.retired", key } }, actor);
  await writeAuditAsync(db, { actor, action: "mes.layout.library.retire", resourceType: "layout_library_item", resourceId: num(row.id), ip, details: { key } });
  return { retired: true };
}

/** The GLB file of a customer's own part. */
export async function libraryModel(db: Db, tenantId: number, key: string) {
  const row = await queryOneAsync(db, "SELECT model FROM layout_library_items WHERE tenant_id = ? AND item_key = ?", [Number(tenantId), String(key)]);
  if (!row) throw new HttpError(404, `No part ${String(key)}`);
  return row.model as Buffer;
}
