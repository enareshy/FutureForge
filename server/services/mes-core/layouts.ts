// Factory layouts (D8): a customer's factory drawn in 3D from a parts library, kept per site. See docs/FACTORY_LAYOUT.md.
//
// One site has at most one published layout (what the living factory and the simulation use) and at most one draft (what the layout editor changes). Editing
// a published layout starts a draft copy of it; publishing the draft archives the old one. Every save is a new version, kept whole in
// factory_layout_versions. Every save and publish is checked here with the same rules the editor draws (shared/layout/geometry.ts): a save needs a layout
// that makes sense (units, parts, numbers, links that exist), a publish also needs no clash (two things on the same floor, a thing in an aisle, a thing off
// the floor, a broken conveyor link).
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { guardCreate, guardRecord, defaultOwnerOrg } from "../access-control/engine.js";
import { requireNode } from "./factory.js";
import { publishMesEvent } from "./events.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, WORK_CENTRE_NODE_TYPES } from "./constants.js";
import { findIssues, shapeErrors, legacyItems, normAngle, worldPorts, DEFAULT_GRID, OBJECT_TYPES as LAYOUT_TYPES, type Layout, type LayoutObject } from "../../../shared/layout/geometry.ts";
import { libraryFor } from "./layout-library.ts";
import { checkWalkways } from "./walkways.ts";

type Db = any;
const num = (v: unknown) => Number(v);
const bad = (message: string, details?: unknown) => new HttpError(422, message, details);
const isId = (v: unknown) => /^\d+$/.test(String(v ?? ""));
const MAX_NAME = 120;

const HEADER = `SELECT l.id, l.tenant_id, l.organization_id, l.site_node_id, l.name, l.version, l.status, l.grid_m, l.units, l.floor_w, l.floor_d, l.based_on_id,
  l.created_at, l.updated_at, l.published_at, n.code AS site_code, n.name AS site_name, cu.username AS created_by_name, uu.username AS updated_by_name, pu.username AS published_by_name
  FROM factory_layouts l JOIN mes_factory_nodes n ON n.id = l.site_node_id
  LEFT JOIN users cu ON cu.id = l.created_by LEFT JOIN users uu ON uu.id = l.updated_by LEFT JOIN users pu ON pu.id = l.published_by`;

function headerOf(r: any) {
  return {
    id: num(r.id), site: { id: num(r.site_node_id), code: r.site_code, name: r.site_name }, name: r.name, version: num(r.version), status: r.status,
    units: r.units, grid: num(r.grid_m), floor: { w: num(r.floor_w), d: num(r.floor_d) }, based_on_id: r.based_on_id == null ? null : num(r.based_on_id),
    created_at: r.created_at, created_by: r.created_by_name ?? null, updated_at: r.updated_at, updated_by: r.updated_by_name ?? null, published_at: r.published_at ?? null, published_by: r.published_by_name ?? null,
  };
}

function objectOf(r: any): LayoutObject {
  const o: LayoutObject = { key: r.object_key, type: r.object_type, item: r.library_item, name: r.name, x: num(r.x), y: num(r.y), r: num(r.rotation_deg), w: num(r.w), d: num(r.d), h: num(r.h) };
  if (num(r.z)) o.z = num(r.z);
  if (r.work_centre_id != null) o.work_centre_id = num(r.work_centre_id);
  if (r.resource_id != null) o.resource_id = num(r.resource_id);
  if (r.storage_location_id != null) o.storage_location_id = num(r.storage_location_id);
  const ports = typeof r.ports_json === "string" ? JSON.parse(r.ports_json) : r.ports_json;
  const props = typeof r.props_json === "string" ? JSON.parse(r.props_json) : r.props_json;
  if (Array.isArray(ports) && ports.length) o.ports = ports;
  if (props && Object.keys(props).length) o.props = props;
  return o;
}

async function headerRow(db: Db, tenantId: number, id: unknown) {
  if (!isId(id)) throw new HttpError(404, `No layout ${String(id)}`);
  const row = await queryOneAsync(db, `${HEADER} WHERE l.id = ? AND l.tenant_id = ?`, [num(id), Number(tenantId)]);
  if (!row) throw new HttpError(404, `No layout ${String(id)}`);
  return row;
}

/** A layout row the caller may act on. Reading a published (or archived) layout is open to whoever may see the plant (checked by the route); a draft and every change need the layout role. */
async function requireLayout(db: Db, tenantId: number, id: unknown, action: "read" | "update" | "delete") {
  const row = await headerRow(db, tenantId, id);
  if (action !== "read" || row.status === "draft") await guardRecord(db, { tenantId, resource: R.layout, action, objectType: OBJECT_TYPES.layout, row });
  return row;
}

async function objectsOf(db: Db, layoutId: number) {
  return (await queryAllAsync(db, "SELECT * FROM layout_objects WHERE layout_id = ? ORDER BY id", [layoutId])).map(objectOf);
}

async function full(db: Db, tenantId: number, row: any) {
  const lib = await libraryFor(db, tenantId);
  const header = headerOf(row);
  const objects = await objectsOf(db, header.id);
  const layout: Layout = { units: header.units, grid: header.grid, floor: header.floor, objects };
  return { ...header, objects, issues: findIssues(layout, lib.lookup) };
}

// ── sites ────────────────────────────────────────────────────────────────────

/** The sites of the customer and the state of each one's layout: what the editor offers to open. */
export async function layoutSites(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const sites = await queryAllAsync(db, "SELECT id, code, name FROM mes_factory_nodes WHERE tenant_id = ? AND node_type = 'SITE' AND status = 'ACTIVE' ORDER BY sort_order, code", [tenant]);
  const rows = await queryAllAsync(db, "SELECT id, site_node_id, status, version, name, updated_at, published_at FROM factory_layouts WHERE tenant_id = ? AND status IN ('draft', 'published')", [tenant]);
  return {
    items: sites.map((s: any) => {
      const mine = rows.filter((r: any) => num(r.site_node_id) === num(s.id));
      const brief = (r: any) => (r ? { id: num(r.id), version: num(r.version), name: r.name, updated_at: r.updated_at, published_at: r.published_at } : null);
      return { id: num(s.id), code: s.code, name: s.name, published: brief(mine.find((r: any) => r.status === "published")), draft: brief(mine.find((r: any) => r.status === "draft")) };
    }),
  };
}

async function siteRow(db: Db, tenantId: number, ref: unknown) {
  const node = await requireNode(db, tenantId, ref, { action: "read" });
  if (node.node_type !== "SITE") throw bad(`${node.code} is a ${String(node.node_type).toLowerCase()}, not a site: a layout belongs to a site`);
  return node;
}

/** The published layout of a site, with its objects and what is wrong with it (null when the site has none). */
export async function publishedLayout(db: Db, tenantId: number, siteRef: unknown) {
  const site = await siteRow(db, tenantId, siteRef);
  const row = await queryOneAsync(db, `${HEADER} WHERE l.tenant_id = ? AND l.site_node_id = ? AND l.status = 'published'`, [Number(tenantId), num(site.id)]);
  return row ? full(db, tenantId, row) : null;
}

/**
 * The published drawing of a site for the home factory (D16), which every signed-in person of the customer sees: the floor and the drawn objects, with no
 * record check on the site and none of the people who drew it. What each machine is doing is still read with the person's own permissions.
 */
export async function homeSceneLayout(db: Db, tenantId: number, siteId: number) {
  const row = await queryOneAsync(db, `${HEADER} WHERE l.tenant_id = ? AND l.site_node_id = ? AND l.status = 'published'`, [Number(tenantId), num(siteId)]);
  if (!row) return null;
  const { created_by, updated_by, published_by, ...rest } = await full(db, tenantId, row);
  return rest;
}

export async function getLayout(db: Db, tenantId: number, id: unknown) {
  return full(db, tenantId, await requireLayout(db, tenantId, id, "read"));
}

// ── draft ────────────────────────────────────────────────────────────────────

/**
 * The draft of a site, made when there is none: a copy of the published layout, or an empty floor (`floor` { w, d }, default 60 × 40 m). Making a draft needs
 * the layout role.
 */
export async function openDraft(db: Db, tenantId: number, siteRef: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const site = await siteRow(db, tenant, siteRef);
  const existing = await queryOneAsync(db, `${HEADER} WHERE l.tenant_id = ? AND l.site_node_id = ? AND l.status = 'draft'`, [tenant, num(site.id)]);
  if (existing) {
    await guardRecord(db, { tenantId: tenant, resource: R.layout, action: "read", objectType: OBJECT_TYPES.layout, row: existing });
    return full(db, tenant, existing);
  }
  const owner = defaultOwnerOrg(site.organization_id ?? null);
  await guardCreate(db, { tenantId: tenant, resource: R.layout, ownerOrg: owner });
  const published = await queryOneAsync(db, "SELECT * FROM factory_layouts WHERE tenant_id = ? AND site_node_id = ? AND status = 'published'", [tenant, num(site.id)]);
  const floor = { w: Number(body.floor?.w ?? 60), d: Number(body.floor?.d ?? 40) };
  if (!published && (!(floor.w > 0 && floor.w <= 2000) || !(floor.d > 0 && floor.d <= 2000))) throw bad("The floor must be between 0 and 2000 metres each way");
  const name = String(body.name ?? published?.name ?? `${site.name} layout`).slice(0, MAX_NAME) || "Layout";
  const id = await transactionAsync(db, async () => {
    const made = await queryOneAsync(
      db,
      `INSERT INTO factory_layouts (tenant_id, organization_id, site_node_id, name, version, status, grid_m, units, floor_w, floor_d, based_on_id, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, 'm', ?, ?, ?, ?, ?) RETURNING id`,
      [tenant, owner, num(site.id), name, published ? num(published.version) + 1 : 1, published ? num(published.grid_m) : DEFAULT_GRID, published ? num(published.floor_w) : floor.w, published ? num(published.floor_d) : floor.d, published ? num(published.id) : null, actor?.id ?? null, actor?.id ?? null]
    );
    if (published) {
      await runAsync(
        db,
        `INSERT INTO layout_objects (tenant_id, layout_id, object_key, object_type, library_item, name, x, y, z, rotation_deg, w, d, h, work_centre_id, resource_id, storage_location_id, ports_json, props_json)
         SELECT tenant_id, ?, object_key, object_type, library_item, name, x, y, z, rotation_deg, w, d, h, work_centre_id, resource_id, storage_location_id, ports_json, props_json FROM layout_objects WHERE layout_id = ?`,
        [num(made.id), num(published.id)]
      );
    }
    return num(made.id);
  });
  await writeAuditAsync(db, { actor, action: "mes.layout.draft", resourceType: OBJECT_TYPES.layout, resourceId: id, ip, details: { site: site.code, from: published ? num(published.id) : null } });
  return full(db, tenant, await headerRow(db, tenant, id));
}

/** Throw a 422 listing every reason the layout cannot be saved. */
async function assertSavable(db: Db, tenantId: number, layout: any) {
  const lib = await libraryFor(db, tenantId);
  const errors = shapeErrors(layout, lib.lookup);
  if (!errors.length) {
    // what an object stands for must exist in this customer, and be the right kind of thing
    const ids = (k: string) => [...new Set(layout.objects.map((o: any) => o[k]).filter((v: any) => v != null).map(Number))];
    const wc = ids("work_centre_id"), res = ids("resource_id"), loc = ids("storage_location_id");
    const found = async (sql: string, list: number[]) => (list.length ? new Set((await queryAllAsync(db, sql, [Number(tenantId), ...list])).map((r: any) => num(r.id))) : new Set<number>());
    const wcs = await found(`SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND node_type IN (${WORK_CENTRE_NODE_TYPES.map((t: string) => `'${t}'`).join(", ")}) AND id IN (${wc.map(() => "?").join(", ")})`, wc as number[]);
    const rs = await found(`SELECT id FROM mes_resources WHERE tenant_id = ? AND id IN (${res.map(() => "?").join(", ")})`, res as number[]);
    const ls = await found(`SELECT id FROM mes_stock_locations WHERE tenant_id = ? AND id IN (${loc.map(() => "?").join(", ")})`, loc as number[]);
    layout.objects.forEach((o: any, i: number) => {
      const at = `Object ${i + 1} (${o.name || o.item})`;
      if (o.work_centre_id != null && !wcs.has(Number(o.work_centre_id))) errors.push(`${at}: work centre ${o.work_centre_id} is not a line or cell of this factory.`);
      if (o.resource_id != null && !rs.has(Number(o.resource_id))) errors.push(`${at}: machine ${o.resource_id} is not a resource of this factory.`);
      if (o.storage_location_id != null && !ls.has(Number(o.storage_location_id))) errors.push(`${at}: stock location ${o.storage_location_id} is not one of this factory.`);
    });
  }
  if (errors.length) throw bad(`The layout cannot be saved: ${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}`, { errors: errors.slice(0, 50) });
  return lib;
}

/**
 * Save the draft: the whole layout replaces what was saved (`version` must be the version the editor started from, or the save is refused as a conflict).
 * Clashes do not stop a save (a draft is work in progress); they come back as issues and stop a publish.
 */
export async function saveLayout(db: Db, tenantId: number, id: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const row = await requireLayout(db, tenant, id, "update");
  if (row.status !== "draft") throw new HttpError(409, "Only a draft can be changed: open the draft of this site first");
  if (num(body.version) !== num(row.version)) throw new HttpError(409, `Someone saved this layout since you opened it (version ${row.version} now, yours ${String(body.version)}). Reload to see their changes.`, { version: num(row.version) });
  const layout = {
    units: body.units ?? "m", grid: body.grid ?? num(row.grid_m), floor: body.floor ?? { w: num(row.floor_w), d: num(row.floor_d) },
    objects: Array.isArray(body.objects) ? body.objects.map((o: any) => ({ ...o, r: typeof o?.r === "number" ? normAngle(o.r) : o?.r })) : body.objects,
  };
  const lib = await assertSavable(db, tenant, layout);
  const name = body.name == null ? row.name : String(body.name).trim().slice(0, MAX_NAME);
  if (!name) throw bad("The layout needs a name");
  const issues = findIssues(layout, lib.lookup);
  const version = num(row.version) + 1;
  await transactionAsync(db, async () => {
    const moved = await runAsync(db, "UPDATE factory_layouts SET name = ?, grid_m = ?, floor_w = ?, floor_d = ?, version = ?, updated_by = ?, updated_at = now() WHERE id = ? AND version = ?", [name, layout.grid, layout.floor.w, layout.floor.d, version, actor?.id ?? null, num(row.id), num(row.version)]);
    if (!moved.changes) throw new HttpError(409, "Someone saved this layout at the same moment. Reload to see their changes.");
    await runAsync(db, "DELETE FROM layout_objects WHERE layout_id = ?", [num(row.id)]);
    for (let i = 0; i < layout.objects.length; i += 200) {
      const chunk = layout.objects.slice(i, i + 200);
      await runAsync(
        db,
        `INSERT INTO layout_objects (tenant_id, layout_id, object_key, object_type, library_item, name, x, y, z, rotation_deg, w, d, h, work_centre_id, resource_id, storage_location_id, ports_json, props_json) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb)").join(", ")}`,
        chunk.flatMap((o: any) => [tenant, num(row.id), o.key, o.type, o.item, o.name, o.x, o.y, o.z ?? 0, o.r, o.w, o.d, o.h, o.work_centre_id ?? null, o.resource_id ?? null, o.storage_location_id ?? null, JSON.stringify(o.ports ?? []), JSON.stringify(o.props ?? {})])
      );
    }
    const summary = { objects: layout.objects.length, clashes: issues.filter((x) => x.blocking).length, unlinked: issues.filter((x) => x.kind === "unlinked").length };
    await runAsync(db, "INSERT INTO factory_layout_versions (tenant_id, layout_id, version, summary_json, objects_json, saved_by) VALUES (?, ?, ?, ?::jsonb, ?::jsonb, ?)", [tenant, num(row.id), version, JSON.stringify({ ...summary, name, grid: layout.grid, floor: layout.floor }), JSON.stringify(layout.objects), actor?.id ?? null]);
    await publishMesEvent(db, { eventType: EVENT_CODES.LAYOUT_SAVED, objectType: OBJECT_TYPES.layout, objectId: num(row.id), tenantId: tenant, organizationId: row.organization_id, payload: { event: "layout.saved", layout_id: num(row.id), site_id: num(row.site_node_id), version, ...summary } }, actor);
  });
  await writeAuditAsync(db, { actor, action: "mes.layout.save", resourceType: OBJECT_TYPES.layout, resourceId: num(row.id), ip, details: { version, objects: layout.objects.length } });
  return full(db, tenant, await headerRow(db, tenant, row.id));
}

/** Publish the draft: refused while anything clashes. The draft becomes the site's layout; the one before is archived. */
export async function publishLayout(db: Db, tenantId: number, id: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const row = await requireLayout(db, tenant, id, "update");
  if (row.status !== "draft") throw new HttpError(409, "Only a draft can be published");
  if (body.version != null && num(body.version) !== num(row.version)) throw new HttpError(409, `This layout was saved again since you opened it (version ${row.version} now). Reload first.`, { version: num(row.version) });
  const current = await full(db, tenant, row);
  const blocking = current.issues.filter((x) => x.blocking);
  if (blocking.length) throw new HttpError(409, `The layout cannot be published while ${blocking.length === 1 ? "one problem remains" : `${blocking.length} problems remain`}: ${blocking[0].message}`, { issues: blocking.slice(0, 50) });
  // the same checks as a save, so a layout whose links went away since it was saved is not published
  await assertSavable(db, tenant, { units: current.units, grid: current.grid, floor: current.floor, objects: current.objects });
  let archived: number | null = null;
  await transactionAsync(db, async () => {
    const old = await queryOneAsync(db, "SELECT id FROM factory_layouts WHERE tenant_id = ? AND site_node_id = ? AND status = 'published' FOR UPDATE", [tenant, num(row.site_node_id)]);
    if (old) {
      archived = num(old.id);
      await runAsync(db, "UPDATE factory_layouts SET status = 'archived', updated_at = now() WHERE id = ?", [archived]);
    }
    await runAsync(db, "UPDATE factory_layouts SET status = 'published', published_by = ?, published_at = now(), updated_at = now() WHERE id = ?", [actor?.id ?? null, num(row.id)]);
    await publishMesEvent(db, {
      eventType: EVENT_CODES.LAYOUT_PUBLISHED, objectType: OBJECT_TYPES.layout, objectId: num(row.id), tenantId: tenant, organizationId: row.organization_id,
      payload: { event: "layout.published", layout_id: num(row.id), site_id: num(row.site_node_id), version: num(row.version), objects: current.objects.length, replaces: archived },
    }, actor);
  });
  await writeAuditAsync(db, { actor, action: "mes.layout.publish", resourceType: OBJECT_TYPES.layout, resourceId: num(row.id), ip, details: { version: num(row.version), replaces: archived, warnings: current.issues.length - blocking.length } });
  // the walking floor of the new version is built now (and kept), and every station is checked to have a way on foot to a rack: a warning, not a refusal
  let walkways: any = null;
  try {
    const plan = await publishedPlan(db, tenant, num(row.site_node_id));
    if (plan) walkways = await checkWalkways(plan as any);
  } catch (e: any) {
    walkways = { error: `The walking floor could not be built: ${e?.message ?? e}` };
  }
  return { ...(await full(db, tenant, await headerRow(db, tenant, row.id))), walkways };
}

/** Throw the draft away (the published layout stays as it was). */
export async function discardDraft(db: Db, tenantId: number, id: unknown, actor: any = null, ip: string | null = null) {
  const row = await requireLayout(db, tenantId, id, "delete");
  if (row.status !== "draft") throw new HttpError(409, "Only a draft can be thrown away");
  await runAsync(db, "DELETE FROM factory_layouts WHERE id = ?", [num(row.id)]);
  await writeAuditAsync(db, { actor, action: "mes.layout.discard", resourceType: OBJECT_TYPES.layout, resourceId: num(row.id), ip, details: { version: num(row.version) } });
  return { discarded: true };
}

/** The saved versions of a layout, newest first. */
export async function layoutVersions(db: Db, tenantId: number, id: unknown) {
  const row = await requireLayout(db, tenantId, id, "read");
  const rows = await queryAllAsync(db, "SELECT v.version, v.summary_json, v.saved_at, u.username FROM factory_layout_versions v LEFT JOIN users u ON u.id = v.saved_by WHERE v.layout_id = ? ORDER BY v.version DESC LIMIT 200", [num(row.id)]);
  return { items: rows.map((r: any) => ({ version: num(r.version), saved_at: r.saved_at, saved_by: r.username ?? null, summary: typeof r.summary_json === "string" ? JSON.parse(r.summary_json) : r.summary_json })) };
}

// ── for the living factory (D9) and the simulation (D10) ───────────────────────

/**
 * The published layout of the customer's first site (or of `siteId`) in the shape the living factory and the simulation read, or null when there is none:
 * then they keep using the places saved on the factory records.
 */
export async function publishedPlan(db: Db, tenantId: number, siteId: number | null = null) {
  const tenant = Number(tenantId);
  const row = await queryOneAsync(
    db,
    `SELECT l.* FROM factory_layouts l JOIN mes_factory_nodes n ON n.id = l.site_node_id WHERE l.tenant_id = ? AND l.status = 'published' ${siteId ? "AND l.site_node_id = ?" : ""} ORDER BY n.sort_order, n.code LIMIT 1`,
    siteId ? [tenant, siteId] : [tenant]
  );
  return row ? planOf(db, tenant, row) : null;
}

/**
 * The draft layout of a site (or of the first site that has one) in the same shape, for simulating a layout before it is published (D10). Reading a draft
 * needs the layout role, like opening it in the editor. Null when there is no draft.
 */
export async function draftPlan(db: Db, tenantId: number, siteId: number | null = null) {
  const tenant = Number(tenantId);
  const row = await queryOneAsync(
    db,
    `SELECT l.* FROM factory_layouts l JOIN mes_factory_nodes n ON n.id = l.site_node_id WHERE l.tenant_id = ? AND l.status = 'draft' ${siteId ? "AND l.site_node_id = ?" : ""} ORDER BY n.sort_order, n.code LIMIT 1`,
    siteId ? [tenant, siteId] : [tenant]
  );
  if (!row) return null;
  await guardRecord(db, { tenantId: tenant, resource: R.layout, action: "read", objectType: OBJECT_TYPES.layout, row });
  return planOf(db, tenant, row);
}

/**
 * A layout in the box form the living factory and the simulation read, with what they need besides: which machine record stands where (by its own link,
 * else on the first machine or station of its work centre), the conveyor lines that join two stations, and the machines and stations linked to no work centre.
 */
async function planOf(db: Db, tenant: number, row: any) {
  const objects = await objectsOf(db, num(row.id));
  const lib = await libraryFor(db, tenant);
  const machines = await queryAllAsync(db, "SELECT id, code, node_id FROM mes_resources WHERE tenant_id = ? AND resource_type = 'MACHINE' AND status <> 'RETIRED' ORDER BY code", [tenant]);
  const codes = new Map<number, string>(machines.map((r: any) => [num(r.id), r.code]));
  const claimed = new Set(objects.map((o) => o.resource_id).filter((v) => v != null));
  const linked = objects.map((o) => ({ ...o }));
  for (const m of machines) {
    if (claimed.has(num(m.id)) || m.node_id == null) continue;
    const spot = linked.find((o) => (o.type === "machine" || o.type === "workstation") && o.resource_id == null && o.work_centre_id === num(m.node_id));
    if (spot) { spot.resource_id = num(m.id); claimed.add(num(m.id)); }
  }
  if (claimed.size) for (const id of claimed) if (!codes.has(id as number)) {
    const r = await queryOneAsync(db, "SELECT code FROM mes_resources WHERE tenant_id = ? AND id = ?", [tenant, id]);
    if (r) codes.set(id as number, r.code);
  }
  const layout = { units: "m", grid: num(row.grid_m), floor: { w: num(row.floor_w), d: num(row.floor_d) }, objects: linked };
  const plan = legacyItems(layout, lib.lookup, (id) => codes.get(id) ?? null);
  const codeOf = new Map(plan.items.map((i: any) => [i.layoutKey, i.code]));
  return {
    layout_id: num(row.id), version: num(row.version), status: row.status, site_id: num(row.site_node_id), ...plan,
    unplaced: machines.filter((m: any) => !claimed.has(num(m.id))).map((m: any) => m.code as string),
    unlinked: linked.filter((o) => (o.type === "machine" || o.type === "workstation") && !o.work_centre_id).map((o) => o.name || o.key),
    conveyors: conveyorLinks(linked, lib.lookup).map((c) => ({ ...c, from: codeOf.get(c.from) ?? c.from, to: codeOf.get(c.to) ?? c.to })),
  };
}

const REACH = 2.5; // metres from a conveyor line's end to the station it serves

/**
 * The conveyor lines of a layout that join two stations: a line is the conveyors linked end to end through their ports; its free in end serves the nearest
 * machine or station within a few metres, and so does its free out end. Speed and capacity are the first piece's properties (or the part's defaults).
 */
export function conveyorLinks(objects: LayoutObject[], lookup: (k: string) => any) {
  const conveyors = objects.filter((o) => o.type === "conveyor");
  const byKey = new Map(conveyors.map((o) => [o.key, o]));
  const stations = objects.filter((o) => o.type === "machine" || o.type === "workstation");
  const seen = new Set<string>();
  const out: Array<{ from: string; to: string; speed_mps: number; capacity: number; metres: number; pieces: number }> = [];
  for (const c of conveyors) {
    if (seen.has(c.key)) continue;
    const line: LayoutObject[] = [];
    const stack = [c];
    while (stack.length) {
      const x = stack.pop()!;
      if (seen.has(x.key)) continue;
      seen.add(x.key);
      line.push(x);
      for (const p of x.ports ?? []) if (p.to && byKey.has(p.to.key)) stack.push(byKey.get(p.to.key)!);
    }
    const ends = line.flatMap((o) => worldPorts(o, lookup(o.item)).filter((p) => !p.link));
    const inEnd = ends.find((p) => p.kind === "in");
    const outEnd = ends.find((p) => p.kind === "out");
    if (!inEnd || !outEnd) continue;
    const nearest = (p: { x: number; y: number }) => stations.map((s) => ({ s, d: Math.max(0, Math.hypot(s.x - p.x, s.y - p.y) - Math.max(s.w, s.d) / 2) })).filter((x) => x.d <= REACH).sort((a, b) => a.d - b.d)[0]?.s;
    const from = nearest(inEnd), to = nearest(outEnd);
    if (!from || !to || from.key === to.key) continue;
    const props: any = { ...(lookup(line[0].item)?.defaults ?? {}), ...(line[0].props ?? {}) };
    const metres = line.reduce((n, o) => n + Math.max(o.w, o.d), 0);
    out.push({ from: from.key, to: to.key, speed_mps: Number(props.speed_mps) > 0 ? Number(props.speed_mps) : 0.3, capacity: Number(props.capacity) > 0 ? Math.round(Number(props.capacity)) : Math.max(2, Math.round(metres / 1.2)), metres: Math.round(metres * 100) / 100, pieces: line.length });
  }
  return out;
}

export { LAYOUT_TYPES };
